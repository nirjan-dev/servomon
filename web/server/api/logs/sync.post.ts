import type { AgentPrincipal } from "../../utils/auth";
import { inventorySyncSchema, MAX_SYNC_BYTES, saveInventory } from "../../utils/logSources";

// Agent-only (middleware): an enrolled agent replaces its own system's log
// source inventory. The system comes from the token, never the body, and log
// traffic never refreshes metric freshness (no touchAgent).
export default defineEventHandler(async (event) => {
  const agent = event.context.agent as AgentPrincipal | undefined;
  if (!agent) throw createError({ statusCode: 401, statusMessage: "Authentication required" });

  const declared = Number(getHeader(event, "content-length") ?? 0);
  if (declared > MAX_SYNC_BYTES) throw createError({ statusCode: 413, statusMessage: "Inventory too large" });
  const raw = (await readRawBody(event, "utf8")) ?? "";
  if (Buffer.byteLength(raw) > MAX_SYNC_BYTES) throw createError({ statusCode: 413, statusMessage: "Inventory too large" });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw createError({ statusCode: 400, statusMessage: "Invalid inventory" });
  }
  const parsed = inventorySyncSchema.safeParse(body);
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid inventory" });

  const syncedAt = await saveInventory(agent, parsed.data);
  if (syncedAt === null) throw createError({ statusCode: 401, statusMessage: "Authentication required" });
  setHeader(event, "Cache-Control", "no-store");
  return { syncedAt, revision: parsed.data.revision };
});
