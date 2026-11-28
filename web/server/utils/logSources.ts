import { z } from "zod";
import type { AgentPrincipal } from "./auth";
import { getAgent, listAgents } from "./agentStore";

// Log source catalog: the sources each host's local policy lets Servomon
// list. Agents replace their system's inventory on every sync; the catalog
// only shows the inventory of a system's current enrollment. Metadata only:
// the agent never sends hidden sources, labels, commands or log samples, and
// the schema rejects any field beyond these.

export const MAX_SYNC_SOURCES = 1000;
export const MAX_SYNC_BYTES = 512 * 1024;

const DOCKER_SOURCE_ID = /^docker:[A-Za-z0-9:-]{1,128}\/[0-9a-f]{64}$/;
const PRINTABLE = /^[^\u0000-\u001f\u007f-\u009f]+$/;

const sourceSchema = z
  .object({
    id: z.string().regex(DOCKER_SOURCE_ID),
    kind: z.literal("docker"),
    name: z.string().min(1).max(128).regex(PRINTABLE),
    state: z.enum(["created", "running", "paused", "restarting", "removing", "exited", "dead", "missing", "unknown"]),
    // Host exposure. Hidden sources are never synced; later levels extend this.
    access: z.literal("list"),
  })
  .strict();

const coverageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok") }).strict(),
  z.object({ status: z.literal("unavailable"), reason: z.enum(["denied", "missing", "error"]) }).strict(),
]);

export const inventorySyncSchema = z
  .object({
    /** The host's local policy revision this inventory reflects. */
    revision: z.number().int().nonnegative(),
    coverage: z.object({ docker: coverageSchema }).strict(),
    sources: z
      .array(sourceSchema)
      .max(MAX_SYNC_SOURCES)
      .refine((sources) => new Set(sources.map((s) => s.id)).size === sources.length, "duplicate source id"),
  })
  .strict();

export type InventorySync = z.infer<typeof inventorySyncSchema>;
export type CatalogSource = InventorySync["sources"][number];
export type SourceCoverage = InventorySync["coverage"];

type StoredInventory = InventorySync & { agentId: string; system: string; syncedAt: number };

/** One system in the operator catalog; `syncedAt: null` means its agent has not synced log sources yet. */
export type CatalogSystem = {
  system: string;
  syncedAt: number | null;
  coverage: SourceCoverage | null;
  sources: CatalogSource[];
};

function storage() {
  return useStorage<StoredInventory>("logSources");
}

/** Replaces the inventory of the agent's own system. Returns the sync time, or null if the enrollment is gone. */
export async function saveInventory(agent: AgentPrincipal, inventory: InventorySync): Promise<number | null> {
  // A request authenticated just before its agent was removed must not recreate data.
  if (!(await getAgent(agent.agentId))) return null;
  const syncedAt = Date.now();
  await storage().setItem(agent.system, { ...inventory, agentId: agent.agentId, system: agent.system, syncedAt });
  return syncedAt;
}

/** Every enrolled system with its current enrollment's inventory, sorted by system name. */
export async function listCatalog(): Promise<CatalogSystem[]> {
  const agents = await listAgents();
  const systems = await Promise.all(
    agents.map(async (agent): Promise<CatalogSystem> => {
      const stored = await storage().getItem(agent.system);
      if (!stored || stored.agentId !== agent.agentId) {
        return { system: agent.system, syncedAt: null, coverage: null, sources: [] };
      }
      return {
        system: agent.system,
        syncedAt: stored.syncedAt,
        coverage: stored.coverage,
        sources: stored.sources.toSorted((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      };
    }),
  );
  return systems.sort((a, b) => a.system.localeCompare(b.system));
}

export async function deleteInventory(system: string): Promise<void> {
  if (await storage().hasItem(system)) await storage().removeItem(system);
}
