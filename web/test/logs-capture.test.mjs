// Timed Docker debug capture through the production server's public
// interfaces: hosts grant capture (agent sync), operators start and stop
// Debug sessions, agents upload bounded batches for active sessions, and
// operators browse what was captured. The server clock is a test clock, so
// deadlines and the 24 h age cap are crossed without waiting.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { BASIC, bearer, call, enrollAgent, startServer } from "./helpers/server.mjs";

const ENGINE = "0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0";
const MIN = 60_000;
const sourceId = (char) => `docker:${ENGINE}/${char.repeat(64)}`;
const grantFor = (char, n = 1) => `grant-${char}-${n}-0000`;
/** A listed source; `access` is the host grant (list, timed, capture). */
function source(char, name, access = "timed", overrides = {}) {
  return {
    id: sourceId(char),
    kind: "docker",
    name,
    state: "running",
    access,
    ...(access === "list" ? {} : { grant: grantFor(char) }),
    ...overrides,
  };
}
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

const sync = (token, body) => call(base, "/api/logs/sync", { method: "POST", auth: bearer(token), json: body });
const setMode = (body) => call(base, "/api/logs/capture", { method: "POST", auth: BASIC, json: body });
const upload = (token, body) => call(base, "/api/logs/batch", { method: "POST", auth: bearer(token), json: body });
const query = (body) => call(base, "/api/logs/query", { method: "POST", auth: BASIC, json: body });

async function catalogSource(system, id) {
  const res = await call(base, "/api/logs/sources", { auth: BASIC });
  assert.equal(res.status, 200);
  return res.body.systems.find((s) => s.system === system)?.sources.find((s) => s.id === id);
}

let batchCounter = 0;
const batchId = () => `00000000-0000-4000-8000-${String(++batchCounter).padStart(12, "0")}`;
const record = (message, overrides = {}) => ({ time: null, stream: "stdout", severity: "unknown", message, truncated: false, ...overrides });

/** Enrolls a system whose host grants the given sources, and syncs them. */
async function host(system, sources) {
  const agent = await enrollAgent(base, system);
  const res = await sync(agent.token, inventory(sources));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return agent;
}

/** Starts Debug for `minutes` and returns the session id the agent learns from its next sync. */
async function startDebug(agent, sources, id, minutes = 15) {
  const started = await setMode({ system: agent.system, source: id, mode: "debug", minutes });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const synced = await sync(agent.token, inventory(sources));
  const session = synced.body.sessions.find((s) => s.source === id);
  assert.ok(session, "the agent learns the session from its sync");
  return session;
}

test("the host grant decides which Debug durations are offered and accepted; new grants start Off", async () => {
  const sources = [source("a", "listed", "list"), source("b", "timed", "timed"), source("c", "capture", "capture")];
  const agent = await host("cap-grants", sources);

  const listed = await catalogSource("cap-grants", sourceId("a"));
  const timed = await catalogSource("cap-grants", sourceId("b"));
  const capture = await catalogSource("cap-grants", sourceId("c"));
  assert.deepEqual(listed.debugMinutes, []);
  assert.deepEqual(timed.debugMinutes, [15, 60]);
  assert.deepEqual(capture.debugMinutes, [15, 60, 240]);
  assert.equal(listed.allowAlways, false);
  assert.equal(timed.allowAlways, false);
  assert.equal(capture.allowAlways, true);
  for (const s of [listed, timed, capture]) assert.equal(s.capture, null, `${s.name} starts Off`);

  const rejected = [
    ["a list-only source", { source: sourceId("a"), mode: "debug", minutes: 15 }, 403],
    ["4 h under a timed-only grant", { source: sourceId("b"), mode: "debug", minutes: 240 }, 403],
    ["a duration that is not offered", { source: sourceId("c"), mode: "debug", minutes: 30 }, 400],
    ["Always under a list-only grant", { source: sourceId("a"), mode: "always" }, 403],
    ["Always under a timed-only grant", { source: sourceId("b"), mode: "always" }, 403],
    ["an unknown source", { source: sourceId("f"), mode: "debug", minutes: 15 }, 404],
  ];
  for (const [label, body, status] of rejected) {
    const res = await setMode({ system: "cap-grants", ...body });
    assert.equal(res.status, status, `${label}: ${JSON.stringify(res.body)}`);
  }
  assert.equal((await sync(agent.token, inventory(sources))).body.sessions.length, 0, "nothing was started");

  const hour = await setMode({ system: "cap-grants", source: sourceId("b"), mode: "debug", minutes: 60 });
  assert.equal(hour.status, 200, JSON.stringify(hour.body));
  const four = await setMode({ system: "cap-grants", source: sourceId("c"), mode: "debug", minutes: 240 });
  assert.equal(four.status, 200, JSON.stringify(four.body));
  const shown = await catalogSource("cap-grants", sourceId("b"));
  assert.equal(shown.capture.mode, "debug");
  assert.equal(shown.capture.until - shown.capture.startedAt, 60 * MIN);
  assert.equal(shown.capture.applied, "pending", "not collecting until the host reports it");
  assert.equal((await setMode({ system: "cap-grants", source: sourceId("b"), mode: "debug", minutes: 15 })).status, 409);
});

