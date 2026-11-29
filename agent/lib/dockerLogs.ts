// Follows one container's stdout/stderr through the Docker Engine logs
// endpoint over the local Unix socket.
//
// HTTP/1.0 makes the engine stream the body raw (no chunked encoding) until
// it closes. Non-TTY containers answer with multiplexed frames
// (`[stream, 0, 0, 0, size u32 BE]` + payload); TTY containers with one raw
// combined stream. A frame is not a line: the engine splits long lines into
// several frames, each prefixed with its own timestamp. Lines are bounded
// while reading; the rest of an oversized line is discarded and the line is
// marked truncated.

import { EngineError } from "./dockerEngine.ts";

export type LogStreamName = "stdout" | "stderr" | "tty" | "journal" | "kernel";

export type DockerLogLine = {
  /** Engine timestamp in nanoseconds since the epoch; null if the line had none. */
  timeNs: bigint | null;
  stream: LogStreamName;
  /** UTF-8 text without the timestamp and line ending, at most `maxLineBytes`. */
  message: string;
  truncated: boolean;
};

/** Why a log stream could not be opened: `unsupported` = the logging driver cannot be read back. */
export type LogStreamFailure = "unsupported" | "missing" | "denied" | "error";

export class LogStreamError extends Error {
  constructor(readonly reason: LogStreamFailure, message: string) {
    super(message);
  }
}

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 1024 * 1024;
const CONNECT_TIMEOUT_MS = 5_000;
// `2006-01-02T15:04:05.999999999Z ` (RFC 3339, the engine always uses UTC).
const TIMESTAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z /;
const TIMESTAMP_MAX = 31;

/** Parses an engine timestamp to nanoseconds since the epoch. */
export function parseTimestamp(text: string): bigint | null {
  const match = TIMESTAMP.exec(text);
  if (!match) return null;
  const seconds = Date.parse(`${match[1]}Z`);
  if (Number.isNaN(seconds)) return null;
  return BigInt(seconds) * 1_000_000n + BigInt((match[2] ?? "").padEnd(9, "0"));
}

/** The engine's `since` parameter for a nanosecond timestamp: `seconds.nanoseconds`. */
export function sinceParam(ns: bigint): string {
  return `${ns / 1_000_000_000n}.${(ns % 1_000_000_000n).toString().padStart(9, "0")}`;
}

const decoder = new TextDecoder();

/** Splits engine output into bounded lines, one partial line per stream at a time. */
export class DockerLogParser {
  private frame: Uint8Array = new Uint8Array(0);
  private lines = new Map<LogStreamName, { parts: Uint8Array[]; size: number; truncated: boolean }>();

  constructor(
    private readonly multiplexed: boolean,
    private readonly maxLineBytes: number,
    private readonly emit: (line: DockerLogLine) => void,
  ) {}

  push(bytes: Uint8Array): void {
    if (!this.multiplexed) {
      this.text("tty", bytes, false);
      return;
    }
    let data = this.frame.length ? concat([this.frame, bytes]) : bytes;
    while (data.length >= 8) {
      const size = new DataView(data.buffer, data.byteOffset, 8).getUint32(4);
      if (size > MAX_FRAME_BYTES) throw new LogStreamError("error", `engine sent a ${size}-byte log frame`);
      if (data.length < 8 + size) break;
      const stream: LogStreamName = data[0] === 2 ? "stderr" : "stdout";
      this.text(stream, data.subarray(8, 8 + size), true);
      data = data.subarray(8 + size);
    }
    this.frame = data.slice();
  }

  /** Emits partial lines left when the stream ends. */
  end(): void {
    for (const stream of [...this.lines.keys()]) this.flush(stream);
  }

  private text(stream: LogStreamName, bytes: Uint8Array, frameStart: boolean): void {
    let line = this.lines.get(stream);
    // A frame continuing a split line repeats the timestamp; keep the first.
    if (frameStart && line?.size) {
      const head = decoder.decode(bytes.subarray(0, TIMESTAMP_MAX));
      const match = TIMESTAMP.exec(head);
      if (match) bytes = bytes.subarray(match[0].length);
    }
    let start = 0;
    while (start <= bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline === -1 ? bytes.length : newline;
      if (end > start) {
        if (!line) this.lines.set(stream, line = { parts: [], size: 0, truncated: false });
        // The timestamp prefix does not count towards the message bound.
        const room = this.maxLineBytes + TIMESTAMP_MAX - line.size;
        const take = Math.min(end - start, Math.max(0, room));
        if (take) line.parts.push(bytes.slice(start, start + take));
        line.size += take;
        if (take < end - start) line.truncated = true;
      }
      if (newline === -1) break;
      this.flush(stream);
      line = undefined;
      start = newline + 1;
    }
  }

