// Follows one systemd unit or kernel log stream through `journalctl -o json`.
//
// Selected units collect normal context (no priority filter); kernel collects
// warnings and worse (`--priority=0..4`). Container records written via
// Docker's journald driver carry `CONTAINER_ID_FULL`/`CONTAINER_ID` and are
// excluded here so container output is never collected twice.
//
// Resumes from an opaque `__CURSOR` checkpoint. Before resuming with
// `--after-cursor`, the anchor is verified with `journalctl --cursor=<c> -n 1`
// because native journal cursor seek lands on the nearest entry when the
// original was rotated or vacuumed away. An unverifiable or expired cursor
// records a gap (`onGap`) and falls back to bounded recent catch-up (`-n 200`
// within the last 15 minutes).

import { LogStreamError, type LogStreamName } from "./dockerLogs.ts";
import type { Severity } from "./logCapture.ts";

export type JournalRecordMeta = {
  unit: string | null;
  boot: string | null;
  priority: number | null;
  messageId?: string | null;
};

export type JournalLogLine = {
  cursor: string | null;
  timeMs: number | null;
  stream: LogStreamName;
  severity: Severity;
  message: string;
  truncated: boolean;
  meta: JournalRecordMeta;
};

export type FollowJournalOptions = {
  /** Service unit name (e.g. `backup.service`) or `"kernel"`. */
  target: string;
  /** Last acknowledged opaque journal cursor, or null on first start. */
  cursor: string | null;
  /** Session start timestamp (ms), used when no cursor exists yet. */
  startedAt: number;
  maxLineBytes: number;
  signal: AbortSignal;
  onLine: (line: JournalLogLine, historical: boolean) => void;
  onGap?: () => void;
  onOpen?: () => void;
};

const MAX_JSON_LINE_BYTES = 64 * 1024;
const CATCHUP_LINES = 200;
const CATCHUP_WINDOW_MS = 15 * 60_000;
const BOOT_ID = /^[0-9a-f]{32}$/i;
const MESSAGE_ID = /^[0-9a-f]{32}$/i;
const UNIT_NAME = /^[^\u0000-\u001f\u007f-\u009f]{1,128}$/;

const PRIORITY_SEVERITY: Record<number, Severity> = {
  0: "emergency",
  1: "alert",
  2: "critical",
  3: "error",
  4: "warning",
  5: "notice",
  6: "info",
  7: "debug",
};

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function parseJournalPriority(raw: unknown): { priority: number | null; severity: Severity } {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^[0-7]$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (Number.isInteger(n) && n >= 0 && n <= 7) {
    return { priority: n, severity: PRIORITY_SEVERITY[n] ?? "unknown" };
  }
  return { priority: null, severity: "unknown" };
}

function decodeMessage(raw: unknown, maxBytes: number): { message: string; truncated: boolean } {
  if (raw === null) return { message: "[truncated by journald]", truncated: true };
  let bytes: Uint8Array;
  let preTruncated = false;
  if (typeof raw === "string") {
    bytes = encoder.encode(raw);
  } else if (Array.isArray(raw)) {
    const len = Math.min(raw.length, maxBytes);
    preTruncated = raw.length > maxBytes;
    bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const v = raw[i];
      bytes[i] = typeof v === "number" && v >= 0 && v <= 255 ? v : 63;
    }
  } else {
    return { message: "", truncated: false };
  }
  if (bytes.length > maxBytes) {
    const text = decoder.decode(bytes.subarray(0, maxBytes)).replace(/\uFFFD$/, "");
    return { message: text, truncated: true };
  }
  return { message: decoder.decode(bytes), truncated: preTruncated };
}

