import { log } from "../../shared/lib/log.ts";
import { type CaptureSession, MAX_LEASE_MS, startLogCapture } from "./logCapture.ts";
import { reviewScope } from "./logReviewScope.ts";
import { bindDirectGrants, inventoryPayload, type Policy, readPolicy, scanAll, writeSyncState } from "./logSources.ts";
import { restrictedProfile } from "./protectedLogs.ts";

export type LogInventorySyncOptions = {
  /** e.g. `${SERVER_URL}/api/logs/sync`; separate from metric ingestion and the command socket. */
  url: string;
  /** e.g. `${SERVER_URL}/api/logs/batch`, where captured records are uploaded. */
  batchUrl: string;
  token: string;
  /** Agent install directory holding the local log policy. */
  dir: string;
  dockerSocket: string;
  /** Full sync cadence even when nothing changed locally (state changes, coverage). */
  intervalMs: number;
  /** How often to look for a new local policy revision. */
  policyCheckMs: number;
  timeoutMs: number;
};

export type LogInventorySync = { stop(): Promise<void> };

const FAILURE_REMINDER_MS = 5 * 60_000;
const FIRST_RETRY_MS = 5_000;

/**
 * Keeps the dashboard's catalog of this host's listed log sources current
 * and runs the capture sessions it returns. Syncs on start, whenever the
 * local policy revision changes (so `logs remove` reaches the server within
 * seconds) or a capture's applied state changes, and on a heartbeat for
 * container state, coverage and newly requested sessions. Never overlaps
 * requests; records the last acknowledged revision for `logs status`.
 *
 * A new local policy revision is applied to running captures before any
 * network request, so a local revocation stops reads even while offline.
 */
export function startLogInventorySync(options: LogInventorySyncOptions): LogInventorySync {
  const base = options.url.endsWith("/api/logs/sync") ? options.url.slice(0, -"/api/logs/sync".length) : "";
  const scope = options.batchUrl === `${base}/api/logs/batch` ? reviewScope(base, options.token) : null;
  const checkProtectedGrants = restrictedProfile() !== null;
  let client = Deno.createHttpClient({});
  let stopped = false;
  let timer: Parameters<typeof clearTimeout>[0];
  let running: Promise<void> | undefined;
  let lastAttemptAt = 0;
  let syncedRevision: number | null = null;
  let failures = 0;
  let lastReminderAt = 0;
  let sessions: CaptureSession[] = [];
  let appliedRevision: number | null = null;
  let reportPending = false;
  let attentionPositions = false;
  let captureDrops = false;
  const capture = startLogCapture({
    url: options.batchUrl,
    token: options.token,
    dir: options.dir,
    dockerSocket: options.dockerSocket,
    timeoutMs: options.timeoutMs,
    reviewScope: scope,
    attentionPositions: () => attentionPositions,
    captureDrops: () => captureDrops,
    onChange: () => {
      reportPending = true;
    },
  });

  function recordFailure(reason: string, fields: Record<string, unknown>): void {
    const now = Date.now();
    failures++;
    if (failures === 1 || now - lastReminderAt >= FAILURE_REMINDER_MS) {
      lastReminderAt = now;
      log.warn("log source sync failed", { reason, failures, ...fields });
    } else {
      log.debug("log source sync failed", { reason, failures, ...fields });
    }
  }

  async function sync(): Promise<void> {
    const now = Date.now();
    let policy: Policy;
    try {
      policy = await readPolicy(options.dir);
      policy = await bindDirectGrants(options.dir, policy, scope);
    } catch (error) {
      // An unreadable policy grants nothing: stop every capture.
      capture.reconcile([], { version: 1, revision: -1, sources: {} });
      if (failures && now - lastAttemptAt < Math.min(options.intervalMs, FIRST_RETRY_MS * 2 ** (failures - 1))) return;
      lastAttemptAt = now;
      recordFailure("policy", { error });
      return;
    }
    // A host-admin can revoke a protected grant without changing agent policy.
    if (policy.revision !== appliedRevision || checkProtectedGrants) {
      appliedRevision = policy.revision;
      capture.reconcile(sessions, policy);
    }
    // Failures back off from 5 s up to the heartbeat.
    if (failures && now - lastAttemptAt < Math.min(options.intervalMs, FIRST_RETRY_MS * 2 ** (failures - 1))) return;
    // A new local revision or capture state goes out at once; otherwise sync on the heartbeat.
    if (!failures && !reportPending && policy.revision === syncedRevision && now - lastAttemptAt < options.intervalMs) return;
    lastAttemptAt = now;
    reportPending = false;
    const payload = inventoryPayload(policy, await scanAll(options.dockerSocket), capture.reports(), scope);
    let response: Response;
    const sentAt = performance.now();
    try {
      response = await fetch(options.url, {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
        client,
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      client.close();
      client = Deno.createHttpClient({});
      recordFailure("network", { error });
      return;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) {
        sessions = [];
        capture.reconcile(sessions, policy, true);
      }
      recordFailure("http", { status: response.status });
      return;
    }
    const ack = await response.json() as {
      syncedAt?: unknown;
      revision?: unknown;
      sessions?: unknown;
      attentionPositions?: unknown;
      captureDrops?: unknown;
    };
    attentionPositions = ack.attentionPositions === true;
    captureDrops = ack.captureDrops === true;
    if (typeof ack.syncedAt === "number" && ack.revision === payload.revision) {
      if (captureDrops) capture.acknowledgeReports(payload.captures);
      syncedRevision = payload.revision;
      await writeSyncState(options.dir, { syncedAt: ack.syncedAt, revision: payload.revision });
    }
    // Servers without capture send no sessions: nothing to capture.
    const nowAfterSync = Date.now();
    const serverNow = typeof ack.syncedAt === "number" ? ack.syncedAt : nowAfterSync;
    // The server issued its lease after this request started. Count transit,
    // parsing and local writes against the lease rather than starting it anew.
    const localRequestStart = nowAfterSync - Math.ceil(performance.now() - sentAt);
    sessions = Array.isArray(ack.sessions)
      ? ack.sessions.filter(isSession).map((s) => {
          const rawLeaseMs = typeof s.leaseUntil === "number" ? Math.max(0, s.leaseUntil - serverNow) : MAX_LEASE_MS;
          return { ...s, leaseUntil: localRequestStart + Math.min(MAX_LEASE_MS, rawLeaseMs) };
        })
      : [];
    capture.reconcile(sessions, await readPolicy(options.dir).catch(() => ({ version: 1 as const, revision: -1, sources: {} })), true);
    if (failures) log.info("log source sync recovered", { failures });
    failures = 0;
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      running = sync()
        .catch((error) => log.warn("log source sync error", { error }))
        .finally(() => {
          running = undefined;
          schedule();
        });
    }, lastAttemptAt ? options.policyCheckMs : 0);
  }

  schedule();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
      await capture.stop();
      client.close();
    },
  };
}

function isSession(value: unknown): value is CaptureSession {
  const s = value as Partial<CaptureSession> | null;
  return typeof s?.source === "string" && typeof s.session === "string" && typeof s.grant === "string" &&
    typeof s.startedAt === "number" && (typeof s.until === "number" || s.until === null) &&
    (s.runId === undefined || typeof s.runId === "string") &&
    (s.runStartedAt === undefined || typeof s.runStartedAt === "number") &&
    (s.mode === undefined || s.mode === "debug" || s.mode === "always") &&
    (s.leaseUntil === undefined || typeof s.leaseUntil === "number");
}
