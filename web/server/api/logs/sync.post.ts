import type { AgentPrincipal } from "../../utils/auth";
import { auditLogAccess, readBoundedJson } from "../../utils/logAccess";
import { inventorySyncSchema, MAX_SYNC_BYTES, saveInventory } from "../../utils/logSources";
import { logStore } from "../../utils/logStore";

// Agent-only (middleware): an enrolled agent replaces its own system's log
// source inventory and learns which capture sessions are active for it. The
// system comes from the token, never the body, and log traffic never
// refreshes metric freshness (no touchAgent).
//
// A session whose host grant changed or disappeared in this inventory ends
// here, so re-sharing a source starts Off.
export default defineEventHandler(async (event) => {
  const agent = event.context.agent as AgentPrincipal | undefined;
  if (!agent) throw createError({ statusCode: 401, statusMessage: "Authentication required" });

  const parsed = inventorySyncSchema.safeParse(await readBoundedJson(event, MAX_SYNC_BYTES, "Inventory too large"));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid inventory" });

  await logStore.admission();
  const syncedAt = await saveInventory(agent, parsed.data);
  if (syncedAt === null) throw createError({ statusCode: 401, statusMessage: "Authentication required" });
  const { sessions, revoked, retired } = await logStore.syncSessions({
    now: syncedAt,
    enrollment: agent.enrollment,
    sources: parsed.data.sources,
    reviewDestination: parsed.data.reviewDestination,
    grants: parsed.data.sources.flatMap((s) => (s.grant ? [[s.id, s.grant] as [string, string]] : [])),
    captures: parsed.data.captures,
  });
  if (retired) throw createError({ statusCode: 401, statusMessage: "Authentication required" });
  await Promise.all(revoked.map((scope) => auditLogAccess("log-access-revoked", { ...scope, agentId: agent.agentId })));
  setHeader(event, "Cache-Control", "no-store");
  return {
    syncedAt,
    revision: parsed.data.revision,
    attentionPositions: true,
    captureDrops: true,
    sessions: sessions.map((s) => ({
      source: s.source,
      session: s.session,
      grant: s.grant,
      mode: s.mode,
      // Older agents only know startedAt; give them the replay cutoff.
      startedAt: s.readFrom ?? s.startedAt,
      ...(s.runId ? { runId: s.runId, runStartedAt: s.startedAt } : {}),
      until: s.until,
      leaseUntil: s.leaseUntil,
    })),
  };
});