test("only operators change capture modes, and only with a same-origin JSON request", async () => {
  const sources = [source("a", "proxy")];
  const agent = await host("cap-auth", sources);
  const body = { system: "cap-auth", source: sourceId("a"), mode: "debug", minutes: 15 };
  assert.equal((await call(base, "/api/logs/capture", { method: "POST", json: body })).status, 401);
  assert.equal((await call(base, "/api/logs/capture", { method: "POST", auth: bearer(agent.token), json: body })).status, 401);
  const form = await fetch(`${base}/api/logs/capture`, {
    method: "POST",
    headers: { authorization: BASIC, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ system: "cap-auth" }),
  });
  assert.equal(form.status, 403);
  const crossSite = await call(base, "/api/logs/capture", { method: "POST", auth: BASIC, json: body, headers: { origin: "https://evil.example" } });
  assert.equal(crossSite.status, 403);
  assert.equal((await sync(agent.token, inventory(sources))).body.sessions.length, 0);
});

test("an agent uploads idempotent batches for its active session and operators browse them newest first", async () => {
  const sources = [source("a", "proxy")];
  const agent = await host("cap-ingest", sources);
  const session = await startDebug(agent, sources, sourceId("a"));
  assert.equal(session.grant, grantFor("a"));
  assert.ok(session.until > session.startedAt);

  const first = { batch: batchId(), session: session.session, source: sourceId("a"), dropped: 0, records: [record("line one"), record("line two", { stream: "stderr" })] };
  const res = await upload(agent.token, first);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.accepted, 2);
  // A retry of the same batch (lost acknowledgement) is acknowledged without storing it twice.
  const retry = await upload(agent.token, first);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.duplicate, true);
  await upload(agent.token, { ...first, batch: batchId(), records: [record("line three", { time: 1_700_000_000_123 })] });

  const page = await query({ system: "cap-ingest" });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.match(page.headers.get("cache-control") ?? "", /no-store/);
  assert.deepEqual(page.body.entries.map((e) => e.message), ["line three", "line two", "line one"]);
  const [three, two] = page.body.entries;
  assert.equal(three.time, 1_700_000_000_123, "source time is kept when known");
  assert.equal(two.stream, "stderr");
  assert.equal(two.severity, "unknown", "stderr is not a severity");
  assert.equal(two.source, sourceId("a"));
  assert.equal(two.sourceName, "proxy");
  assert.equal(typeof two.receivedAt, "number");

  const shown = await catalogSource("cap-ingest", sourceId("a"));
  assert.equal(shown.capture.session, session.session);
});

test("the agent reports what it applied; the catalog shows collecting only after that", async () => {
  const sources = [source("a", "proxy")];
  const agent = await host("cap-applied", sources);
  const session = await startDebug(agent, sources, sourceId("a"));
  assert.equal((await catalogSource("cap-applied", sourceId("a"))).capture.applied, "pending");
  await sync(agent.token, inventory(sources, { captures: [{ session: session.session, state: "reading" }] }));
  assert.equal((await catalogSource("cap-applied", sourceId("a"))).capture.applied, "reading");
  await sync(agent.token, inventory(sources, { captures: [{ session: session.session, state: "failed", reason: "unsupported" }] }));
  const failed = (await catalogSource("cap-applied", sourceId("a"))).capture;
  assert.deepEqual([failed.applied, failed.reason], ["failed", "unsupported"]);
});

test("Stop now rejects the next upload at once; the session also ends at its deadline without anyone watching", async () => {
  const sources = [source("a", "proxy"), source("b", "worker")];
  const agent = await host("cap-stop", sources);
  const stopped = await startDebug(agent, sources, sourceId("a"));
  const timed = await startDebug(agent, sources, sourceId("b"), 15);
  await sync(agent.token, inventory(sources, { captures: [{ session: stopped.session, state: "reading" }] }));

  const off = await setMode({ system: "cap-stop", source: sourceId("a"), mode: "off" });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  const late = await upload(agent.token, { batch: batchId(), session: stopped.session, source: sourceId("a"), dropped: 0, records: [record("after stop")] });
  assert.equal(late.status, 409);
  const afterStop = await catalogSource("cap-stop", sourceId("a"));
  assert.equal(afterStop.capture, null);
  assert.equal(afterStop.stopPending, true, "stop is pending on the host until the agent syncs without the stopped session");
  await sync(agent.token, inventory(sources, { captures: [] }));
  assert.equal((await catalogSource("cap-stop", sourceId("a"))).stopPending, false);

  const inTime = await upload(agent.token, { batch: batchId(), session: timed.session, source: sourceId("b"), dropped: 0, records: [record("in time")] });
  assert.equal(inTime.status, 200);
  await server.advanceClock(15 * MIN + 1000);
  const expired = await upload(agent.token, { batch: batchId(), session: timed.session, source: sourceId("b"), dropped: 0, records: [record("too late")] });
  assert.equal(expired.status, 409);
  const expiredSource = await catalogSource("cap-stop", sourceId("b"));
  assert.equal(expiredSource.capture, null);
  assert.equal(expiredSource.lastCapture?.endReason, "expired");
  assert.deepEqual((await sync(agent.token, inventory(sources))).body.sessions, []);
  const messages = (await query({ system: "cap-stop", from: 0 })).body.entries.map((e) => e.message);
  assert.deepEqual(messages, ["in time"]);
});

