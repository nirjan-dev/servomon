// Standalone browser test against the production build. Run with
// `node --test test/logs-browser.test.mjs` after `pnpm build`. Requires Playwright
// and Chromium; SERVOMON_PLAYWRIGHT_MODULE can point to an external installation.
// Set SERVOMON_CHROMIUM_EXECUTABLE to use an already installed Chromium binary.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { BASIC, OPERATOR, bearer, call, enrollAgent, startServer } from "./helpers/server.mjs";

const system = "browser-logs";
const source = { id: `journal:${"1".repeat(32)}/backup.service`, kind: "journal", name: "backup.service", state: "active", access: "capture", grant: "browser-grant" };
const groupCode = (n) => n.toString(16).padStart(32, "0");

async function seed(t) {
  const server = await startServer();
  t.after(() => server.stop());
  const agent = await enrollAgent(server.base, system);
  async function post(path, json, auth) {
    const reply = await call(server.base, path, { method: "POST", auth, json });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body;
  }
  const asAgent = (path, json) => post(path, json, bearer(agent.token));
  const operator = (path, json) => post(path, json, BASIC);
  const sync = () => asAgent("/api/logs/sync", {
    revision: 1, coverage: { docker: { status: "ok" }, journal: { status: "ok" } }, sources: [source],
  });
  await sync();
  await operator("/api/logs/capture", { system, source: source.id, mode: "always" });
  const { sessions: [session], syncedAt } = await sync();
  const records = Array.from({ length: 1101 }, (_, i) => ({
    time: syncedAt, stream: "journal", severity: i < 51 ? "critical" : "info",
    message: `Browser entry ${i + 1}`, truncated: false,
    ...(i < 51 ? { meta: { unit: source.name, boot: null, priority: 2, messageId: groupCode(i + 1) } } : {}),
  }));
  for (let i = 0; i < records.length; i += 200) {
    const batch = records.slice(i, i + 200);
    const result = await asAgent("/api/logs/batch", {
      batch: randomUUID(), source: source.id, session: session.session, records: batch, dropped: 0,
    });
    assert.equal(result.accepted, batch.length);
  }
  return { base: server.base, purge: () => operator("/api/logs/purge", { system, source: source.id, confirmed: true }) };
}

test("dashboard pages past 1,000 retained entries and clears a purged older Attention page", async (t) => {
  const { chromium } = await import(process.env.SERVOMON_PLAYWRIGHT_MODULE ?? "playwright");
  const { base, purge } = await seed(t);
  const browser = await chromium.launch({ executablePath: process.env.SERVOMON_CHROMIUM_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ httpCredentials: { username: OPERATOR.user, password: OPERATOR.pass } });
  page.setDefaultTimeout(5_000);
  await page.goto(`${base}/logs/browse?system=${system}`);
  const entry = (n) => page.getByText(`Browser entry ${n}`, { exact: true });
  const loadOlder = page.getByRole("button", { name: "Load older entries" });
  await entry(1002).waitFor();
  for (let last = 902; last >= 2; last -= 100) {
    await loadOlder.click();
    await entry(last).waitFor();
  }
  await entry(1101).waitFor({ state: "hidden" });
  await loadOlder.click();
  await entry(1).waitFor();
  await loadOlder.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await entry(1101).waitFor();
  await entry(1).waitFor({ state: "hidden" });

  await page.clock.install();
  await page.goto(`${base}/logs/attention`);
  await page.getByRole("button", { name: "Older groups" }).click();
  const groups = page.getByRole("list", { name: "Critical log groups" });
  await groups.getByText(groupCode(1), { exact: false }).waitFor();
  assert.equal(await groups.getByRole("listitem").count(), 1);
  await purge();
  await page.clock.runFor(10_000);
  await page.getByText("No groups need review", { exact: true }).waitFor();
  await groups.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Newer groups" }).click();
  await page.getByText("No groups need review", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Newer groups" }).waitFor({ state: "hidden" });
});
