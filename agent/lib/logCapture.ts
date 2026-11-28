// Capture: reads the containers the dashboard asked to debug, within the
// local host grant, and uploads their output to the server in bounded,
// idempotent batches.
//
// A session runs only while all of these hold: the server lists it on sync,
// the local policy still grants capture with the same grant ID, and its
// deadline has not passed (capped locally at the grant's maximum length).
// The agent enforces the deadline itself, so a session ends on time even if
// the server is unreachable. The server rejecting a batch (stopped, expired,
// revoked) stops the reader at once and discards that session's unsent
// records. Collection starts at the session start, never earlier.
//
// Delivery: one memory queue (no disk spool) bounded by bytes; when full,
// new records are dropped and counted. Batches go out one at a time, at most
// once a second per session or when full; a retry resends the same batch ID
// so the server never stores it twice. After an acknowledgement the
// session's last delivered timestamp is checkpointed, so a restarted agent
// resumes there instead of uploading the session again (Docker timestamps
// make this best effort: lines sharing the checkpoint's exact timestamp are
// skipped).

import { log } from "../../shared/lib/log.ts";
import { type DockerLogLine, followDockerLogs, LogStreamError, type LogStreamName } from "./dockerLogs.ts";
import { type CaptureReport, MAX_SESSION_MS, type Policy } from "./logSources.ts";

/** A capture session as the server lists it on sync. */
export type CaptureSession = {
  source: string;
  session: string;
  grant: string;
  mode?: "debug" | "always";
  startedAt: number;
  until: number | null;
  leaseUntil?: number;
};
export const MAX_LEASE_MS = 60_000;

export type Severity = "emergency" | "alert" | "critical" | "error" | "warning" | "notice" | "info" | "debug" | "unknown";

/** One record as uploaded in `POST /api/logs/batch`. */
export type UploadRecord = {
  /** Source time in milliseconds, when the engine reported one. */
  time: number | null;
  stream: LogStreamName;
  severity: Severity;
  message: string;
  truncated: boolean;
};

export const MAX_MESSAGE_BYTES = 8 * 1024;
export const MAX_BATCH_BYTES = 64 * 1024;
const MAX_QUEUE_BYTES = 1024 * 1024;
const BATCH_DELAY_MS = 1_000;
const REOPEN_MS = 5_000;
const FAILED_RETRY_MS = 30_000;
const UPLOAD_RETRY_MAX_MS = 30_000;
const CHECKPOINT_FILE = "log-checkpoints.json";

export type LogCaptureOptions = {
  /** `${SERVER_URL}/api/logs/batch` */
  url: string;
  token: string;
  dir: string;
  dockerSocket: string;
  timeoutMs: number;
  /** Called when a session's applied state changes, so the next sync reports it promptly. */
  onChange: () => void;
};

export type LogCapture = {
  /** Applies the server's sessions under the current local policy; starts and stops readers. */
  reconcile(sessions: CaptureSession[], policy: Policy): void;
  /** Applied state of every session being captured, for the sync body. */
  reports(): CaptureReport[];
  stop(): Promise<void>;
};

const SEVERITY_WORDS: Record<string, Severity> = {
  emerg: "emergency", emergency: "emergency", panic: "emergency",
  alert: "alert",
  crit: "critical", critical: "critical", fatal: "critical",
  err: "error", error: "error",
  warn: "warning", warning: "warning",
  notice: "notice",
  info: "info", information: "info",
  debug: "debug", trace: "debug",
};

/**
 * Severity from an explicit structured level only: a JSON object's
 * `level`/`severity` field or a logfmt `level=`. Anything else, including
 * stderr output, is `unknown`.
 */
