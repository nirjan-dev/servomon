import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import type { AttentionFormat, AttentionPage, AttentionRule, AttentionSummary } from "../../shared/logAttention";

// Separate SQLite log store (node:sqlite) under the persistent data root.
// All database work runs on one worker thread; this module is the bounded
// request queue in front of it. Every request carries the server's clock.

export const LOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING = 256;

export type CaptureMode = "debug" | "always";
/** What the agent last reported for a session; `pending` until it reports. */
export type AppliedState = "pending" | "reading" | "waiting" | "failed";
export type SessionEndReason = "stopped" | "expired" | "revoked" | "replaced" | "missing";

export type LogAccessStatus = {
  status: "pending" | "approved-session" | "approved-reusable" | "denied" | "expired" | "revoked";
  destination: string;
  source: string;
  expiresAt: number;
  until: number | null;
  active: boolean;
};
type AccessScope = { system: string; source: string; destination: string; request: string };
export type LogAccessDecision = "session" | "reusable" | "deny";

export type CaptureSession = {
  session: string;
  enrollment: string;
  system: string;
  source: string;
  name: string;
  grant: string;
  mode: CaptureMode;
  startedAt: number;
  /** Purge transport generations retain the logical run identity and start. */
  runId: string | null;
  readFrom: number | null;
  until: number | null;
  leaseUntil: number;
  endedAt: number | null;
  endReason: SessionEndReason | null;
  stopConfirmed: boolean;
  replacedBy: string | null;
  applied: AppliedState;
  reason: string | null;
};

export type CoverageGap = {
  session: string;
  from: number;
  to: number;
  reason: "lease" | "cursor" | "reset" | string;
};

export type LogStream = "stdout" | "stderr" | "tty" | "journal" | "kernel";
export type LogSeverity = "emergency" | "alert" | "critical" | "error" | "warning" | "notice" | "info" | "debug" | "unknown";

export type LogRecordMeta = {
  unit: string | null;
  boot: string | null;
  priority: number | null;
  messageId?: string | null;
};

export type IngestRecord = {
  time: number | null;
  stream: LogStream;
  severity: LogSeverity;
  message: string;
  truncated: boolean;
  bytes: number;
  meta?: LogRecordMeta | null;
  position?: string;
  historical?: boolean;
};

export type LogEntry = {
  seq: number;
  receivedAt: number;
  time: number | null;
  source: string;
  stream: LogStream;
  severity: LogSeverity;
  message: string;
  truncated: boolean;
  meta?: LogRecordMeta | null;
};

export type QueryArgs = {
  cursorGeneration?: number;
  system: string;
  source?: string;
  from?: number;
  to?: number;
  severities?: LogSeverity[];
  streams?: LogStream[];
  text?: string;
  before?: number;
  after?: number;
  limit: number;
};

export type QueryPage = { entries: LogEntry[]; older: number | null; newer: number | null; partial: boolean; newest: number; cursorGeneration: number };

export type RetainedSource = {
  source: string;
  name: string | null;
  entries: number;
  bytes: number;
  oldest: number | null;
  newest: number | null;
  dropped: number;
  storageDropped: number;
  pressureDropped: number;
  lastBatchAt: number | null;
  gaps: CoverageGap[];
};

export type StoragePressure = "free-space" | "physical-budget" | "database-budget";
type RetainedReport = {
  sources: RetainedSource[];
  erasures: { source: string; cursor: number }[];
  storage: {
    mainBytes: number;
    physicalBytes: number;
    freeBytes: number;
    reserveBytes: number;
    limitBytes: number;
    pressure: StoragePressure | null;
  };
};

/** The log store is overloaded; callers answer 503 rather than queue without bound. */
export class LogStoreBusy extends Error {}

export class LogStoragePressure extends Error {
  readonly statusCode = 507;
  readonly statusMessage = "Log storage under pressure";
  readonly data: { pressure: StoragePressure };

  constructor(pressure: StoragePressure) {
    super("Log storage under pressure");
    this.data = { pressure };
  }
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

let worker: Worker | undefined;
const pending = new Map<number, Pending>();
let nextId = 0;

function failAll(error: Error) {
  for (const { reject } of pending.values()) reject(error);
  pending.clear();
}

async function ensureWorker(): Promise<Worker> {
  // Imported lazily: Nitro keeps `raw:` modules out of its import.meta
  // rewriting, so the source must sit in its own chunk, not the server's.
  const source = (await import("raw:../workers/logStore.worker.js")).default;
  if (worker) return worker;
  const path = resolve(process.env.SERVOMON_DATA_DIR ?? "./data", "logs", "logs.db");
  const started = new Worker(source, { eval: true, workerData: { path } });
  started.on("message", ({ id, result, error, pressure }: { id: number; result?: unknown; error?: string; pressure?: StoragePressure }) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (pressure) request.reject(new LogStoragePressure(pressure));
    else if (error !== undefined) request.reject(new Error(`log store: ${error}`));
    else request.resolve(result);
  });
  started.on("error", (error) => {
    console.error("[logs] log store worker failed", error.message);
    if (worker === started) worker = undefined;
    failAll(new Error("log store unavailable"));
  });
  started.on("exit", () => {
    if (worker === started) worker = undefined;
    failAll(new Error("log store unavailable"));
  });
  worker = started;
  return started;
}

async function request<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
  if (pending.size >= MAX_PENDING) throw new LogStoreBusy("log store is busy");
  const id = ++nextId;
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
  const target = await ensureWorker();
  target.postMessage({ id, op, args: { now: Date.now(), ...args } });
  return promise;
}

