// Timed debug capture, driven like a host runs it: the host owner grants
// capture with the CLI, the agent daemon learns sessions from its sync with a
// fake Servomon server and reads container output from a fake Docker Engine.
import { assert, assertEquals } from "@std/assert";
import {
  accepted,
  BACKUP_ID,
  type CaptureSession,
  cli,
  DB_ID,
  type Daemon,
  type Host,
  PROXY_ID,
  sourceId,
  startDaemon,
  type SyncBody,
  withHost,
} from "./testHost.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";

const grantOf = (sync: SyncBody, id: string) => sync.sources.find((s) => s.id === id)?.grant;

/** A session for `container` under its current grant, started at `startedAt` and lasting `ms`. */
function sessionFor(container: string, startedAt: number, ms: number, session = SESSION) {
  return (sync: SyncBody): CaptureSession[] => {
    const grant = grantOf(sync, sourceId(container));
    return grant ? [{ source: sourceId(container), session, grant, startedAt, until: startedAt + ms }] : [];
  };
}

async function waitForStream(host: Host, daemon: Daemon, container: string) {
  await daemon.waitFor(() => host.engine.openLogStreams(container) === 1, "the agent opens the container's log stream");
}

const nsAt = (ms: number) => BigInt(ms) * 1_000_000n;

