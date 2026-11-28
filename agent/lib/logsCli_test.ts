// Drives `servomon-agent logs …` as a separate process, the way a host owner
// runs it: from an install directory, as the invoking user, against a Docker
// engine on a Unix socket. A fake engine stands in for Docker so the
// containers, states and failures are deterministic.
import { assert, assertEquals } from "@std/assert";

const MAIN = new URL("../main.ts", import.meta.url).pathname;
// Local runs may need an alternative import map (see agent tests in CI).
const DENO_CONFIG = Deno.env.get("SERVOMON_TEST_DENO_CONFIG");
const ENGINE_ID = "0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0";
const PROXY_ID = "a".repeat(64);
const BACKUP_ID = "b".repeat(64);
const DB_ID = "c".repeat(64);

type FakeContainer = { Id: string; Names: string[]; State: string; Labels?: Record<string, string>; Command?: string };

const CONTAINERS: FakeContainer[] = [
  { Id: PROXY_ID, Names: ["/proxy"], State: "running", Labels: { secret: "label-value" }, Command: "nginx -g daemon off;" },
  { Id: BACKUP_ID, Names: ["/backup"], State: "exited", Command: "backup.sh --password hunter2" },
  { Id: DB_ID, Names: ["/db"], State: "running" },
];

const sourceId = (containerId: string) => `docker:${ENGINE_ID}/${containerId}`;

/** Minimal Docker Engine over a Unix socket: /info and /containers/json. */
function fakeEngine(path: string, state: { containers: FakeContainer[] }) {
  const listener = Deno.listen({ transport: "unix", path });
  const conns = new Set<Deno.Conn>();
  const served = (async () => {
    for await (const conn of listener) {
      conns.add(conn);
      (async () => {
        try {
          const buffer = new Uint8Array(8192);
          let request = "";
          while (!request.includes("\r\n\r\n")) {
            const n = await conn.read(buffer);
            if (n === null) return;
            request += new TextDecoder().decode(buffer.subarray(0, n));
          }
          const target = request.split(" ")[1] ?? "";
          const path = target.replace(/^\/v[\d.]+/, "");
          let body = '{"message":"page not found"}';
          let status = "404 Not Found";
          if (path === "/info") {
            body = JSON.stringify({ ID: ENGINE_ID, Name: "fake-engine" });
            status = "200 OK";
          } else if (path.startsWith("/containers/json") && path.includes("all=1")) {
            body = JSON.stringify(state.containers);
            status = "200 OK";
          }
          const bytes = new TextEncoder().encode(body);
          await conn.write(new TextEncoder().encode(
            `HTTP/1.0 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${bytes.length}\r\n\r\n`,
          ));
          await conn.write(bytes);
        } catch {
          // client went away
        } finally {
          conns.delete(conn);
          try {
            conn.close();
          } catch {
            // already closed
          }
        }
      })();
    }
  })().catch(() => {});
  return {
    async close() {
      listener.close();
      for (const conn of conns) {
        try {
          conn.close();
        } catch {
          // already closed
        }
      }
      await served;
    },
  };
}

type ConnectionCounter = { url: string; count(): number; close(): Promise<void> };

/** Counts TCP connections, standing in for a Servomon server that must never be contacted. */
function connectionCounter(): ConnectionCounter {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  let connections = 0;
  const accepted = (async () => {
    for await (const conn of listener) {
      connections++;
      conn.close();
    }
  })().catch(() => {});
  return {
    url: `http://127.0.0.1:${(listener.addr as Deno.NetAddr).port}`,
    count: () => connections,
    async close() {
      listener.close();
      await accepted;
    },
  };
}

type Host = {
  dir: string;
  socket: string;
  bin: string;
  engine: { containers: FakeContainer[] };
  server: ConnectionCounter;
};

const INHERITED_ENV = ["HOME", "DENO_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_USE_ENV_PROXY"];

