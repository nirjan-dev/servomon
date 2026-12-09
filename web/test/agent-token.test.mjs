// Agent tokens enrolled before tokenDigest (salted scrypt `tokenHash`) keep
// working after upgrade, and the first request that proves one rewrites its
// record to the SHA-256 digest, so later checks never need scrypt.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bearer, call, startServer } from "./helpers/server.mjs";

const TOKEN = randomBytes(32).toString("base64url");
const AGENT_ID = "agent-legacy";
let server;
let recordFile;

before(async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "servomon-test-"));
  const salt = randomBytes(16);
  await mkdir(join(dataDir, "data", "agents"), { recursive: true });
  recordFile = join(dataDir, "data", "agents", AGENT_ID);
  await writeFile(recordFile, JSON.stringify({
    agentId: AGENT_ID,
    system: "legacy-host",
    tokenHash: `${salt.toString("hex")}:${scryptSync(TOKEN, salt, 32).toString("hex")}`,
    fingerprint: "fp-legacy",
    createdAt: 1,
    lastSeenAt: null,
  }));
  server = await startServer({ dataDir });
});

after(async () => {
  await server?.stop();
});

const ticket = (token) => call(server.base, "/api/ws-ticket", { method: "POST", auth: bearer(token) });
const stored = async () => JSON.parse(await readFile(recordFile, "utf8"));

test("a wrong token neither authenticates nor upgrades the legacy record", async () => {
  assert.equal((await ticket(randomBytes(32).toString("base64url"))).status, 401);
  const record = await stored();
  assert.ok(record.tokenHash);
  assert.equal(record.tokenDigest, undefined);
});

test("a legacy token authenticates, including concurrent first requests, and its record is upgraded", async () => {
  const first = await Promise.all([ticket(TOKEN), ticket(TOKEN)]);
  for (const res of first) {
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.system, "legacy-host");
  }
  const record = await stored();
  assert.equal(record.tokenDigest, createHash("sha256").update(TOKEN).digest("hex"));
  assert.equal(record.tokenHash, undefined);
  assert.equal(record.system, "legacy-host");
  assert.equal((await ticket(TOKEN)).status, 200, "the upgraded record still authenticates");
});
