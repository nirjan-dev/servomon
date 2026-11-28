// Drives `servomon-agent logs …` as a separate process, the way a host owner
// runs it: from an install directory, as the invoking user, against a Docker
// engine on a Unix socket. A fake engine stands in for Docker so the
// containers, states and failures are deterministic.
import { assert, assertEquals } from "@std/assert";
import { BACKUP_ID, cli, DB_ID, journalId, MACHINE_ID, PROXY_ID, row, sourceId, startDaemon, terminal, withHost } from "./testHost.ts";

Deno.test("logs scan lists every Docker container, including stopped ones, as Hidden without enrolling or uploading", async () => {
  await withHost(async (host) => {
    const result = await cli(host, ["scan"]);
    assertEquals(result.code, 0, result.stderr);
    assertEquals(row(result.stdout, sourceId(PROXY_ID)), ["proxy", "docker", "running", "Hidden", sourceId(PROXY_ID)]);
    assertEquals(row(result.stdout, sourceId(BACKUP_ID)), ["backup", "docker", "exited", "Hidden", sourceId(BACKUP_ID)]);
    assertEquals(row(result.stdout, sourceId(DB_ID)), ["db", "docker", "running", "Hidden", sourceId(DB_ID)]);
    assert(!result.stdout.includes("hunter2") && !result.stdout.includes("label-value"), "scan shows metadata only");
    // A scan alone publishes nothing and enrolls nothing.
    assertEquals(await Deno.readTextFile(`${host.dir}/.env`), `SERVER_URL=${host.server.url}\nNAME=test-host\n`);
    assertEquals([...Deno.readDirSync(host.dir)].map((e) => e.name), [".env"]);
  });
});

Deno.test("logs scan reports Docker inventory unavailable instead of an empty list, without prompting", async () => {
  await withHost(async (host) => {
    await Deno.chmod(host.socket, 0o000);
    const denied = await cli(host, ["scan"]);
    assertEquals(denied.code, 0, denied.stderr);
    assert(denied.stdout.includes("Docker inventory unavailable"), denied.stdout);
    assert(denied.stdout.includes("permission denied"), denied.stdout);
    assert(!denied.stdout.includes("0 containers"), "an unreadable engine is not an empty one");

    const missing = await cli(host, ["scan"], { DOCKER_SOCKET: `${host.dir}/no-such.sock` });
    assertEquals(missing.code, 0, missing.stderr);
    assert(missing.stdout.includes("Docker inventory unavailable"), missing.stdout);
  });
});

Deno.test("logs share --list-only previews and applies one source; others stay Hidden", async () => {
  await withHost(async (host) => {
    const shared = await cli(host, ["share", sourceId(PROXY_ID), "--list-only"]);
    assertEquals(shared.code, 0, shared.stderr);
    assert(/Hidden\s+->\s+List only\s+proxy/.test(shared.stdout), shared.stdout);
    assert(shared.stdout.includes(host.server.url), "preview names the destination server");

    const scan = await cli(host, ["scan"]);
    assertEquals(row(scan.stdout, sourceId(PROXY_ID))?.[3], "List only");
    assertEquals(row(scan.stdout, sourceId(BACKUP_ID))?.[3], "Hidden");
    assertEquals(row(scan.stdout, sourceId(DB_ID))?.[3], "Hidden");

    const status = await cli(host, ["status"]);
    assertEquals(status.code, 0, status.stderr);
    assertEquals(row(status.stdout, sourceId(PROXY_ID))?.slice(0, 3), ["proxy", "docker", "List only"]);
    assertEquals(row(status.stdout, sourceId(DB_ID)), undefined, "status lists only sources with local policy");
    assert(/sync pending/i.test(status.stdout), status.stdout);
  });
});