test("a missed lease interval remains visible when Debug stops or expires offline", async () => {
  const sources = [source("a", "stopped proxy"), source("b", "expired proxy")];
  const agent = await host("cap-ended-gap", sources);
  await startDebug(agent, sources, sourceId("a"));
  await startDebug(agent, sources, sourceId("b"));
  const lastSync = await sync(agent.token, inventory(sources));
  const stopped = lastSync.body.sessions.find((s) => s.source === sourceId("a"));
  const expired = lastSync.body.sessions.find((s) => s.source === sourceId("b"));
  await server.advanceClock(2 * MIN);
  const off = await setMode({ system: agent.system, source: stopped.source, mode: "off" });
  assert.equal(off.status, 200);
  const afterStop = await catalogSource(agent.system, stopped.source);
  assert.equal(afterStop.stopPending, true);
  assert.deepEqual(afterStop.gaps, [{
    session: stopped.session, reason: "lease", from: stopped.leaseUntil, to: afterStop.lastCapture.endedAt,
  }]);

  await server.advanceClock(15 * MIN);
  const reconnect = await sync(agent.token, inventory(sources, { captures: [] }));
  assert.equal(reconnect.status, 200);
  assert.deepEqual(reconnect.body.sessions, []);
  const afterExpiry = await catalogSource(agent.system, expired.source);
  assert.equal(afterExpiry.lastCapture.endReason, "expired");
  assert.deepEqual(afterExpiry.gaps, [{
    session: expired.session, reason: "lease", from: expired.leaseUntil, to: expired.until,
  }]);
  assert.equal((await catalogSource(agent.system, stopped.source)).stopPending, false);
  await sync(agent.token, inventory(sources, { captures: [] }));
  assert.deepEqual((await catalogSource(agent.system, expired.source)).gaps, afterExpiry.gaps);
});

test("Always mode runs under allow-capture grants, renews 60 s leases on sync, survives restarts and records disconnect gaps", async () => {
  const sources = [source("a", "backup", "capture")];
  const agent = await host("cap-always", sources);
  const started = await setMode({ system: "cap-always", source: sourceId("a"), mode: "always" });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.capture.mode, "always");
  assert.equal(started.body.capture.until, null);

  const firstSync = await sync(agent.token, inventory(sources));
  const [session] = firstSync.body.sessions;
  assert.equal(session.mode, "always");
  assert.equal(session.until, null);
  assert.ok(session.leaseUntil > firstSync.body.syncedAt && session.leaseUntil - firstSync.body.syncedAt <= 60_000, `lease=${session.leaseUntil - firstSync.body.syncedAt}`);

  await sync(agent.token, inventory(sources, { captures: [{ session: session.session, state: "reading" }] }));
  const beforeGap = await upload(agent.token, {
    batch: batchId(),
    session: session.session,
    source: sourceId("a"),
    dropped: 3,
    records: [record("backup started")],
  });
  assert.equal(beforeGap.status, 200);

  // Server restart: Always persists.
  await server.stop({ keepData: true });
  server = await startServer({ dataDir: server.dataDir });
  base = server.base;
  assert.equal((await catalogSource("cap-always", sourceId("a"))).capture.mode, "always");

  // Compress an overnight wait on the server clock. Retained evidence is
  // readable while the host is still offline, and stale uploads are fenced.
  await server.advanceClock(8 * 60 * MIN);
  const overnight = await query({ system: agent.system, source: sourceId("a"), from: 0 });
  assert.deepEqual(overnight.body.entries.map((entry) => entry.message), ["backup started"]);
  const whileLeaseExpired = await upload(agent.token, {
    batch: batchId(),
    session: session.session,
    source: sourceId("a"),
    dropped: 0,
    records: [record("during expired lease")],
  });
  assert.equal(whileLeaseExpired.status, 409, "batches after lease expiry are rejected until the agent syncs");

  // Reconnect: sync renews the Always lease and records the missed interval (no backfill across the disconnect).
  const renewed = await sync(agent.token, inventory(sources, { captures: [{ session: session.session, state: "reading" }] }));
  assert.equal(renewed.body.sessions.length, 1);
  assert.equal(renewed.body.sessions[0].session, session.session);
  assert.ok(renewed.body.sessions[0].leaseUntil > session.leaseUntil);

  const afterReconnect = await upload(agent.token, {
    batch: batchId(),
    session: session.session,
    source: sourceId("a"),
    dropped: 0,
    records: [record("backup resumed")],
  });
  assert.equal(afterReconnect.status, 200);

  const shown = await catalogSource("cap-always", sourceId("a"));
  assert.equal(shown.dropped, 3);
  assert.equal(shown.gaps.length, 1, JSON.stringify(shown.gaps));
  assert.ok(shown.gaps[0].to > shown.gaps[0].from);

  const retained = await call(base, "/api/logs/retained?system=cap-always", { auth: BASIC });
  const retSource = retained.body.sources.find((s) => s.source === sourceId("a"));
  assert.equal(retSource.dropped, 3);
  assert.equal(retSource.gaps.length, 1);
});

