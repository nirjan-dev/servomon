import { assert, assertEquals } from "@std/assert";
import { BACKUP_ID, cli, PROXY_ID, sourceId, startDaemon, terminal, withHost } from "./testHost.ts";

Deno.test("review requires a local interactive choice and reads only the approved run", async () => {
  await withHost(async (host) => {
    const source = sourceId(PROXY_ID);
    const sibling = sourceId(BACKUP_ID);
    const code = "1".repeat(32);
    const request = crypto.randomUUID();
    const wrongRun = crypto.randomUUID();
    const decisionCalls: string[] = [];
    let approvedAt = 0;
    let destination = "";
    assertEquals((await cli(host, ["share", source, sibling, "--list-only"])).code, 0);
    const daemon = startDaemon(host, {
      review: async (http) => {
        assertEquals(http.headers.get("authorization"), "Bearer agent-token-for-test");
        const input = await http.json();
        assertEquals(input.code, code);
        if (approvedAt) return new Response(null, { status: 404 });
        if (!input.decision) return Response.json({ request, source, destination, expiresAt: Date.now() + 60_000 });
        assertEquals(input.request, request);
        decisionCalls.push(input.decision);
        approvedAt = Date.now();
        return Response.json({ now: approvedAt, until: approvedAt + 900_000 });
      },
      sessions: () => {
        const startedAt = approvedAt || Date.now();
        const run = { source, session: request, grant: request, mode: "debug" as const, startedAt, until: startedAt + 900_000 };
        return [
          { ...run, session: wrongRun },
          { ...run, source: sibling, session: crypto.randomUUID() },
          run,
        ];
      },
    });
    destination = daemon.serverUrl;
    try {
      await Deno.writeTextFile(`${host.dir}/.env`, `SERVER_URL=${destination}\nAGENT_TOKEN=agent-token-for-test\n`);
      await daemon.waitForSync(() => true);
      const noninteractive = await cli(host, ["review", code]);
      assertEquals(noninteractive.code, 1);
      assert(noninteractive.stderr.includes("interactive terminal"));
      assertEquals(host.engine.logRequests, []);

      const changed = terminal(host, ["review", code]);
      await changed.expect(/Decision \[1\/2\/3/);
      const originals = host.engine.containers;
      host.engine.containers = originals.map((container) => container.Id === PROXY_ID ? { ...container, Id: "d".repeat(64) } : container);
      await changed.send("1");
      const refused = await changed.finish();
      assertEquals(refused.code, 1);
      assert(refused.output.includes("exact local source is no longer available"));
      assertEquals(decisionCalls, []);
      host.engine.containers = originals;

      const valid = terminal(host, ["review", code]);
      const preview = await valid.expect(/Decision \[1\/2\/3/);
      assert(preview.includes(source) && preview.includes(destination));
      assert(preview.includes("Allow this session") && preview.includes("Allow future captures") && preview.includes("Deny"));
      await valid.send("1");
      assertEquals((await valid.finish()).code, 0);
      assertEquals(decisionCalls, ["session"]);
      await daemon.waitForSync(({ body }) => body.reviewDestination === destination && body.sources.some((entry) => entry.approval === request));
      await daemon.waitFor(() => host.engine.openLogStreams(PROXY_ID) === 1, "approved container stream did not open");
      await host.engine.emit(PROXY_ID, "stdout", ["approved output\n"]);
      await daemon.waitFor(() => daemon.uploads.length === 1, "no approved output uploaded");
      assertEquals(daemon.uploads.map((upload) => upload.session), [request]);
      assertEquals(host.engine.logRequests.map((read) => read.containerId), [PROXY_ID]);

      const replay = terminal(host, ["review", code]);
      assertEquals((await replay.finish()).code, 1);
      assertEquals((await cli(host, ["share", source, "--list-only"])).code, 0);
      await daemon.waitFor(() => host.engine.openLogStreams(PROXY_ID) === 0, "local revocation did not stop the reader");
      await daemon.waitForSync(({ body }) => body.revision >= 3 && !body.sources.some((entry) => entry.approval));
      assertEquals(host.engine.logRequests.map((read) => read.containerId), [PROXY_ID]);
    } finally {
      await daemon.stop();
    }
  });
});
