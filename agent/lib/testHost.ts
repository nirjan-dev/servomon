// Test fixtures for driving the agent as separate processes, the way a host
// runs it: an install-like directory, a fake Docker Engine on a Unix socket
// (containers, states, log streams and failures are deterministic), a sudo
// trap on PATH and stand-ins for the Servomon server. Not a test file.
import { assertEquals } from "@std/assert";

const MAIN = new URL("../main.ts", import.meta.url).pathname;
// Local runs may need an alternative import map (see agent tests in CI).
const DENO_CONFIG = Deno.env.get("SERVOMON_TEST_DENO_CONFIG");
export const ENGINE_ID = "0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0";
export const PROXY_ID = "a".repeat(64);
export const BACKUP_ID = "b".repeat(64);
export const DB_ID = "c".repeat(64);
export const MACHINE_ID = "11223344556677889900aabbccddeeff";

export type FakeContainer = {
  Id: string;
  Names: string[];
  State: string;
  Labels?: Record<string, string>;
  Command?: string;
  /** TTY containers stream one raw combined stream instead of multiplexed frames. */
  Tty?: boolean;
  /** A logging driver the engine cannot read back (logs answer 501). */
  LogDriver?: "none";
};

export const CONTAINERS: FakeContainer[] = [
  { Id: PROXY_ID, Names: ["/proxy"], State: "running", Labels: { secret: "label-value" }, Command: "nginx -g daemon off;" },
  { Id: BACKUP_ID, Names: ["/backup"], State: "exited", Command: "backup.sh --password hunter2" },
  { Id: DB_ID, Names: ["/db"], State: "running" },
];

export const sourceId = (containerId: string) => `docker:${ENGINE_ID}/${containerId}`;
export const journalId = (target: string, machine = MACHINE_ID) => `journal:${machine}/${target}`;

/** Engine timestamp text for nanoseconds since the epoch. */
export function engineTime(ns: bigint): string {
  const ms = Number(ns / 1_000_000n);
  return `${new Date(ms).toISOString().slice(0, 19)}.${(ns % 1_000_000_000n).toString().padStart(9, "0")}Z`;
}

export type LogRequest = { containerId: string; since: string };

export type FakeEngine = {
  containers: FakeContainer[];
  /** Every logs request the engine received, in order. */
  logRequests: LogRequest[];
  /** Number of log streams currently open for a container. */
  openLogStreams(containerId: string): number;
  /**
   * Sends output on every open log stream of the container. Each chunk is one
   * engine message (one frame when multiplexed) stamped with `timeNs`.
   */
  emit(containerId: string, stream: "stdout" | "stderr", chunks: string[], timeNs?: bigint): Promise<void>;
  /** Ends the container's open log streams, as the engine does when a container stops. */
  endLogStreams(containerId: string): void;
  close(): Promise<void>;
};

const encoder = new TextEncoder();

