import test from "node:test";
import assert from "node:assert/strict";
import { open, readdir, stat, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { BASIC, bearer, call, enrollAgent, startServer } from "./helpers/server.mjs";

const MiB = 1024 * 1024;
const MIN = 60_000;
const id = (char) => `docker:test-storage-engine/${char.repeat(64)}`;
const source = (char, name, access = "capture") => ({ id: id(char), kind: "docker", name, state: "running", access, grant: `grant-${char}-storage` });
const record = (message) => ({ time: null, stream: "stdout", severity: "unknown", message, truncated: false });

async function host(base, system, sources) {
  const agent = await enrollAgent(base, system);
  const sync = () => call(base, "/api/logs/sync", {
    method: "POST", auth: bearer(agent.token), json: { revision: 1, coverage: { docker: { status: "ok" } }, sources },
  });
  assert.equal((await sync()).status, 200);
  async function capture(source, mode) {
    const { status } = await call(base, "/api/logs/capture", {
      method: "POST", auth: BASIC, json: { system, source, mode, ...(mode === "debug" ? { minutes: 60 } : {}) },
    });
    assert.equal(status, 200);
    const { body } = await sync();
    return body.sessions.find((item) => item.source === source);
  }
  const upload = (session, records, batch = randomUUID()) => call(base, "/api/logs/batch", {
    method: "POST", auth: bearer(agent.token), json: { session: session.session, source: session.source, batch, records, dropped: 0 },
  });
  return { ...agent, capture, sync, upload };
}

const retained = async (base, system) => (await call(base, `/api/logs/retained?system=${system}`, { auth: BASIC })).body;
const query = (base, system, body = {}) => call(base, "/api/logs/query", { method: "POST", auth: BASIC, json: { system, ...body } });
const purge = (base, system, source, confirmed, auth = BASIC) => call(base, "/api/logs/purge", {
  method: "POST", auth, json: { system, source, confirmed },
});

async function sizeOf(folder) {
  let bytes = 0;
  for (const name of await readdir(folder)) bytes += (await stat(join(folder, name))).size;
  return bytes;
}

async function flood(agent, session, batches, observe = async () => {}) {
  const block = "x".repeat(8000);
  for (let i = 0; i < batches; i++) {
    if (i % 30 === 0) assert.equal((await agent.sync()).status, 200);
    const { status, body } = await agent.upload(session, Array.from({ length: 7 }, (_, k) => record(`${i}:${k} ${block}`)));
    assert.equal(status, 200);
    assert.equal(body.accepted, 7);
    await observe();
  }
}

test("Debug rotates inside its own allowances without evicting Always evidence", { timeout: 120_000 }, async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const { base } = server;
  const quiet = await host(base, "storage-quiet", [source("a", "backup")]);
  const mixed = await host(base, "storage-mixed", [source("b", "database"), source("c", "proxy", "timed")]);
  const backup = await quiet.capture(id("a"), "always");
  const database = await mixed.capture(id("b"), "always");
  const proxy = await mixed.capture(id("c"), "debug");
  assert.equal((await quiet.upload(backup, [record("backup evidence")])).body.accepted, 1);
  assert.equal((await mixed.upload(database, [record("database evidence")])).body.accepted, 1);

  const folder = join(server.dataDir, "data", "logs");
  let peak = 0;
  await flood(mixed, proxy, 130, async () => { peak = Math.max(peak, await sizeOf(folder)); });
  const stats = (await retained(base, mixed.system)).sources.find((item) => item.source === id("c"));
  assert.ok(stats.bytes <= 4 * MiB);
  assert.ok(stats.entries < 130 * 7);
  assert.ok((await retained(base, mixed.system)).storage.physicalBytes <= peak);
  assert.ok(peak < 128 * MiB);
  assert.deepEqual((await query(base, quiet.system)).body.entries.map((entry) => entry.message), ["backup evidence"]);
  assert.deepEqual((await query(base, mixed.system, { source: id("b") })).body.entries.map((entry) => entry.message), ["database evidence"]);
  assert.ok((await query(base, mixed.system, { source: id("c") })).body.entries[0].message.startsWith("129:6 "));
  await server.advanceClock(24 * 60 * MIN + 1000);
  assert.equal((await query(base, quiet.system)).body.entries.length, 0);
});