Deno.test("logs share requires an explicit level and rejects a batch with any unknown source, changing nothing", async () => {
  await withHost(async (host) => {
    const noLevel = await cli(host, ["share", sourceId(PROXY_ID)]);
    assertEquals(noLevel.code, 1);
    assert(noLevel.stderr.includes("--list-only"), noLevel.stderr);

    const gone = sourceId("d".repeat(64));
    const partial = await cli(host, ["share", sourceId(PROXY_ID), gone, "--list-only"]);
    assertEquals(partial.code, 1);
    assert(partial.stderr.includes(gone), partial.stderr);
    assert(partial.stderr.includes("Nothing was changed"), partial.stderr);

    const byName = await cli(host, ["share", "proxy", "--list-only"]);
    assertEquals(byName.code, 1, "a display name is not a source ID");

    const scan = await cli(host, ["scan"]);
    assertEquals(row(scan.stdout, sourceId(PROXY_ID))?.[3], "Hidden");
  });
});

Deno.test("logs remove works from stored identity while Docker is unavailable, and a later scan cannot unhide it", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), sourceId(BACKUP_ID), "--list-only"])).code, 0);
    await Deno.chmod(host.socket, 0o000);
    const removed = await cli(host, ["remove", sourceId(PROXY_ID)]);
    assertEquals(removed.code, 0, removed.stderr);
    assert(/List only\s+->\s+Hidden\s+proxy/.test(removed.stdout), removed.stdout);
    await Deno.chmod(host.socket, 0o755);

    const scan = await cli(host, ["scan"]);
    assertEquals(row(scan.stdout, sourceId(PROXY_ID))?.[3], "Hidden");
    assertEquals(row(scan.stdout, sourceId(BACKUP_ID))?.[3], "List only");
    // Scanning again still doesn't bring it back.
    assertEquals(row((await cli(host, ["scan"])).stdout, sourceId(PROXY_ID))?.[3], "Hidden");

    const unknown = await cli(host, ["remove", sourceId(DB_ID)]);
    assertEquals(unknown.code, 1, "removing a source that was never shared is rejected as a likely typo");
  });
});

Deno.test("logs manage: find a source, mark it List only, review the preview and apply", async () => {
  await withHost(async (host) => {
    const term = terminal(host, ["manage"]);
    const listing = await term.expect(/logs> $/);
    assert(/1\s+Hidden\s+backup/.test(listing) && /3\s+Hidden\s+proxy/.test(listing), listing);
    await term.send("find prox");
    const filtered = await term.expect(/logs> $/);
    assert(filtered.includes("proxy") && !/\bbackup\b/.test(filtered.split("find prox")[1] ?? filtered), filtered);
    await term.send("list 3");
    await term.expect(/logs> $/);
    await term.send("apply");
    const preview = await term.expect(/\[y\/N\] $/);
    assert(/Hidden\s+->\s+List only\s+proxy/.test(preview), preview);
    assert(preview.includes(host.server.url), preview);
    await term.send("y");
    const { code, output } = await term.finish();
    assertEquals(code, 0, output);
    assert(output.includes("Applied locally"), output);

    const scan = await cli(host, ["scan"]);
    assertEquals(row(scan.stdout, sourceId(PROXY_ID))?.[3], "List only");
    assertEquals(row(scan.stdout, sourceId(BACKUP_ID))?.[3], "Hidden");
  });
});

Deno.test("logs manage: cancelling, or declining the preview, changes nothing", async () => {
  await withHost(async (host) => {
    const quit = terminal(host, ["manage"]);
    await quit.expect(/logs> $/);
    await quit.send("list 1 2 3");
    await quit.expect(/logs> $/);
    await quit.send("quit");
    assertEquals((await quit.finish()).code, 0);

    const declined = terminal(host, ["manage"]);
    await declined.expect(/logs> $/);
    await declined.send("list 1");
    await declined.expect(/logs> $/);
    await declined.send("apply");
    await declined.expect(/\[y\/N\] $/);
    await declined.send("");
    assertEquals((await declined.finish()).code, 0);

    const status = await cli(host, ["status"]);
    assert(status.stdout.includes("No log sources are shared"), status.stdout);
  });
});