/** Install-like directory with an unenrolled .env, a fake engine and a sudo trap on PATH. */
async function withHost(run: (host: Host) => Promise<void>) {
  const root = await Deno.makeTempDir({ prefix: "servomon-logs-" });
  const dir = `${root}/install`;
  const bin = `${root}/bin`;
  await Deno.mkdir(dir);
  await Deno.mkdir(bin);
  const socket = `${root}/docker.sock`;
  const engine = { containers: [...CONTAINERS] };
  const docker = fakeEngine(socket, engine);
  const server = connectionCounter();
  // Any sudo attempt leaves a marker instead of prompting.
  await Deno.writeTextFile(`${bin}/sudo`, `#!/bin/sh\ntouch '${root}/sudo-was-called'\nexit 1\n`, { mode: 0o755 });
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
    await docker.close();
    await server.close();
    await Deno.remove(root, { recursive: true });
  }
}

type CliResult = { code: number; stdout: string; stderr: string };

async function cli(host: Host, args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  const env: Record<string, string> = {};
  for (const key of INHERITED_ENV) {
    const value = Deno.env.get(key);
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    PATH: `${host.bin}:/usr/bin:/bin`,
    DOCKER_SOCKET: host.socket,
    LOG_LEVEL: "error",
    ...extraEnv,
  });
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--unstable-unsafe-proto", ...(DENO_CONFIG ? ["--config", DENO_CONFIG] : []), MAIN, "logs", ...args],
    cwd: host.dir,
    env,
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

/** The scan table row for one source, split on runs of 2+ spaces. */
function row(stdout: string, id: string): string[] | undefined {
  const line = stdout.split("\n").find((l) => l.includes(id));
  return line?.trim().split(/\s{2,}/);
}

Deno.test("logs scan lists every Docker container, including stopped ones, as Hidden without enrolling or uploading", async () => {
  await withHost(async (host) => {
    const result = await cli(host, ["scan"]);
    assertEquals(result.code, 0, result.stderr);
    assertEquals(row(result.stdout, sourceId(PROXY_ID)), ["proxy", "docker", "running", "Hidden", sourceId(PROXY_ID)]);
    assertEquals(row(result.stdout, sourceId(BACKUP_ID)), ["backup", "docker", "exited", "Hidden", sourceId(BACKUP_ID)]);
    assertEquals(row(result.stdout, sourceId(DB_ID)), ["db", "docker", "running", "Hidden", sourceId(DB_ID)]);
    assert(!result.stdout.includes("hunter2") && !result.stdout.includes("label-value"), "scan shows metadata only");
    // A scan alone publishes nothing and enrolls nothing.
    assertEquals(await Deno.readTextFile(`${host.dir}/.env`), `SERVER_URL=${host.server.url}\nNAME=test-host\n`);
    assertEquals([...Deno.readDirSync(host.dir)].map((e) => e.name), [".env"]);
  });
});

Deno.test("logs scan reports Docker inventory unavailable instead of an empty list, without prompting", async () => {
  await withHost(async (host) => {
    await Deno.chmod(host.socket, 0o000);
    const denied = await cli(host, ["scan"]);
    assertEquals(denied.code, 0, denied.stderr);
    assert(denied.stdout.includes("Docker inventory unavailable"), denied.stdout);
    assert(denied.stdout.includes("permission denied"), denied.stdout);
    assert(!denied.stdout.includes("0 containers"), "an unreadable engine is not an empty one");

    const missing = await cli(host, ["scan"], { DOCKER_SOCKET: `${host.dir}/no-such.sock` });
    assertEquals(missing.code, 0, missing.stderr);
    assert(missing.stdout.includes("Docker inventory unavailable"), missing.stdout);
  });
});

