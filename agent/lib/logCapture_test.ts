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
  journalId,
  MACHINE_ID,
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
      const first = await daemon.waitForSync((s) => s.body.revision === 2);
      const firstGrant = grantOf(first.body, sourceId(PROXY_ID));
      assertEquals(first.body.sources.map((s) => [s.id, s.access]), [[sourceId(PROXY_ID), "timed"]]);
      assert(firstGrant, "a capture grant carries a grant ID");

      assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--allow-capture"])).code, 0);
      const second = await daemon.waitForSync((s) => s.body.revision === 4);
      assertEquals(second.body.sources[0].access, "capture");
      assert(grantOf(second.body, sourceId(PROXY_ID)) && grantOf(second.body, sourceId(PROXY_ID)) !== firstGrant);

      assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--list-only"])).code, 0);
      const third = await daemon.waitForSync((s) => s.body.revision === 5);
      assertEquals(third.body.sources, [{ id: sourceId(PROXY_ID), kind: "docker", name: "proxy", state: "running", access: "list" }]);
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("offline direct grants bind once; another enrollment or destination needs a new local grant", async () => {
  await withHost(async (host) => {
    const id = sourceId(PROXY_ID);
    await Deno.writeTextFile(`${host.dir}/.env`, "NAME=test-host\n");
    assertEquals((await cli(host, ["share", id, "--allow-capture"])).code, 0);
    let grant: string | undefined;
    const first = startDaemon(host, {
      sessions: (sync) => {
        grant = grantOf(sync, id);
        throw new Error("the first sync never gets an acknowledgement");
      },
    });
    try {
      await first.waitFor(() => Boolean(grant), "the first enrollment attempts to publish its grant");
    } finally {
      await first.stop();
    }

    for (const options of [{ token: "other-enrollment" }, { token: "other-enrollment", destinationPath: "/other" }]) {
      const oldGrant = grant!;
      const daemon = startDaemon(host, {
        ...options,
        sessions: () => [{ source: id, session: SESSION, grant: oldGrant, mode: "always", startedAt: Date.now(), until: null }],
      });
      try {
        const synced = await daemon.waitForSync(() => true);
        assertEquals(synced.body.sources.map((s) => [s.id, s.access, s.grant]), [[id, "list", undefined]]);
        // Explicitly re-share with the configured scope, using the same exposure level.
        assertEquals((await cli(host, ["share", id, "--allow-capture"], {
          SERVER_URL: daemon.serverUrl, AGENT_TOKEN: options.token,
        })).code, 0);
        const reapplied = await daemon.waitForSync((s) => Boolean(grantOf(s.body, id)));
        grant = grantOf(reapplied.body, id);
        assert(grant !== oldGrant, "reapproval must rotate the old grant");
        assertEquals(host.engine.logRequests, [], "the server cannot open a reader with the old grant");
      } finally {
        await daemon.stop();
      }
    }
  });
});