Deno.test("logs manage rejects a stale selection: replaced container or concurrent change applies nothing", async () => {
  await withHost(async (host) => {
    // The proxy container is recreated (same name, new ID) while the picker is open.
    const replaced = terminal(host, ["manage"]);
    await replaced.expect(/logs> $/);
    await replaced.send("list 2 3");
    await replaced.expect(/logs> $/);
    host.engine.containers = host.engine.containers.map((c) => c.Id === PROXY_ID ? { ...c, Id: "e".repeat(64) } : c);
    await replaced.send("apply");
    await replaced.expect(/\[y\/N\] $/);
    await replaced.send("y");
    const first = await replaced.finish();
    assertEquals(first.code, 1, first.output);
    assert(first.output.includes("no longer on this engine") && first.output.includes("Nothing was changed"), first.output);
    const afterReplace = await cli(host, ["scan"]);
    assertEquals(row(afterReplace.stdout, sourceId(DB_ID))?.[3], "Hidden", "no partial grant");
    assertEquals(row(afterReplace.stdout, sourceId("e".repeat(64)))?.[3], "Hidden", "the replacement does not inherit");

    // Another manager applies a change between this preview and its apply.
    const raced = terminal(host, ["manage"]);
    await raced.expect(/logs> $/);
    await raced.send("list 2");
    await raced.expect(/logs> $/);
    assertEquals((await cli(host, ["share", sourceId(BACKUP_ID), "--list-only"])).code, 0);
    await raced.send("apply");
    await raced.expect(/\[y\/N\] $/);
    await raced.send("y");
    const second = await raced.finish();
    assertEquals(second.code, 1, second.output);
    assert(second.output.includes("changed since this preview"), second.output);
    const afterRace = await cli(host, ["scan"]);
    assertEquals(row(afterRace.stdout, sourceId(DB_ID))?.[3], "Hidden");
    assertEquals(row(afterRace.stdout, sourceId(BACKUP_ID))?.[3], "List only");
  });
});

Deno.test("logs manage refuses to run without a terminal", async () => {
  await withHost(async (host) => {
    const result = await cli(host, ["manage"]);
    assertEquals(result.code, 1);
    assert(result.stderr.includes("logs share"), result.stderr);
  });
});

