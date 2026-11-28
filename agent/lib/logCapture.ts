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
import { followJournalLogs, type JournalLogLine, type JournalRecordMeta } from "./journalLogs.ts";
import { type CaptureReport, MAX_SESSION_MS, type Policy, type SourceKind } from "./logSources.ts";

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

export type Severity = "emergency" | "alert" | "critical" | "error" | "warning" | "notice" | "info" | "debug" | "unknown";

/** One record as uploaded in `POST /api/logs/batch`. */
export type UploadRecord = {
  /** Source time in milliseconds, when the engine/journal reported one. */
  time: number | null;
  stream: LogStreamName;
  severity: Severity;
  message: string;
  truncated: boolean;
  meta?: JournalRecordMeta;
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

type Queued = { record: UploadRecord; checkpoint: string | null; bytes: number };

type Reader = {
  session: CaptureSession;
  kind: SourceKind;
  target: string;
  deadline: number | null;
  abort: AbortController;
  report: CaptureReport;
  queue: Queued[];
  queuedBytes: number;
  dropped: number;
  gap: "cursor" | null;
  /**
   * Newest engine timestamp read (queued or delivered). A reopened stream
   * starts there and skips lines up to it, which the engine replays; lines
   * sharing that exact timestamp are lost (best effort).
   */
  lastNs: bigint | null;
  /** Newest journal cursor read (queued or delivered). */
  lastCursor: string | null;
  firstQueuedAt: number;
  done: Promise<void>;
};

type Batch = { id: string; reader: Reader; count: number; body: string; checkpoint: string | null; dropped: number; gap: "cursor" | null };
export function startLogCapture(options: LogCaptureOptions): LogCapture {
  const readers = new Map<string, Reader>();
  /** Sessions that ended here (deadline, rejection): never reopened, even if a stale sync still lists them. */
  const finished = new Set<string>();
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

  function enqueueRecord(reader: Reader, record: UploadRecord, checkpoint: string | null): void {
    const bytes = new TextEncoder().encode(JSON.stringify(record)).length + 1;
    if (totalQueued() + bytes > MAX_QUEUE_BYTES) {
      reader.dropped++;
      return;
    }
    if (!reader.queue.length) reader.firstQueuedAt = Date.now();
    reader.queue.push({ record, checkpoint, bytes });
    reader.queuedBytes += bytes;
    scheduleUpload(reader.queuedBytes >= MAX_BATCH_BYTES ? 0 : BATCH_DELAY_MS);
  }

  function enqueueDocker(reader: Reader, line: DockerLogLine, replayedThrough: bigint | null): void {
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
    enqueueRecord(reader, record, line.timeNs === null ? null : line.timeNs.toString());
  }

  function enqueueJournal(reader: Reader, line: JournalLogLine): void {
    if (reader.abort.signal.aborted) return;
    if (line.cursor) reader.lastCursor = line.cursor;
    const redacted = redact(line.message);
    const message = truncateUtf8(redacted, MAX_MESSAGE_BYTES);
    const record: UploadRecord = {
      time: line.timeMs,
      stream: line.stream,
      severity: line.severity,
      message,
      truncated: line.truncated || message !== redacted,
      meta: line.meta,
    };
    enqueueRecord(reader, record, line.cursor);
  }

  async function run(reader: Reader): Promise<void> {
    const { signal } = reader.abort;
    while (!signal.aborted) {
      let wait = REOPEN_MS;
      try {
        if (reader.kind === "journal") {
          await followJournalLogs({
            target: reader.target,
            cursor: reader.lastCursor,
            startedAt: reader.session.startedAt,
            maxLineBytes: MAX_MESSAGE_BYTES,
            signal,
            onGap: () => {
              reader.gap = "cursor";
            },
            onLine: (line) => enqueueJournal(reader, line),
            onOpen: () => setReport(reader, { session: reader.session.session, state: "reading" }),
          });
        } else {
          const replayedThrough = reader.lastNs;
          const sinceNs = replayedThrough ?? BigInt(reader.session.startedAt) * 1_000_000n;
          await followDockerLogs({
            socket: options.dockerSocket,
            containerId: reader.target,
            sinceNs,
            maxLineBytes: MAX_MESSAGE_BYTES,
            signal,
            onLine: (line) => enqueueDocker(reader, line, replayedThrough),
            onOpen: () => setReport(reader, { session: reader.session.session, state: "reading" }),
          });
        }
        // The stream ended: reopen until the session ends.
        if (!signal.aborted) setReport(reader, { session: reader.session.session, state: "waiting" });
      } catch (error) {
        const reason = error instanceof LogStreamError ? error.reason : "error";
        setReport(reader, { session: reader.session.session, state: "failed", reason });
        log.warn("log capture cannot read source", { source: reader.session.source, reason });
        wait = FAILED_RETRY_MS;
      }
      await sleep(wait, signal);
    }
  }

  function start(session: CaptureSession, kind: SourceKind, target: string, deadline: number | null): void {
    const abort = new AbortController();
    const checkpoint = checkpoints[session.session];
    const reader: Reader = {
      session,
      kind,
      target,
      deadline,
      abort,
      report: { session: session.session, state: "waiting" },
      queue: [],
      queuedBytes: 0,
      dropped: 0,
      gap: null,
      lastNs: kind === "docker" && checkpoint && /^\d{1,25}$/.test(checkpoint) ? BigInt(checkpoint) : null,
      lastCursor: kind === "journal" && checkpoint ? checkpoint : null,
      firstQueuedAt: 0,
      done: Promise.resolve(),
    };
    readers.set(session.session, reader);
    if (deadline !== null) {
      const timer = setTimeout(() => end(reader, "deadline"), Math.max(0, deadline - Date.now()));
      abort.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    }
    reader.done = run(reader).catch((error) => log.warn("log capture reader error", { error }));
    log.info("log capture started", {
      source: session.source,
      session: session.session,
      until: deadline === null ? "always" : new Date(deadline).toISOString(),
    });
    options.onChange();
  }

  /** Stops a reader and discards everything it has not delivered. */
  function end(reader: Reader, why: string): void {
    if (readers.get(reader.session.session) !== reader) return;
    readers.delete(reader.session.session);
    finished.add(reader.session.session);
    reader.abort.abort();
    reader.queue = [];
    reader.queuedBytes = 0;
    if (inflight?.reader === reader) inflight = null;
    log.info("log capture stopped", { source: reader.session.source, session: reader.session.session, reason: why });
    options.onChange();
  }

  function nextBatch(force: boolean): Batch | null {
    // Oldest pending session first, so one busy source cannot starve the rest.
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
    let checkpoint: string | null = null;
    for (const item of ready.queue) {
      if (records.length && size + item.bytes > MAX_BATCH_BYTES) break;
      if (records.length >= 1000) break;
      records.push(item.record);
      size += item.bytes;
      if (item.checkpoint !== null) checkpoint = item.checkpoint;
    }
    return {
      id: envelope.batch,
      reader: ready,
      count: records.length,
      body: JSON.stringify({ ...envelope, records }),
      checkpoint,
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
    if (batch.checkpoint !== null) {
      checkpoints[reader.session.session] = batch.checkpoint;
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
      acknowledge({ ...batch, checkpoint: null });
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
      const wanted = new Map<string, { session: CaptureSession; kind: SourceKind; target: string; deadline: number | null }>();
      for (const id of finished) if (!sessions.some((s) => s.session === id)) finished.delete(id);
      for (const session of sessions) {
        const entry = policy.sources[session.source];
        const maxMs = entry ? MAX_SESSION_MS[entry.exposure] : undefined;
        if (!entry || !maxMs || entry.grant !== session.grant) continue;
        const isAlways = session.mode === "always" || session.until === null;
        if (isAlways && entry.exposure !== "capture") continue;
        const deadline = isAlways && session.until === null ? null : Math.min(session.until ?? session.startedAt + maxMs, session.startedAt + maxMs);
        if (deadline !== null && deadline <= now) continue;
        wanted.set(session.session, { session, kind: entry.kind, target: entry.containerId, deadline });
      }
      for (const reader of [...readers.values()]) {
        if (!wanted.has(reader.session.session)) end(reader, "no longer granted or requested");
      }
      for (const [id, want] of wanted) {
        if (!readers.has(id) && !finished.has(id)) start(want.session, want.kind, want.target, want.deadline);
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

function readCheckpoints(dir: string): Record<string, string> {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(`${dir}/${CHECKPOINT_FILE}`));
    if (parsed && typeof parsed === "object") {
      return Object.fromEntries(
        Object.entries(parsed).filter(([, v]) => typeof v === "string" && (v as string).length > 0 && (v as string).length <= 256),
      ) as Record<string, string>;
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
