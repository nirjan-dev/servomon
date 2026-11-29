import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BASIC, bearer, call, enrollAgent, startServer } from "./helpers/server.mjs";

const source = (suffix) => `docker:engine/${suffix.repeat(64)}`;
const first = source("a");
const sibling = source("b");
const requests = "/api/logs/access-requests";
const review = "/api/logs/access-review";

function post(base, path, auth, json, headers) {
  return call(base, path, { method: "POST", auth, json, headers });
}

async function auditLines(dataDir) {
  const audit = join(dataDir, "data", "audit");
  return Promise.all((await readdir(audit)).map((file) => readFile(join(audit, file), "utf8")));
}

function sync(base, auth, entries = {}, destination = base) {
  return post(base, "/api/logs/sync", auth, {
    revision: 1,
    coverage: { docker: { status: "ok" } },
    reviewDestination: destination,
    sources: [first, sibling].map((id) => ({
      id, kind: "docker", name: "same-name", state: "running", access: "list",
      ...(entries[id] ? { approval: entries[id] } : {}),
    })),
  });
}

async function catalog(base, id) {
  const result = await call(base, "/api/logs/sources", { auth: BASIC });
  assert.equal(result.status, 200);
  return result.body.systems.find((s) => s.system === "host").sources.find((s) => s.id === id);
}

const capture = (base, id, mode) => post(base, "/api/logs/capture", BASIC, {
  system: "host", source: id, mode, ...(mode === "debug" ? { minutes: 15 } : {}),
});

test("one-session approval is bound, consumed once, and audited without its code", async (t) => {
  const { base, dataDir, stop, advanceClock } = await startServer();
  t.after(stop);
  const enrollment = await enrollAgent(base, "host");
  const host = bearer(enrollment.token);
  const other = bearer((await enrollAgent(base, "other")).token);
  assert.equal((await sync(base, host)).status, 200);
  const target = { system: "host", source: first, destination: base, enrollment: (await catalog(base, first)).requestEnrollment };
  assert.equal((await post(base, requests, host, target)).status, 401);
  assert.equal((await post(base, requests, BASIC, target, { origin: "https://elsewhere.test" })).status, 403);
  assert.equal((await post(base, requests, BASIC, { ...target, destination: "https://elsewhere.test" })).status, 409);
  const created = await post(base, requests, BASIC, target);
  assert.equal(created.status, 201);
  const { code } = created.body;
  assert.match(code, /^[a-f0-9]{32}$/);
  assert.equal((await post(base, requests, BASIC, target)).status, 409);
  assert.equal((await catalog(base, first)).accessRequest.status, "pending");
  assert.equal(JSON.stringify(await catalog(base, first)).includes(code), false);
  assert.equal((await capture(base, first, "debug")).status, 403);
  assert.equal((await post(base, review, BASIC, { code })).status, 403);
  assert.equal((await post(base, review, other, { code })).status, 404);
  const read = await post(base, review, host, { code });
  assert.equal(read.status, 200);
  assert.equal(read.body.source, first);
  assert.equal(read.body.destination, base);
  assert.equal(read.body.expiresAt, created.body.expiresAt);
  assert.equal((await post(base, review, host, { code, decision: "session", source: sibling })).status, 400);
  const approved = await post(base, review, host, { code, decision: "session", request: read.body.request });
  assert.equal(approved.status, 200);
  assert.equal((await post(base, review, host, { code })).status, 404);
  assert.equal((await catalog(base, first)).accessRequest.status, "approved-session");
  assert.equal((await capture(base, first, "always")).status, 403);
  assert.deepEqual((await sync(base, host, { [sibling]: read.body.request })).body.sessions, []);
  assert.deepEqual((await sync(base, host, { [first]: read.body.request }, "https://elsewhere.test")).body.sessions, []);
  const registered = await sync(base, host, { [first]: read.body.request });
  assert.equal(registered.body.sessions.length, 1);
  assert.equal(registered.body.sessions[0].source, first);
  assert.equal(registered.body.sessions[0].until, approved.body.until);
  assert.equal((await capture(base, first, "off")).status, 200);
  assert.deepEqual((await sync(base, host, { [first]: read.body.request })).body.sessions, []);
  assert.equal((await capture(base, first, "debug")).status, 403);
  await advanceClock(16 * 60_000);
  assert.equal((await catalog(base, first)).accessRequest.status, "expired");
  assert.deepEqual((await sync(base, host, { [first]: read.body.request })).body.sessions, []);
  const audits = await auditLines(dataDir);
  assert.ok(audits.some((line) => line.includes('"log-access-requested"') && line.includes(first)));
  assert.ok(audits.some((line) => line.includes('"log-access-approved"') && line.includes(first)));
  assert.ok(audits.every((line) => !line.includes(code)));
});