test("a replaced Always container stops capture, marks the replacement for review and starts the replacement Off", async () => {
  const oldSource = source("a", "backup", "capture");
  const agent = await host("cap-replaced", [oldSource]);
  const started = await setMode({ system: "cap-replaced", source: sourceId("a"), mode: "always" });
  assert.equal(started.status, 200);
  const [session] = (await sync(agent.token, inventory([oldSource]))).body.sessions;
  await upload(agent.token, {
    batch: batchId(),
    session: session.session,
    source: sourceId("a"),
    dropped: 0,
    records: [record("from old container")],
  });
  await server.advanceClock(2 * MIN);

  // Container is recreated with the same name ("backup") and a new container ID; old container is missing.
  const missingOld = source("a", "backup", "capture", { state: "missing" });
  const replacement = source("d", "backup", "list");
  const afterReplace = await sync(agent.token, inventory([missingOld, replacement], { revision: 2 }));
  assert.equal(afterReplace.status, 200);
  assert.deepEqual(afterReplace.body.sessions, [], "Always capture stops when its container is missing/replaced");

  // Late batch for the old container is rejected.
  const late = await upload(agent.token, {
    batch: batchId(),
    session: session.session,
    source: sourceId("a"),
    dropped: 0,
    records: [record("stale old container")],
  });
  assert.equal(late.status, 409);

  const oldCatalog = await catalogSource("cap-replaced", sourceId("a"));
  const newCatalog = await catalogSource("cap-replaced", sourceId("d"));
  assert.equal(oldCatalog.capture, null);
  assert.equal(oldCatalog.lastCapture?.mode, "always");
  assert.equal(oldCatalog.lastCapture?.endReason, "replaced");
  assert.equal(oldCatalog.replacedBy, sourceId("d"));
  assert.deepEqual(oldCatalog.gaps, [{
    session: session.session, reason: "lease", from: session.leaseUntil, to: afterReplace.body.syncedAt,
  }]);
  assert.equal(newCatalog.capture, null, "replacement starts Off");
  assert.equal(newCatalog.replaces, sourceId("a"));
});

