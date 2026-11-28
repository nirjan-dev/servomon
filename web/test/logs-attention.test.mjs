import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { BASIC, bearer, call, enrollAgent, sleep, startServer } from "./helpers/server.mjs";

const MIN = 60_000;
const journal = { id: `journal:${"1".repeat(32)}/backup.service`, kind: "journal", name: "backup.service", state: "active", access: "capture", grant: "grant-journal" };
const docker = { id: `docker:engine/${"2".repeat(64)}`, kind: "docker", name: "worker", state: "running", access: "capture", grant: "grant-docker" };
const secret = "DO-NOT-NOTIFY-THIS @everyone";
const messageId = "a".repeat(32);
const journalRecord = (time, overrides = {}) => ({
  time, stream: "journal", severity: "critical", message: secret, truncated: false,
  meta: { unit: "backup.service", boot: null, priority: 2, messageId }, ...overrides,
});
const dockerRecord = (message, overrides = {}) => ({ time: null, stream: "stderr", severity: "critical", message, truncated: false, ...overrides });

async function scenario(t) {
  const notices = [];
  const webhook = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    notices.push(JSON.parse(body));
    response.writeHead(204).end();
  });
  await new Promise((resolve) => webhook.listen(0, "127.0.0.1", resolve));
  t.after(() => webhook.close());
  const env = { NUXT_PUBLIC_ENABLE_DISCORD_ALERTS: "true", NUXT_DISCORD_WEBHOOK_URL: `http://127.0.0.1:${webhook.address().port}/` };
  let server = await startServer({ env });
  t.after(() => server.stop());
  const system = "triage";
  const agent = await enrollAgent(server.base, system);
  const operator = (path, method = "GET", json, headers) => call(server.base, path, { method, auth: BASIC, json, headers });
  const asAgent = (path, json) => call(server.base, path, { method: "POST", auth: bearer(agent.token), json });
  const sync = async (sources = [journal, docker]) => {
    const reply = await asAgent("/api/logs/sync", { revision: 1, coverage: { docker: { status: "ok" }, journal: { status: "ok" } }, sources });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body;
  };
  const start = (source) => operator("/api/logs/capture", "POST", { system, source: source.id, mode: "always" });
  const upload = (session, records, options = {}) => asAgent("/api/logs/batch", { source: session.source, session: session.session, batch: randomUUID(), dropped: 0, records, ...options });
  const groups = (acknowledged = false) => operator(`/api/logs/attention?acknowledged=${acknowledged}`);
  const summary = () => operator("/api/logs/attention/summary");
  const settings = (patch) => operator("/api/logs/attention/settings", "PUT", { system, ...patch });
  await sync();
  assert.equal((await start(journal)).status, 200);
  assert.equal((await start(docker)).status, 200);
  return { notices, agent, system, operator, asAgent, sync, upload, groups, summary, settings,
    get server() { return server; },
    async restart() {
      const { dataDir } = server;
      await server.stop({ keepData: true });
      server = await startServer({ dataDir, env });
    },
  };
}

async function waitForNotices(notices, count) {
  const deadline = Date.now() + 4000;
  while (notices.length < count && Date.now() < deadline) await sleep(20);
  assert.equal(notices.length, count);
}