test("denial does not grant access and reusable approval starts Off and can be withdrawn", async (t) => {
  const { base, dataDir, stop } = await startServer();
  t.after(stop);
  const enrollment = await enrollAgent(base, "host");
  const host = bearer(enrollment.token);
  await sync(base, host);
  const target = { system: "host", source: first, destination: base, enrollment: (await catalog(base, first)).requestEnrollment };
  async function decide(decision) {
    const { status, body: { code } } = await post(base, requests, BASIC, target);
    assert.equal(status, 201);
    const { body: { request } } = await post(base, review, host, { code });
    const reply = await post(base, review, host, { code, request, decision });
    assert.equal(reply.status, 200);
    return { code, request };
  }
  const denied = await decide("deny");
  assert.equal((await catalog(base, first)).accessRequest.status, "denied");
  assert.deepEqual((await sync(base, host, { [first]: denied.request })).body.sessions, []);
  assert.equal((await capture(base, first, "debug")).status, 403);
  const reusable = await decide("reusable");
  assert.equal((await capture(base, first, "always")).status, 403, "local installation not synced yet");
  assert.deepEqual((await sync(base, host, { [first]: reusable.request })).body.sessions, []);
  assert.equal((await catalog(base, first)).accessRequest.status, "approved-reusable");
  assert.equal((await catalog(base, first)).allowAlways, true);
  const settings = await call(base, "/api/logs/attention/settings", {
    method: "PUT", auth: BASIC, json: { system: "host", source: first, format: "json" },
  });
  assert.equal(settings.status, 200, "reviewed reusable grants support Docker attention opt-in");
  const format = async () => (await call(base, "/api/logs/attention/settings?system=host", { auth: BASIC })).body.formats[first];
  assert.equal((await capture(base, sibling, "always")).status, 403);
  assert.equal((await capture(base, first, "debug")).status, 200);
  await capture(base, first, "off");
  assert.equal((await capture(base, first, "always")).status, 200, "granted for later captures");
  assert.equal((await sync(base, host, { [first]: reusable.request })).body.sessions[0].mode, "always");
  assert.equal(await format(), "json", "sync retains attention format under the same reviewed grant");
  assert.deepEqual((await sync(base, host)).body.sessions, []);
  assert.equal((await catalog(base, first)).accessRequest.status, "revoked");
  assert.equal(await format(), undefined, "revocation removes the bound attention format");
  assert.deepEqual((await sync(base, host, { [first]: reusable.request })).body.sessions, []);
  assert.equal((await capture(base, first, "always")).status, 403, "stale grant cannot restore access");
  const audits = await auditLines(dataDir);
  assert.ok(audits.some((line) => line.includes('"log-access-denied"') && line.includes(first)));
  assert.ok(audits.some((line) => line.includes('"log-access-revoked"') && line.includes(first)));
  assert.ok(audits.every((line) => !line.includes(denied.code) && !line.includes(reusable.code)));
});

test("pending requests expire and are bounded per enrollment", async (t) => {
  const { base, stop, advanceClock } = await startServer();
  t.after(stop);
  const enrollment = await enrollAgent(base, "host");
  const host = bearer(enrollment.token);
  const ids = [first, sibling, ...["c", "d", "e", "f"].map(source)];
  async function inventory(auth) {
    return post(base, "/api/logs/sync", auth, {
      revision: 1, coverage: { docker: { status: "ok" } }, reviewDestination: base,
      sources: ids.map((id) => ({ id, kind: "docker", name: "container", state: "running", access: "list" })),
    });
  }
  assert.equal((await inventory(host)).status, 200);
  const target = { system: "host", destination: base, enrollment: (await catalog(base, first)).requestEnrollment };
  const create = (id) => post(base, requests, BASIC, { ...target, source: id });
  const created = await Promise.all(ids.slice(0, 5).map(create));
  assert.ok(created.every(({ status }) => status === 201));
  assert.equal((await create(ids[5])).status, 429);
  const { code } = created[0].body;
  await advanceClock(10 * 60_000 + 1);
  assert.equal((await catalog(base, first)).accessRequest.status, "expired");
  assert.equal((await post(base, review, host, { code })).status, 410);
  const { body: replacement } = await create(first);
  assert.notEqual(replacement.code, code);
  await call(base, `/api/agents/${enrollment.agentId}`, { method: "DELETE", auth: BASIC });
  const next = await enrollAgent(base, "host");
  assert.equal((await inventory(bearer(next.token))).status, 200);
  assert.equal((await catalog(base, first)).accessRequest, null);
  assert.equal((await create(first)).status, 409, "old web preview cannot retarget a new enrollment");
  assert.equal((await post(base, review, bearer(next.token), { code: replacement.code })).status, 404);
});