/** Parses one `journalctl -o json` line; returns null if it is a Docker journald container copy or invalid. */
export function parseJournalJsonLine(lineBytes: Uint8Array, target: string, maxLineBytes: number, rawTruncated: boolean): JournalLogLine | null {
  if (rawTruncated || !lineBytes.length) return null;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(decoder.decode(lineBytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  // Docker's journald driver tags container records with CONTAINER_ID / CONTAINER_ID_FULL.
  // Exclude them so container output is not collected twice alongside the Docker reader.
  if (typeof obj.CONTAINER_ID_FULL === "string" && obj.CONTAINER_ID_FULL.length > 0) return null;
  if (typeof obj.CONTAINER_ID === "string" && obj.CONTAINER_ID.length > 0) return null;

  const cursor = typeof obj.__CURSOR === "string" && obj.__CURSOR.length <= 256 ? obj.__CURSOR : null;
  let timeMs: number | null = null;
  if (typeof obj.__REALTIME_TIMESTAMP === "string" && /^\d+$/.test(obj.__REALTIME_TIMESTAMP)) {
    try {
      timeMs = Number(BigInt(obj.__REALTIME_TIMESTAMP) / 1_000n);
    } catch {
      timeMs = null;
    }
  } else if (typeof obj.__REALTIME_TIMESTAMP === "number" && Number.isFinite(obj.__REALTIME_TIMESTAMP)) {
    timeMs = Math.floor(obj.__REALTIME_TIMESTAMP / 1_000);
  }
  const { priority, severity } = parseJournalPriority(obj.PRIORITY);
  const { message, truncated } = decodeMessage(obj.MESSAGE, maxLineBytes);
  const isKernel = target === "kernel" || obj._TRANSPORT === "kernel";
  const rawUnit = isKernel
    ? "kernel"
    : typeof obj._SYSTEMD_UNIT === "string" && UNIT_NAME.test(obj._SYSTEMD_UNIT)
    ? obj._SYSTEMD_UNIT
    : typeof obj.UNIT === "string" && UNIT_NAME.test(obj.UNIT)
    ? obj.UNIT
    : typeof obj.SYSLOG_IDENTIFIER === "string" && UNIT_NAME.test(obj.SYSLOG_IDENTIFIER)
    ? obj.SYSLOG_IDENTIFIER
    : target;
  const boot = typeof obj._BOOT_ID === "string" && BOOT_ID.test(obj._BOOT_ID) ? obj._BOOT_ID.toLowerCase() : null;
  const messageId = typeof obj.MESSAGE_ID === "string" && MESSAGE_ID.test(obj.MESSAGE_ID) ? obj.MESSAGE_ID.toLowerCase() : null;

  return {
    cursor,
    timeMs,
    stream: isKernel ? "kernel" : "journal",
    severity,
    message,
    truncated,
    meta: {
      unit: rawUnit,
      boot,
      priority,
      ...(messageId ? { messageId } : {}),
    },
  };
}

async function runJournalProbe(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const out = await new Deno.Command("journalctl", {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(5_000),
    }).output();
    return {
      code: out.code,
      stdout: decoder.decode(out.stdout),
      stderr: decoder.decode(out.stderr),
    };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) throw new LogStreamError("missing", "journalctl is not installed");
    if (error instanceof Deno.errors.PermissionDenied) throw new LogStreamError("denied", "permission denied running journalctl");
    throw new LogStreamError("error", `journalctl failed: ${error instanceof Error ? error.message : error}`);
  }
}

function checkProbeFailure(probe: { code: number; stdout: string; stderr: string }): void {
  const combined = `${probe.stdout}\n${probe.stderr}`;
  if (/permission denied|insufficient permissions/i.test(combined)) {
    throw new LogStreamError("denied", "permission denied reading system journal");
  }
  if (/no journal files were found/i.test(combined)) {
    throw new LogStreamError("missing", "no system journal files found");
  }
}

async function verifyCursor(cursor: string): Promise<boolean> {
  const res = await runJournalProbe(["--system", `--cursor=${cursor}`, "-n", "1", "-o", "json", "--no-pager"]);
  checkProbeFailure(res);
  if (res.code !== 0) return false;
  const firstLine = res.stdout.split("\n").find((l) => l.trim().startsWith("{"));
  if (!firstLine) return false;
  try {
    const parsed = JSON.parse(firstLine) as { __CURSOR?: unknown };
    return parsed.__CURSOR === cursor;
  } catch {
    return false;
  }
}

async function headCursor(): Promise<string | null> {
  const res = await runJournalProbe(["--system", "-n", "0", "--show-cursor", "--no-pager"]);
  checkProbeFailure(res);
  if (res.code !== 0) throw new LogStreamError("error", res.stderr.trim() || `journalctl exited with ${res.code}`);
  const match = /^--\s*cursor:\s*(\S+)\s*$/m.exec(res.stdout);
  return match ? match[1] : null;
}