/** Minimal Docker Engine over a Unix socket: /info, /containers/json and /containers/{id}/logs. */
export function fakeEngine(path: string, containers: FakeContainer[]): FakeEngine {
  const listener = Deno.listen({ transport: "unix", path });
  const conns = new Set<Deno.Conn>();
  const logStreams = new Map<string, Set<Deno.Conn>>();
  const engine: FakeEngine = {
    containers,
    logRequests: [],
    openLogStreams: (containerId) => logStreams.get(containerId)?.size ?? 0,
    async emit(containerId, stream, chunks, timeNs = BigInt(Date.now()) * 1_000_000n) {
      const tty = engine.containers.find((c) => c.Id === containerId)?.Tty;
      for (const conn of [...(logStreams.get(containerId) ?? [])]) {
        for (const chunk of chunks) {
          const payload = encoder.encode(`${engineTime(timeNs)} ${chunk}`);
          let bytes = payload;
          if (!tty) {
            bytes = new Uint8Array(8 + payload.length);
            bytes[0] = stream === "stderr" ? 2 : 1;
            new DataView(bytes.buffer).setUint32(4, payload.length);
            bytes.set(payload, 8);
          }
          await conn.write(bytes).catch(() => {});
        }
      }
    },
    endLogStreams(containerId) {
      for (const conn of logStreams.get(containerId) ?? []) closeQuietly(conn);
      logStreams.delete(containerId);
    },
    async close() {
      listener.close();
      for (const conn of conns) closeQuietly(conn);
      await served;
    },
  };
  const served = (async () => {
    for await (const conn of listener) {
      conns.add(conn);
      (async () => {
        let streaming = false;
        try {
          const buffer = new Uint8Array(8192);
          let request = "";
          while (!request.includes("\r\n\r\n")) {
            const n = await conn.read(buffer);
            if (n === null) return;
            request += new TextDecoder().decode(buffer.subarray(0, n));
          }
          const target = request.split(" ")[1] ?? "";
          const url = new URL(target.replace(/^\/v[\d.]+/, ""), "http://docker");
          const logs = /^\/containers\/([^/]+)\/logs$/.exec(url.pathname);
          if (logs) {
            const container = engine.containers.find((c) => c.Id === logs[1]);
            engine.logRequests.push({ containerId: logs[1], since: url.searchParams.get("since") ?? "" });
            if (!container) return await respond(conn, "404 Not Found", '{"message":"No such container"}');
            if (container.LogDriver === "none") {
              return await respond(conn, "501 Not Implemented", '{"message":"configured logging driver does not support reading"}');
            }
            const type = container.Tty ? "application/vnd.docker.raw-stream" : "application/vnd.docker.multiplexed-stream";
            await conn.write(encoder.encode(`HTTP/1.0 200 OK\r\nContent-Type: ${type}\r\n\r\n`));
            streaming = true;
            const streams = logStreams.get(container.Id) ?? new Set();
            logStreams.set(container.Id, streams);
            streams.add(conn);
            // Hold the stream open until the client or the test closes it.
            while ((await conn.read(buffer).catch(() => null)) !== null) {
              // a follow request sends nothing more
            }
            streams.delete(conn);
            return;
          }
          if (url.pathname === "/info") return await respond(conn, "200 OK", JSON.stringify({ ID: ENGINE_ID, Name: "fake-engine" }));
          if (url.pathname === "/containers/json" && url.searchParams.get("all") === "1") {
            return await respond(conn, "200 OK", JSON.stringify(engine.containers));
          }
          await respond(conn, "404 Not Found", '{"message":"page not found"}');
        } catch {
          // client went away
        } finally {
          if (streaming) for (const streams of logStreams.values()) streams.delete(conn);
          conns.delete(conn);
          closeQuietly(conn);
        }
      })();
    }
  })().catch(() => {});
  return engine;
}

async function respond(conn: Deno.Conn, status: string, body: string): Promise<void> {
  const bytes = encoder.encode(body);
  await conn.write(encoder.encode(`HTTP/1.0 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${bytes.length}\r\n\r\n`));
  await conn.write(bytes);
}

function closeQuietly(conn: Deno.Conn): void {
  try {
    conn.close();
  } catch {
    // already closed
  }
}

type TestServer = {
  url: string;
  count(): number;
  handle(handler: ((request: Request) => Response | Promise<Response>) | undefined): void;
  close(): Promise<void>;
};

function testServer(): TestServer {
  let unexpected = 0;
  let serve: ((request: Request) => Response | Promise<Response>) | undefined;
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
    if (serve) return serve(request);
    unexpected++;
    return new Response(null, { status: 503 });
  });
  return {
    url: `http://127.0.0.1:${server.addr.port}`,
    count: () => unexpected,
    handle(handler) {
      serve = handler;
    },
    close: () => server.shutdown(),
  };
}

export type Host = {
  dir: string;
  socket: string;
  bin: string;
  engine: FakeEngine;
  server: TestServer;
};
const INHERITED_ENV = ["HOME", "DENO_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_USE_ENV_PROXY"];

function inheritedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of INHERITED_ENV) {
    const value = Deno.env.get(key);
    if (value !== undefined) env[key] = value;
  }
  return env;
}

const DENO_ARGS = ["run", "-A", "--unstable-unsafe-proto", ...(DENO_CONFIG ? ["--config", DENO_CONFIG] : []), MAIN];