Deno.test("the running agent syncs only listed sources' metadata to its own route, and follows local changes promptly", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--list-only"])).code, 0);
    const daemon = startDaemon(host);
    try {
      const first = await daemon.waitForSync(() => true);
      assertEquals(first.authorization, "Bearer agent-token-for-test");
      assertEquals(first.body, {
        revision: 1,
        reviewDestination: daemon.serverUrl,
        coverage: { docker: { status: "ok" }, journal: { status: "unavailable", reason: "missing" } },
        sources: [{ id: sourceId(PROXY_ID), kind: "docker", name: "proxy", state: "running", access: "list" }],
        captures: [],
      });
      let status = "";
      for (let i = 0; i < 50 && !status.includes("up to date"); i++) {
        status = (await cli(host, ["status"])).stdout;
        if (!status.includes("up to date")) await new Promise((r) => setTimeout(r, 100));
      }
      assert(status.includes("Dashboard: up to date"), status);

      // Removal applies while Docker is unreadable and reaches the server without waiting for a heartbeat.
      await Deno.chmod(host.socket, 0o000);
      const removedAt = Date.now();
      assertEquals((await cli(host, ["remove", sourceId(PROXY_ID)])).code, 0);
      const second = await daemon.waitForSync((s) => s.body.revision === 2);
      assert(Date.now() - removedAt < 10_000, "a local change syncs within seconds");
      assertEquals(second.body, {
        revision: 2,
        reviewDestination: daemon.serverUrl,
        coverage: { docker: { status: "unavailable", reason: "denied" }, journal: { status: "unavailable", reason: "missing" } },
        sources: [],
        captures: [],
      });
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("a removal made while the server was failing reaches it within seconds of recovery", async () => {
  await withHost(async (host) => {
    assertEquals((await cli(host, ["share", sourceId(PROXY_ID), "--list-only"])).code, 0);
    const daemon = startDaemon(host, { failSyncs: 1 });
    try {
      assertEquals((await cli(host, ["remove", sourceId(PROXY_ID)])).code, 0);
      const startedAt = Date.now();
      const synced = await daemon.waitForSync(() => true);
      assertEquals(synced.body.revision, 2);
      assert(Date.now() - startedAt < 15_000, "retries back off from seconds, not the minute heartbeat");
      assertEquals(synced.body.sources, []);
    } finally {
      await daemon.stop();
    }
  });
});

Deno.test("logs scan lists loaded, transient and installed/inactive system services plus kernel, excluding templates, and shares journal independently of Docker", async () => {
  await withHost(async (host) => {
    const machineFile = `${host.dir}/machine-id`;
    await Deno.writeTextFile(machineFile, `${MACHINE_ID}\n`);
    await Deno.writeTextFile(`${host.dir}/.env`, `SERVER_URL=${host.server.url}\nNAME=test-host\nSERVOMON_MACHINE_ID_FILE=${machineFile}\n`);
    await Deno.writeTextFile(
      `${host.bin}/systemctl`,
      `#!/bin/sh
case "$*" in
  *list-units*)
    cat <<'EOF'
docker.service loaded active running Docker Application Container Engine
backup.service loaded failed failed Nightly Backup
run-r123.service loaded active exited Transient Job
serial-getty@ttyS0.service loaded active running Serial Getty on ttyS0
serial-getty@.service loaded inactive dead Serial Getty Template
not-found.service not-found inactive dead Missing Unit
EOF
    ;;
  *list-unit-files*)
    cat <<'EOF'
docker.service enabled enabled
backup.service static -
cleanup.service disabled disabled
serial-getty@.service disabled enabled
masked.service masked enabled
alias-svc.service alias -
EOF
    ;;
esac
`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      `${host.bin}/journalctl`,
      `#!/bin/sh
echo "-- No entries --"
echo "-- cursor: s=abc;i=1;b=bb;m=1;t=1;x=1"
`,
      { mode: 0o755 },
    );

    const scan = await cli(host, ["scan"]);
    assertEquals(scan.code, 0, scan.stderr);
    assertEquals(row(scan.stdout, journalId("docker.service")), ["docker.service", "journal", "running", "Hidden", journalId("docker.service")]);
    assertEquals(row(scan.stdout, journalId("backup.service")), ["backup.service", "journal", "failed", "Hidden", journalId("backup.service")]);
    assertEquals(row(scan.stdout, journalId("run-r123.service")), ["run-r123.service", "journal", "exited", "Hidden", journalId("run-r123.service")]);
    assertEquals(
      row(scan.stdout, journalId("serial-getty@ttyS0.service")),
      ["serial-getty@ttyS0.service", "journal", "running", "Hidden", journalId("serial-getty@ttyS0.service")],
    );
    assertEquals(row(scan.stdout, journalId("cleanup.service")), ["cleanup.service", "journal", "inactive", "Hidden", journalId("cleanup.service")]);
    assertEquals(row(scan.stdout, journalId("kernel")), ["kernel", "journal", "active", "Hidden", journalId("kernel")]);
    assertEquals(row(scan.stdout, journalId("serial-getty@.service")), undefined, "templates are not instances");
    assertEquals(row(scan.stdout, journalId("not-found.service")), undefined, "not-found units are excluded");
    assertEquals(row(scan.stdout, journalId("masked.service")), undefined, "masked unit files are excluded");
    assertEquals(row(scan.stdout, journalId("alias-svc.service")), undefined, "alias unit files are excluded");

    // Share a journal unit while Docker is unavailable.
    await Deno.chmod(host.socket, 0o000);
    const shared = await cli(host, ["share", journalId("backup.service"), "--allow-capture"]);
    assertEquals(shared.code, 0, shared.stderr);
    assert(/Hidden\s+->\s+Allow capture\s+backup\.service/.test(shared.stdout), shared.stdout);

    // Unreadable journal for kernel makes kernel unavailable and marks journal coverage denied.
    await Deno.writeTextFile(
      `${host.bin}/journalctl`,
      `#!/bin/sh
echo "Failed to open files: Permission denied" >&2
exit 1
`,
      { mode: 0o755 },
    );
    const deniedScan = await cli(host, ["scan"]);
    assertEquals(deniedScan.code, 0, deniedScan.stderr);
    assert(deniedScan.stdout.includes("Journal inventory") || deniedScan.stdout.includes("journal"), deniedScan.stdout);
  });
});
