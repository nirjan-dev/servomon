import { log } from "../../shared/lib/log.ts";
import { inventoryPayload, type Policy, readPolicy, scanDocker, writeSyncState } from "./logSources.ts";

export type LogInventorySyncOptions = {
  /** e.g. `${SERVER_URL}/api/logs/sync`; separate from metric ingestion and the command socket. */
  url: string;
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
 * Keeps the dashboard's catalog of this host's listed log sources current.
 * Syncs on start, whenever the local policy revision changes (so `logs
 * remove` reaches the server within seconds) and on a slower heartbeat for
 * container state and coverage. Never overlaps requests; records the last
 * acknowledged revision for `logs status`.
 */
export function startLogInventorySync(options: LogInventorySyncOptions): LogInventorySync {
  let client = Deno.createHttpClient({});
  let stopped = false;
  let timer: Parameters<typeof clearTimeout>[0];
  let running: Promise<void> | undefined;
  let lastAttemptAt = 0;
  let syncedRevision: number | null = null;
  let failures = 0;
  let lastReminderAt = 0;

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
    // Failures back off from 5 s up to the heartbeat, including an unreadable policy file.
    if (failures && now - lastAttemptAt < Math.min(options.intervalMs, FIRST_RETRY_MS * 2 ** (failures - 1))) return;
    let policy: Policy;
    try {
      policy = await readPolicy(options.dir);
    } catch (error) {
      lastAttemptAt = now;
      recordFailure("policy", { error });
      return;
    }
    // A new local revision goes out at once; otherwise sync on the heartbeat.
    if (!failures && policy.revision === syncedRevision && now - lastAttemptAt < options.intervalMs) return;
    lastAttemptAt = now;
    const payload = inventoryPayload(policy, await scanDocker(options.dockerSocket));
    let response: Response;
    try {
      response = await fetch(options.url, {
        method: "POST",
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
      recordFailure("http", { status: response.status });
      return;
    }
    const ack = await response.json() as { syncedAt?: unknown; revision?: unknown };
    if (typeof ack.syncedAt === "number" && ack.revision === payload.revision) {
      syncedRevision = payload.revision;
      await writeSyncState(options.dir, { syncedAt: ack.syncedAt, revision: payload.revision });
    }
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
      client.close();
    },
  };
}