Deno.test("logs share --list-only previews and applies one source; others stay Hidden", async () => {
  await withHost(async (host) => {
    const shared = await cli(host, ["share", sourceId(PROXY_ID), "--list-only"]);
    assertEquals(shared.code, 0, shared.stderr);
    assert(/Hidden\s+->\s+List only\s+proxy/.test(shared.stdout), shared.stdout);
    assert(shared.stdout.includes(host.server.url), "preview names the destination server");

    const scan = await cli(host, ["scan"]);
    assertEquals(row(scan.stdout, sourceId(PROXY_ID))?.[3], "List only");
    assertEquals(row(scan.stdout, sourceId(BACKUP_ID))?.[3], "Hidden");
    assertEquals(row(scan.stdout, sourceId(DB_ID))?.[3], "Hidden");

    const status = await cli(host, ["status"]);
    assertEquals(status.code, 0, status.stderr);
    assertEquals(row(status.stdout, sourceId(PROXY_ID))?.slice(0, 3), ["proxy", "docker", "List only"]);
    assertEquals(row(status.stdout, sourceId(DB_ID)), undefined, "status lists only sources with local policy");
    assert(/sync pending/i.test(status.stdout), status.stdout);
  });
});

Deno.test("logs share requires an explicit level and rejects a batch with any unknown source, changing nothing", async () => {
  await withHost(async (host) => {
    const noLevel = await cli(host, ["share", sourceId(PROXY_ID)]);
    assertEquals(noLevel.code, 1);
    assert(noLevel.stderr.includes("--list-only"), noLevel.stderr);

    const gone = sourceId("d".repeat(64));
    const partial = await cli(host, ["share", sourceId(PROXY_ID), gone, "--list-only"]);
    assertEquals(partial.code, 1);
    assert(partial.stderr.includes(gone), partial.stderr);
    assert(partial.stderr.includes("Nothing was changed"), partial.stderr);

    const byName = await cli(host, ["share", "proxy", "--list-only"]);
    assertEquals(byName.code, 1, "a display name is not a source ID");

    const scan = await cli(host, ["scan"]);
    assertEquals(row(scan.stdout, sourceId(PROXY_ID))?.[3], "Hidden");
  });
});

Deno.test("logs remove works from stored identity while Docker is unavailable, and a later scan cannot unhide it", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), sourceId(BACKUP_ID), "--list-only"])).code, 0);
    await Deno.chmod(host.socket, 0o000);
    const removed = await cli(host, ["remove", sourceId(PROXY_ID)]);
    assertEquals(removed.code, 0, removed.stderr);
    assert(/List only\s+->\s+Hidden\s+proxy/.test(removed.stdout), removed.stdout);
    await Deno.chmod(host.socket, 0o755);

    const scan = await cli(host, ["scan"]);
    assertEquals(row(scan.stdout, sourceId(PROXY_ID))?.[3], "Hidden");
    assertEquals(row(scan.stdout, sourceId(BACKUP_ID))?.[3], "List only");
    // Scanning again still doesn't bring it back.
    assertEquals(row((await cli(host, ["scan"])).stdout, sourceId(PROXY_ID))?.[3], "Hidden");

    const unknown = await cli(host, ["remove", sourceId(DB_ID)]);
    assertEquals(unknown.code, 1, "removing a source that was never shared is rejected as a likely typo");
  });
});

type Terminal = {
  send(line: string): Promise<void>;
  expect(pattern: RegExp, timeoutMs?: number): Promise<string>;
  finish(): Promise<{ code: number; output: string }>;
};