Deno.test("--timed-only and --allow-capture grant capture; every share issues a new grant and narrowing drops it", async () => {
  await withHost(async (host) => {
    const timed = await cli(host, ["share", sourceId(PROXY_ID), "--timed-only"]);
    assertEquals(timed.code, 0, timed.stderr);
    assert(/Hidden\s+->\s+Timed only\s+proxy/.test(timed.stdout), timed.stdout);
    assert(timed.stdout.includes("Capture starts Off") && timed.stdout.includes("every operator"), timed.stdout);
    const status = await cli(host, ["status"]);
    assert(/proxy\s+docker\s+Timed only/.test(status.stdout), status.stdout);

    const daemon = startDaemon(host);
    try {
      const first = await daemon.waitForSync((s) => s.body.revision === 1);
      const firstGrant = grantOf(first.body, sourceId(PROXY_ID));
      assertEquals(first.body.sources.map((s) => [s.id, s.access]), [[sourceId(PROXY_ID), "timed"]]);
      assert(firstGrant, "a capture grant carries a grant ID");

      assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--allow-capture"])).code, 0);
      const second = await daemon.waitForSync((s) => s.body.revision === 2);
      assertEquals(second.body.sources[0].access, "capture");
      assert(grantOf(second.body, sourceId(PROXY_ID)) && grantOf(second.body, sourceId(PROXY_ID)) !== firstGrant);

      assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--list-only"])).code, 0);
      const third = await daemon.waitForSync((s) => s.body.revision === 3);
      assertEquals(third.body.sources, [{ id: sourceId(PROXY_ID), kind: "docker", name: "proxy", state: "running", access: "list" }]);
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("the agent captures a Debug session from its start, with bounded lines and structured severities, until its deadline", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--timed-only"])).code, 0);
    const startedAt = Date.now();
    const daemon = startDaemon(host, { sessions: sessionFor(PROXY_ID, startedAt, 8_000) });
    try {
      await waitForStream(host, daemon, PROXY_ID);
      assertEquals(host.engine.logRequests.map((r) => r.containerId), [PROXY_ID], "only the session's container is read");
      const since = Number(host.engine.logRequests[0].since);
      assert(Math.abs(since * 1000 - startedAt) < 1, `reads from the session start, not earlier (since=${since})`);
      await daemon.waitForSync((s) => s.body.captures.some((c) => c.session === SESSION && c.state === "reading"));

      const t = nsAt(Date.now());
      await host.engine.emit(PROXY_ID, "stdout", ["hello\n"], t);
      await host.engine.emit(PROXY_ID, "stderr", ["oops on stderr\n"], t + 1n);
      await host.engine.emit(PROXY_ID, "stdout", ['{"level":"error","msg":"db down"}\n', "level=warn retrying\n"], t + 2n);
      await host.engine.emit(PROXY_ID, "stdout", ["login password=hunter2 Authorization: Bearer abc.def\n"], t + 3n);
      // One 40 000-byte line, split by the engine into frames that each repeat the timestamp.
      await host.engine.emit(PROXY_ID, "stdout", ["x".repeat(16_384), "x".repeat(16_384), `${"x".repeat(7_232)}\n`], t + 4n);
      await host.engine.emit(PROXY_ID, "stdout", ["after the long line\n"], t + 5n);
      await daemon.waitFor(() => accepted(daemon).length >= 7, "records are uploaded");

      const records = accepted(daemon);
      assertEquals(records.map((r) => [r.stream, r.severity]), [
        ["stdout", "unknown"],
        ["stderr", "unknown"],
        ["stdout", "error"],
        ["stdout", "warning"],
        ["stdout", "unknown"],
        ["stdout", "unknown"],
        ["stdout", "unknown"],
      ]);
      assertEquals(records[0].message, "hello");
      assertEquals(records[0].time, Number(t / 1_000_000n));
      assertEquals(records[3].message, "level=warn retrying");
      assert(!records[4].message.includes("hunter2") && !records[4].message.includes("abc.def"), records[4].message);
      assertEquals(new TextEncoder().encode(records[5].message).length, 8 * 1024);
      assert(/^x+$/.test(records[5].message), "continuation frames do not leak timestamps into the line");
      assertEquals([records[5].truncated, records[6].truncated], [true, false]);
      assertEquals(records[6].message, "after the long line");
      for (const upload of daemon.uploads) {
        assertEquals([upload.session, upload.source], [SESSION, sourceId(PROXY_ID)]);
        assert(new TextEncoder().encode(JSON.stringify(upload)).length <= 64 * 1024, "batches stay within 64 KiB");
      }

      // The deadline ends the session on the host, without a word from the server.
      await daemon.waitFor(() => host.engine.openLogStreams(PROXY_ID) === 0, "the reader stops at the deadline", 15_000);
      assert(Date.now() - startedAt < 8_000 + 3_000, "stopped promptly at the deadline");
      const uploaded = daemon.uploads.length;
      await new Promise((r) => setTimeout(r, 3_000));
      assertEquals(host.engine.openLogStreams(PROXY_ID), 0, "an expired session is never reopened");
      assertEquals(daemon.uploads.length, uploaded);
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("TTY containers are captured as one combined stream", async () => {
  await withHost(async (host) => {
    host.engine.containers = host.engine.containers.map((c) => c.Id === DB_ID ? { ...c, Tty: true } : c);
    assertEquals((await cli(host, ["share", sourceId(DB_ID), "--allow-capture"])).code, 0);
    const daemon = startDaemon(host, { sessions: sessionFor(DB_ID, Date.now(), 60_000) });
    try {
      await waitForStream(host, daemon, DB_ID);
      await host.engine.emit(DB_ID, "stdout", ["first\r\n"], nsAt(Date.now()));
      await host.engine.emit(DB_ID, "stdout", ["second\r\n"], nsAt(Date.now()) + 1n);
      await daemon.waitFor(() => accepted(daemon).length >= 2, "records are uploaded");
      assertEquals(accepted(daemon).map((r) => [r.stream, r.message]), [["tty", "first"], ["tty", "second"]]);
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("sessions outside the local grant are never read", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--timed-only"])).code, 0);
    assertEquals((await cli(host, ["share", sourceId(BACKUP_ID), "--list-only"])).code, 0);
    const now = Date.now();
    const daemon = startDaemon(host, {
      sessions: () => [
        // A grant ID the host never issued (stale or replayed).
        { source: sourceId(PROXY_ID), session: SESSION, grant: "not-the-current-grant", startedAt: now, until: now + 60_000 },
        // List only: names, never contents.
        { source: sourceId(BACKUP_ID), session: "22222222-2222-4222-8222-222222222222", grant: "any-grant-id", startedAt: now, until: now + 60_000 },
        // Hidden.
        { source: sourceId(DB_ID), session: "33333333-3333-4333-8333-333333333333", grant: "any-grant-id", startedAt: now, until: now + 60_000 },
      ],
    });
    try {
      await daemon.waitForSync(() => true);
      await new Promise((r) => setTimeout(r, 2_500));
      assertEquals(host.engine.logRequests, []);
      assertEquals(daemon.uploads, []);
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("a retried upload reuses its batch ID, and a server rejection stops the reader at once", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--timed-only"])).code, 0);
    let reject = false;
    const daemon = startDaemon(host, {
      sessions: sessionFor(PROXY_ID, Date.now(), 60_000),
      // The first attempt of the first batch is lost; after Stop the server rejects the session.
      batchStatus: (_body, attempt) => reject ? 409 : daemon.uploads.length === 1 && attempt === 1 ? 503 : 200,
    });
    try {
      await waitForStream(host, daemon, PROXY_ID);
      await host.engine.emit(PROXY_ID, "stdout", ["one\n"], nsAt(Date.now()));
      await daemon.waitFor(() => daemon.uploads.length >= 2, "the failed batch is retried");
      assertEquals(daemon.uploads[1].batch, daemon.uploads[0].batch);
      assertEquals(accepted(daemon).map((r) => r.message), ["one"]);

      reject = true;
      await host.engine.emit(PROXY_ID, "stdout", ["two\n"], nsAt(Date.now()));
      const rejectedAt = Date.now();
      await daemon.waitFor(() => host.engine.openLogStreams(PROXY_ID) === 0, "the reader stops after the rejection", 5_000);
      assert(Date.now() - rejectedAt < 4_000);
      const uploads = daemon.uploads.length;
      await host.engine.emit(PROXY_ID, "stdout", ["three\n"], nsAt(Date.now()));
      await new Promise((r) => setTimeout(r, 2_500));
      assertEquals(daemon.uploads.length, uploads, "nothing more is sent for a rejected session");
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("logs remove stops a running capture locally, while the server still lists the session", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--timed-only"])).code, 0);
    // The server keeps listing the session under the original grant, as if it had not synced yet.
    const now = Date.now();
    let sticky: CaptureSession[] = [];
    const daemon = startDaemon(host, {
      sessions: (sync) => sticky.length ? sticky : (sticky = sessionFor(PROXY_ID, now, 60_000)(sync)),
    });
    try {
      await waitForStream(host, daemon, PROXY_ID);
      const removedAt = Date.now();
      assertEquals((await cli(host, ["remove", sourceId(PROXY_ID)])).code, 0);
      await daemon.waitFor(() => host.engine.openLogStreams(PROXY_ID) === 0, "the reader stops", 5_000);
      assert(Date.now() - removedAt < 4_000);
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("a logging driver that cannot be read back is reported as unsupported", async () => {
  await withHost(async (host) => {
    host.engine.containers = host.engine.containers.map((c) => c.Id === PROXY_ID ? { ...c, LogDriver: "none" } : c);
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--timed-only"])).code, 0);
    const daemon = startDaemon(host, { sessions: sessionFor(PROXY_ID, Date.now(), 60_000) });
    try {
      const report = await daemon.waitForSync((s) => s.body.captures.some((c) => c.state === "failed"));
      assertEquals(report.body.captures, [{ session: SESSION, state: "failed", reason: "unsupported" }]);
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("a restarted agent resumes after the last delivered record instead of uploading the session again", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--timed-only"])).code, 0);
    const startedAt = Date.now();
    const first = startDaemon(host, { sessions: sessionFor(PROXY_ID, startedAt, 60_000) });
    const delivered = nsAt(Date.now()) + 123_456n;
    try {
      await waitForStream(host, first, PROXY_ID);
      await host.engine.emit(PROXY_ID, "stdout", ["before restart\n"], delivered);
      await first.waitFor(() => accepted(first).length === 1, "the record is delivered");
      // Give the agent a moment to checkpoint after the acknowledgement.
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      await first.stop();
    }
    const second = startDaemon(host, { sessions: sessionFor(PROXY_ID, startedAt, 60_000) });
    try {
      await waitForStream(host, second, PROXY_ID);
      const resumed = host.engine.logRequests.at(-1)!.since;
      assertEquals(resumed, `${delivered / 1_000_000_000n}.${(delivered % 1_000_000_000n).toString().padStart(9, "0")}`);
      // The engine replays the boundary line; the agent does not send it twice.
      await host.engine.emit(PROXY_ID, "stdout", ["before restart\n"], delivered);
      await host.engine.emit(PROXY_ID, "stdout", ["after restart\n"], delivered + 1n);
      await second.waitFor(() => accepted(second).length >= 1, "new records are delivered");
      await new Promise((r) => setTimeout(r, 1_500));
      assertEquals(accepted(second).map((r) => r.message), ["after restart"]);
    } finally {
      await second.stop();
    }
  });
});