test("40 journal occurrences form one shared episode and one safe notification; retries, replay and acknowledgement do not erase evidence", async (t) => {
  const s = await scenario(t);
  const synced = await s.sync();
  const session = synced.sessions.find((session) => session.source === journal.id);
  assert.deepEqual((await s.summary()).body, { groups: 0, systems: 0 });
  assert.equal((await s.asAgent("/api/logs/attention/acknowledge", { id: 1 })).status, 401);
  assert.equal((await call(s.server.base, "/api/logs/attention/summary", { auth: bearer(s.agent.token) })).status, 401);
  assert.equal((await s.settings({ notifications: true })).status, 200);
  const records = Array.from({ length: 40 }, (_, i) => journalRecord(synced.syncedAt, { position: `journal-cursor-${i}` }));
  const batch = randomUUID();
  assert.equal((await s.upload(session, records, { batch })).body.accepted, 40);
  await waitForNotices(s.notices, 1);
  assert.match(s.notices[0].content, /triage.*40/);
  assert.doesNotMatch(JSON.stringify(s.notices[0]), /DO-NOT-NOTIFY|@everyone|backup\.service|journal-cursor/);
  assert.equal((await s.upload(session, records, { batch })).body.duplicate, true);
  await s.restart();
  assert.equal((await s.upload(session, records)).status, 200);
  let open = await s.groups();
  assert.equal(open.status, 200);
  assert.equal(open.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(JSON.stringify(open.body), /DO-NOT-NOTIFY|journal-cursor/);
  assert.deepEqual((await s.summary()).body, { groups: 1, systems: 1 });
  assert.equal(open.body.groups.length, 1);
  const group = open.body.groups[0];
  assert.equal(group.count, 40);
  assert.equal(group.rule, "journal-critical");
  assert.equal(group.code, messageId);
  assert.equal(group.firstSeen, group.lastSeen);
  assert.ok(group.evidence);
  const context = await s.operator("/api/logs/query", "POST", { system: s.system, around: group.evidence });
  assert.equal(context.body.focus, group.evidence);
  assert.equal(context.body.entries.find((entry) => entry.seq === group.evidence).message, secret);
  assert.equal((await s.operator("/api/logs/attention/acknowledge", "POST", { id: group.id }, { Origin: "https://wrong.invalid" })).status, 403);
  assert.equal((await s.operator("/api/logs/attention/acknowledge", "POST", { id: group.id })).status, 200);
  assert.equal((await s.upload(session, [journalRecord(synced.syncedAt, { position: "genuine-identical-repeat" })])).status, 200);
  assert.deepEqual((await s.summary()).body, { groups: 0, systems: 0 });
  let reviewed = (await s.groups(true)).body.groups[0];
  assert.equal(reviewed.count, 41);
  assert.ok(reviewed.acknowledgedAt);
  assert.ok(reviewed.evidence);

  await s.server.advanceClock(15 * MIN + 1);
  const renewed = await s.sync();
  assert.equal((await s.upload(session, [journalRecord(renewed.syncedAt, { position: "new-episode" })])).status, 200);
  await waitForNotices(s.notices, 2);
  open = await s.groups();
  assert.notEqual(open.body.groups[0].id, group.id);
  assert.equal(open.body.groups[0].count, 1);
  assert.equal(s.notices.length, 2);
  assert.equal((await s.operator(`/api/systems/${s.system}`, "DELETE")).status, 200);
  assert.deepEqual((await s.summary()).body, { groups: 0, systems: 0 });
  assert.deepEqual((await s.groups(true)).body.groups, []);
});

test("critical rules require explicit Docker format and real priority, with per-system notification gates", async (t) => {
  const s = await scenario(t);
  const synced = await s.sync();
  const js = synced.sessions.find((session) => session.source === journal.id);
  const ds = synced.sessions.find((session) => session.source === docker.id);
  const json = dockerRecord(`{"level":"fatal","message":"${secret}"}`, { time: synced.syncedAt });
  const upload = async (session, records) => assert.equal((await s.upload(session, records)).status, 200);
  await upload(ds, [json]);
  assert.equal((await s.summary()).body.groups, 0, "Docker is off by default");
  assert.equal((await s.settings({ source: docker.id, format: "json" })).status, 200);
  await upload(ds, [dockerRecord('{"msg":{"level":"fatal"}}'), dockerRecord('level=fatal'), dockerRecord('prefix level=fatal'), dockerRecord('{"level":"error"}'), dockerRecord('{"level":"fatal"', { truncated: true }), dockerRecord("fatal")]);
  await upload(js, [journalRecord(synced.syncedAt, { meta: { unit: "backup.service", boot: null, priority: 3 } })]);
  assert.equal((await s.summary()).body.groups, 0);
  await upload(ds, [json, json]);
  const first = (await s.groups()).body.groups[0];
  assert.equal(first.rule, "docker-fatal");
  assert.equal(first.count, 2, "same timestamp and text without positions are genuine occurrences");
  assert.equal(first.notification, "off");

  assert.equal((await s.settings({ source: docker.id, format: "logfmt" })).status, 200);
  assert.equal((await s.settings({ notifications: true })).status, 200);
  assert.equal((await s.operator("/api/system-config", "PUT", { system: s.system, enableAlerts: false })).status, 200);
  await upload(ds, [dockerRecord('msg="not a real level=critical"'), dockerRecord('level=critical-ish'), dockerRecord('level=critical other words')]);
  assert.equal((await s.summary()).body.groups, 1);
  await upload(ds, [dockerRecord('msg="safe probe" level=critical', { time: synced.syncedAt, position: "1234567891234567890:1" })]);
  assert.equal((await s.groups()).body.groups[0].notification, "system-disabled");
  assert.equal((await s.operator("/api/system-config", "PUT", { system: s.system, enableAlerts: true })).status, 200);
  const emergency = { unit: "backup.service", boot: null, priority: 0 };
  await upload(js, [journalRecord(synced.syncedAt, { historical: true, position: "catchup", meta: emergency })]);
  assert.equal((await s.groups()).body.groups[0].notification, "historical");
  await upload(js, [journalRecord(synced.syncedAt, { position: "fresh", meta: { ...emergency, priority: 1 } })]);
  await waitForNotices(s.notices, 1);
  await upload(js, [journalRecord(synced.syncedAt, { position: "fresh-distinct-code", meta: { ...emergency, messageId: "b".repeat(32) } })]);
  assert.equal((await s.groups()).body.groups[0].notification, "rate-limited");
  assert.equal(s.notices.length, 1);

  // The same source ID with a different host grant starts without Docker rules.
  const regranted = { ...docker, grant: "docker-regranted" };
  await s.sync([journal, regranted]);
  assert.equal((await s.operator("/api/logs/attention/settings?system=triage")).body.formats[docker.id], undefined);
});