test("an Always-filled enrollment sheds new Debug and the fleet Debug share is also bounded", { timeout: 120_000 }, async (t) => {
  // Cross the same quota ratios through real authenticated uploads without
  // writing tens of MiB or performing thousands of token checks in CI.
  const server = await startServer({ env: { SERVOMON_TEST_SMALL_LOG_QUOTAS: "1" } });
  const fleetLimit = 2 * MiB;
  const debugLimit = fleetLimit / 4;
  const slack = 32 * 1024;
  t.after(() => server.stop());
  const { base } = server;
  const busy = await host(base, "storage-fully-committed", [source("a", "always"), source("b", "debug", "timed")]);
  const always = await busy.capture(id("a"), "always");
  const debug = await busy.capture(id("b"), "debug");
  assert.equal((await call(base, "/api/logs/attention/settings", {
    method: "PUT", auth: BASIC, json: { system: busy.system, source: debug.source, format: "logfmt" },
  })).status, 200);
  await flood(busy, always, 10);
  const retainedBefore = (await query(base, busy.system, { source: always.source })).body.entries;
  const batch = randomUUID();
  const debugRecords = Array.from({ length: 7 }, () => record(`level=critical filler=${"x".repeat(8000)}`));
  const refused = await busy.upload(debug, debugRecords, batch);
  assert.equal(refused.status, 200);
  assert.equal(refused.body.accepted, 0);
  assert.equal(refused.body.storageDropped, 7);
  assert.equal((await busy.upload(debug, debugRecords, batch)).body.duplicate, true);
  assert.deepEqual((await query(base, busy.system, { source: always.source })).body.entries, retainedBefore);
  assert.equal((await retained(base, busy.system)).sources.find((row) => row.source === debug.source).storageDropped, 7);
  assert.deepEqual((await call(base, "/api/logs/attention/summary", { auth: BASIC })).body, { groups: 0, systems: 0 });

  const systems = [];
  const fleetAgents = [];
  for (let i = 0; i < 5; i++) {
    const agent = await host(base, `storage-fleet-${i}`, [source("c", `proxy-${i}`, "timed"), source("d", `service-${i}`)]);
    systems.push(agent.system);
    fleetAgents.push(agent);
    await flood(agent, await agent.capture(id("c"), "debug"), 3);
  }
  const reports = await Promise.all(systems.map((system) => retained(base, system)));
  const fleetDebug = reports.reduce((bytes, report) => bytes + report.sources.reduce((total, row) => total + row.bytes, 0), 0);
  assert.ok(fleetDebug > debugLimit - slack && fleetDebug <= debugLimit);
  assert.deepEqual((await query(base, busy.system, { source: always.source })).body.entries, retainedBefore);

  // Four Always writers nearly fill the fleet on their own, so the last
  // three must reclaim Debug instead of earlier Always evidence.
  for (const agent of fleetAgents.slice(0, 3)) await flood(agent, await agent.capture(id("d"), "always"), 10);
  const final = await Promise.all([busy.system, ...systems].map((system) => retained(base, system)));
  const rows = final.flatMap((report) => report.sources);
  const fleetBytes = rows.reduce((bytes, row) => bytes + row.bytes, 0);
  assert.ok(fleetBytes > fleetLimit - slack && fleetBytes <= fleetLimit);
  assert.ok(rows.filter((row) => row.source === id("c")).reduce((bytes, row) => bytes + row.bytes, 0) < slack);
  assert.deepEqual((await query(base, busy.system, { source: always.source })).body.entries, retainedBefore);
});

