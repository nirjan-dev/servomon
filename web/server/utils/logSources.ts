import { z } from "zod";
import { canonicalLogDestination } from "../../shared/logAccess";
import { isCurrentEnrollment, listAgents, logEnrollmentOf, type AgentEnrollment } from "./agentStore";
import { boundedString } from "./apiBody";
import { type AppliedState, type CaptureMode, type CoverageGap, type LogAccessStatus, logStore, type SessionEndReason } from "./logStore";

// Log source catalog: the sources each host's local policy lets Servomon
// list. Agents replace their system's inventory on every sync; the catalog
// only shows the inventory of a system's current enrollment. Metadata only:
// the agent never sends hidden sources, labels, commands or log samples, and
// the schema rejects any field beyond these.

export const MAX_SYNC_SOURCES = 1000;
export const MAX_SYNC_BYTES = 512 * 1024;

export const DOCKER_SOURCE_ID = /^docker:[A-Za-z0-9:-]{1,128}\/[0-9a-f]{64}$/;
export const JOURNAL_SOURCE_ID = /^journal:[0-9a-f]{32}\/(?:kernel|[A-Za-z0-9_.@-]{1,128}(?<!@)\.service)$/;
export const SOURCE_ID = /^(?:docker:[A-Za-z0-9:-]{1,128}\/[0-9a-f]{64}|journal:[0-9a-f]{32}\/(?:kernel|[A-Za-z0-9_.@-]{1,128}(?<!@)\.service))$/;
const PRINTABLE = /^[^\u0000-\u001f\u007f-\u009f]+$/;
const GRANT_ID = /^[A-Za-z0-9-]{8,64}$/;
export const logDestinationSchema = z.string().max(512).refine((value) => canonicalLogDestination(value) === value);

/**
 * Host exposure: `list` publishes metadata only; `timed` permits Debug
 * sessions of at most one hour; `capture` permits Debug up to four hours and Always.
 */
export type SourceAccess = "list" | "timed" | "capture";

/** Debug durations (minutes) each host grant allows; the server rejects anything else. */
export const DEBUG_MINUTES: Record<SourceAccess, number[]> = { list: [], timed: [15, 60], capture: [15, 60, 240] };
export const ALLOW_ALWAYS: Record<SourceAccess, boolean> = { list: false, timed: false, capture: true };
const sourceSchema = z
  .object({
    id: z.string().regex(SOURCE_ID),
    kind: z.enum(["docker", "journal"]),
    name: boundedString(1, 128).regex(PRINTABLE),
    state: z.enum([
      "created", "running", "paused", "restarting", "removing", "exited", "dead",
      "active", "inactive", "failed", "activating", "deactivating", "reloading",
      "missing", "unknown",
    ]),
    // Hidden sources are never synced.
    access: z.enum(["list", "timed", "capture"]),
    // Identifies one host grant: sharing again creates a new grant, which starts Off.
    grant: z.string().regex(GRANT_ID).optional(),
    approval: z.guid().optional(),
    replacedBy: z.string().regex(DOCKER_SOURCE_ID).optional(),
  })
  .strict()
  .refine((source) => (source.kind === "docker" ? DOCKER_SOURCE_ID.test(source.id) : JOURNAL_SOURCE_ID.test(source.id)), "source kind matches ID")
  .refine((source) => source.kind === "docker" || source.replacedBy === undefined, "only Docker sources report replacements")
  .refine((source) => (source.access === "list") === (source.grant === undefined), "capture grants carry a grant ID")
  .refine((source) => !source.approval || source.access === "list", "review grants originate from list-only sources");

const coverageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok") }).strict(),
  z.object({ status: z.literal("unavailable"), reason: z.enum(["denied", "missing", "error"]) }).strict(),
]);