Deno.test("an offline grant with a known destination cannot first bind at another destination", async () => {
  await withHost(async (host) => {
    const id = sourceId(PROXY_ID);
    assertEquals((await cli(host, ["share", id, "--timed-only"])).code, 0);
    const daemon = startDaemon(host, { destinationPath: "/other" });
    try {
      const sync = await daemon.waitForSync(() => true);
      assertEquals(sync.body.sources.map((s) => [s.id, s.access, s.grant]), [[id, "list", undefined]]);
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
      sessions: (sync) => [
        // A grant ID the host never issued (stale or replayed).
        { source: sourceId(PROXY_ID), session: SESSION, grant: "not-the-current-grant", startedAt: now, until: now + 60_000 },
        // Always under a timed-only grant is refused by the agent even if the server asks.
        { source: sourceId(PROXY_ID), session: "44444444-4444-4444-8444-444444444444", grant: grantOf(sync, sourceId(PROXY_ID)) ?? "none", mode: "always", startedAt: now, until: null },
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

Deno.test("disk pressure discards one batch without retrying, then fresh uploads recover", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--timed-only"])).code, 0);
    let pressure = true;
    const daemon = startDaemon(host, {
      sessions: sessionFor(PROXY_ID, Date.now(), 60_000),
      batchStatus: () => pressure ? 507 : 200,
    });
    try {
      await waitForStream(host, daemon, PROXY_ID);
      await host.engine.emit(PROXY_ID, "stdout", ["discard while full\n"], nsAt(Date.now()));
      await daemon.waitFor(() => daemon.uploads.length === 1, "server refuses the first batch");
      pressure = false;
      await host.engine.emit(PROXY_ID, "stdout", ["collected after recovery\n"], nsAt(Date.now()));
      await daemon.waitFor(() => daemon.uploads.length === 2, "a fresh batch reaches the recovered server");
      assertEquals(daemon.uploads.length, 2);
      assert(daemon.uploads[1].batch !== daemon.uploads[0].batch);
      assertEquals(daemon.uploads[1].records.map((r) => r.message), ["collected after recovery"]);
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("purge transport rotation opens Docker at the live tail and cannot replay older records", async () => {
  await withHost(async (host) => {
    const source = sourceId(PROXY_ID);
    assertEquals((await cli(host, ["share", source, "--timed-only"])).code, 0);
    const startedAt = Date.now() - 10_000;
    const rotated = "22222222-2222-4222-8222-222222222222";
    await host.engine.emit(PROXY_ID, "stdout", ["before purge\n"], nsAt(startedAt + 2_000));
    const daemon = startDaemon(host, {
      sessions: (sync) => {
        const grant = grantOf(sync, source);
        return grant ? [{
          source, grant, session: rotated, runId: SESSION, runStartedAt: startedAt,
          // This earlier server-clock value must not reopen erased host history.
          startedAt: startedAt + 1_000, until: startedAt + 60_000,
        }] : [];
      },
    });
    try {
      await waitForStream(host, daemon, PROXY_ID);
      assert(Number(host.engine.logRequests.at(-1)!.since) > (startedAt + 2_000) / 1_000);
      await host.engine.emit(PROXY_ID, "stdout", ["after purge\n"], nsAt(Date.now() + 1));
      await daemon.waitFor(() => accepted(daemon).length > 0, "fresh evidence reaches the server");
      assertEquals(accepted(daemon).map((r) => r.message), ["after purge"]);
      assertEquals(daemon.uploads[0].session, rotated);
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

Deno.test("Docker resume skips the acknowledged occurrence, not new identical lines at its timestamp", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--timed-only"])).code, 0);
    const startedAt = Date.now();
    const first = startDaemon(host, { sessions: sessionFor(PROXY_ID, startedAt, 60_000), attentionPositions: true });
    const delivered = nsAt(Date.now()) + 123_456n;
    try {
      await waitForStream(host, first, PROXY_ID);
      await host.engine.emit(PROXY_ID, "stdout", ["same message\n"], delivered);
      await first.waitFor(() => accepted(first).length === 1, "the record is delivered");
      assertEquals(accepted(first)[0].position, `${delivered}:1`);
      // Give the agent a moment to checkpoint after the acknowledgement.
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      await first.stop();
    }
    const second = startDaemon(host, { sessions: sessionFor(PROXY_ID, startedAt, 60_000), attentionPositions: true });
    try {
      await waitForStream(host, second, PROXY_ID);
      const resumed = host.engine.logRequests.at(-1)!.since;
      assertEquals(resumed, `${delivered / 1_000_000_000n}.${(delivered % 1_000_000_000n).toString().padStart(9, "0")}`);
      // Native overlap contains both the acknowledged occurrence and a new
      // identical occurrence with the same timestamp.
      await host.engine.emit(PROXY_ID, "stdout", ["same message\n"], delivered);
      await host.engine.emit(PROXY_ID, "stdout", ["same message\n"], delivered);
      await host.engine.emit(PROXY_ID, "stdout", ["after restart\n"], delivered + 1n);
      await host.engine.emit(PROXY_ID, "stdout", ["live\n"], nsAt(Date.now()));
      await second.waitFor(() => accepted(second).length >= 3, "new records are delivered");
      await new Promise((r) => setTimeout(r, 1_500));
      assertEquals(accepted(second).slice(0, 2).map((r) => [r.message, r.position]), [
        ["same message", `${delivered}:2`],
        ["after restart", `${delivered + 1n}:1`],
      ]);
      // Equal or later timestamps can still be present before reopening.
      // Keep genuine occurrences for review, but only live output can page.
      assertEquals(accepted(second).map((r) => [r.message, r.historical]), [
        ["same message", true], ["after restart", true], ["live", undefined],
      ]);
    } finally {
      await second.stop();
    }
  });
});

Deno.test("Always sessions run only under --allow-capture and never under --timed-only", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--timed-only"])).code, 0);
    assertEquals((await cli(host, ["share", sourceId(BACKUP_ID), "--allow-capture"])).code, 0);
    const startedAt = Date.now();
    const daemon = startDaemon(host, {
      sessions: (sync) => {
        const proxyGrant = grantOf(sync, sourceId(PROXY_ID));
        const backupGrant = grantOf(sync, sourceId(BACKUP_ID));
        return [
          ...(proxyGrant
            ? [{ source: sourceId(PROXY_ID), session: SESSION, grant: proxyGrant, mode: "always" as const, startedAt, until: null }]
            : []),
          ...(backupGrant
            ? [{
              source: sourceId(BACKUP_ID),
              session: "22222222-2222-4222-8222-222222222222",
              grant: backupGrant,
              mode: "always" as const,
              startedAt,
              until: null,
            }]
            : []),
        ];
      },
    });
    try {
      await waitForStream(host, daemon, BACKUP_ID);
      await host.engine.emit(BACKUP_ID, "stdout", ["backup line\n"], nsAt(Date.now()));
      await daemon.waitFor(() => accepted(daemon).length === 1, "Always record is uploaded");
      assertEquals(accepted(daemon).map((r) => r.message), ["backup line"]);
      assertEquals(host.engine.openLogStreams(PROXY_ID), 0, "timed-only grant never allows Always");
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("Debug saturation leaves space for Always and reports a quiet source's only drop through sync", async () => {
  await withHost(async (host) => {
    const backupSession = "22222222-2222-4222-8222-222222222222";
    const quietSession = "33333333-3333-4333-8333-333333333333";
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), sourceId(DB_ID), "--timed-only"])).code, 0);
    assertEquals((await cli(host, ["share", sourceId(BACKUP_ID), "--allow-capture"])).code, 0);
    const startedAt = Date.now();
    let blocked = true;
    let rejectQuiet = true;
    let unacknowledged: SyncBody["captures"][number]["drops"];
    const daemon = startDaemon(host, {
      captureDrops: true,
      batchStatus: () => blocked ? 503 : 200,
      sessions: (sync) => {
        const quietDrop = sync.captures.find((report) => report.session === quietSession)?.drops;
        if (rejectQuiet && quietDrop) {
          unacknowledged = quietDrop;
          throw new Error("sync acknowledgement was lost");
        }
        return [
          ...sessionFor(PROXY_ID, startedAt, 60_000)(sync),
          ...sessionFor(DB_ID, startedAt, 60_000, quietSession)(sync),
          ...sessionFor(BACKUP_ID, startedAt, 60_000, backupSession)(sync).map((session) => ({ ...session, mode: "always" as const, until: null })),
        ];
      },
    });
    try {
      await waitForStream(host, daemon, PROXY_ID);
      await waitForStream(host, daemon, DB_ID);
      await waitForStream(host, daemon, BACKUP_ID);
      await host.engine.emit(PROXY_ID, "stdout", Array(180).fill(`${"x".repeat(8190)}\n`));
      await daemon.waitForSync((sync) => sync.body.captures.some((report) => report.session === SESSION && !!report.drops));
      await host.engine.emit(DB_ID, "stdout", [`${"q".repeat(8190)}\n`]);
      await host.engine.emit(BACKUP_ID, "stderr", ["level=error backup failed\n"]);
      await daemon.waitFor(() => !!unacknowledged, "quiet source reports a drop without a batch");
      assertEquals((await cli(host, ["remove", sourceId(DB_ID)])).code, 0);
      await daemon.waitFor(() => host.engine.openLogStreams(DB_ID) === 0, "local removal closes the quiet reader");
      rejectQuiet = false;
      const synced = await daemon.waitForSync((sync) => sync.body.captures.some((report) => report.session === quietSession && !!report.drops));
      const quiet = synced.body.captures.find((report) => report.session === quietSession)!;
      assertEquals(quiet.state, "stopped");
      assertEquals(quiet.drops, unacknowledged, "retry preserves the drop count and epoch after removal");
      assertEquals(quiet.drops?.count, 1);
      assert(/^[0-9a-f-]{36}$/.test(quiet.drops!.epoch));
      blocked = false;
      await daemon.waitFor(() => accepted(daemon).some((record) => record.message === "level=error backup failed"), "Always record uses reserved queue");
      assert(!daemon.uploads.some((batch) => batch.session === quietSession), "the quiet source never had a batch");
      assert(daemon.uploads.every((batch) => batch.dropped === 0), "sync drops are not also counted in batches");
    } finally {
      await daemon.stop();
    }
  });
});

async function setupJournalHost(host: Host) {
  const machineFile = `${host.dir}/machine-id`;
  await Deno.writeTextFile(machineFile, `${MACHINE_ID}\n`);
  await Deno.writeTextFile(`${host.dir}/.env`, `SERVER_URL=${host.server.url}\nNAME=test-host\nSERVOMON_MACHINE_ID_FILE=${machineFile}\n`);
  await Deno.writeTextFile(
    `${host.bin}/systemctl`,
    `#!/bin/sh
case "$*" in
  *list-units*)
    echo "docker.service loaded active running Docker Engine"
    echo "backup.service loaded active running Nightly Backup"
    ;;
  *list-unit-files*)
    echo "docker.service enabled enabled"
    echo "backup.service enabled enabled"
    ;;
esac
`,
    { mode: 0o755 },
  );
}

Deno.test("journal capture: units collect normal context, kernel collects warnings and worse, and Docker journald container copies are excluded", async () => {
  await withHost(async (host) => {
    await setupJournalHost(host);
    const callsFile = `${host.dir}/journalctl-calls.txt`;
    await Deno.writeTextFile(
      `${host.bin}/journalctl`,
      `#!/bin/sh
echo "$*" >> '${callsFile}'
case "$*" in
  *"-n 0 --show-cursor"*)
    echo "-- No entries --"
    echo "-- cursor: s=head;i=1;b=b001;m=1;t=1;x=1"
    exit 0
    ;;
  *--unit=docker.service*)
    echo '{"__CURSOR":"c-d1","__REALTIME_TIMESTAMP":"1700000000111000","_BOOT_ID":"aa11bb22cc33dd44ee55ff6677889900","_SYSTEMD_UNIT":"docker.service","PRIORITY":"6","MESSAGE":"Starting Docker Application Container Engine"}'
    echo '{"__CURSOR":"c-d2","__REALTIME_TIMESTAMP":"1700000000222000","_BOOT_ID":"aa11bb22cc33dd44ee55ff6677889900","_SYSTEMD_UNIT":"docker.service","CONTAINER_ID":"1234567890ab","CONTAINER_ID_FULL":"1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef","PRIORITY":"3","MESSAGE":"container output via journald driver"}'
    echo '{"__CURSOR":"c-d3","__REALTIME_TIMESTAMP":"1700000000333000","_BOOT_ID":"aa11bb22cc33dd44ee55ff6677889900","UNIT":"docker.service","MESSAGE":"Started Docker token=secret123"}'
    echo '{"__CURSOR":"c-d4","__REALTIME_TIMESTAMP":"1700000000444000","_BOOT_ID":"aa11bb22cc33dd44ee55ff6677889900","_SYSTEMD_UNIT":"docker.service","PRIORITY":"7","MESSAGE":[98,105,110,10,50]}'
    sleep 30
    ;;
  *-k*)
    echo '{"__CURSOR":"c-k1","__REALTIME_TIMESTAMP":"1700000000555000","_BOOT_ID":"aa11bb22cc33dd44ee55ff6677889900","_TRANSPORT":"kernel","PRIORITY":"4","MESSAGE":"EXT4-fs warning: mounting with errors"}'
    echo '{"__CURSOR":"c-k2","__REALTIME_TIMESTAMP":"1700000000666000","_BOOT_ID":"aa11bb22cc33dd44ee55ff6677889900","_TRANSPORT":"kernel","PRIORITY":"2","MESSAGE":"I/O critical failure"}'
    sleep 30
    ;;
esac
`,
      { mode: 0o755 },
    );

    const dockerUnit = journalId("docker.service");
    const kernelSource = journalId("kernel");
    assertEquals((await cli(host, ["share", dockerUnit, kernelSource, "--allow-capture"])).code, 0);
    const startedAt = Date.now();
    const daemon = startDaemon(host, {
      sessions: (sync) => {
        const dg = grantOf(sync, dockerUnit);
        const kg = grantOf(sync, kernelSource);
        const out: CaptureSession[] = [];
        if (dg) out.push({ source: dockerUnit, session: SESSION, grant: dg, mode: "always", startedAt, until: null });
        if (kg) out.push({ source: kernelSource, session: "22222222-2222-4222-8222-222222222222", grant: kg, mode: "debug", startedAt, until: startedAt + 60_000 });
        return out;
      },
    });
    try {
      await daemon.waitFor(() => accepted(daemon).length >= 5, "unit and kernel records are uploaded");
      const unitRecords = daemon.uploads.filter((b) => b.source === dockerUnit).flatMap((b) => b.records);
      const kernelRecords = daemon.uploads.filter((b) => b.source === kernelSource).flatMap((b) => b.records);
      assertEquals(unitRecords.map((r) => [r.message, r.severity, r.stream, r.meta]), [
        ["Starting Docker Application Container Engine", "info", "journal", { unit: "docker.service", boot: "aa11bb22cc33dd44ee55ff6677889900", priority: 6 }],
        ["Started Docker token=[REDACTED]", "unknown", "journal", { unit: "docker.service", boot: "aa11bb22cc33dd44ee55ff6677889900", priority: null }],
        ["bin\n2", "debug", "journal", { unit: "docker.service", boot: "aa11bb22cc33dd44ee55ff6677889900", priority: 7 }],
      ]);
      assert(!unitRecords.some((r) => r.message.includes("container output")), "Docker journald container records are excluded");
      assertEquals(kernelRecords.map((r) => [r.message, r.severity, r.stream, r.meta]), [
        ["EXT4-fs warning: mounting with errors", "warning", "kernel", { unit: "kernel", boot: "aa11bb22cc33dd44ee55ff6677889900", priority: 4 }],
        ["I/O critical failure", "critical", "kernel", { unit: "kernel", boot: "aa11bb22cc33dd44ee55ff6677889900", priority: 2 }],
      ]);
      const calls = await Deno.readTextFile(callsFile);
      assert(calls.includes("--unit=docker.service") && !/--unit=docker\.service.*--priority/.test(calls), "selected units collect normal context");
      assert(/-k.*--priority=0\.\.4|--priority=0\.\.4.*-k/.test(calls), "kernel collects warnings and worse (priority 0..4)");
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("a disconnected reader stops when its lease expires and does not backfill the missed interval on reconnect", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(BACKUP_ID), "--allow-capture"])).code, 0);
    const startedAt = Date.now();
    let disconnected = false;
    let issuedLeaseDeadline = 0;
    const daemon = startDaemon(host, {
      syncResponseDelayMs: 1_200,
      sessions: (sync) => {
        if (disconnected) throw new Error("server unreachable");
        const grant = grantOf(sync, sourceId(BACKUP_ID));
        issuedLeaseDeadline = Date.now() + 3_000;
        return grant
          ? [{ source: sourceId(BACKUP_ID), session: SESSION, grant, mode: "always" as const, startedAt, until: null, leaseUntil: issuedLeaseDeadline }]
          : [];
      },
      batchStatus: () => (disconnected ? 503 : 200),
    });
    try {
      await waitForStream(host, daemon, BACKUP_ID);
      const t0 = nsAt(Date.now());
      await host.engine.emit(BACKUP_ID, "stdout", ["before disconnect\n"], t0);
      await daemon.waitFor(() => accepted(daemon).length === 1, "first record delivered");

      // Disconnect the server: the lease expires in 3 s and the reader must close.
      disconnected = true;
      await daemon.waitFor(() => host.engine.openLogStreams(BACKUP_ID) === 0, "reader stops at lease expiry", 8_000);
      assert(Date.now() <= issuedLeaseDeadline + 400, "network delay must not extend the host's lease");
      await host.engine.emit(BACKUP_ID, "stdout", ["during disconnect\n"], nsAt(Date.now()));

      // Reconnect: the server renews the Always lease; the agent reopens from now without backfilling the gap.
      const reconnectedAt = Date.now();
      disconnected = false;
      await waitForStream(host, daemon, BACKUP_ID);
      const resumedSince = Number(host.engine.logRequests.at(-1)!.since) * 1000;
      assert(resumedSince >= reconnectedAt - 1_000, `resumed from reconnect time, not before gap (since=${resumedSince}, reconnectedAt=${reconnectedAt})`);
      await host.engine.emit(BACKUP_ID, "stdout", ["after reconnect\n"], nsAt(Date.now()));
      await daemon.waitFor(() => accepted(daemon, () => true).some((r) => r.message === "after reconnect"), "resumed record delivered");
      assertEquals(
        accepted(daemon).map((r) => r.message).filter((m) => m !== " during disconnect"),
        ["before disconnect", "after reconnect"],
      );
      assert(!accepted(daemon).some((r) => r.message.includes("during disconnect")), "no backfill across expired lease");
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("quiet Always sessions resume at the live tail after a lease expires across restart", async () => {
  for (const stopBeforeExpiry of [true, false]) {
    await withHost(async (host) => {
      const id = sourceId(BACKUP_ID);
      assertEquals((await cli(host, ["share", id, "--allow-capture"])).code, 0);
      const startedAt = Date.now() - 30_000;
      let leaseUntil = 0;
      const first = startDaemon(host, {
        sessions: (sync) => {
          leaseUntil ||= Date.now() + 3_000;
          const grant = grantOf(sync, id);
          return grant ? [{ source: id, grant, session: SESSION, startedAt, until: null, leaseUntil }] : [];
        },
      });
      try {
        await waitForStream(host, first, BACKUP_ID);
        if (!stopBeforeExpiry) {
          await first.waitFor(() => host.engine.openLogStreams(BACKUP_ID) === 0, "quiet reader closes when the lease expires");
        }
      } finally {
        await first.stop();
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, Math.max(0, leaseUntil + 100 - Date.now()));
      await promise;
      const reconnectAt = Date.now();
      const second = startDaemon(host, {
        sessions: (sync) => {
          const grant = grantOf(sync, id);
          return grant ? [{ source: id, grant, session: SESSION, startedAt, until: null }] : [];
        },
      });
      try {
        await waitForStream(host, second, BACKUP_ID);
        assert(Number(host.engine.logRequests.at(-1)!.since) * 1000 >= reconnectAt - 1);
        await host.engine.emit(BACKUP_ID, "stdout", ["disconnected output\n"], nsAt(leaseUntil));
        await host.engine.emit(BACKUP_ID, "stdout", ["new output\n"], nsAt(Date.now()));
        await second.waitFor(() => accepted(second).length > 0, "renewed reader delivers live output");
        assertEquals(accepted(second).map((record) => record.message), ["new output"]);
        assertEquals(second.uploads[0].gap, "lease");
      } finally {
        await second.stop();
      }
    });
  }
});

Deno.test("a replaced container reports replacedBy on the missing source and the new container stays Hidden and unread", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(BACKUP_ID), "--allow-capture"])).code, 0);
    const newBackupId = "d".repeat(64);
    host.engine.containers = host.engine.containers.map((c) => (c.Id === BACKUP_ID ? { ...c, Id: newBackupId, State: "running" } : c));
    const daemon = startDaemon(host, {
      sessions: () => [
        { source: sourceId(newBackupId), session: SESSION, grant: "any", mode: "always", startedAt: Date.now(), until: null },
      ],
    });
    try {
      const synced = await daemon.waitForSync((s) => s.body.sources.some((src) => src.id === sourceId(BACKUP_ID)));
      const oldSource = synced.body.sources.find((src) => src.id === sourceId(BACKUP_ID)) as
        & SyncBody["sources"][number]
        & { state?: string; replacedBy?: string };
      assertEquals(oldSource.state, "missing");
      assertEquals(oldSource.replacedBy, sourceId(newBackupId));
      assert(!synced.body.sources.some((src) => src.id === sourceId(newBackupId)), "replacement container stays Hidden");
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 1_500);
      await promise;
      assertEquals(host.engine.openLogStreams(newBackupId), 0, "replacement container never inherits grant");
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("journal checkpoints resume by cursor after restart, report rotation gaps, and skip replay after lease expiry", async () => {
  await withHost(async (host) => {
    await setupJournalHost(host);
    const callsFile = `${host.dir}/journalctl-cursor-calls.txt`;
    const modeFile = `${host.dir}/journalctl-mode.txt`;
    await Deno.writeTextFile(modeFile, "first");
    await Deno.writeTextFile(
      `${host.bin}/journalctl`,
      `#!/bin/sh
echo "$*" >> '${callsFile}'
mode=$(cat '${modeFile}')
case "$*" in
  *"-n 0 --show-cursor"*)
    if [ "$mode" = "lease" ]; then
      echo "-- cursor: c-recover"
      exit 0
    fi
    echo "-- No entries --"
    echo "-- cursor: c-init"
    exit 0
    ;;
  *"--cursor=c-1 -n 1"*)
    if [ "$mode" = "expired" ]; then
      echo '{"__CURSOR":"c-99","MESSAGE":"rotated head"}'
    else
      echo '{"__CURSOR":"c-1","MESSAGE":"first entry"}'
    fi
    exit 0
    ;;
  *"--after-cursor=c-1"*)
    echo '{"__CURSOR":"c-2","__REALTIME_TIMESTAMP":"1700000001000000","_BOOT_ID":"bb0011223344556677889900aabbccdd","_SYSTEMD_UNIT":"backup.service","PRIORITY":"6","MESSAGE":"resumed from cursor"}'
    sleep 30
    ;;
  *"-n 200 --since="*)
    echo '{"__CURSOR":"c-100","__REALTIME_TIMESTAMP":"1700000002000000","_BOOT_ID":"bb0011223344556677889900aabbccdd","_SYSTEMD_UNIT":"backup.service","PRIORITY":"4","MESSAGE":"bounded catch-up after gap"}'
    sleep 30
    ;;
  *"--after-cursor=c-recover"*)
    echo '{"__CURSOR":"c-live","__REALTIME_TIMESTAMP":"1700000003000000","_SYSTEMD_UNIT":"backup.service","PRIORITY":"6","MESSAGE":"live after lease renewal"}'
    sleep 30
    ;;
  *"--after-cursor=c-init"*)
    echo '{"__CURSOR":"c-1","__REALTIME_TIMESTAMP":"1700000000000000","_BOOT_ID":"bb0011223344556677889900aabbccdd","_SYSTEMD_UNIT":"backup.service","PRIORITY":"6","MESSAGE":"first entry"}'
    sleep 30
    ;;
esac
`,
      { mode: 0o755 },
    );

    const backupUnit = journalId("backup.service");
    assertEquals((await cli(host, ["share", backupUnit, "--timed-only"])).code, 0);
    const startedAt = Date.now();
    const sessions = (sync: SyncBody): CaptureSession[] => {
      const grant = grantOf(sync, backupUnit);
      return grant ? [{ source: backupUnit, session: SESSION, grant, startedAt, until: startedAt + 60_000 }] : [];
    };

    // 1. Initial run captures c-1 and checkpoints the opaque cursor.
    const first = startDaemon(host, { sessions, attentionPositions: true });
    try {
      await first.waitFor(() => accepted(first).length === 1, "first entry delivered");
      assertEquals(accepted(first)[0].message, "first entry");
      assertEquals(accepted(first)[0].position, "c-1");
      assertEquals(first.uploads[0].gap, undefined);
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      await first.stop();
    }

    // 2. Restart with valid cursor c-1: verifies cursor and resumes with --after-cursor=c-1, no gap.
    await Deno.writeTextFile(modeFile, "resume");
    const second = startDaemon(host, { sessions });
    try {
      await second.waitFor(() => accepted(second).length === 1, "resumed entry delivered");
      assertEquals(accepted(second)[0].message, "resumed from cursor");
      assertEquals(second.uploads[0].gap, undefined);
    } finally {
      await second.stop();
    }

    // 3. Force checkpoint back to c-1, simulate journal rotation (cursor check returns c-99 != c-1): records gap and uses bounded catch-up.
    await Deno.writeTextFile(`${host.dir}/log-checkpoints.json`, JSON.stringify({ [SESSION]: "c-1" }));
    await Deno.writeTextFile(modeFile, "expired");
    const third = startDaemon(host, { sessions, attentionPositions: true });
    try {
      await third.waitFor(() => accepted(third).length === 1, "catch-up entry delivered");
      assertEquals(accepted(third)[0].message, "bounded catch-up after gap");
      assertEquals(accepted(third)[0].position, "c-100");
      assertEquals(accepted(third)[0].historical, true);
      assertEquals(third.uploads[0].gap, "cursor");
      const calls = await Deno.readTextFile(callsFile);
      assert(calls.includes("-n 200") && calls.includes("--since="), "expired cursor uses bounded catch-up");
    } finally {
      await third.stop();
    }

    // 4. An otherwise usable cursor from an expired lease must not be replayed.
    await Deno.writeTextFile(`${host.dir}/log-checkpoints.json`, JSON.stringify({
      [SESSION]: { position: "c-1", leaseUntil: Date.now() - 1 },
    }));
    const beforeRecovery = (await Deno.readTextFile(callsFile)).length;
    await Deno.writeTextFile(modeFile, "lease");
    const recovered = startDaemon(host, { sessions });
    try {
      await recovered.waitFor(() => accepted(recovered).length === 1, "live entry delivered after lease renewal");
      assertEquals(accepted(recovered)[0].message, "live after lease renewal");
      assertEquals(recovered.uploads[0].gap, "lease");
      const calls = (await Deno.readTextFile(callsFile)).slice(beforeRecovery);
      assert(calls.includes("--after-cursor=c-recover"));
      assert(!calls.includes("--cursor=c-1") && !calls.includes("-n 200"), "lease recovery does not replay the disconnected interval");
    } finally {
      await recovered.stop();
    }
  });
});