test("Physical pressure drops new log writes, leaves enrollment and authentication available, then resumes", async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const { base } = server;
  const agent = await host(base, "storage-pressure", [source("a", "backup")]);
  const session = await agent.capture(id("a"), "always");
  const batch = randomUUID();
  const evidence = [record("before pressure")];
  assert.equal((await agent.upload(session, evidence, batch)).body.accepted, 1);
  const shared = process.env.SERVOMON_TEST_ISOLATED_VOLUME === "1";
  const filler = join(server.dataDir, shared ? "reserve-fixture" : "data/logs/pressure-fixture");
  const file = await open(filler, "wx");
  try {
    if (shared) {
      const volume = await statfs(server.dataDir);
      const free = volume.bavail * volume.bsize;
      // Never allocate a large filler unless the runner mounted our own tiny volume.
      assert.ok(volume.blocks * volume.bsize <= 256 * MiB && free > 132 * MiB);
      const block = Buffer.alloc(MiB);
      for (let written = free; written > 125 * MiB; written -= block.length) await file.write(block);
    } else {
      await file.truncate(128 * MiB);
    }
  } finally {
    await file.close();
  }
  assert.equal((await agent.upload(session, evidence, batch)).body.duplicate, true);
  assert.equal((await agent.upload(session, [record("discardable")])).status, 507);
  const pressured = await retained(base, agent.system);
  assert.equal(pressured.storage.pressure, shared ? "free-space" : "physical-budget");
  assert.equal(pressured.sources[0].pressureDropped, 1);
  assert.equal((await enrollAgent(base, "storage-enroll-during-pressure")).system, "storage-enroll-during-pressure");
  assert.equal((await call(base, "/api/agents", { auth: BASIC })).status, 200);
  const metrics = await call(base, "/api/metrics", {
    method: "POST", auth: bearer(agent.token), json: {
      timestamp: Date.now(), name: agent.system,
      memory: { total: 8000, free: 3000, used: 5000, usedPercentage: 62 },
      cpu: { cores: 4, used: 12, available: 88 }, processes: [], disk: [], containersInfo: [],
      battery: { charge: 90 },
      networkInfo: { downloadDrops: "0", downloadErrors: "0", downloadPerSecond: "0", uploadDrops: "0", uploadErrors: "0", uploadPerSecond: "0" },
      systemInfo: { os: "linux", kernel: "6.8", device: "test-box" },
    },
  });
  assert.equal(metrics.body.statusCode, 201);
  await unlink(filler);
  assert.equal((await agent.sync()).status, 200);
  assert.equal((await agent.upload(session, [record("after pressure")])).body.accepted, 1);
  assert.equal((await retained(base, agent.system)).storage.pressure, null);
  assert.deepEqual((await query(base, agent.system)).body.entries.map((entry) => entry.message), ["after pressure", "before pressure"]);
});

test("Confirmed purge fences old uploads and cursors, leaves sibling evidence, and keeps fresh collection running", async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const { base } = server;
  const agent = await host(base, "storage-purge", [source("a", "backup"), source("b", "sibling")]);
  const active = await agent.capture(id("a"), "debug");
  const sibling = await agent.capture(id("b"), "always");
  const settings = (patch) => call(base, "/api/logs/attention/settings", { method: "PUT", auth: BASIC, json: { system: agent.system, ...patch } });
  const preferences = () => call(base, `/api/logs/attention/settings?system=${agent.system}`, { auth: BASIC });
  const groups = async () => (await call(base, "/api/logs/attention", { auth: BASIC })).body.groups;
  for (const session of [active, sibling]) assert.equal((await settings({ source: session.source, format: "logfmt" })).status, 200);
  assert.equal((await settings({ notifications: true })).status, 200);
  const position = "1000000000:1";
  const sameText = [{ ...record("level=critical evidence=identical"), position }];
  const batch = randomUUID();
  assert.equal((await agent.upload(active, sameText, batch)).body.accepted, 1);
  assert.equal((await agent.upload(sibling, sameText)).body.accepted, 1);
  const before = (await query(base, agent.system, { source: active.source })).body.entries[0].seq;
  const originalGroups = await groups();
  assert.equal(originalGroups.length, 2);
  const purgedGroup = originalGroups.find((group) => group.source === active.source);
  assert.equal(purgedGroup.evidence, before);
  assert.equal((await purge(base, agent.system, active.source, true, bearer(agent.token))).status, 401);
  assert.equal((await purge(base, agent.system, active.source, false)).status, 400);
  assert.equal((await purge(base, agent.system, active.source, true)).status, 200);
  assert.equal((await agent.upload(active, sameText, batch)).status, 409);
  assert.equal((await agent.upload(active, [record("queued before purge")])).status, 409);
  assert.equal((await query(base, agent.system, { around: before })).body.focus, null);
  assert.equal((await query(base, agent.system, { source: active.source, before })).status, 409);
  assert.deepEqual((await query(base, agent.system)).body.entries.map((entry) => entry.source), [sibling.source]);
  assert.deepEqual((await groups()).map((group) => group.source), [sibling.source]);
  assert.deepEqual((await preferences()).body, {
    notifications: true, formats: { [active.source]: "logfmt", [sibling.source]: "logfmt" },
  });
  const replacement = (await agent.sync()).body.sessions.find((item) => item.source === active.source);
  assert.notEqual(replacement.session, active.session);
  assert.equal(replacement.runStartedAt, active.startedAt);
  assert.equal(replacement.runId, active.session);
  assert.equal(replacement.until, active.until);
  assert.equal(replacement.mode, active.mode);
  assert.ok(replacement.startedAt >= active.startedAt);
  // At the new transport generation, a fresh event may reuse a cleared
  // native position. The old group and old context never come back.
  const fresh = [{ ...record("level=critical evidence=fresh"), position }];
  assert.equal((await agent.upload(replacement, fresh)).body.accepted, 1);
  const freshGroup = (await groups()).find((group) => group.source === active.source);
  assert.ok(freshGroup.id !== purgedGroup.id && freshGroup.evidence > before);
  assert.equal((await query(base, agent.system, { around: freshGroup.evidence })).body.entries[0].message, fresh[0].message);

  assert.equal((await call(base, `/api/agents/${agent.agentId}`, { method: "DELETE", auth: BASIC })).status, 200);
  assert.equal((await agent.upload(replacement, [record("removed enrollment")])).status, 401);
  assert.equal((await query(base, agent.system)).body.entries.length, 2);
  const later = await host(base, agent.system, [source("a", "backup")]);
  const laterSession = await later.capture(id("a"), "always");
  assert.equal((await later.upload(laterSession, [record("later enrollment")])).body.accepted, 1);
  assert.equal((await query(base, agent.system)).body.entries.length, 3);
  assert.equal((await call(base, `/api/systems/${agent.system}`, { method: "DELETE", auth: BASIC })).status, 200);
  const next = await host(base, agent.system, [source("a", "backup")]);
  assert.deepEqual((await next.sync()).body.sessions, []);
  assert.deepEqual((await query(base, agent.system)).body.entries, []);
  assert.deepEqual(await groups(), []);
  assert.deepEqual((await preferences()).body, { notifications: false, formats: {} });
});