/** What the agent is doing for each capture session it knows; agents without capture omit it. */
const captureSchema = z
  .object({
    session: z.guid(),
    state: z.enum(["reading", "waiting", "failed", "stopped"]),
    reason: z.enum(["unsupported", "missing", "denied", "error"]).optional(),
    drops: z.object({ epoch: z.guid(), count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict().optional(),
  })
  .strict()
  .refine((capture) => capture.state !== "stopped" || (capture.drops !== undefined && capture.reason === undefined),
    "stopped reports carry only drop counts");

export const inventorySyncSchema = z
  .object({
    /** The host's local policy revision this inventory reflects. */
    revision: z.number().int().nonnegative(),
    reviewDestination: logDestinationSchema.optional(),
    coverage: z.object({ docker: coverageSchema, journal: coverageSchema.optional() }).strict(),
    sources: z
      .array(sourceSchema)
      .max(MAX_SYNC_SOURCES)
      .refine((sources) => new Set(sources.map((s) => s.id)).size === sources.length, "duplicate source id"),
    captures: z.array(captureSchema).max(MAX_SYNC_SOURCES).optional(),
  })
  .strict()
  .refine((inventory) => inventory.reviewDestination || !inventory.sources.some((s) => s.approval), "review grants carry a destination");

export type InventorySync = z.infer<typeof inventorySyncSchema>;
type SyncedSource = InventorySync["sources"][number];
export type SourceCoverage = InventorySync["coverage"];

type StoredInventory = Omit<InventorySync, "captures"> & {
  agentId: string;
  enrollment?: string;
  system: string;
  syncedAt: number;
};

/** The capture currently requested for a source; `applied` is what its agent last reported. */
export type SourceCapture = {
  session: string;
  mode: CaptureMode;
  startedAt: number;
  until: number | null;
  applied: AppliedState;
  reason: string | null;
};

export type LastCaptureSummary = {
  session: string;
  mode: CaptureMode;
  startedAt: number;
  until: number | null;
  endedAt: number | null;
  endReason: SessionEndReason | null;
  replacedBy: string | null;
};

export type CatalogSource = Omit<SyncedSource, "grant" | "approval"> & {
  requestDestination: string | null;
  requestEnrollment: string | null;
  accessRequest: LogAccessStatus | null;
  debugMinutes: number[];
  allowAlways: boolean;
  capture: SourceCapture | null;
  stopPending: boolean;
  lastCapture: LastCaptureSummary | null;
  replacedBy: string | null;
  replaces: string | null;
  dropped: number;
  lastBatchAt: number | null;
  retainedEntries: number;
  oldestRetainedAt: number | null;
  newestRetainedAt: number | null;
  gaps: CoverageGap[];
};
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

// Serialize inventory replacement with deletion so a file write already in
// flight cannot recreate an inventory after system erasure.
const inventoryWrites = new Map<string, Promise<unknown>>();
async function writeInventory<T>(system: string, write: () => Promise<T>): Promise<T> {
  const next = Promise.resolve(inventoryWrites.get(system)).catch(() => {}).then(write);
  inventoryWrites.set(system, next);
  try {
    return await next;
  } finally {
    if (inventoryWrites.get(system) === next) inventoryWrites.delete(system);
  }
}

/** Replaces the inventory of the agent's own system. Returns the sync time, or null if the enrollment is gone. */
export async function saveInventory(agent: AgentEnrollment, inventory: InventorySync): Promise<number | null> {
  return writeInventory(agent.system, async () => {
    if (!(await isCurrentEnrollment(agent))) return null;
    const syncedAt = Date.now();
    const { captures: _captures, ...stored } = inventory;
    await storage().setItem(agent.system, {
      ...stored, agentId: agent.agentId, enrollment: agent.enrollment, system: agent.system, syncedAt,
    });
    return syncedAt;
  });
}

type CurrentSource = SyncedSource & { agentId: string; enrollment: string; reviewDestination?: string };

/** The current enrollment's synced source, or null when the system or source is not listed. */
export async function currentSource(system: string, id: string): Promise<CurrentSource | null> {
  const stored = await storage().getItem(system);
  if (!stored) return null;
  const { agentId } = stored;
  const enrollment = stored.enrollment ?? agentId;
  if (!(await isCurrentEnrollment({ agentId, system, enrollment }))) return null;
  const source = stored.sources.find((s) => s.id === id);
  return source ? { ...source, agentId, enrollment, reviewDestination: stored.reviewDestination } : null;
}

export function reviewedCaptureGrant(source: CurrentSource): Promise<string | null> {
  return source.approval && source.reviewDestination
    ? logStore.reusableAccess({
        enrollment: source.enrollment, source: source.id, destination: source.reviewDestination, approval: source.approval,
      })
    : Promise.resolve(null);
}

/** Every enrolled system with its current enrollment's inventory and captures, sorted by system name. */
export async function listCatalog(): Promise<CatalogSystem[]> {
  const agents = (await listAgents()).map((agent) => ({ system: agent.system, enrollment: logEnrollmentOf(agent) }));
  const [overlay, requests] = await Promise.all([
    logStore.catalogOverlay(agents),
    logStore.listAccess(agents.map((a) => a.enrollment)),
  ]);
  const accessOf = new Map(requests.map(({ enrollment, ...request }) => [`${enrollment} ${request.source}`, request]));
  const captureOf = new Map(overlay.active.map((s) => [`${s.enrollment} ${s.source}`, s]));
  const latestOf = new Map(overlay.latest.map((s) => [`${s.enrollment} ${s.source}`, s]));
  const replacesOf = new Map<string, string>();
  for (const s of overlay.latest) {
    if (s.replacedBy) replacesOf.set(`${s.enrollment} ${s.replacedBy}`, s.source);
  }
  const gapsOf = new Map<string, CoverageGap[]>();
  for (const gap of overlay.gaps) {
    const key = `${gap.system} ${gap.source}`;
    const list = gapsOf.get(key) ?? [];
    list.push({ session: gap.session, from: gap.from, to: gap.to, reason: gap.reason });
    gapsOf.set(key, list);
  }
  const statsOf = new Map(overlay.stats.map((s) => [`${s.system} ${s.source}`, s]));
  const retainedOf = new Map(overlay.retained.map((r) => [`${r.system} ${r.source}`, r]));

  const systems = await Promise.all(
    agents.map(async (agent): Promise<CatalogSystem> => {
      const stored = await storage().getItem(agent.system);
      if (!stored || (stored.enrollment ?? stored.agentId) !== agent.enrollment) {
        return { system: agent.system, syncedAt: null, coverage: null, sources: [] };
      }
      for (const s of stored.sources) {
        if (s.replacedBy) replacesOf.set(`${agent.enrollment} ${s.replacedBy}`, s.id);
      }
      return {
        system: agent.system,
        syncedAt: stored.syncedAt,
        coverage: stored.coverage,
        sources: stored.sources
          .toSorted((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
          .map(({ grant: _grant, approval, replacedBy: syncedReplacedBy, ...source }) => {
            const key = `${agent.enrollment} ${source.id}`;
            const request = accessOf.get(key) ?? null;
            const canReuse = Boolean(approval && request?.status === "approved-reusable" && request.active &&
              request.destination === stored.reviewDestination);
            const access = canReuse ? "capture" : source.access;
            const session = captureOf.get(key);
            const latest = latestOf.get(key);
            const stats = statsOf.get(`${agent.system} ${source.id}`);
            const retained = retainedOf.get(`${agent.system} ${source.id}`);
            const stopPending = !session && Boolean(latest && latest.endedAt !== null && !latest.stopConfirmed);
            const lastCapture: LastCaptureSummary | null = !session && latest && latest.endedAt !== null
              ? {
                  session: latest.session,
                  mode: latest.mode,
                  startedAt: latest.startedAt,
                  until: latest.until,
                  endedAt: latest.endedAt,
                  endReason: latest.endReason,
                  replacedBy: latest.replacedBy ?? syncedReplacedBy ?? null,
                }
              : null;
            const replacedBy = (lastCapture?.endReason === "replaced" ? lastCapture.replacedBy : null) ?? syncedReplacedBy ?? null;
            const replaces = replacesOf.get(key) ?? null;
            return {
              ...source,
              access,
              requestDestination: source.access === "list" ? stored.reviewDestination ?? null : null,
              requestEnrollment: source.access === "list" && stored.reviewDestination ? agent.enrollment : null,
              accessRequest: request,
              debugMinutes: DEBUG_MINUTES[access],
              allowAlways: ALLOW_ALWAYS[access],
              capture: session
                ? {
                    session: session.session,
                    mode: session.mode,
                    startedAt: session.startedAt,
                    until: session.until,
                    applied: session.applied,
                    reason: session.reason,
                  }
                : null,
              stopPending,
              lastCapture,
              replacedBy,
              replaces,
              dropped: stats?.dropped ?? 0,
              lastBatchAt: stats?.lastBatchAt ?? retained?.newest ?? null,
              retainedEntries: retained?.entries ?? 0,
              oldestRetainedAt: retained?.oldest ?? null,
              newestRetainedAt: retained?.newest ?? null,
              gaps: gapsOf.get(`${agent.system} ${source.id}`) ?? [],
            };
          }),
      };
    }),
  );
  return systems.sort((a, b) => a.system.localeCompare(b.system));
}

export async function deleteInventory(system: string): Promise<void> {
  await writeInventory(system, () => storage().removeItem(system));
}