export function severityOf(message: string): Severity {
  const json = /^\s*\{.*"(?:level|severity|lvl)"\s*:\s*"([A-Za-z]{3,11})"/.exec(message);
  const logfmt = json ? null : /(?:^|\s)(?:level|lvl)=["']?([A-Za-z]{3,11})\b/.exec(message);
  const word = (json ?? logfmt)?.[1]?.toLowerCase();
  return (word && SEVERITY_WORDS[word]) || "unknown";
}

const REDACTED = "[REDACTED]";

/** Redacts well-known credential fields and headers before upload. Arbitrary text can still hold secrets. */
export function redact(message: string): string {
  return message
    .replace(/\b(authorization|proxy-authorization)(["']?\s*[:=]\s*["']?)(?:(bearer|basic|token)\s+)?[^\s"',;]+/gi, (_m, key, sep, scheme) =>
      `${key}${sep}${scheme ? `${scheme} ` : ""}${REDACTED}`)
    .replace(
      /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret)(["']?\s*[:=]\s*["']?)[^\s"'&,;]+/gi,
      `$1$2${REDACTED}`,
    )
    .replace(/(\/\/[^\s/:@]+):[^\s/@]+@/g, `$1:${REDACTED}@`);
}

type Queued = { record: UploadRecord; timeNs: bigint | null; bytes: number };

type Reader = {
  session: CaptureSession;
  containerId: string;
  /** Session start or lease-recovery time (no backfill before this). */
  startAtMs: number;
  deadline: number;
  leaseUntil: number;
  leaseTimer?: Parameters<typeof clearTimeout>[0];
  deadlineTimer?: Parameters<typeof clearTimeout>[0];
  abort: AbortController;
  report: CaptureReport;
  queue: Queued[];
  queuedBytes: number;
  dropped: number;
  gap: "lease" | "cursor" | null;
  /**
   * Newest engine timestamp read (queued or delivered). A reopened stream
   * starts there and skips lines up to it, which the engine replays; lines
   * sharing that exact timestamp are lost (best effort).
   */
  lastNs: bigint | null;
  firstQueuedAt: number;
  done: Promise<void>;
};

type Batch = { id: string; reader: Reader; count: number; body: string; lastNs: bigint | null; dropped: number; gap: "lease" | "cursor" | null };

export function startLogCapture(options: LogCaptureOptions): LogCapture {
  const readers = new Map<string, Reader>();
  /** Sessions that ended here (deadline, rejection): never reopened, even if a stale sync still lists them. */
  const finished = new Set<string>();
  /** Sessions whose 60 s lease lapsed while disconnected; if renewed later, start from renewal time (never backfill). */
  const leaseExpired = new Set<string>();
  let client = Deno.createHttpClient({});
  let stopped = false;
  let inflight: Batch | null = null;
  let uploadTimer: Parameters<typeof clearTimeout>[0];
  let uploading: Promise<void> | undefined;
  let retryMs = 0;
  let checkpoints = readCheckpoints(options.dir);

  function setReport(reader: Reader, report: CaptureReport): void {
    if (reader.report.state === report.state && reader.report.reason === report.reason) return;
    reader.report = report;
    options.onChange();
  }

  function totalQueued(): number {
    let total = 0;
    for (const reader of readers.values()) total += reader.queuedBytes;
    return total;
  }

  function enqueue(reader: Reader, line: DockerLogLine, replayedThrough: bigint | null): void {
    if (reader.abort.signal.aborted) return;
    if (line.timeNs !== null && replayedThrough !== null && line.timeNs <= replayedThrough) return;
    if (line.timeNs !== null && (reader.lastNs === null || line.timeNs > reader.lastNs)) reader.lastNs = line.timeNs;
    const redacted = redact(line.message);
    const message = truncateUtf8(redacted, MAX_MESSAGE_BYTES);
    const record: UploadRecord = {
      time: line.timeNs === null ? null : Number(line.timeNs / 1_000_000n),
      stream: line.stream,
      severity: severityOf(message),
      message,
      truncated: line.truncated || message !== redacted,
    };
    const bytes = new TextEncoder().encode(JSON.stringify(record)).length + 1;
    if (totalQueued() + bytes > MAX_QUEUE_BYTES) {
      reader.dropped++;
      return;
    }
    if (!reader.queue.length) reader.firstQueuedAt = Date.now();
    reader.queue.push({ record, timeNs: line.timeNs, bytes });
    reader.queuedBytes += bytes;
    scheduleUpload(reader.queuedBytes >= MAX_BATCH_BYTES ? 0 : BATCH_DELAY_MS);
  }

  async function run(reader: Reader): Promise<void> {
    const { signal } = reader.abort;
    while (!signal.aborted) {
      const replayedThrough = reader.lastNs;
      const sinceNs = replayedThrough ?? BigInt(reader.startAtMs) * 1_000_000n;
      let wait = REOPEN_MS;
      try {
        await followDockerLogs({
          socket: options.dockerSocket,
          containerId: reader.containerId,
          sinceNs,
          maxLineBytes: MAX_MESSAGE_BYTES,
          signal,
          onLine: (line) => enqueue(reader, line, replayedThrough),
          onOpen: () => setReport(reader, { session: reader.session.session, state: "reading" }),
        });
        // The engine ended the stream: the container stopped. Reopen until the session ends.
        if (!signal.aborted) setReport(reader, { session: reader.session.session, state: "waiting" });
      } catch (error) {
        const reason = error instanceof LogStreamError ? error.reason : "error";
        setReport(reader, { session: reader.session.session, state: "failed", reason });
        log.warn("log capture cannot read container", { source: reader.session.source, reason });
        wait = FAILED_RETRY_MS;
      }
      await sleep(wait, signal);
    }
  }

  function scheduleLease(reader: Reader, leaseUntil: number): void {
    reader.leaseUntil = leaseUntil;
    clearTimeout(reader.leaseTimer);
    reader.leaseTimer = setTimeout(() => endLease(reader), Math.max(0, leaseUntil - Date.now()));
  }

  function start(session: CaptureSession, containerId: string, deadline: number, leaseUntil: number): void {
    const abort = new AbortController();
    const afterExpiredLease = leaseExpired.delete(session.session);
    const saved = afterExpiredLease ? undefined : checkpoints[session.session];
    const checkpointLeaseExpired = saved !== undefined && saved.leaseUntil < Date.now();
    const checkpoint = !saved || checkpointLeaseExpired ? undefined : saved.ns;
    const resumedAfterGap = afterExpiredLease || checkpointLeaseExpired;
    const startAtMs = resumedAfterGap ? Date.now() : session.startedAt;
    const reader: Reader = {
      session,
      containerId,
      startAtMs,
      deadline,
      leaseUntil,
      abort,
      report: { session: session.session, state: "waiting" },
      queue: [],
      queuedBytes: 0,
      dropped: 0,
      gap: resumedAfterGap ? "lease" : null,
      lastNs: checkpoint ? BigInt(checkpoint) : null,
      firstQueuedAt: 0,
      done: Promise.resolve(),
    };
    readers.set(session.session, reader);
    if (Number.isFinite(deadline)) {
      reader.deadlineTimer = setTimeout(() => end(reader, "deadline"), Math.max(0, deadline - Date.now()));
    }
    scheduleLease(reader, leaseUntil);
    abort.signal.addEventListener("abort", () => {
      clearTimeout(reader.deadlineTimer);
      clearTimeout(reader.leaseTimer);
    }, { once: true });
    reader.done = run(reader).catch((error) => log.warn("log capture reader error", { error }));
    log.info("log capture started", {
      source: session.source,
      session: session.session,
      until: Number.isFinite(deadline) ? new Date(deadline).toISOString() : "always",
    });
    options.onChange();
  }

  /** Stops a reader whose 60 s lease expired without renewal; allows resumption from reconnect time if renewed later. */
  function endLease(reader: Reader): void {
    if (readers.get(reader.session.session) !== reader) return;
    readers.delete(reader.session.session);
    leaseExpired.add(reader.session.session);
    delete checkpoints[reader.session.session];
    saveCheckpoints();
    reader.abort.abort();
    reader.queue = [];
    reader.queuedBytes = 0;
    if (inflight?.reader === reader) inflight = null;
    log.info("log capture paused: lease expired", { source: reader.session.source, session: reader.session.session });
    options.onChange();
  }

  /** Stops a reader and discards everything it has not delivered. */
  function end(reader: Reader, why: string): void {
    if (readers.get(reader.session.session) !== reader) return;
    readers.delete(reader.session.session);
    finished.add(reader.session.session);
    delete checkpoints[reader.session.session];
    saveCheckpoints();
    reader.abort.abort();
    reader.queue = [];
    reader.queuedBytes = 0;
    if (inflight?.reader === reader) inflight = null;
    log.info("log capture stopped", { source: reader.session.source, session: reader.session.session, reason: why });
    options.onChange();
  }

  function nextBatch(force: boolean): Batch | null {
    // Oldest pending session first, so one busy container cannot starve the rest.
    const ready = [...readers.values()]
      .filter((r) => r.queue.length && (force || r.queuedBytes >= MAX_BATCH_BYTES || Date.now() - r.firstQueuedAt >= BATCH_DELAY_MS))
      .sort((a, b) => a.firstQueuedAt - b.firstQueuedAt)[0];
    if (!ready) return null;
    const envelope = {
      batch: crypto.randomUUID(),
      session: ready.session.session,
      source: ready.session.source,
      dropped: ready.dropped,
      ...(ready.gap ? { gap: ready.gap } : {}),
    };
    let size = new TextEncoder().encode(JSON.stringify({ ...envelope, records: [] })).length;
    const records: UploadRecord[] = [];
    let lastNs: bigint | null = null;
    for (const item of ready.queue) {
      if (records.length && size + item.bytes > MAX_BATCH_BYTES) break;
      if (records.length >= 1000) break;
      records.push(item.record);
      size += item.bytes;
      if (item.timeNs !== null) lastNs = item.timeNs;
    }
    return {
      id: envelope.batch,
      reader: ready,
      count: records.length,
      body: JSON.stringify({ ...envelope, records }),
      lastNs,
      dropped: ready.dropped,
      gap: ready.gap,
    };
  }

  function acknowledge(batch: Batch): void {
    const { reader } = batch;
    const sent = reader.queue.splice(0, batch.count);
    for (const item of sent) reader.queuedBytes -= item.bytes;
    reader.dropped -= batch.dropped;
    if (batch.gap && reader.gap === batch.gap) reader.gap = null;
    if (reader.queue.length) reader.firstQueuedAt = Date.now() - BATCH_DELAY_MS;
    if (batch.lastNs !== null) {
      checkpoints[reader.session.session] = { ns: batch.lastNs.toString(), leaseUntil: reader.leaseUntil };
      saveCheckpoints();
    }
  }

  function saveCheckpoints(): void {
    // Only sessions still being captured are worth resuming.
    checkpoints = Object.fromEntries(Object.entries(checkpoints).filter(([session]) => readers.has(session)));
    const path = `${options.dir}/${CHECKPOINT_FILE}`;
    try {
      Deno.writeTextFileSync(`${path}.tmp-${Deno.pid}`, JSON.stringify(checkpoints) + "\n", { mode: 0o600 });
      Deno.renameSync(`${path}.tmp-${Deno.pid}`, path);
    } catch (error) {
      log.warn("cannot save log checkpoints", { error });
    }
  }

  async function upload(): Promise<void> {
    const batch = inflight ?? nextBatch(false);
    if (!batch) return;
    inflight = batch;
    let response: Response;
    try {
      response = await fetch(options.url, {
        method: "POST",
        headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
        body: batch.body,
        client,
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      client.close();
      client = Deno.createHttpClient({});
      retryMs = Math.min(UPLOAD_RETRY_MAX_MS, Math.max(1_000, retryMs * 2));
      log.debug("log batch upload failed", { error, retryMs });
      return;
    }
    await response.body?.cancel();
    if (inflight !== batch) return; // the session ended meanwhile
    if (response.ok) {
      inflight = null;
      retryMs = 0;
      acknowledge(batch);
    } else if (response.status === 409) {
      // Stopped, expired or revoked on the server: stop at once and keep nothing.
      end(batch.reader, "rejected by server");
    } else if (response.status === 400 || response.status === 413) {
      log.warn("log batch rejected as invalid; dropping it", { status: response.status, records: batch.count });
      inflight = null;
      acknowledge({ ...batch, lastNs: null });
    } else {
      retryMs = Math.min(UPLOAD_RETRY_MAX_MS, Math.max(1_000, retryMs * 2));
      log.debug("log batch upload failed", { status: response.status, retryMs });
    }
  }

  function scheduleUpload(delayMs: number): void {
    if (stopped || uploading) return;
    if (uploadTimer !== undefined) {
      if (delayMs > 0) return;
      clearTimeout(uploadTimer);
    }
    uploadTimer = setTimeout(() => {
      uploadTimer = undefined;
      uploading = upload()
        .catch((error) => log.warn("log batch upload error", { error }))
        .finally(() => {
          uploading = undefined;
          if (inflight) scheduleUpload(retryMs || BATCH_DELAY_MS);
          else if ([...readers.values()].some((r) => r.queue.length)) scheduleUpload(BATCH_DELAY_MS);
        });
    }, delayMs);
  }

  return {
    reconcile(sessions, policy) {
      if (stopped) return;
      const now = Date.now();
      const wanted = new Map<string, { session: CaptureSession; containerId: string; deadline: number; leaseUntil: number }>();
      for (const id of finished) if (!sessions.some((s) => s.session === id)) finished.delete(id);
      for (const session of sessions) {
        const entry = policy.sources[session.source];
        if (!entry || entry.grant !== session.grant || entry.kind !== "docker") continue;
        const mode = session.mode ?? (session.until === null ? "always" : "debug");
        let deadline: number;
        if (mode === "always") {
          if (entry.exposure !== "capture") continue;
          deadline = Number.POSITIVE_INFINITY;
        } else {
          const maxMs = MAX_SESSION_MS[entry.exposure];
          if (!maxMs || session.until === null) continue;
          deadline = Math.min(session.until, session.startedAt + maxMs);
        }
        if (deadline <= now) continue;
        const rawLease = typeof session.leaseUntil === "number" ? session.leaseUntil : now + MAX_LEASE_MS;
        const leaseUntil = Math.min(deadline, rawLease, now + MAX_LEASE_MS);
        if (leaseUntil <= now) continue;
        wanted.set(session.session, { session, containerId: entry.containerId, deadline, leaseUntil });
      }
      for (const reader of [...readers.values()]) {
        if (!wanted.has(reader.session.session)) end(reader, "no longer granted or requested");
      }
      for (const [id, want] of wanted) {
        const existing = readers.get(id);
        if (existing) {
          existing.session = want.session;
          scheduleLease(existing, want.leaseUntil);
        } else if (!finished.has(id)) {
          start(want.session, want.containerId, want.deadline, want.leaseUntil);
        }
      }
    },
    reports() {
      return [...readers.values()].map((reader) => reader.report);
    },
    async stop() {
      stopped = true;
      clearTimeout(uploadTimer);
      const done = [...readers.values()].map((reader) => reader.done);
      for (const reader of [...readers.values()]) reader.abort.abort();
      await Promise.all(done);
      await uploading;
      client.close();
    },
  };
}

type CheckpointEntry = { ns: string; leaseUntil: number };

function readCheckpoints(dir: string): Record<string, CheckpointEntry> {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(`${dir}/${CHECKPOINT_FILE}`));
    if (parsed && typeof parsed === "object") {
      const out: Record<string, CheckpointEntry> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" && /^\d{1,25}$/.test(v)) {
          out[k] = { ns: v, leaseUntil: Date.now() + MAX_LEASE_MS };
        } else if (
          v && typeof v === "object" &&
          typeof (v as CheckpointEntry).ns === "string" && /^\d{1,25}$/.test((v as CheckpointEntry).ns) &&
          typeof (v as CheckpointEntry).leaseUntil === "number"
        ) {
          out[k] = { ns: (v as CheckpointEntry).ns, leaseUntil: (v as CheckpointEntry).leaseUntil };
        }
      }
      return out;
    }
  } catch {
    // none yet
  }
  return {};
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return text;
  return new TextDecoder().decode(bytes.subarray(0, maxBytes)).replace(/\uFFFD$/, "");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal.aborted) return Promise.resolve();
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal.removeEventListener("abort", done);
    resolve();
  }
  signal.addEventListener("abort", done, { once: true });
  return promise;
}