/** Install-like directory with an unenrolled .env, a fake engine and a sudo trap on PATH. */
export async function withHost(run: (host: Host) => Promise<void>) {
  const root = await Deno.makeTempDir({ prefix: "servomon-logs-" });
  const dir = `${root}/install`;
  const bin = `${root}/bin`;
  await Deno.mkdir(dir);
  await Deno.mkdir(bin);
  const socket = `${root}/docker.sock`;
  const engine = fakeEngine(socket, [...CONTAINERS]);
  const server = testServer();
  // Any sudo attempt leaves a marker instead of prompting.
  await Deno.writeTextFile(`${bin}/sudo`, `#!/bin/sh\ntouch '${root}/sudo-was-called'\nexit 1\n`, { mode: 0o755 });
  // Default host has no readable systemd/journal unless a test installs fake systemctl/journalctl.
  await Deno.writeTextFile(`${bin}/systemctl`, `#!/bin/sh\necho "System has not been booted with systemd as init system" >&2\nexit 1\n`, { mode: 0o755 });
  await Deno.writeTextFile(`${bin}/journalctl`, `#!/bin/sh\necho "No journal files were found." >&2\nexit 1\n`, { mode: 0o755 });
  await Deno.writeTextFile(`${dir}/.env`, `SERVER_URL=${server.url}\nNAME=test-host\n`);
  try {
    await run({ dir, socket, bin, engine, server });
    let sudoCalled = true;
    try {
      await Deno.stat(`${root}/sudo-was-called`);
    } catch {
      sudoCalled = false;
    }
    assertEquals(sudoCalled, false, "logs commands must never invoke sudo");
    assertEquals(server.count(), 0, "logs commands must never contact the server");
  } finally {
    await engine.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
}

export type CliResult = { code: number; stdout: string; stderr: string };

export async function cli(host: Host, args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  const output = await new Deno.Command(Deno.execPath(), {
    args: [...DENO_ARGS, "logs", ...args],
    cwd: host.dir,
    env: { ...inheritedEnv(), PATH: `${host.bin}:/usr/bin:/bin`, DOCKER_SOCKET: host.socket, LOG_LEVEL: "error", ...extraEnv },
    clearEnv: true,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

/** The scan/status table row for one source, split on runs of 2+ spaces. */
export function row(stdout: string, id: string): string[] | undefined {
  const line = stdout.split("\n").find((l) => l.includes(id));
  return line?.trim().split(/\s{2,}/);
}

export type Terminal = {
  send(line: string): Promise<void>;
  expect(pattern: RegExp, timeoutMs?: number): Promise<string>;
  finish(): Promise<{ code: number; output: string }>;
};

/** Runs `logs …` on a pseudo-terminal (util-linux `script`), like a person at the host. */
export function terminal(host: Host, args: string[]): Terminal {
  const env = { ...inheritedEnv(), PATH: `${host.bin}:/usr/bin:/bin`, DOCKER_SOCKET: host.socket, LOG_LEVEL: "error", TERM: "dumb" };
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const command = [Deno.execPath(), ...DENO_ARGS, "logs", ...args].map(quote).join(" ");
  const child = new Deno.Command("script", {
    args: ["-qfec", command, "/dev/null"],
    cwd: host.dir,
    env,
    clearEnv: true,
    stdin: "piped",
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  const writer = child.stdin.getWriter();
  let output = "";
  let consumed = 0;
  const reading = (async () => {
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) output += chunk;
  })();
  return {
    async send(line) {
      await writer.write(encoder.encode(`${line}\n`));
    },
    async expect(pattern, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const fresh = output.slice(consumed).replaceAll("\r", "");
        const match = pattern.exec(fresh);
        if (match) {
          consumed = output.length;
          return fresh;
        }
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${pattern}; got:\n${fresh}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    async finish() {
      await writer.close().catch(() => {});
      const { code } = await child.status;
      await reading;
      return { code, output: output.replaceAll("\r", "") };
    },
  };
}

export type SyncBody = {
  revision: number;
  reviewDestination?: string;
  coverage: unknown;
  sources: { id: string; kind?: string; name?: string; state?: string; access: string; grant?: string; approval?: string }[];
  captures: { session: string; state: string; reason?: string; drops?: { epoch: string; count: number } }[];
};
export type SyncRequest = { authorization: string | null; body: SyncBody };
export type CaptureSession = {
  source: string;
  session: string;
  grant: string;
  mode?: "debug" | "always";
  startedAt: number;
  until: number | null;
  leaseUntil?: number;
};
export type BatchRecord = {
  time: number | null;
  stream: string;
  severity: string;
  message: string;
  truncated: boolean;
  position?: string;
  historical?: boolean;
  meta?: { unit?: string | null; boot?: string | null; priority?: number | null; messageId?: string | null };
};
export type BatchBody = { batch: string; session: string; source: string; dropped: number; gap?: string; records: BatchRecord[] };

export type DaemonOptions = {
  token?: string;
  destinationPath?: string;
  /** The first N inventory syncs fail with 503, like a server restart. */
  failSyncs?: number;
  /** Sessions the fake server returns on each sync. */
  sessions?: (sync: SyncBody) => CaptureSession[];
  /** Delay sending the response after the fake server has granted the lease. */
  syncResponseDelayMs?: number;
  review?: (request: Request) => Response | Promise<Response>;
  attentionPositions?: boolean;
  captureDrops?: boolean;
  /** HTTP status for an upload; default 200. Every upload is recorded either way. */
  batchStatus?: (body: BatchBody, attempt: number) => number;
};

export type Daemon = {
  serverUrl: string;
  syncs: SyncRequest[];
  /** Every upload attempt, including retries and rejected ones. */
  uploads: BatchBody[];
  waitForSync(match: (s: SyncRequest) => boolean): Promise<SyncRequest>;
  waitFor(condition: () => boolean, message: string, timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
};

/** Accepted records in upload order, each batch counted once (the server deduplicates retries). */
export function accepted(daemon: Daemon, status: (body: BatchBody) => boolean = () => true): BatchRecord[] {
  const seen = new Set<string>();
  return daemon.uploads.filter((b) => status(b) && !seen.has(b.batch) && seen.add(b.batch)).flatMap((b) => b.records);
}

/** Runs the agent daemon against a fake Servomon server. */
export function startDaemon(host: Host, options: DaemonOptions = {}): Daemon {
  const syncs: SyncRequest[] = [];
  const uploads: BatchBody[] = [];
  const attempts = new Map<string, number>();
  let failuresLeft = options.failSyncs ?? 0;
  const destinationPath = options.destinationPath ?? "";
  host.server.handle(async (req) => {
    const path = new URL(req.url).pathname.slice(destinationPath.length);
    if (path === "/api/logs/access-review" && req.method === "POST" && options.review) return await options.review(req);
    if (path === "/api/logs/sync" && req.method === "POST") {
      const body: SyncBody = await req.json();
      if (failuresLeft > 0) {
        failuresLeft--;
        return new Response(null, { status: 503 });
      }
      let sessions: CaptureSession[];
      try {
        sessions = options.sessions?.(body) ?? [];
      } catch {
        return new Response(null, { status: 503 });
      }
      syncs.push({ authorization: req.headers.get("authorization"), body });
      const syncedAt = Date.now();
      if (options.syncResponseDelayMs) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, options.syncResponseDelayMs);
        await promise;
      }
      return Response.json({ syncedAt, revision: body.revision, sessions, attentionPositions: options.attentionPositions, captureDrops: options.captureDrops });
    }
    if (path === "/api/logs/batch" && req.method === "POST") {
      const body: BatchBody = await req.json();
      const attempt = (attempts.get(body.batch) ?? 0) + 1;
      attempts.set(body.batch, attempt);
      uploads.push(body);
      const status = options.batchStatus?.(body, attempt) ?? 200;
      return status === 200 ? Response.json({ accepted: body.records.length, duplicate: attempt > 1 }) : new Response(null, { status });
    }
    await req.body?.cancel();
    return new Response(null, { status: path === "/api/metrics" ? 200 : 503 });
  });
  const serverUrl = `${host.server.url}${destinationPath}`;
  const probe = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const localPort = (probe.addr as Deno.NetAddr).port;
  probe.close();
  const daemon = new Deno.Command(Deno.execPath(), {
    args: DENO_ARGS,
    cwd: host.dir,
    env: {
      ...inheritedEnv(),
      PATH: `${host.bin}:/usr/bin:/bin`,
      DOCKER_SOCKET: host.socket,
      SERVER_URL: serverUrl,
      AGENT_TOKEN: options.token ?? "agent-token-for-test",
      NAME: "test-host",
      PORT: String(localPort),
      LOG_LEVEL: "error",
    },
    clearEnv: true,
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  async function waitFor(condition: () => boolean, message: string, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (condition()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out: ${message}`);
  }
  return {
    serverUrl,
    syncs,
    uploads,
    waitFor,
    async waitForSync(match) {
      await waitFor(() => syncs.some(match), `no matching sync; got ${JSON.stringify(syncs)}`);
      return syncs.find(match)!;
    },
    async stop() {
      daemon.kill("SIGTERM");
      await daemon.status;
      host.server.handle(undefined);
    },
  };
}