export async function followJournalLogs(options: FollowJournalOptions): Promise<void> {
  if (options.signal.aborted) return;
  const selectorArgs = options.target === "kernel"
    ? ["-k", "--priority=0..4"]
    : [`--unit=${options.target}`];
  const resumedAt = options.cursor ? Date.now() : null;

  let resumeArgs: string[];
  if (options.cursor) {
    const valid = await verifyCursor(options.cursor);
    if (valid) {
      resumeArgs = [`--after-cursor=${options.cursor}`, "-n", "0"];
    } else {
      options.onGap?.();
      const sinceSec = Math.floor(Math.max(options.startedAt, Date.now() - CATCHUP_WINDOW_MS) / 1000);
      resumeArgs = ["-n", String(CATCHUP_LINES), `--since=@${sinceSec}`];
    }
  } else {
    const head = await headCursor();
    if (head) {
      resumeArgs = [`--after-cursor=${head}`, "-n", "0"];
    } else {
      const sinceSec = Math.floor(options.startedAt / 1000);
      resumeArgs = ["-n", "0", `--since=@${sinceSec}`];
    }
  }

  if (options.signal.aborted) return;
  const args = ["--system", "--no-pager", "-o", "json", "--follow", ...selectorArgs, ...resumeArgs];
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("journalctl", {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) throw new LogStreamError("missing", "journalctl is not installed");
    if (error instanceof Deno.errors.PermissionDenied) throw new LogStreamError("denied", "permission denied running journalctl");
    throw new LogStreamError("error", `cannot spawn journalctl: ${error instanceof Error ? error.message : error}`);
  }

  const kill = () => {
    try {
      child.kill("SIGTERM");
    } catch {
      // already exited
    }
  };
  if (options.signal.aborted) {
    kill();
    await child.status.catch(() => {});
    return;
  }
  options.signal.addEventListener("abort", kill, { once: true });

  let stderrText = "";
  const stderrDone = (async () => {
    const reader = child.stderr.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (stderrText.length < 4096) stderrText += decoder.decode(value, { stream: true });
      }
    } catch {
      // stream closed
    } finally {
      reader.releaseLock();
    }
  })();

  try {
    options.onOpen?.();
    const reader = child.stdout.getReader();
    let buffer: Uint8Array = new Uint8Array(0);
    let oversized = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        let chunk = value;
        while (chunk.length > 0) {
          const nl = chunk.indexOf(10);
          if (nl === -1) {
            if (!oversized) {
              if (buffer.length + chunk.length <= MAX_JSON_LINE_BYTES) {
                const next = new Uint8Array(buffer.length + chunk.length);
                next.set(buffer, 0);
                next.set(chunk, buffer.length);
                buffer = next;
              } else {
                buffer = new Uint8Array(0);
                oversized = true;
              }
            }
            break;
          }
          const part = chunk.subarray(0, nl);
          chunk = chunk.subarray(nl + 1);
          if (!oversized && buffer.length + part.length <= MAX_JSON_LINE_BYTES) {
            let lineBytes: Uint8Array;
            if (buffer.length === 0) {
              lineBytes = part;
            } else {
              lineBytes = new Uint8Array(buffer.length + part.length);
              lineBytes.set(buffer, 0);
              lineBytes.set(part, buffer.length);
            }
            const parsed = parseJournalJsonLine(lineBytes, options.target, options.maxLineBytes, false);
            if (parsed) options.onLine(parsed, resumedAt !== null && (parsed.timeMs === null || parsed.timeMs <= resumedAt));
          }
          buffer = new Uint8Array(0);
          oversized = false;
        }
      }
    } finally {
      reader.releaseLock();
    }
    await stderrDone;
    const status = await child.status;
    if (!options.signal.aborted && status.code !== 0) {
      checkProbeFailure({ code: status.code, stdout: "", stderr: stderrText });
      throw new LogStreamError("error", stderrText.trim() || `journalctl exited with ${status.code}`);
    }
  } finally {
    options.signal.removeEventListener("abort", kill);
    kill();
    await stderrDone.catch(() => {});
    await child.status.catch(() => {});
  }
}
