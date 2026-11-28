// Read-only Docker Engine requests over the local Unix socket.
//
// Deno's fetch cannot dial a Unix socket (createHttpClient's unix proxy falls
// back to TCP in Deno 2.9), so requests are written by hand. HTTP/1.0 makes
// the engine close the connection after one plain, unchunked response, and
// the body is bounded while it is read.

export type EngineResponse = { status: number; body: string };

export type EngineRequestOptions = { timeoutMs?: number; maxBytes?: number };

/** Why the engine could not be asked; `denied` means the invoking user lacks socket access. */
export type EngineFailure = "denied" | "missing" | "error";

export class EngineError extends Error {
  constructor(readonly reason: EngineFailure, message: string) {
    super(message);
  }
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

export async function engineGet(socket: string, path: string, options: EngineRequestOptions = {}): Promise<EngineResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  let conn: Deno.UnixConn;
  try {
    conn = await Deno.connect({ transport: "unix", path: socket });
  } catch (error) {
    if (error instanceof Deno.errors.PermissionDenied) throw new EngineError("denied", `permission denied on ${socket}`);
    if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.ConnectionRefused) {
      throw new EngineError("missing", `no Docker engine at ${socket}`);
    }
    throw new EngineError("error", `cannot connect to ${socket}: ${error instanceof Error ? error.message : error}`);
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      conn.close();
    } catch {
      // already closed
    }
  }, timeoutMs);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    await conn.write(new TextEncoder().encode(`GET ${path} HTTP/1.0\r\nHost: docker\r\nAccept: application/json\r\n\r\n`));
    const buffer = new Uint8Array(64 * 1024);
    for (;;) {
      const n = await conn.read(buffer);
      if (n === null) break;
      total += n;
      if (total > maxBytes) throw new EngineError("error", `engine response exceeded ${maxBytes} bytes`);
      chunks.push(buffer.slice(0, n));
    }
  } catch (error) {
    if (error instanceof EngineError) throw error;
    if (timedOut) throw new EngineError("error", `engine did not answer within ${timeoutMs} ms`);
    throw new EngineError("error", `engine request failed: ${error instanceof Error ? error.message : error}`);
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch {
      // closed by the timeout or the peer
    }
  }
  const raw = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.length;
  }
  const text = new TextDecoder().decode(raw);
  const headerEnd = text.indexOf("\r\n\r\n");
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1]);
  if (headerEnd === -1 || !status) throw new EngineError("error", "malformed engine response");
  if (/^transfer-encoding:\s*chunked/im.test(text.slice(0, headerEnd))) {
    throw new EngineError("error", "unexpected chunked engine response");
  }
  return { status, body: text.slice(headerEnd + 4) };
}

export async function engineGetJson<T>(socket: string, path: string, options?: EngineRequestOptions): Promise<T> {
  const response = await engineGet(socket, path, options);
  if (response.status !== 200) throw new EngineError("error", `engine answered HTTP ${response.status} for ${path.split("?")[0]}`);
  try {
    return JSON.parse(response.body) as T;
  } catch {
    throw new EngineError("error", `engine sent invalid JSON for ${path.split("?")[0]}`);
  }
}