/** Runs `logs …` on a pseudo-terminal (util-linux `script`), like a person at the host. */
function terminal(host: Host, args: string[]): Terminal {
  const env: Record<string, string> = {};
  for (const key of INHERITED_ENV) {
    const value = Deno.env.get(key);
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, { PATH: `${host.bin}:/usr/bin:/bin`, DOCKER_SOCKET: host.socket, LOG_LEVEL: "error", TERM: "dumb" });
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const command = [Deno.execPath(), "run", "-A", "--unstable-unsafe-proto", ...(DENO_CONFIG ? ["--config", DENO_CONFIG] : []), MAIN, "logs", ...args]
    .map(quote).join(" ");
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
      await writer.write(new TextEncoder().encode(`${line}\n`));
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

Deno.test("logs manage: find a source, mark it List only, review the preview and apply", async () => {
  await withHost(async (host) => {
    const term = terminal(host, ["manage"]);
    const listing = await term.expect(/logs> $/);
    assert(/1\s+Hidden\s+backup/.test(listing) && /3\s+Hidden\s+proxy/.test(listing), listing);
    await term.send("find prox");
    const filtered = await term.expect(/logs> $/);
    assert(filtered.includes("proxy") && !/\bbackup\b/.test(filtered.split("find prox")[1] ?? filtered), filtered);
    await term.send("list 3");
    await term.expect(/logs> $/);
    await term.send("apply");
    const preview = await term.expect(/\[y\/N\] $/);
    assert(/Hidden\s+->\s+List only\s+proxy/.test(preview), preview);
    assert(preview.includes(host.server.url), preview);
    await term.send("y");
    const { code, output } = await term.finish();
    assertEquals(code, 0, output);
    assert(output.includes("Applied locally"), output);

    const scan = await cli(host, ["scan"]);
    assertEquals(row(scan.stdout, sourceId(PROXY_ID))?.[3], "List only");
    assertEquals(row(scan.stdout, sourceId(BACKUP_ID))?.[3], "Hidden");
  });
});

Deno.test("logs manage: cancelling, or declining the preview, changes nothing", async () => {
  await withHost(async (host) => {
    const quit = terminal(host, ["manage"]);
    await quit.expect(/logs> $/);
    await quit.send("list 1 2 3");
    await quit.expect(/logs> $/);
    await quit.send("quit");
    assertEquals((await quit.finish()).code, 0);

    const declined = terminal(host, ["manage"]);
    await declined.expect(/logs> $/);
    await declined.send("list 1");
    await declined.expect(/logs> $/);
    await declined.send("apply");
    await declined.expect(/\[y\/N\] $/);
    await declined.send("");
    assertEquals((await declined.finish()).code, 0);

    const status = await cli(host, ["status"]);
    assert(status.stdout.includes("No log sources are shared"), status.stdout);
  });
});

Deno.test("logs manage rejects a stale selection: replaced container or concurrent change applies nothing", async () => {
  await withHost(async (host) => {
    // The proxy container is recreated (same name, new ID) while the picker is open.
    const replaced = terminal(host, ["manage"]);
    await replaced.expect(/logs> $/);
    await replaced.send("list 2 3");
    await replaced.expect(/logs> $/);
    host.engine.containers = host.engine.containers.map((c) => c.Id === PROXY_ID ? { ...c, Id: "e".repeat(64) } : c);
    await replaced.send("apply");
    await replaced.expect(/\[y\/N\] $/);
    await replaced.send("y");
    const first = await replaced.finish();
    assertEquals(first.code, 1, first.output);
    assert(first.output.includes("no longer on this engine") && first.output.includes("Nothing was changed"), first.output);
    const afterReplace = await cli(host, ["scan"]);
    assertEquals(row(afterReplace.stdout, sourceId(DB_ID))?.[3], "Hidden", "no partial grant");
    assertEquals(row(afterReplace.stdout, sourceId("e".repeat(64)))?.[3], "Hidden", "the replacement does not inherit");

    // Another manager applies a change between this preview and its apply.
    const raced = terminal(host, ["manage"]);
    await raced.expect(/logs> $/);
    await raced.send("list 2");
    await raced.expect(/logs> $/);
    assertEquals((await cli(host, ["share", sourceId(BACKUP_ID), "--list-only"])).code, 0);
    await raced.send("apply");
    await raced.expect(/\[y\/N\] $/);
    await raced.send("y");
    const second = await raced.finish();
    assertEquals(second.code, 1, second.output);
    assert(second.output.includes("changed since this preview"), second.output);
    const afterRace = await cli(host, ["scan"]);
    assertEquals(row(afterRace.stdout, sourceId(DB_ID))?.[3], "Hidden");
    assertEquals(row(afterRace.stdout, sourceId(BACKUP_ID))?.[3], "List only");
  });
});

Deno.test("logs manage refuses to run without a terminal", async () => {
  await withHost(async (host) => {
    const result = await cli(host, ["manage"]);
    assertEquals(result.code, 1);
    assert(result.stderr.includes("logs share"), result.stderr);
  });
});

type SyncBody = { revision: number; coverage: unknown; sources: unknown[] };
type SyncRequest = { authorization: string | null; body: SyncBody };

type Daemon = {
  waitForSync(match: (s: SyncRequest) => boolean): Promise<SyncRequest>;
  stop(): Promise<void>;
};

/**
 * Runs the agent daemon against a fake Servomon server. `failSyncs` makes the
 * first N inventory syncs fail with 503, like a server restart.
 */
function startDaemon(host: Host, { failSyncs = 0 } = {}): Daemon {
  const syncs: SyncRequest[] = [];
  let failuresLeft = failSyncs;
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/api/logs/sync" && req.method === "POST") {
      const body: SyncBody = await req.json();
      if (failuresLeft > 0) {
        failuresLeft--;
        return new Response(null, { status: 503 });
      }
      syncs.push({ authorization: req.headers.get("authorization"), body });
      return Response.json({ syncedAt: Date.now(), revision: body.revision });
    }
    await req.body?.cancel();
    return new Response(null, { status: path === "/api/metrics" ? 200 : 503 });
  });
  const probe = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const localPort = (probe.addr as Deno.NetAddr).port;
  probe.close();
  const env: Record<string, string> = {};
  for (const key of INHERITED_ENV) {
    const value = Deno.env.get(key);
    if (value !== undefined) env[key] = value;
  }
  const daemon = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--unstable-unsafe-proto", ...(DENO_CONFIG ? ["--config", DENO_CONFIG] : []), MAIN],
    cwd: host.dir,
    env: {
      ...env,
      PATH: `${host.bin}:/usr/bin:/bin`,
      DOCKER_SOCKET: host.socket,
      SERVER_URL: `http://127.0.0.1:${server.addr.port}`,
      AGENT_TOKEN: "agent-token-for-test",
      NAME: "test-host",
      PORT: String(localPort),
      LOG_LEVEL: "error",
    },
    clearEnv: true,
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  return {
    async waitForSync(match) {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const found = syncs.find(match);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`no matching sync; got ${JSON.stringify(syncs)}`);
    },
    async stop() {
      daemon.kill("SIGTERM");
      await daemon.status;
      await server.shutdown();
    },
  };
}