export const logStore = {
  admission: () => request<null>("admission", { maxAgeMs: LOG_MAX_AGE_MS }),
  createAccess: (args: AccessScope & { enrollment: string; codeHash: string }) =>
    request<{ status: "created"; expiresAt: number } | { status: "conflict" | "limit" | "retired" }>("createAccess", args),
  readAccess: (args: { enrollment: string; codeHash: string }) =>
    request<(LogAccessStatus & AccessScope) | null>("readAccess", args),
  decideAccess: (args: { enrollment: string; codeHash: string; request: string; decision: LogAccessDecision; durationMs: number }) =>
    request<{ now: number; until: number | null } | null>("decideAccess", args),
  listAccess: (enrollments: string[]) => request<(LogAccessStatus & { enrollment: string })[]>("listAccess", { enrollments }),
  reusableAccess: (args: { enrollment: string; source: string; destination: string; approval: string }) =>
    request<string | null>("reusableAccess", args),
  startSession: (
    args: Pick<CaptureSession, "enrollment" | "system" | "source" | "name" | "grant" | "mode"> & {
      id: string; durationMs: number | null; reviewed?: true; destination?: string;
    },
  ) => request<{ conflict: boolean; session: CaptureSession | null; retired?: never } | { retired: true }>("startSession", { ...args, maxAgeMs: LOG_MAX_AGE_MS }),
  endSession: (args: { enrollment: string; source: string; reason: SessionEndReason }) => request<{ ended: boolean }>("endSession", args),
  syncSessions: (args: {
    enrollment: string;
    sources?: { id: string; name: string; state: string; access?: string; approval?: string; replacedBy?: string }[];
    reviewDestination?: string;
    now?: number;
    grants: [source: string, grant: string][];
    captures?: {
      session: string;
      state: Exclude<AppliedState, "pending"> | "stopped";
      reason?: string;
      drops?: { epoch: string; count: number };
    }[];
  }) => request<{ sessions: CaptureSession[]; revoked: AccessScope[]; retired?: true }>("syncSessions", { ...args, maxAgeMs: LOG_MAX_AGE_MS }),
  catalogOverlay: (agents: { enrollment: string; system: string }[]) =>
    request<{
      active: CaptureSession[];
      latest: CaptureSession[];
      gaps: (CoverageGap & { system: string; source: string })[];
      stats: { system: string; source: string; dropped: number; lastBatchAt: number | null }[];
      retained: { system: string; source: string; name: string | null; entries: number; oldest: number; newest: number }[];
    }>("catalogOverlay", { agents, maxAgeMs: LOG_MAX_AGE_MS }),
  ingest: (args: {
    enrollment: string;
    batch: string;
    session: string;
    source: string;
    dropped: number;
    gap?: string | null;
    allowSystemAlerts: boolean;
    records: IngestRecord[];
  }) => request<
    | { status: "accepted"; accepted: number; storageDropped: number; notification?: { system: string; count: number; rule: AttentionRule } }
    | { status: "duplicate" | "inactive"; accepted: 0 }
    | { status: "pressure"; accepted: 0; pressure: StoragePressure }
  >("ingest", { ...args, maxAgeMs: LOG_MAX_AGE_MS }),
  attentionSummary: () => request<AttentionSummary>("attentionSummary", { maxAgeMs: LOG_MAX_AGE_MS }),
  attentionList: (args: { acknowledged: boolean; before?: number; limit: number }) =>
    request<AttentionPage>("attentionList", { ...args, maxAgeMs: LOG_MAX_AGE_MS }),
  acknowledgeAttention: (id: number) => request<boolean>("acknowledgeAttention", { id, maxAgeMs: LOG_MAX_AGE_MS }),
  attentionSettings: (system: string, enrollment: string) =>
    request<{ notifications: boolean; formats: { source: string; format: Exclude<AttentionFormat, "off"> }[] }>(
      "attentionSettings", { system, enrollment },
    ),
  setAttentionNotifications: (system: string, enrollment: string, enabled: boolean) =>
    request<boolean>("setAttentionNotifications", { system, enrollment, enabled }),
  setAttentionFormat: (args: { enrollment: string; system: string; source: string; grant: string; format: AttentionFormat }) =>
    request<boolean>("setAttentionFormat", args),
  query: (args: QueryArgs & { scanLimit: number; maxBytes: number }) =>
    request<QueryPage | null>("query", { ...args, maxAgeMs: LOG_MAX_AGE_MS }),
  context: (args: { system: string; around: number; count: number }) =>
    request<{ entries: LogEntry[]; focus: number | null }>("context", { ...args, maxAgeMs: LOG_MAX_AGE_MS }),
  retained: (system: string) => request<RetainedReport>("retained", { system, maxAgeMs: LOG_MAX_AGE_MS }),
  cleanup: (limit: number) => request<{ records: number; more: boolean }>("cleanup", { limit, maxAgeMs: LOG_MAX_AGE_MS }),
  purgeSource: (system: string, source: string) => request<{ records: number; continuing: boolean }>("purgeSource", { system, source }),
  retireEnrollment: (enrollment: string) => request<null>("retireEnrollment", { enrollment }),
  deleteSystem: (system: string) => request<{ records: number }>("deleteSystem", { system }),
  async close(): Promise<void> {
    if (!worker) return;
    const closing = worker;
    await request("close").catch(() => {});
    await closing.terminate();
  },
};

/** Trims expired and over-budget rows in bounded transactions. */
export async function expireLogs(limit = 128, rounds = 20): Promise<number> {
  let removed = 0;
  for (let round = 0; round < rounds; round++) {
    const result = await logStore.cleanup(limit);
    removed += result.records;
    if (!result.more) break;
  }
  return removed;
}
