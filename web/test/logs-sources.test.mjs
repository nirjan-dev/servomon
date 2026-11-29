// Log source catalog through the production server's public interfaces:
// enrolled agents sync the sources their host lists (POST /api/logs/sync,
// agent-only); operators read the catalog (GET /api/logs/sources).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { BASIC, bearer, call, enrollAgent, startServer } from "./helpers/server.mjs";

const ENGINE = "0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0";
const sourceId = (char) => `docker:${ENGINE}/${char.repeat(64)}`;
const source = (char, name, overrides = {}) => ({ id: sourceId(char), kind: "docker", name, state: "running", access: "list", ...overrides });
const inventory = (sources, overrides = {}) => ({ revision: 1, coverage: { docker: { status: "ok" } }, sources, ...overrides });

let server;
let base;

before(async () => {
  server = await startServer();
  base = server.base;
});

after(async () => {
  await server?.stop();
});

async function sync(token, body) {
  return call(base, "/api/logs/sync", { method: "POST", auth: bearer(token), json: body });
}

async function catalog() {
  const res = await call(base, "/api/logs/sources", { auth: BASIC });
  assert.equal(res.status, 200);
  return res;
}

const systemIn = (res, system) => res.body.systems.find((s) => s.system === system);

test("an enrolled agent syncs its listed sources and operators see them under its system", async () => {
  const agent = await enrollAgent(base, "cat-a");
  const sent = inventory([source("a", "proxy"), source("b", "backup", { state: "exited" })]);
  const res = await sync(agent.token, sent);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.revision, 1, "the server acknowledges the synced revision");

  const listed = await catalog();
  assert.match(listed.headers.get("cache-control") ?? "", /no-store/);
  const entry = systemIn(listed, "cat-a");
  assert.deepEqual(entry.coverage, { docker: { status: "ok" } });
  assert.equal(typeof entry.syncedAt, "number");
  assert.deepEqual(
    entry.sources.map((s) => [s.id, s.kind, s.name, s.state, s.access]),
    [
      [sourceId("b"), "docker", "backup", "exited", "list"],
      [sourceId("a"), "docker", "proxy", "running", "list"],
    ],
  );
});

test("only enrolled agents can sync: anonymous callers get 401 and operators 403", async () => {
  const body = inventory([source("a", "proxy")]);
  assert.equal((await call(base, "/api/logs/sync", { method: "POST", json: body })).status, 401);
  assert.equal((await call(base, "/api/logs/sync", { method: "POST", auth: bearer("not-a-token"), json: body })).status, 401);
  assert.equal((await call(base, "/api/logs/sync", { method: "POST", auth: BASIC, json: body })).status, 403);
});

test("agents cannot read the catalog, and anonymous callers cannot either", async () => {
  const agent = await enrollAgent(base, "cat-reader");
  assert.equal((await call(base, "/api/logs/sources", { auth: bearer(agent.token) })).status, 401);
  assert.equal((await call(base, "/api/logs/sources")).status, 401);
});

test("sync accepts only bounded metadata: extra fields, hidden sources and bad identities are rejected", async () => {
  const agent = await enrollAgent(base, "cat-strict");
  const rejected = [
    ["labels on a source", inventory([{ ...source("a", "proxy"), labels: { team: "x" } }])],
    ["a command line", inventory([{ ...source("a", "proxy"), command: "nginx -g daemon off;" }])],
    ["a log sample", inventory([source("a", "proxy")], { sample: "GET / 200" })],
    ["a hidden source", inventory([source("a", "proxy", { access: "hidden" })])],
    ["a short container ID", inventory([source("a", "proxy", { id: `docker:${ENGINE}/abcdef123456` })])],
    ["a duplicate source", inventory([source("a", "proxy"), source("a", "proxy-2")])],
    ["control characters in a name", inventory([source("a", "proxy\u001b[31m")])],
    ["another system's name", { ...inventory([source("a", "proxy")]), system: "cat-a" }],
    ["too many sources", inventory(Array.from({ length: 1001 }, (_, i) => source("a", `c${i}`, { id: `docker:${ENGINE}/${i.toString(16).padStart(64, "0")}` })))],
  ];
  for (const [label, body] of rejected) {
    const res = await sync(agent.token, body);
    assert.ok(res.status === 400 || res.status === 413, `${label}: got ${res.status}`);
  }
  const huge = await sync(agent.token, JSON.stringify({ ...inventory([]), padding: "x".repeat(600 * 1024) }));
  assert.equal(huge.status, 413);
  assert.deepEqual(systemIn(await catalog(), "cat-strict"), { system: "cat-strict", syncedAt: null, coverage: null, sources: [] });
});

