// Capture: reads the Docker or system journal sources the dashboard requested,
// within the local host grant, and uploads their output in bounded,
// idempotent batches.
//
// A session runs only while the server lists it on sync,
// the local policy grants capture with the same grant ID, the session's
// deadline has not passed, and its run lease is current. The agent enforces
// both timers even when the server is unreachable. A rejected batch stops
// the reader and discards unsent records. Lease recovery never backfills
// the disconnected interval.
//
// Delivery: one memory queue (no disk spool) bounded by bytes, with space
// reserved for Always. New records that don't fit are dropped and counted.
// Batches go out one at a time, at most once a second per session or when
// full; a retry resends the same batch ID
// so the server never stores it twice. After an acknowledgement the
// agent can resume. Docker retains an occurrence count at its timestamp
// boundary, so a reconnect does not discard genuine equal-timestamp repeats
// when the engine replays the boundary in order (best effort).

import { log } from "../../shared/lib/log.ts";
import { SESSION_APPROVAL_MS } from "../../web/shared/logAccess.ts";
import { type DockerLogLine, followDockerLogs, LogStreamError, type LogStreamName } from "./dockerLogs.ts";
import { followJournalLogs, type JournalLogLine, type JournalRecordMeta } from "./journalLogs.ts";
import { approvalInScope, type ReviewScope } from "./logReviewScope.ts";
import { type CaptureReport, directGrantInScope, MAX_SESSION_MS, type Policy, type SourceKind } from "./logSources.ts";
import { activeProtectedGrant, followProtected, type ProtectedGrant, protectedGrantPresent, restrictedProfile } from "./protectedLogs.ts";

/** A capture session as the server lists it on sync. */
export type CaptureSession = {
  source: string;
  session: string;
  grant: string;
  mode?: "debug" | "always";
  startedAt: number;
  /** After purge, transport IDs rotate without extending the original run. */
  runId?: string;
  runStartedAt?: number;
  until: number | null;
  leaseUntil?: number;
};
export const MAX_LEASE_MS = 60_000;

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
  position?: string;
  historical?: boolean;
};
export const MAX_MESSAGE_BYTES = 8 * 1024;
export const MAX_BATCH_BYTES = 64 * 1024;
const MAX_QUEUE_BYTES = 1024 * 1024;
const MAX_DEBUG_QUEUE_BYTES = MAX_QUEUE_BYTES * 3 / 4;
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
  reviewScope?: ReviewScope | null;
  /** Whether the server has advertised support for position and catch-up metadata. */
  attentionPositions: () => boolean;
  /** Whether the server counts cumulative drop reports on sync. */
  captureDrops: () => boolean;
  /** Called when a session's applied state or reported drop count changes. */
  onChange: () => void;
};

