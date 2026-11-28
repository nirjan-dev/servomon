// Production-server harness for log monitoring suites (not a test file).
// Spawns the built server (`pnpm build` first) on a random port with an
// isolated SERVOMON_DATA_DIR and test operator credentials, and enrolls
// agents through the public enrollment flow. Each suite gets its own server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const OPERATOR = { user: "testop", pass: "t3st-op-secret" };
export const BASIC = "Basic " + Buffer.from(`${OPERATOR.user}:${OPERATOR.pass}`).toString("base64");
export const bearer = (token) => `Bearer ${token}`;
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const webDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Starts the production server. Returns { base, dataDir, stop({ keepData }), advanceClock(ms) }.
 * `env` adds or overrides server environment variables; `dataDir` reuses a previous
 * run's data (a restart). The server's Date.now runs on a test clock that
 * `advanceClock` moves forward (the offset persists in dataDir across restarts).
 * DEBUG_SERVER=1 streams its output.
 */
export async function startServer({ env = {}, dataDir: reuse } = {}) {
  const entry = join(webDir, ".output", "server", "index.mjs");
  await access(entry).catch(() => {
    throw new Error(`built server not found at ${entry}; run 'pnpm build' first`);
  });
  const dataDir = reuse ?? (await mkdtemp(join(tmpdir(), "servomon-test-")));
  const clockFile = join(dataDir, "clock-offset");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let exited = null;
  const child = spawn(process.execPath, ["--import", join(webDir, "test", "helpers", "clock.mjs"), entry], {
    cwd: dataDir,
    env: {
      ...process.env,
      PORT: String(port),
      NITRO_PORT: String(port),
      HOST: "127.0.0.1",
      NITRO_HOST: "127.0.0.1",
      NUXT_BASIC_AUTH_ENABLED: "true",
      NUXT_BASIC_AUTH_USERS: `${OPERATOR.user}:${OPERATOR.pass}`,
      SERVOMON_DATA_DIR: join(dataDir, "data"),
      SERVOMON_TEST_CLOCK_FILE: clockFile,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (process.env.DEBUG_SERVER) {
    child.stdout.on("data", (d) => process.stdout.write(`[srv:out] ${d}`));
    child.stderr.on("data", (d) => process.stderr.write(`[srv:err] ${d}`));
  } else {
    child.stdout.resume();
    child.stderr.resume();
  }
  child.on("exit", (code, signal) => {
    exited = { code, signal };
  });
  const started = Date.now();
  for (;;) {
    try {
      const res = await fetch(`${base}/api/sytems`);
      await res.text().catch(() => {});
      break;
    } catch {
      if (exited) throw new Error(`server exited during boot: ${JSON.stringify(exited)}`);
      if (Date.now() - started > 60_000) throw new Error("server did not boot within 60s");
      await sleep(250);
    }
  }
  return {
    base,
    dataDir,
    async advanceClock(ms) {
      const current = Number(await readFile(clockFile, "utf8").catch(() => "0")) || 0;
      await writeFile(clockFile, String(current + ms));
      // The server rereads the offset at most every 50 ms.
      await sleep(120);
    },
    async stop({ keepData = false } = {}) {
      if (!exited) {
        child.kill("SIGTERM");
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 5000);
          child.on("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (!keepData) await rm(dataDir, { recursive: true, force: true });
    },
  };
}

/** Enrolls `system` through request → operator approval → token collection. Returns { agentId, system, token }. */
export async function enrollAgent(base, system) {
  const id = `test-${system}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const collectorSecret = `test-collector-secret-${id}`;
  const request = await fetch(`${base}/api/enroll/request`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ system, agentId: id, fingerprint: `fp-${id}`, collectorSecret }),
  });
  assert.equal(request.status, 200, `enroll request for ${system}`);
  const { code } = await request.json();
  const approve = await fetch(`${base}/api/enroll/approve`, {
    method: "POST",
    headers: { authorization: BASIC, "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  assert.equal(approve.status, 200, `operator approves ${system}`);
  const poll = await fetch(`${base}/api/enroll/${code}`, { headers: { authorization: bearer(collectorSecret) } });
  assert.equal(poll.status, 200, `agent ${system} collects its token`);
  return poll.json();
}

/** JSON request helper: returns { status, headers, body } (body parsed when JSON). */
export async function call(base, path, { method = "GET", auth, json, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(json !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: json === undefined ? undefined : typeof json === "string" ? json : JSON.stringify(json),
  });
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, body };
}