Deno.test("the running agent syncs only listed sources' metadata to its own route, and follows local changes promptly", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--list-only"])).code, 0);
    const daemon = startDaemon(host);
    try {
      const first = await daemon.waitForSync(() => true);
      assertEquals(first.authorization, "Bearer agent-token-for-test");
      assertEquals(first.body, {
        revision: 1,
        coverage: { docker: { status: "ok" } },
        sources: [{ id: sourceId(PROXY_ID), kind: "docker", name: "proxy", state: "running", access: "list" }],
      });
      let status = "";
      for (let i = 0; i < 50 && !status.includes("up to date"); i++) {
        status = (await cli(host, ["status"])).stdout;
        if (!status.includes("up to date")) await new Promise((r) => setTimeout(r, 100));
      }
      assert(status.includes("Dashboard: up to date"), status);

      // Removal applies while Docker is unreadable and reaches the server without waiting for a heartbeat.
      await Deno.chmod(host.socket, 0o000);
      const removedAt = Date.now();
      assertEquals((await cli(host, ["remove", sourceId(PROXY_ID)])).code, 0);
      const second = await daemon.waitForSync((s) => s.body.revision === 2);
      assert(Date.now() - removedAt < 10_000, "a local change syncs within seconds");
      assertEquals(second.body, { revision: 2, coverage: { docker: { status: "unavailable", reason: "denied" } }, sources: [] });
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("a removal made while the server was failing reaches it within seconds of recovery", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--list-only"])).code, 0);
    const daemon = startDaemon(host, { failSyncs: 1 });
    try {
      assertEquals((await cli(host, ["remove", sourceId(PROXY_ID)])).code, 0);
      const startedAt = Date.now();
      const synced = await daemon.waitForSync(() => true);
      assertEquals(synced.body.revision, 2);
      assert(Date.now() - startedAt < 15_000, "retries back off from seconds, not the minute heartbeat");
      assertEquals(synced.body.sources, []);
    } finally {
      await daemon.stop();
    }
  });
});