export type LogCapture = {
  /** Applies the server's sessions under the current local policy; starts and stops readers. */
  reconcile(sessions: CaptureSession[], policy: Policy, authoritative?: boolean): void;
  /** Applied state of every session being captured, for the sync body. */
  reports(): CaptureReport[];
  /** Marks drop counts persisted by a successful sync. */
  acknowledgeReports(reports: CaptureReport[]): void;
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

type DockerPosition = { ns: bigint; count: number | null };
type Position = DockerPosition | string | null;

function dockerPositionText(position: DockerPosition): string {
  return position.count === null ? `${position.ns}` : `${position.ns}:${position.count}`;
}

function readDockerPosition(checkpoint: string | undefined): DockerPosition | null {
  const match = /^(\d{1,25})(?::([1-9]\d{0,14}))?$/.exec(checkpoint ?? "");
  return match ? { ns: BigInt(match[1]), count: match[2] ? Number(match[2]) : null } : null;
}
type Queued = { record: UploadRecord; checkpoint: Position; bytes: number };
type Gap = "lease" | "cursor";

type Reader = {
  session: CaptureSession;
  always: boolean;
  kind: SourceKind;
  target: string;
  protectedGrant?: ProtectedGrant;
  renewProtected?: (until: number) => void;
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
  gap: Gap | null;
  /**
   * Latest Docker timestamp and number of occurrences read there, including
   * queued records. Null count denotes a legacy timestamp-only checkpoint.
   */
  lastDocker: DockerPosition | null;
  /** Newest journal cursor read (queued or delivered). */
  lastCursor: string | null;
  firstQueuedAt: number;
  done: Promise<void>;
};

type Batch = { id: string; reader: Reader; count: number; body: string; checkpoint: Position; dropped: number; gap: Gap | null };

export function startLogCapture(options: LogCaptureOptions): LogCapture {
  const readers = new Map<string, Reader>();
  const restricted = restrictedProfile();
  /** Sessions that ended here (deadline, rejection): never reopened, even if a stale sync still lists them. */
  const finished = new Set<string>();
  // A server may receive the same cumulative count after a lost sync response.
  const dropEpoch = crypto.randomUUID();
  const syncDrops = new Map<string, { count: number; acknowledged: number }>();
  let queuedBytes = 0;
  let debugQueuedBytes = 0;
  let client = Deno.createHttpClient({});
  let stopped = false;
  let inflight: Batch | null = null;
  let uploadTimer: Parameters<typeof clearTimeout>[0];
  let uploading: Promise<void> | undefined;
  let retryMs = 0;
  const checkpoints = readCheckpoints(options.dir);

  function setReport(reader: Reader, report: CaptureReport): void {
    if (reader.report.state === report.state && reader.report.reason === report.reason) return;
    reader.report = report;
    options.onChange();
  }

  function releaseQueueBytes(reader: Reader, bytes: number): void {
    reader.queuedBytes -= bytes;
    queuedBytes -= bytes;
    if (!reader.always) debugQueuedBytes -= bytes;
  }

  function enqueueRecord(reader: Reader, record: UploadRecord, checkpoint: Position): void {
    const bytes = new TextEncoder().encode(JSON.stringify(record)).length + 1;
    if (queuedBytes + bytes > MAX_QUEUE_BYTES || (!reader.always && debugQueuedBytes + bytes > MAX_DEBUG_QUEUE_BYTES)) {
      if (options.captureDrops()) {
        const id = reader.session.session;
        const drops = syncDrops.get(id);
        if (drops) drops.count++;
        else syncDrops.set(id, { count: 1, acknowledged: 0 });
        options.onChange();
      } else {
        reader.dropped++;
      }
      return;
    }
    if (!reader.queue.length) reader.firstQueuedAt = Date.now();
    reader.queue.push({ record, checkpoint, bytes });
    reader.queuedBytes += bytes;
    queuedBytes += bytes;
    if (!reader.always) debugQueuedBytes += bytes;
    scheduleUpload(reader.queuedBytes >= MAX_BATCH_BYTES ? 0 : BATCH_DELAY_MS);
  }

  function enqueueDocker(reader: Reader, line: DockerLogLine, historical: boolean): void {
    if (reader.abort.signal.aborted) return;
    const ns = line.timeNs;
    let checkpoint: DockerPosition | null = null;
    if (ns !== null && ns >= 0n) {
      const last = reader.lastDocker;
      if (!last || ns > last.ns) checkpoint = { ns, count: 1 };
      else if (ns === last.ns && last.count !== null && last.count < 999_999_999_999_999) {
        checkpoint = { ns, count: last.count + 1 };
      }
      if (checkpoint) reader.lastDocker = checkpoint;
    }
    const redacted = redact(line.message);
    const message = truncateUtf8(redacted, MAX_MESSAGE_BYTES);
    const record: UploadRecord = {
      time: line.timeNs === null ? null : Number(line.timeNs / 1_000_000n),
      stream: line.stream,
      severity: severityOf(message),
      message,
      truncated: line.truncated || message !== redacted,
      ...(options.attentionPositions() && checkpoint ? { position: dockerPositionText(checkpoint), ...(historical ? { historical: true } : {}) } : {}),
    };
    enqueueRecord(reader, record, checkpoint);
  }

  function enqueueJournal(reader: Reader, line: JournalLogLine, historical: boolean): void {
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
      ...(options.attentionPositions() && line.cursor ? { position: line.cursor, ...(historical ? { historical: true } : {}) } : {}),
    };
    enqueueRecord(reader, record, line.cursor);
  }

  async function run(reader: Reader): Promise<void> {
    const { signal } = reader.abort;
    while (!signal.aborted) {
      let wait = REOPEN_MS;
      const reopenedAt = Date.now();
      try {
        const onOpen = () => setReport(reader, { session: reader.session.session, state: "reading" });
        if (reader.kind === "journal") {
          const onGap = () => {
            reader.gap ??= "cursor";
          };
          if (reader.protectedGrant) {
            await followProtected({
              grant: reader.protectedGrant,
              sinceNs: BigInt(reader.startAtMs) * 1_000_000n,
              cursor: reader.lastCursor,
              leaseUntil: reader.leaseUntil,
              renew: (renew) => reader.renewProtected = renew,
              signal,
              onGap,
              onOpen,
              onJournal: (line) => enqueueJournal(reader, line, line.timeMs === null || line.timeMs < reopenedAt),
            });
          } else await followJournalLogs({
            target: reader.target,
            cursor: reader.lastCursor,
            startedAt: reader.startAtMs,
            maxLineBytes: MAX_MESSAGE_BYTES,
            signal,
            onGap,
            onLine: (line, historical) => enqueueJournal(reader, line, historical),
            onOpen,
          });
        } else {
          const boundary = reader.lastDocker;
          const sinceNs = boundary?.ns ?? BigInt(reader.startAtMs) * 1_000_000n;
          let skip = boundary?.count ?? Number.POSITIVE_INFINITY;
          const onLine = (line: DockerLogLine) => {
            if (line.timeNs !== null && line.timeNs < sinceNs) return;
            if (boundary && line.timeNs === boundary.ns && skip > 0) {
              skip--;
              return;
            }
            // Keep engine backlog for review, but never page on historical output.
            enqueueDocker(reader, line, line.timeNs !== null && line.timeNs / 1_000_000n < reopenedAt);
          };
          if (reader.protectedGrant) {
            await followProtected({
              grant: reader.protectedGrant,
              sinceNs,
              leaseUntil: reader.leaseUntil,
              renew: (renew) => reader.renewProtected = renew,
              signal,
              onDocker: onLine,
              onOpen,
            });
          } else await followDockerLogs({
            socket: options.dockerSocket, containerId: reader.target, sinceNs, maxLineBytes: MAX_MESSAGE_BYTES, signal, onLine, onOpen,
          });
        }
        // The stream ended: reopen until the session ends.
        if (!signal.aborted) setReport(reader, { session: reader.session.session, state: "waiting" });
      } catch (error) {
        const reason = error instanceof LogStreamError ? error.reason : "error";
        setReport(reader, { session: reader.session.session, state: "failed", reason });
        log.warn("log capture cannot read source", { source: reader.session.source, reason });
        wait = FAILED_RETRY_MS;
      } finally {
        reader.renewProtected = undefined;
      }
      await sleep(wait, signal);
    }
  }

  function scheduleLease(reader: Reader, leaseUntil: number): boolean {
    if (reader.leaseTimer !== undefined && reader.leaseUntil === leaseUntil) return false;
    reader.leaseUntil = leaseUntil;
    reader.renewProtected?.(leaseUntil);
    clearTimeout(reader.leaseTimer);
    reader.leaseTimer = setTimeout(() => endLease(reader), Math.max(0, leaseUntil - Date.now()));
    const id = reader.session.session;
    const saved = checkpoints[id] ??= { leaseUntil };
    saved.startAtMs = reader.startAtMs;
    saved.leaseUntil = leaseUntil;
    if (reader.gap === "lease") saved.gap = "lease";
    return true;
  }

  function start(session: CaptureSession, kind: SourceKind, target: string, deadline: number, leaseUntil: number, protectedGrant?: ProtectedGrant): void {
    const abort = new AbortController();
    const saved = checkpoints[session.session];
    const resumedAfterGap = saved !== undefined && saved.leaseUntil <= Date.now();
    const checkpoint = resumedAfterGap ? undefined : saved?.position;
    // Purge opens a new reader at the local tail rather than trusting a
    // cross-host clock comparison or replaying under the old checkpoint.
    const startAtMs = resumedAfterGap ? Date.now()
      : saved?.startAtMs ?? (session.runId && !checkpoint ? Date.now() : session.startedAt);
    // A recovered lease must not persist its old checkpoint with the new lease.
    if (resumedAfterGap) delete checkpoints[session.session];
    const reader: Reader = {
      session,
      always: session.mode === "always" || (session.mode === undefined && session.until === null),
      protectedGrant,
      kind,
      target,
      startAtMs,
      deadline,
      leaseUntil,
      abort,
      report: { session: session.session, state: "waiting" },
      queue: [],
      queuedBytes: 0,
      dropped: 0,
      gap: resumedAfterGap ? "lease" : saved?.gap ?? null,
      lastDocker: kind === "docker" ? readDockerPosition(checkpoint) : null,
      lastCursor: kind === "journal" && checkpoint ? checkpoint : null,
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
    checkpoints[reader.session.session] = { leaseUntil: 0 };
    saveCheckpoints();
    reader.abort.abort();
    reader.queue.length = 0;
    releaseQueueBytes(reader, reader.queuedBytes);
    if (inflight?.reader === reader) inflight = null;
    log.info("log capture paused: lease expired", { source: reader.session.source, session: reader.session.session });
    options.onChange();
  }

  /** Stops a reader and discards everything it has not delivered. */
  function end(reader: Reader, why: string, persist = true): boolean {
    if (readers.get(reader.session.session) !== reader) return false;
    readers.delete(reader.session.session);
    finished.add(reader.session.session);
    const removedCheckpoint = Object.hasOwn(checkpoints, reader.session.session);
    if (removedCheckpoint) {
      delete checkpoints[reader.session.session];
      if (persist) saveCheckpoints();
    }
    reader.abort.abort();
    reader.queue.length = 0;
    releaseQueueBytes(reader, reader.queuedBytes);
    if (inflight?.reader === reader) inflight = null;
    log.info("log capture stopped", { source: reader.session.source, session: reader.session.session, reason: why });
    options.onChange();
    return removedCheckpoint;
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
    let checkpoint: Position = null;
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
    let bytes = 0;
    for (let i = 0; i < batch.count; i++) bytes += reader.queue[i].bytes;
    reader.queue.splice(0, batch.count);
    releaseQueueBytes(reader, bytes);
    reader.dropped -= batch.dropped;
    if (batch.gap && reader.gap === batch.gap) reader.gap = null;
    if (reader.queue.length) reader.firstQueuedAt = Date.now() - BATCH_DELAY_MS;
    if (batch.checkpoint !== null || batch.gap === "lease") {
      const saved = checkpoints[reader.session.session];
      if (batch.checkpoint !== null) {
        saved.position = typeof batch.checkpoint === "string" ? batch.checkpoint : dockerPositionText(batch.checkpoint);
      }
      if (batch.gap === "lease") delete saved.gap;
      saveCheckpoints();
    }
  }

  function saveCheckpoints(): void {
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
    if (batch.reader.protectedGrant && !protectedGrantPresent(batch.reader.protectedGrant)) {
      end(batch.reader, "protected grant withdrawn");
      return;
    }
    inflight = batch;
    let response: Response;
    try {
      response = await fetch(options.url, {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
        body: batch.body,
        client,
        signal: AbortSignal.any([batch.reader.abort.signal, AbortSignal.timeout(options.timeoutMs)]),
      });
    } catch (error) {
      if (batch.reader.abort.signal.aborted) return;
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
    } else if (response.status === 507) {
      // No durable acknowledgement. Discard this upload without advancing
      // its persisted checkpoint; do not stall other readers with retries.
      inflight = null;
      retryMs = 0;
      acknowledge({ ...batch, checkpoint: null, dropped: 0, gap: null });
    } else if (response.status === 409 || response.status === 401) {
      // Stopped, expired or revoked: stop at once and discard queued output.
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
    reconcile(sessions, policy, authoritative = false) {
      if (stopped) return;
      const now = Date.now();
      const wanted = new Map<string, { session: CaptureSession; kind: SourceKind; target: string; deadline: number; leaseUntil: number; protectedGrant?: ProtectedGrant }>();
      for (const id of finished) if (!sessions.some((s) => s.session === id)) finished.delete(id);
      for (const session of sessions) {
        const entry = policy.sources[session.source];
        if (!entry) continue;
        const approval = entry.exposure === "list" ? approvalInScope(entry.approval, options.reviewScope) : undefined;
        const protectedGrant = entry.protected ? activeProtectedGrant(session.source, entry) : undefined;
        if ((restricted || entry.protected) && !protectedGrant) continue;
        if ((approval?.request ?? directGrantInScope(entry, options.reviewScope)) !== session.grant) continue;
        const mode = session.mode ?? (session.until === null ? "always" : "debug");
        let deadline: number;
        const exposure = approval?.decision === "reusable" ? "capture" : entry.exposure;
        if (approval?.decision === "session") {
          if (mode !== "debug" || session.until === null || (session.runId ?? session.session) !== approval.request) continue;
          deadline = Math.min(approval.deadline, session.until, (session.runStartedAt ?? session.startedAt) + SESSION_APPROVAL_MS);
        } else if (mode === "always") {
          if (exposure !== "capture") continue;
          deadline = Number.POSITIVE_INFINITY;
        } else {
          const maxMs = MAX_SESSION_MS[exposure];
          if (!maxMs || session.until === null) continue;
          deadline = Math.min(session.until, (session.runStartedAt ?? session.startedAt) + maxMs);
        }
        if (deadline <= now) continue;
        const rawLease = typeof session.leaseUntil === "number" ? session.leaseUntil : now + MAX_LEASE_MS;
        const leaseUntil = Math.min(deadline, rawLease, now + MAX_LEASE_MS);
        wanted.set(session.session, { session, kind: entry.kind, target: entry.containerId, deadline, leaseUntil, protectedGrant });
      }
      let checkpointChanged = false;
      for (const reader of [...readers.values()]) {
        if (!wanted.has(reader.session.session)) {
          if (end(reader, "no longer granted or requested", false)) checkpointChanged = true;
        } else if (reader.leaseUntil <= now) endLease(reader);
      }
      for (const [id, want] of wanted) {
        if (want.leaseUntil <= now) {
          const existing = readers.get(id);
          if (existing) endLease(existing);
          else if (!finished.has(id) && checkpoints[id]?.leaseUntil !== 0) {
            checkpoints[id] = { leaseUntil: 0 };
            checkpointChanged = true;
          }
          continue;
        }
        const existing = readers.get(id);
        if (existing) {
          existing.session = want.session;
          if (scheduleLease(existing, want.leaseUntil)) checkpointChanged = true;
        } else if (!finished.has(id)) {
          start(want.session, want.kind, want.target, want.deadline, want.leaseUntil, want.protectedGrant);
          checkpointChanged = true;
        }
      }
      // Before first sync, an empty local view says nothing about the
      // previous process's checkpoint or which server sessions still exist.
      if (authoritative) {
        if (syncDrops.size) {
          const listed = new Set(sessions.map((session) => session.session));
          for (const [id, { count, acknowledged }] of syncDrops) {
            if (count === acknowledged && !listed.has(id)) syncDrops.delete(id);
          }
        }
        for (const id of Object.keys(checkpoints)) {
          if (wanted.has(id)) continue;
          delete checkpoints[id];
          checkpointChanged = true;
        }
      }
      if (checkpointChanged) saveCheckpoints();
    },
    reports() {
      const reports: CaptureReport[] = [];
      const includeDrops = options.captureDrops();
      for (const [id, reader] of readers) {
        const count = includeDrops ? syncDrops.get(id)?.count : undefined;
        reports.push(count ? { ...reader.report, drops: { epoch: dropEpoch, count } } : reader.report);
      }
      if (includeDrops) {
        for (const [session, { count, acknowledged }] of syncDrops) {
          if (!readers.has(session) && count > acknowledged) {
            reports.push({ session, state: "stopped", drops: { epoch: dropEpoch, count } });
          }
        }
      }
      return reports;
    },
    acknowledgeReports(reports) {
      for (const report of reports) {
        if (!report.drops) continue;
        const drops = syncDrops.get(report.session);
        if (drops) drops.acknowledged = report.drops.count;
      }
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

type CheckpointEntry = { position?: string; leaseUntil: number; startAtMs?: number; gap?: "lease" };

function readCheckpoints(dir: string): Record<string, CheckpointEntry> {
  const out: Record<string, CheckpointEntry> = Object.create(null);
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(`${dir}/${CHECKPOINT_FILE}`));
    if (parsed && typeof parsed === "object") {
      for (const [key, entry] of Object.entries(parsed)) {
        // Before leases, Docker timestamps and journal cursors were bare strings.
        if (typeof entry === "string" && entry.length > 0 && entry.length <= 256) {
          out[key] = { position: entry, leaseUntil: Date.now() + MAX_LEASE_MS };
        } else if (entry && typeof entry === "object") {
          // Docker-only lease checkpoints used `ns` before journal cursors.
          const saved = entry as Partial<CheckpointEntry> & { ns?: unknown };
          const position = saved.position ?? saved.ns;
          if (typeof saved.leaseUntil === "number" && Number.isFinite(saved.leaseUntil)) {
            out[key] = {
              leaseUntil: saved.leaseUntil,
              ...(typeof position === "string" && position.length > 0 && position.length <= 256 ? { position } : {}),
              ...(Number.isSafeInteger(saved.startAtMs) ? { startAtMs: saved.startAtMs } : {}),
              ...(saved.gap === "lease" ? { gap: saved.gap } : {}),
            };
          }
        }
      }
    }
  } catch {
    // none yet
  }
  return out;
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