test("a changed or withdrawn host grant ends the session, and a new grant starts Off", async () => {
  const sources = [source("a", "proxy"), source("b", "db")];
  const agent = await host("cap-regrant", sources);
  await startDebug(agent, sources, sourceId("a"));
  await startDebug(agent, sources, sourceId("b"));
  const { sessions } = (await sync(agent.token, inventory(sources))).body;
  assert.equal(sessions.length, 2);
  await server.advanceClock(2 * MIN);
  // The host re-shared proxy (new grant) and narrowed db to list-only.
  const changed = [source("a", "proxy", "timed", { grant: grantFor("a", 2) }), source("b", "db", "list")];
  const res = await sync(agent.token, inventory(changed, { revision: 2 }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.sessions, []);
  for (const s of sessions) {
    const shown = await catalogSource(agent.system, s.source);
    assert.equal(shown.capture, null);
    assert.deepEqual(shown.gaps, [{
      session: s.session, reason: "lease", from: s.leaseUntil, to: res.body.syncedAt,
    }]);
    const rejected = await upload(agent.token, { batch: batchId(), session: s.session, source: s.source, dropped: 0, records: [record("x")] });
    assert.equal(rejected.status, 409);
  }
});

test("reenrollment with a stable agent ID keeps evidence but not capture authority", async () => {
  const sources = [source("a", "proxy"), source("b", "db", "list")];
  const old = await host("cap-reenroll", sources);
  const active = await startDebug(old, sources, sourceId("a"));
  const body = { batch: batchId(), session: active.session, source: active.source, dropped: 0, records: [record("previous enrollment")] };
  assert.equal((await upload(old.token, body)).status, 200);
  const reviewInventory = inventory(sources, { reviewDestination: base });
  assert.equal((await sync(old.token, reviewInventory)).status, 200);
  const oldTarget = await catalogSource(old.system, sourceId("b"));
  const access = (enrollment) => call(base, "/api/logs/access-requests", {
    method: "POST", auth: BASIC, json: { system: old.system, source: oldTarget.id, destination: base, enrollment },
  });
  const pending = await access(oldTarget.requestEnrollment);
  assert.equal(pending.status, 201);
  const lastLease = (await sync(old.token, reviewInventory)).body.sessions[0].leaseUntil;
  await server.advanceClock(2 * MIN);
  assert.equal((await call(base, `/api/agents/${old.agentId}`, { method: "DELETE", auth: BASIC })).status, 200);

  const fresh = await enrollAgent(base, old.system, old.agentId);
  assert.equal(fresh.agentId, old.agentId);
  assert.notEqual(fresh.token, old.token);
  assert.equal(await catalogSource(fresh.system, active.source), undefined, "old inventory is not current");
  assert.equal((await sync(old.token, reviewInventory)).status, 401);
  const synced = await sync(fresh.token, reviewInventory);
  assert.equal(synced.status, 200);
  assert.deepEqual(synced.body.sessions, []);
  assert.equal((await upload(fresh.token, body)).status, 409, "old batch ID is not acknowledged for a new enrollment");
  assert.equal((await upload(old.token, body)).status, 401);
  assert.equal((await access(oldTarget.requestEnrollment)).status, 409);
  assert.equal((await call(base, "/api/logs/access-review", {
    method: "POST", auth: bearer(fresh.token), json: { code: pending.body.code },
  })).status, 404);
  const freshTarget = await catalogSource(fresh.system, oldTarget.id);
  assert.notEqual(freshTarget.requestEnrollment, oldTarget.requestEnrollment);
  assert.equal((await access(freshTarget.requestEnrollment)).status, 201);

  const shown = await catalogSource(fresh.system, active.source);
  assert.equal(shown.capture, null);
  assert.equal(shown.stopPending, false);
  assert.equal(shown.retainedEntries, 1);
  assert.equal(shown.gaps.length, 1);
  assert.equal(shown.gaps[0].from, lastLease);
  assert.ok(shown.gaps[0].to > lastLease);
  const next = await startDebug(fresh, sources, active.source);
  assert.equal((await upload(fresh.token, { ...body, session: next.session, records: [record("fresh enrollment")] })).status, 200);
  assert.deepEqual((await query({ system: fresh.system })).body.entries.map(({ message }) => message), [
    "fresh enrollment", "previous enrollment",
  ]);
});

test("quiet capture drops are visible without a batch and sync retries do not double count", async () => {
  const sources = [source("a", "quiet service", "capture")];
  const agent = await host("cap-quiet-drops", sources);
  assert.equal((await setMode({ system: agent.system, source: sourceId("a"), mode: "always" })).status, 200);
  const initial = await sync(agent.token, inventory(sources));
  assert.equal(initial.status, 200);
  assert.equal(initial.body.captureDrops, true);
  const [active] = initial.body.sessions;
  const epochA = "10000000-0000-4000-8000-000000000001";
  const epochB = "10000000-0000-4000-8000-000000000002";
  const report = (epoch, count, session = active.session) =>
    sync(agent.token, inventory(sources, { captures: [{ session, state: "reading", drops: { epoch, count } }] }));
  assert.equal((await report(epochA, 4)).status, 200);
  assert.equal((await report(epochA, 4)).status, 200);
  assert.equal((await report(epochA, 2)).status, 200, "late smaller report does not lower the high-water mark");
  assert.equal((await report(epochA, 6)).status, 200);
  assert.equal((await report(epochB, 1)).status, 200, "new process epoch starts from zero");
  assert.equal((await report(epochA, 6)).status, 200, "late prior epoch retry remains idempotent");
  assert.equal((await report(epochB, 100, "10000000-0000-4000-8000-000000000003")).status, 200);

  const shown = await catalogSource(agent.system, active.source);
  assert.equal(shown.dropped, 7);
  assert.equal(shown.lastBatchAt, null);
  const retained = await call(base, `/api/logs/retained?system=${agent.system}`, { auth: BASIC });
  assert.equal(retained.status, 200);
  const [quiet] = retained.body.sources;
  assert.equal(quiet.source, active.source);
  assert.equal(quiet.entries, 0);
  assert.equal(quiet.dropped, 7);
  assert.deepEqual((await query({ system: agent.system })).body.entries, []);

  // Old agents continue reporting drops with actual log batches.
  assert.equal((await upload(agent.token, {
    session: active.session, source: active.source, batch: batchId(), dropped: 2, records: [record("legacy")],
  })).status, 200);
  assert.equal((await catalogSource(agent.system, active.source)).dropped, 9);

  const erased = await call(base, "/api/logs/purge", {
    method: "POST", auth: BASIC, json: { system: agent.system, source: active.source, confirmed: true },
  });
  assert.equal(erased.status, 200);
  const afterPurge = await report(epochA, 8);
  assert.equal(afterPurge.status, 200);
  const [fresh] = afterPurge.body.sessions;
  assert.notEqual(fresh.session, active.session);
  assert.equal((await catalogSource(agent.system, fresh.source)).dropped, 0, "old reports cannot revive purged drops");

  assert.equal((await setMode({ system: agent.system, source: fresh.source, mode: "off" })).status, 200);
  assert.equal((await catalogSource(agent.system, fresh.source)).stopPending, true);
  const stopped = await sync(agent.token, inventory(sources, {
    captures: [{ session: fresh.session, state: "stopped", drops: { epoch: epochA, count: 1 } }],
  }));
  assert.equal(stopped.status, 200);
  assert.deepEqual(stopped.body.sessions, []);
  const afterStop = await catalogSource(agent.system, fresh.source);
  assert.equal(afterStop.dropped, 1, "final drops are visible even after the local reader stops");
  assert.equal(afterStop.stopPending, false);
});

test("uploads are agent-only and bound to the agent's own sessions", async () => {
  const aSources = [source("a", "a-proxy")];
  const a = await host("cap-cross-a", aSources);
  const b = await host("cap-cross-b", [source("b", "b-proxy")]);
  const session = await startDebug(a, aSources, sourceId("a"));
  const body = { batch: batchId(), session: session.session, source: sourceId("a"), dropped: 0, records: [record("forged")] };
  assert.equal((await call(base, "/api/logs/batch", { method: "POST", json: body })).status, 401);
  assert.equal((await call(base, "/api/logs/batch", { method: "POST", auth: BASIC, json: body })).status, 403);
  assert.equal((await upload(b.token, body)).status, 409, "another system cannot write into this session");
  assert.equal((await upload(a.token, { ...body, source: sourceId("b") })).status, 409, "a session covers exactly one source");
  // Agents cannot read stored logs.
  assert.equal((await call(base, "/api/logs/query", { method: "POST", auth: bearer(a.token), json: { system: "cap-cross-a" } })).status, 401);
  assert.equal((await call(base, "/api/logs/retained?system=cap-cross-a", { auth: bearer(a.token) })).status, 401);
  assert.deepEqual((await query({ system: "cap-cross-a" })).body.entries, []);
});

test("batches are bounded before parsing and records are bounded and validated", async () => {
  const sources = [source("a", "proxy")];
  const agent = await host("cap-bounds", sources);
  const session = await startDebug(agent, sources, sourceId("a"));
  const base_ = { session: session.session, source: sourceId("a"), dropped: 0 };
  const huge = await upload(agent.token, JSON.stringify({ ...base_, batch: batchId(), records: [record("x".repeat(70 * 1024))] }));
  assert.equal(huge.status, 413);
  const secret = "s3cr3t-in-a-bad-record";
  const rejected = [
    ["a message over 8 KiB", [record(`${secret}${"x".repeat(8 * 1024)}`)]],
    ["an unknown stream", [record(secret, { stream: "stdin" })]],
    ["an unknown severity", [record(secret, { severity: "loud" })]],
    ["extra fields", [{ ...record(secret), labels: { a: "b" } }]],
    ["no records", []],
  ];
  for (const [label, records] of rejected) {
    const res = await upload(agent.token, { ...base_, batch: batchId(), records });
    assert.equal(res.status, 400, label);
    assert.ok(!JSON.stringify(res.body).includes(secret), `${label}: the error does not echo the message`);
  }
  assert.deepEqual((await query({ system: "cap-bounds" })).body.entries, []);
});

test("streamed sync and batch limits reject an oversized body before it ends", async () => {
  const agent = await enrollAgent(base, "cap-chunked-bounds");
  for (const [route, limit] of [["sync", 512 * 1024], ["batch", 64 * 1024]]) {
    const status = await new Promise((resolve, reject) => {
      const upload = request(`${base}/api/logs/${route}`, {
        method: "POST",
        headers: { authorization: bearer(agent.token), "content-type": "application/json" },
      }, (response) => {
        response.resume();
        response.once("end", () => {
          resolve(response.statusCode);
          upload.destroy();
        });
        response.once("error", reject);
      });
      upload.once("error", reject);
      upload.setTimeout(5_000, () => upload.destroy(new Error(`${route} waited for an oversized request to end`)));
      upload.write(Buffer.alloc(limit, " "));
      upload.write(" ");
      // Deliberately omit end(): an unbounded reader cannot finish this request.
    });
    assert.equal(status, 413, route);
  }
});

test("message text is stored with terminal control sequences neutralized", async () => {
  const sources = [source("a", "proxy")];
  const agent = await host("cap-escape", sources);
  const session = await startDebug(agent, sources, sourceId("a"));
  const res = await upload(agent.token, {
    batch: batchId(), session: session.session, source: sourceId("a"), dropped: 0,
    records: [record("\u001b[31mred\u001b[0m <b>bold</b>\u0007\tok\nnext line", { truncated: true })],
  });
  assert.equal(res.status, 200);
  const [entry] = (await query({ system: "cap-escape" })).body.entries;
  assert.equal(entry.message, "red <b>bold</b>\tok\nnext line");
  assert.equal(entry.truncated, true);
});

/** Seeds one source per char with the given records (oldest first) and returns the agent. */
async function seeded(system, perSource) {
  const sources = Object.keys(perSource).map((char) => source(char, `svc-${char}`));
  const agent = await host(system, sources);
  for (const [char, records] of Object.entries(perSource)) {
    const session = await startDebug(agent, sources, sourceId(char));
    const res = await upload(agent.token, { batch: batchId(), session: session.session, source: sourceId(char), dropped: 0, records });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  return agent;
}

test("Browse filters by source, severity, stream and literal text", async () => {
  await seeded("cap-filter", {
    a: [
      record("GET /health 200", { severity: "info" }),
      record("disk 100% full: retry", { severity: "error", stream: "stderr" }),
      record("user_name matched", { severity: "warning" }),
      record("plain line"),
    ],
    b: [record("other source error", { severity: "error" })],
  });
  const messages = async (filters) => (await query({ system: "cap-filter", ...filters })).body.entries.map((e) => e.message);
  assert.deepEqual(await messages({ source: sourceId("b") }), ["other source error"]);
  assert.deepEqual(await messages({ severities: ["error"] }), ["other source error", "disk 100% full: retry"]);
  assert.deepEqual(await messages({ severities: ["unknown"] }), ["plain line"]);
  assert.deepEqual(await messages({ streams: ["stderr"] }), ["disk 100% full: retry"]);
  // Literal, case-insensitive: SQL wildcards and regex syntax are plain text.
  assert.deepEqual(await messages({ text: "100%" }), ["disk 100% full: retry"]);
  assert.deepEqual(await messages({ text: "_" }), ["user_name matched"]);
  assert.deepEqual(await messages({ text: "get /HEALTH" }), ["GET /health 200"]);
  assert.deepEqual(await messages({ text: ".*" }), []);
  assert.deepEqual(await messages({ source: sourceId("a"), severities: ["error"], text: "disk" }), ["disk 100% full: retry"]);
});

test("Browse pages with cursors, follows newer entries and shows surrounding entries", async () => {
  const records = Array.from({ length: 30 }, (_, i) => record(`entry ${i}`, { severity: i === 12 ? "error" : "info" }));
  await seeded("cap-page", { a: records, b: [record("neighbour")] });
  const first = await query({ system: "cap-page", source: sourceId("a"), limit: 10 });
  assert.deepEqual(first.body.entries.map((e) => e.message), Array.from({ length: 10 }, (_, i) => `entry ${29 - i}`));
  const second = await query({ system: "cap-page", source: sourceId("a"), limit: 10, before: first.body.older });
  assert.deepEqual(second.body.entries.map((e) => e.message), Array.from({ length: 10 }, (_, i) => `entry ${19 - i}`));
  const third = await query({ system: "cap-page", source: sourceId("a"), limit: 10, before: second.body.older });
  assert.deepEqual(third.body.entries.map((e) => e.message), Array.from({ length: 10 }, (_, i) => `entry ${9 - i}`));
  assert.equal(third.body.older, null, "no cursor once the oldest entry is shown");
  assert.equal((await query({ system: "cap-page", source: sourceId("a"), limit: 500 })).body.entries.length, 30, "limit is capped, not rejected");

  // Follow: only entries after the newest one already shown.
  const newest = first.body.newest;
  assert.deepEqual((await query({ system: "cap-page", after: newest })).body.entries, []);

  // Surrounding entries keep the source and drop text/severity filters.
  const [hit] = (await query({ system: "cap-page", severities: ["error"] })).body.entries;
  assert.equal(hit.message, "entry 12");
  const around = await query({ system: "cap-page", around: hit.seq });
  assert.equal(around.status, 200);
  const shown = around.body.entries.map((e) => e.message);
  assert.ok(shown.includes("entry 12") && shown.includes("entry 11") && shown.includes("entry 13"), shown.join(","));
  assert.ok(!shown.includes("neighbour"), "context stays within the entry's source");
  assert.equal(around.body.focus, hit.seq);
});

test("Browse shows only the requested time window and never anything older than 24 h", async () => {
  const agent = await seeded("cap-age", { a: [record("yesterday")] });
  const sources = [source("a", "svc-a")];
  const [yesterday] = (await query({ system: "cap-age" })).body.entries;
  assert.equal(yesterday.message, "yesterday");
  await server.advanceClock(20 * MIN);
  assert.deepEqual((await query({ system: "cap-age", from: yesterday.receivedAt + 1 })).body.entries, [], "outside the window");
  assert.equal((await query({ system: "cap-age", to: yesterday.receivedAt })).body.entries.length, 1);
  await server.advanceClock(24 * 60 * MIN);
  const fresh = await startDebug(agent, sources, sourceId("a"));
  await upload(agent.token, { batch: batchId(), session: fresh.session, source: sourceId("a"), dropped: 0, records: [record("today")] });
  assert.deepEqual((await query({ system: "cap-age", from: 0 })).body.entries.map((e) => e.message), ["today"]);
  const retained = await call(base, "/api/logs/retained?system=cap-age", { auth: BASIC });
  assert.equal(retained.status, 200);
  assert.deepEqual(retained.body.sources.map((s) => [s.source, s.name, s.entries]), [[sourceId("a"), "svc-a", 1]]);
});

test("captured logs survive a server restart", async () => {
  await seeded("cap-restart", { a: [record("before restart")] });
  await server.stop({ keepData: true });
  server = await startServer({ dataDir: server.dataDir });
  base = server.base;
  assert.deepEqual((await query({ system: "cap-restart", from: 0 })).body.entries.map((e) => e.message), ["before restart"]);
});

test("log traffic never refreshes metric freshness, and agents without log support keep their catalog entry", async () => {
  const sources = [source("a", "proxy")];
  const agent = await seeded("cap-fresh", { a: [record("x")] });
  await sync(agent.token, inventory(sources, { captures: [] }));
  const agents = await call(base, "/api/agents", { auth: BASIC });
  assert.equal(agents.body.find((a) => a.system === "cap-fresh").lastSeenAt, null);

  // An agent from before capture existed: list-only sources, no grant, no captures field.
  const old = await enrollAgent(base, "cap-old");
  const res = await sync(old.token, { revision: 1, coverage: { docker: { status: "ok" } }, sources: [{ id: sourceId("c"), kind: "docker", name: "old", state: "running", access: "list" }] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.sessions, []);
});

test("deleting a system erases its captured logs", async () => {
  await seeded("cap-delete", { a: [record("to be deleted")] });
  assert.equal((await call(base, "/api/systems/cap-delete", { method: "DELETE", auth: BASIC })).status, 200);
  assert.deepEqual((await query({ system: "cap-delete", from: 0 })).body.entries, []);
});

test("journal Always and Debug return record details and surface cursor gaps without inheriting replacements", async () => {
  const machine = "11223344556677889900aabbccddeeff";
  const unitId = `journal:${machine}/backup.service`;
  const kernelId = `journal:${machine}/kernel`;
  const sources = [
    { id: unitId, kind: "journal", name: "backup.service", state: "active", access: "capture", grant: "grant-unit-0001" },
    { id: kernelId, kind: "journal", name: "kernel", state: "active", access: "timed", grant: "grant-kern-0001" },
  ];
  const agent = await enrollAgent(base, "cap-journal");
  assert.equal((await sync(agent.token, { revision: 1, coverage: { docker: { status: "ok" }, journal: { status: "ok" } }, sources })).status, 200);

  // Timed-only kernel rejects 4 h; allow-capture unit accepts 4 h Debug.
  assert.equal((await setMode({ system: "cap-journal", source: kernelId, mode: "debug", minutes: 240 })).status, 403);
  const debug = await startDebug(agent, sources, unitId, 240);
  assert.equal(debug.until - debug.startedAt, 240 * MIN);
  assert.equal((await setMode({ system: agent.system, source: unitId, mode: "off" })).status, 200);
  assert.equal((await setMode({ system: agent.system, source: kernelId, mode: "always" })).status, 403);
  assert.equal((await setMode({ system: agent.system, source: unitId, mode: "always" })).status, 200);
  const kernelSession = await startDebug(agent, sources, kernelId, 60);
  const journalSync = await sync(agent.token, inventory(sources));
  const unitSession = journalSync.body.sessions.find((s) => s.source === unitId);
  assert.equal(unitSession.mode, "always");
  assert.equal(unitSession.until, null);
  assert.equal(unitSession.leaseUntil, journalSync.body.syncedAt + MIN);

  const boot = "aa11bb22cc33dd44ee55ff6677889900";
  const unitBatch = await upload(agent.token, {
    batch: batchId(),
    session: unitSession.session,
    source: unitId,
    dropped: 0,
    gap: "cursor",
    records: [
      record("Backup failed: target is read-only", {
        stream: "journal",
        severity: "critical",
        time: 1_700_000_008_000,
        meta: { unit: "backup.service", boot, priority: 2 },
      }),
      record("Legacy line without priority", {
        stream: "journal",
        severity: "unknown",
        time: 1_700_000_009_000,
        meta: { unit: "backup.service", boot, priority: null },
      }),
    ],
  });
  assert.equal(unitBatch.status, 200, JSON.stringify(unitBatch.body));

  const kernelBatch = await upload(agent.token, {
    batch: batchId(),
    session: kernelSession.session,
    source: kernelId,
    dropped: 0,
    records: [
      record("EXT4-fs warning (device sda1)", {
        stream: "kernel",
        severity: "warning",
        time: 1_700_000_010_000,
        meta: { unit: "kernel", boot, priority: 4 },
      }),
    ],
  });
  assert.equal(kernelBatch.status, 200, JSON.stringify(kernelBatch.body));

  const unitPage = await query({ system: "cap-journal", source: unitId });
  assert.equal(unitPage.status, 200);
  assert.deepEqual(
    unitPage.body.entries.map((e) => [e.message, e.stream, e.severity, e.meta]),
    [
      ["Legacy line without priority", "journal", "unknown", { unit: "backup.service", boot, priority: null }],
      ["Backup failed: target is read-only", "journal", "critical", { unit: "backup.service", boot, priority: 2 }],
    ],
  );

  const kernelPage = await query({ system: "cap-journal", source: kernelId, streams: ["kernel"] });
  assert.equal(kernelPage.status, 200);
  assert.deepEqual(
    kernelPage.body.entries.map((e) => [e.message, e.stream, e.severity, e.meta]),
    [["EXT4-fs warning (device sda1)", "kernel", "warning", { unit: "kernel", boot, priority: 4 }]],
  );

  const unitCatalog = await catalogSource(agent.system, unitId);
  assert.equal(unitCatalog.retainedEntries, 2);
  assert.deepEqual(unitCatalog.gaps.map(({ reason }) => reason), ["cursor"]);

  const otherHostUnit = { ...sources[0], id: `journal:${"f".repeat(32)}/backup.service`, access: "list", grant: undefined };
  const missingUnit = { ...sources[0], state: "missing" };
  const dockerWithSameName = source("d", "backup.service", "list");
  const rejectedReplacement = await sync(agent.token, inventory([{ ...missingUnit, replacedBy: dockerWithSameName.id }]));
  assert.equal(rejectedReplacement.status, 400);
  const afterMove = await sync(agent.token, inventory([missingUnit, sources[1], otherHostUnit, dockerWithSameName]));
  assert.deepEqual(afterMove.body.sessions.map(({ source }) => source), [kernelId]);
  const oldUnit = await catalogSource(agent.system, unitId);
  assert.equal(oldUnit.lastCapture.endReason, "missing");
  assert.equal(oldUnit.replacedBy, null);
  assert.equal((await catalogSource(agent.system, otherHostUnit.id)).capture, null);
});