test("one system cannot sync inventory for another", async () => {
  const a = await enrollAgent(base, "cross-a");
  const b = await enrollAgent(base, "cross-b");
  assert.equal((await sync(a.token, inventory([source("a", "a-proxy")]))).status, 200);
  assert.equal((await sync(b.token, inventory([source("b", "b-db")]))).status, 200);
  // A's later sync, whatever it contains, only ever replaces A's catalog.
  assert.equal((await sync(a.token, inventory([source("c", "a-new")], { revision: 2 }))).status, 200);
  const listed = await catalog();
  assert.deepEqual(systemIn(listed, "cross-a").sources.map((s) => s.name), ["a-new"]);
  assert.deepEqual(systemIn(listed, "cross-b").sources.map((s) => s.name), ["b-db"]);
});

test("a later sync replaces the catalog, so sources the host hid disappear", async () => {
  const agent = await enrollAgent(base, "cat-hide");
  await sync(agent.token, inventory([source("a", "proxy"), source("b", "db")]));
  await sync(agent.token, inventory([source("b", "db")], { revision: 2 }));
  assert.deepEqual(systemIn(await catalog(), "cat-hide").sources.map((s) => s.name), ["db"]);
});

test("a host whose Docker engine cannot be listed reports inventory unavailable, not an empty catalog", async () => {
  const agent = await enrollAgent(base, "cat-nodocker");
  const res = await sync(agent.token, inventory([], { coverage: { docker: { status: "unavailable", reason: "denied" } } }));
  assert.equal(res.status, 200);
  const entry = systemIn(await catalog(), "cat-nodocker");
  assert.deepEqual(entry.coverage, { docker: { status: "unavailable", reason: "denied" } });
  assert.equal(typeof entry.syncedAt, "number");
});

test("syncing log sources does not refresh metric freshness", async () => {
  const agent = await enrollAgent(base, "cat-fresh");
  assert.equal((await sync(agent.token, inventory([source("a", "proxy")]))).status, 200);
  const agents = await call(base, "/api/agents", { auth: BASIC });
  assert.equal(agents.body.find((a) => a.system === "cat-fresh").lastSeenAt, null);
});

test("removing an agent stops its syncs and hides its old inventory; deleting the system erases it", async () => {
  const agent = await enrollAgent(base, "cat-gone");
  await sync(agent.token, inventory([source("a", "proxy")]));
  assert.equal((await call(base, `/api/agents/${agent.agentId}`, { method: "DELETE", auth: BASIC })).status, 200);
  assert.equal((await sync(agent.token, inventory([source("a", "proxy")]))).status, 401);
  assert.equal(systemIn(await catalog(), "cat-gone"), undefined);

  // A new enrollment under the same name starts empty: no inherited sources.
  const again = await enrollAgent(base, "cat-gone");
  assert.deepEqual(systemIn(await catalog(), "cat-gone").sources, []);
  await sync(again.token, inventory([source("b", "db")]));
  assert.equal((await call(base, "/api/systems/cat-gone", { method: "DELETE", auth: BASIC })).status, 200);
  const reenrolled = await enrollAgent(base, "cat-gone");
  assert.deepEqual(systemIn(await catalog(), "cat-gone"), { system: "cat-gone", syncedAt: null, coverage: null, sources: [] });
  assert.ok(reenrolled.token);
});

test("an agent syncs systemd unit and kernel journal sources alongside Docker, rejecting templates", async () => {
  const machine = "11223344556677889900aabbccddeeff";
  const agent = await enrollAgent(base, "cat-journal");
  const unit = {
    id: `journal:${machine}/backup.service`,
    kind: "journal",
    name: "backup.service",
    state: "inactive",
    access: "capture",
    grant: "grant-backup-0001",
  };
  const kernel = {
    id: `journal:${machine}/kernel`,
    kind: "journal",
    name: "kernel",
    state: "active",
    access: "timed",
    grant: "grant-kernel-0001",
  };
  const res = await sync(agent.token, {
    revision: 1,
    coverage: { docker: { status: "unavailable", reason: "denied" }, journal: { status: "ok" } },
    sources: [unit, kernel],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const entry = systemIn(await catalog(), "cat-journal");
  assert.deepEqual(entry.coverage, { docker: { status: "unavailable", reason: "denied" }, journal: { status: "ok" } });
  assert.deepEqual(
    entry.sources.map((s) => [s.id, s.kind, s.name, s.state, s.access, s.debugMinutes]),
    [
      [unit.id, "journal", "backup.service", "inactive", "capture", [15, 60, 240]],
      [kernel.id, "journal", "kernel", "active", "timed", [15, 60]],
    ],
  );

  // Uninstantiated templates are not instances.
  const template = await sync(agent.token, {
    revision: 2,
    coverage: { docker: { status: "ok" }, journal: { status: "ok" } },
    sources: [{ ...unit, id: `journal:${machine}/getty@.service`, name: "getty@.service", access: "list", grant: undefined }],
  });
  assert.equal(template.status, 400);
});