test("purge rotates an approved one-session run without consuming a new grant or extending it", async (t) => {
  const server = await startServer();
  t.after(() => server.stop());
  const { base } = server;
  const system = "storage-one-session";
  const agent = await enrollAgent(base, system);
  const auth = bearer(agent.token);
  const source = id("f");
  const post = (path, auth, json) => call(base, path, { method: "POST", auth, json });
  const sync = (approval) => post("/api/logs/sync", auth, {
    revision: 1, coverage: { docker: { status: "ok" } }, reviewDestination: base,
    sources: [{ id: source, name: "proxy", state: "running", kind: "docker", access: "list", ...(approval && { approval }) }],
  });
  const upload = (session, message, batch = randomUUID()) =>
    post("/api/logs/batch", auth, { session, source, batch, dropped: 0, records: [record(message)] });
  assert.equal((await sync()).status, 200);
  const catalog = await call(base, "/api/logs/sources", { auth: BASIC });
  assert.equal(catalog.status, 200);
  const [{ requestEnrollment: enrollment }] = catalog.body.systems.find((item) => item.system === system).sources;
  const created = await post("/api/logs/access-requests", BASIC, { system, source, enrollment, destination: base });
  assert.equal(created.status, 201);
  const { code } = created.body;
  const details = await post("/api/logs/access-review", auth, { code });
  assert.equal(details.status, 200);
  const { request } = details.body;
  const approved = await post("/api/logs/access-review", auth, { code, request, decision: "session" });
  assert.equal(approved.status, 200);
  const [first] = (await sync(request)).body.sessions;
  assert.equal(first.session, request);
  assert.equal(first.until, approved.body.until);
  const batch = randomUUID();
  assert.equal((await upload(first.session, "erase approved log", batch)).body.accepted, 1);
  assert.equal((await purge(base, system, source, true)).status, 200);
  assert.equal((await upload(first.session, "erase approved log", batch)).status, 409);
  const [next] = (await sync(request)).body.sessions;
  assert.notEqual(next.session, request);
  assert.equal(next.runId, request);
  assert.equal(next.runStartedAt, first.startedAt);
  assert.equal(next.until, first.until);
  assert.equal((await upload(next.session, "fresh approved log")).body.accepted, 1);
  assert.deepEqual((await query(base, system)).body.entries.map((row) => row.message), ["fresh approved log"]);
  assert.equal((await post("/api/logs/capture", BASIC, { system, source, mode: "off" })).status, 200);
  assert.deepEqual((await sync(request)).body.sessions, []);
});