  private flush(stream: LogStreamName): void {
    const line = this.lines.get(stream);
    this.lines.delete(stream);
    if (!line) return;
    let text = decoder.decode(concat(line.parts));
    const timeNs = parseTimestamp(text);
    if (timeNs !== null) text = text.slice(text.indexOf(" ") + 1);
    text = text.replace(/\r$/, "");
    let truncated = line.truncated;
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > this.maxLineBytes) {
      // Cut on a character boundary (a decoded partial character becomes U+FFFD, then is dropped).
      text = decoder.decode(bytes.subarray(0, this.maxLineBytes)).replace(/\uFFFD$/, "");
      truncated = true;
    }
    this.emit({ timeNs, stream, message: text, truncated });
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export type FollowOptions = {
  socket: string;
  containerId: string;
  /** Only lines at or after this engine timestamp (nanoseconds). */
  sinceNs: bigint;
  maxLineBytes: number;
  signal: AbortSignal;
  onLine: (line: DockerLogLine) => void;
  /** Called once the engine accepted the request and is streaming. */
  onOpen?: () => void;
};

/**
 * Streams the container's stdout and stderr from `sinceNs` until the engine
 * ends the stream (the container stopped) or `signal` aborts. Rejects with
 * LogStreamError when the logs cannot be opened.
 */
export async function followDockerLogs(options: FollowOptions): Promise<void> {
  let conn: Deno.UnixConn;
  try {
    conn = await Deno.connect({ transport: "unix", path: options.socket });
  } catch (error) {
    if (error instanceof Deno.errors.PermissionDenied) throw new LogStreamError("denied", `permission denied on ${options.socket}`);
    throw new LogStreamError("error", `cannot connect to ${options.socket}`);
  }
  const close = () => {
    try {
      conn.close();
    } catch {
      // already closed
    }
  };
  if (options.signal.aborted) return close();
  options.signal.addEventListener("abort", close, { once: true });
  const connectTimer = setTimeout(close, CONNECT_TIMEOUT_MS);
  try {
    const query = `follow=1&stdout=1&stderr=1&timestamps=1&since=${sinceParam(options.sinceNs)}`;
    await conn.write(new TextEncoder().encode(`GET /containers/${options.containerId}/logs?${query} HTTP/1.0\r\nHost: docker\r\n\r\n`));
    const buffer = new Uint8Array(64 * 1024);
    let head: Uint8Array = new Uint8Array(0);
    let headerEnd = -1;
    while (headerEnd === -1) {
      const n = await conn.read(buffer);
      if (n === null) throw new LogStreamError("error", "engine closed the log stream without answering");
      head = concat([head, buffer.subarray(0, n)]);
      headerEnd = findHeaderEnd(head);
      if (headerEnd === -1 && head.length > MAX_HEADER_BYTES) throw new LogStreamError("error", "engine sent oversized headers");
    }
    clearTimeout(connectTimer);
    const headers = decoder.decode(head.subarray(0, headerEnd));
    const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(headers)?.[1]);
    if (status === 404) throw new LogStreamError("missing", "the container no longer exists");
    // 501: the container's logging driver (e.g. `none`) cannot be read back.
    if (status === 501) throw new LogStreamError("unsupported", "the container's logging driver cannot be read");
    if (status !== 200) throw new LogStreamError("error", `engine answered HTTP ${status || "?"} for logs`);
    const multiplexed = !/^content-type:\s*application\/vnd\.docker\.raw-stream/im.test(headers);
    const parser = new DockerLogParser(multiplexed, options.maxLineBytes, options.onLine);
    options.onOpen?.();
    parser.push(head.subarray(headerEnd + 4));
    for (;;) {
      const n = await conn.read(buffer).catch((error) => {
        if (options.signal.aborted) return null;
        throw error;
      });
      if (n === null) break;
      parser.push(buffer.subarray(0, n));
    }
    if (!options.signal.aborted) parser.end();
  } catch (error) {
    if (options.signal.aborted) return;
    if (error instanceof LogStreamError) throw error;
    if (error instanceof EngineError) throw new LogStreamError(error.reason, error.message);
    throw new LogStreamError("error", `log stream failed: ${error instanceof Error ? error.message : error}`);
  } finally {
    clearTimeout(connectTimer);
    options.signal.removeEventListener("abort", close);
    close();
  }
}

function findHeaderEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
}
