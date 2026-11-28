# Log monitoring: research and implementation plan

**Proposal, not shipped behavior.** Build a recent-history viewer for answering “what happened to this container or host?” Keep only a count of urgent groups on Overview. Collect selected sources even when nobody is looking: a live-only viewer cannot explain last night's failure once the host is offline. Servomon should not become the long-term archive or change how hosts rotate their own logs.

**Implementation spec:** [Servomon issue #5](https://github.com/nirjan-dev/servomon/issues/5) is authoritative where it differs from these research notes. It adds timed-only host grants, separate debug storage allowances, explicit coverage-loss states, per-source history purge, and a 60-second bound on disconnected reads.

## Where this fits in Servomon

- The [Linux agent](../agent/main.ts) already resolves a [local Docker socket](../agent/lib/dockerSocket.ts). Metrics carry a 12-character container ID; the [container table](../web/components/ContainerTable.vue) keys rows by **name**. Use the full engine ID in the log source catalog and resolve the metrics row against the current catalog, never against historical names. A replacement container can have the same name and different history.
- The [overview](../web/pages/index.vue) has fleet health, system rows and a conditional enrollment notice. The [layout](../web/layouts/default.vue) already [polls fleet metadata once per tab](../web/composables/useFleet.ts). Fetch a small attention summary on that cadence, not logs or one subscription per system. Leave the existing metrics stream and command WebSocket alone.
- The [deployment](../docs-site/server-hosted.md) is one Nitro process with a persistent volume; the Fly and Render examples start at 1 GB. [Metrics retention](./s3-retention-streaming.md) bounds sample count and age, with a floor of five. Neither one filesystem key per sample nor a keep-forever floor fits variable-size, sensitive log entries. No metrics migration needed.

## Which sources earn their place?

| Order | Collect | Why / limit |
| --- | --- | --- |
| First: Docker | stdout/stderr of **selected** containers, at all levels | Best place to explain a broken app or reverse proxy. Capture starts off. Identify each container by full engine ID; don't silently transfer its grant or history to a same-name replacement. |
| Next: system journal | Named units such as a backup service, `docker.service` (daemon, not container output), or a storage/mount service; optional kernel warnings and worse | Answers “did the job fail?” and “did the host report I/O trouble?” without collecting the whole OS. Keep normal messages for selected units so there is context before a failure. `systemd-journald` stores entries; `journalctl` reads them. They are one source, not two. |
| Later, only on demand: named files | An application log unavailable in either source above | `/var/log` is a directory, not a format. Skip recursive scans, forwarded syslog duplicates, access logs and auth logs by default. They add volume and can expose identity, client IPs and request URLs. |

**Docker reader.** Read the [Engine logs endpoint](https://docs.docker.com/reference/api/engine/version/v1.57/operations/ContainerLogs/) on the host, using existing authorized access or the scoped sharing flow below. Use a daemon-compatible API version, not a requirement for v1.57. Follow selected full IDs with bounded concurrency. Non-TTY output uses [multiplexed frames](https://docs.docker.com/reference/api/engine/version/v1.57/operations/ContainerAttach/); TTY output is combined. A frame isn't necessarily a line. File-only applications may produce no stdout. `local`, `json-file`, `journald` and some remote drivers with a [dual-logging cache](https://docs.docker.com/engine/logging/dual-logging/) can be readable; `none`, disabled caches and rotation limit coverage. Probe log readability only when authorized to capture; inventory itself does not open a log stream. Do not tail `/var/lib/docker`, change drivers, or request environment/label details. Timestamp-based `since` is not a cursor.

**Journal reader.** Use fixed [`journalctl`](https://www.freedesktop.org/software/systemd/man/journalctl.html) arguments and JSON output. Distinguish a general reader's `--unit` view (can include manager messages *about* the unit) from a protected single-unit share (only records attributed to it; see below). Kernel logs are a separate source. Keep only needed [fields](https://www.freedesktop.org/software/systemd/man/latest/systemd.journal-fields.html), not the full process metadata. Treat missing, binary or oversized fields explicitly. Resume after opaque `__CURSOR`, not a wall-clock timestamp; if the anchor is gone or cannot be verified, mark possible loss and use bounded recent catch-up. Docker's [journald driver](https://docs.docker.com/engine/logging/drivers/journald/) exposes container output through both readers: exclude container-tagged copies from host journal intake, not the daemon's own diagnostics.

**File sources, if added:** allow only locally configured regular files, reject symlink escapes, track device/inode/offset, reopen on rename and report [copytruncate's loss window](https://github.com/logrotate/logrotate/blob/main/logrotate.8.in). Never rotate or delete originals.

## Sources and collection controls

**Logs / Sources** is the management page; **Browse** is for reading. Show every discoverable source on the selected host, not just active collectors or sources with stored entries. Search names and filter by kind, permission or collection mode. Each row shows source name, kind, runtime state, access, effective collection status and one next action. A stopped container, a locked service and an unreadable logging driver require different actions; don't collapse them into an “off” switch. Show the same mode control in the viewer header so an operator can start capture where they notice a problem.

Discover metadata only: [list containers](https://docs.docker.com/reference/api/engine/version/v1.57/operations/ContainerList/) including stopped ones; combine [loaded system service units and installed unit files](https://github.com/systemd/systemd/blob/main/man/systemctl.xml), including inactive and transient instances. An uninstantiated template is not a running instance. Include a kernel source when supported. Refresh periodically and on request; paginate large inventories. Publish only source ID, display name, kind, state and capabilities, never environment, command lines, unrelated labels or a sample log. Show last discovery time and per-kind coverage. If the agent cannot list Docker, say **Docker inventory unavailable · Set up sharing on host** rather than “0 containers.” A host admin can opt into publishing source names without sharing contents, or expose only individually selected sources. “All” means all sources the host permits Servomon to discover.

### Host CLI: discover first, share deliberately

The CLI controls **what may leave this host**; the web app controls **when to capture** within that permission. Proposed commands below are not available today. Dispatch `logs` alongside [existing management commands](../agent/main.ts), before enrollment or daemon startup. A local scan must work without a server URL, bearer token or running dashboard.

| Proposed command | Effect |
| --- | --- |
| `servomon-agent logs scan` | List locally discoverable candidates as the invoking user, grouped by Docker, system services and kernel. No sudo prompt, sample messages, upload, persistent grant or policy change. Report partial coverage by source kind; distinguish the CLI user's visibility from the running collector's access. |
| `servomon-agent logs scan --protected docker` | Explicitly request a **one-time, metadata-only** inventory for one blocked kind (`docker` or `journal`). Explain what the helper will inspect and that results stay local. Return exact source IDs for `share`; the picker offers the same scoped scan in place. Skip elevation if existing access suffices. This grants neither a background reader nor future privileged scans. |
| `servomon-agent logs manage` | Searchable local picker. Mark individual candidates **Hidden**, **List only** or **Allow capture**. Review additions, reductions and removals together, then apply. New sources default to Hidden. Cancel means no change. |
| `servomon-agent logs share <source-id> --list-only` / `--allow-capture` | Apply the same choice to one exact source, without the picker. Require an explicit level. `--list-only` publishes metadata and permits a dashboard access request; it also revokes any prior content grant. `--allow-capture` permits future web capture but does not start it. |
| `servomon-agent logs remove <source-id>` | Hide the source from the current log catalog **and** revoke capture permission. Does not delete the workload, its native logs or already-retained Servomon history. |
| `servomon-agent logs status` / `servomon-agent logs review <code>` | `status` shows local exposure, web-requested mode, effective capture and last sync separately. `review` opens one pending web request for local approval or denial; the code is not authorization. |

**Example:** `logs scan` finds `backup.service` but reports Docker inventory unavailable. The owner can share the backup unit now without scanning Docker at all. To debug a proxy, they explicitly scan protected Docker metadata, mark `proxy` **List only**, and leave the database **Hidden**. On the web, `proxy` is visible but locked. Approving **Debug for 15 min** shares only that container's output; expiry returns it to **List only**. Alternatively, selecting **Allow capture** up front lets operators start later sessions without another host visit. Neither path automatically starts **Always**.

**Apply and remove.** Picker edits and named commands use the same local policy. Preview the destination and operator audience, exact source identities, metadata vs contents, grant duration, and any running captures that will stop. Nothing inferred from an unchecked row on a partial scan: only explicit edits count. Validate the policy revision and re-resolve every **new or widened** grant at apply time; on a conflict, show what changed and apply nothing. A standalone removal uses the stored grant ID even if the container is gone or Docker is unavailable; it needs no new scan. Write policy atomically. A subsequent scan cannot unhide a removed source.

Removal works while the server is offline: block new local reads, close active readers and discard unsent data immediately. Mark **Applied locally · dashboard sync pending** until the server acknowledges the removal. Reconcile removals before new batches on reconnect; clear the previous web mode. Sharing again creates a new grant that starts **Off**, never resurrects an old **Always**. Hiding limits future disclosure through **Logs**; it cannot retract names already seen in history or hide containers independently reported by existing metrics.

#### When sudo is appropriate

1. **Browse and select without elevation.** A plain scan, status check, preview, or web request never triggers sudo. Limit local status and pending requests to the authorized host manager. If one reader is blocked, offer **Skip** or **Inspect this kind once**; keep the rest usable. A failed scan is not a reason to change the daemon's groups.
2. **Approve an operation, not root access for the agent.** Before an optional protected scan or policy edit requiring admin rights, show the exact operation and ask whether to continue. Invoke only a separately installed, root-owned helper by fixed absolute path. The helper independently resolves source IDs against trusted local state, shows its own authoritative scope and destination, and verifies the caller through the OS. Sudo handles authentication on the host terminal; neither CLI nor web app reads or stores a password. No generic commands, dashboard-supplied arguments, unrestricted `sudoers` entry or automatic fallback to running the entire agent as root.
3. **Separate temporary inspection from ongoing access.** Protected discovery ends when inventory returns. Enabling a protected reader is a second explicit decision: name the exact source, who may receive it, whether access is one-session or reusable, and whether a persistent local exporter is needed. Readable sources need no privileged reader; already-authorized local managers can apply changes within their delegated scope without sudo. Protect durable grants from writes by the collector identity. If the helper is missing, offer separate verified installation instructions; never download and elevate code as a side effect of scanning.
4. **Fail closed.** If authentication is denied, cancelled or unavailable without a terminal, report the unmet permission and leave policy unchanged. Noninteractive calls never prompt or silently broaden scope. Never execute the [current agent binary through sudo](../agent/install.sh): its parent installation directory is service-user-owned. A cached sudo credential can skip a password prompt, not the helper's scope review for an interactive grant.

### Three modes, independent of permission and notifications

| Choice | What the operator gets |
| --- | --- |
| **Off** (default) | No new reads or uploads. Retained history remains browsable until rotation. No new log-based alerts from this source; existing groups and metric alerts stay intact. |
| **Debug for…** | Choose 15 minutes (default), 1 hour or 4 hours, subject to the host grant. Show **Collecting until 14:35 · Stop now**. Capture starts now, not before the session. It does not change application verbosity, restart the workload or require leaving the browser open. |
| **Always** | Collect across page closes and restarts until turned off or the host revokes access. Suitable for a critical backup unit. Still subject to retention and quota; turning this on does not subscribe anyone to notifications. |

Use an explicit selection, not a toggle that hides duration. **Extend** sets a new end time only within the grant; **Stop now** is available in Browse and Sources. Opening a viewer or pressing **Follow** never enables host collection. Show **Pending on host** until the agent acknowledges; show unsupported, denied or expired rather than reporting success. If changing a critical source to Off, explain that new log alerts will stop.

**Who enforces what.** Store desired mode, absolute expiry and monotonically increasing policy revision per enrolled agent/source. An authenticated agent syncs inventory and policy even when every source is Off; it reports applied revision, actual status and reason. The host checks permission separately. An expiring session can never become Always after disconnect, a stale response or a reboot: enforce the deadline locally (including a monotonic timer while running), at the protected reader if used, and at server ingest. Reconnect/restart reconciles current policy before opening readers. Discard expired, disabled or old-revision batches; clear unsent data and don't backfill Off intervals. Disable takes effect immediately at server ingest. If offline, label the host stop **pending**, not **stopped**; bound disconnected reads with a short renewable run lease. Always is durable intent and resumes after reconnection; a debug session that expired offline does not.

### Sharing a protected source

**Grant access on the host; choose when to collect in the dashboard.** Running as root *inside* a container or service is not the deciding factor. What matters is who can read the log output. If access already exists and local policy allows the source, the mode control works directly. If it doesn't, use this proposed flow:

1. **Operator:** Select a locked source, choose **Request access**, then **Debug for 15 min** or **Always**. Show exactly what will be copied, which Servomon instance receives it, that all its operators can read it, and the retention limit. Display **Awaiting host approval**, an expiring request code and instructions for the host owner. No log preview or capture during approval.
2. **Host administrator:** On that machine, use the proposed `servomon-agent logs review <code>`. Review the locally resolved source, pinned server/enrollment, output fields and deadline. Choose **Allow this session** (default for debugging), **Allow future captures of this source** (explicit consent for later dashboard toggles including Always), or **Deny**. Protected approval uses the local helper described above. The code locates one pending request; it is not a credential or approval. Requests are single-use, expire, and cannot be retargeted. No password in the browser, remote sudo, pasted shell pipeline or reboot of the monitored workload.
3. **Operator:** See **Collecting** only after the host reports that it opened the approved source. A session grant expires without granting permission for another session. With reusable permission the operator can stop and restart capture without calling the admin again. **Off** preserves reusable permission; **Revoke sharing** in the host tool withdraws it, closes active readers, clears unsent buffers and requires new approval. Server rejects stale grants after learning of revocation. Data already delivered can't be recalled by revoking access; it follows retention or explicit system deletion. Record who requested/approved/revoked, source, scope and times, never passwords, codes or message bodies.

**What the agent receives.** Prefer an existing restricted per-source output. Otherwise offer a separately installed, admin-owned local exporter, with a private Unix socket accessible only to the dedicated agent identity. On that socket the agent may request a stream by an approved opaque handle; it receives bounded log records, not a raw socket, journal handle or file descriptor for the upstream source. Keep code, policy, service definition and parent directories outside agent-writable paths. Separate local admin approval from the agent-facing interface; verify local peer identity, grant lifetime, enrollment and exact source on each open and revoke existing streams on policy changes. No general Engine proxy, shell, agent-supplied journal query, path or destination. No network listener, server credentials or shared unbounded spool in the exporter.

- **Docker:** bind the grant to one local engine and full container ID. Restarting that container preserves it; recreating it produces a new locked/off source. Names and Compose labels are not authorization. A rootful [Docker socket grants root-equivalent control](https://docs.docker.com/engine/install/linux-postinstall/#manage-docker-as-a-non-root-user), even if bind-mounted read-only. An exporter that holds it is itself highly trusted; keep that reader optional, separate from the journal reader, and expose only projected inventory and logs for approved IDs. Never give the socket or its group to the agent to enable Logs.
- **Journal:** the protected exporter matches the exact canonical `_SYSTEMD_UNIT` in the approved local system journal/namespace **before** forwarding. `UNIT`, `SYSLOG_IDENTIFIER`, message text and `journalctl -u` are not that permission check. The share promises output attributed to the unit, not every message about it. Do not forward kernel, adjacent units or manager/coredump records through a service grant. Journal-file ACLs and [`systemd-journal` membership](https://github.com/systemd/systemd/blob/main/man/systemd-journald.service.xml) are not per-unit permissions.
- **Existing installs:** the [installer](../agent/install.sh) can grant the rootful socket group; `--no-docker-access` skips that grant but cannot remove access the service user already has. The normal [upgrade path](../agent/lib/selfManage.ts) can reapply the default. Offer an explicit restricted install profile with dedicated non-root identity, no broad Docker/journal access, and a host-owned opt-out preserved across upgrades. Check effective access before claiming isolation. Warn that direct Docker metrics/actions that need the socket will be unavailable in that profile; don't silently break legacy setups or imply that a log filter constrains an already privileged agent. Never elevate the agent binary in its service-user-owned install directory.

## Operator workflow

Give **Logs** one sidebar destination with three views: **Browse**, **Sources**, and **Needs attention**. System detail gets **View logs**; each container row gets **Logs** outside the bulk stop/pause controls. All three entry points use the same viewer. Leave chart-period tabs for charts. The system link should work even when no fresh metric or running container is available.

1. **Start scoped.** From a container, open its system and exact instance, last 15 minutes, newest first. From the sidebar, choose a system, then all its enabled sources or a single container, unit or kernel. Include recently stopped sources while their history exists. If capture is off, show **Debug for 15 min** or **Always** when permitted, **Request access** when locked, and **View retained history** when available. An unreadable driver gets an explanation, not a button requesting more privilege.
2. **Narrow down.** Time window, source, severity (including **Unknown**) and literal message search. Docker stream is a secondary filter. Show applied filters and **Clear filters**. Link to system/source/time or an opaque entry ID; keep free-text searches and message bodies out of URLs, proxy logs and persistent browser storage.
3. **Read in place.** One row per event: time, source, severity text, one-line preview. Expand to see the full retained multiline message, source and receive times, full container ID/stream or unit/boot/priority, and whether the entry was truncated. **Show surrounding entries** keeps the source and drops the text/severity filters only for that context view. Back restores investigation position. On mobile, filters collapse and details use the full panel; controls work by keyboard and never convey severity by color alone. [Grafana Explore](https://grafana.com/docs/grafana/latest/visualizations/explore/logs-integration/) is useful prior art for context and details, not a reason to ship a query language.
4. **Follow by choice.** Start paused on a stable page. **Follow** requests only entries after the last server cursor while visible; stop on pause, navigation or hidden tab. A new-entries indicator lets someone reading older lines stay put. Cap both rows and bytes in the browser. A rotated cursor shows a gap and offers the newest retained page; do not silently splice two histories together.
5. **Tell quiet from broken.** Show source status, last successful contact, oldest retained time, last drop/gap and whether some search range was not examined. Distinguish no matches, collection off, agent upgrade needed, permission denied, unreadable driver, offline with retained history, and data expired. Example: “No matches in the last 15 min. Docker last checked 24 s ago” is different from “Agent offline since 02:14; showing retained entries.”

### ASCII mockups

**Implementation guidance:** These sketches show what operators need to see and do, not how the screens must look. Reuse the existing Nuxt UI components and Servomon patterns: the dashboard shell and tabs from [system detail](../web/pages/systems/%5Bname%5D.vue), and the `AppPanel`, `UTable` and `UButton` patterns from the [container table](../web/components/ContainerTable.vue). Adapt layout, spacing and controls to the viewport. Preserve the states and actions below; do not build custom widgets or fixed-width layouts to reproduce the ASCII.

#### Browse

```text
Logs                                         System: nas-01
-----------------------------------------------------------
 [Browse]   Sources   Needs attention (1)

 Source:   [backup.service v]      Time: [Last 15 min v]
 Severity: [All v]                 Find: [______________]

 Collection: Always                Live view: paused [Follow]

 Time       Severity   Message                  Newest first
 ----------------------------------------------------------
 02:14:10   INFO       Retry scheduled in 5 minutes
 02:14:08   CRITICAL   Backup failed: target is read-only
   |
   |  Source:   backup.service / system journal
   |  Priority: 2 (critical)
   |  Message:  Backup failed: cannot write snapshot to
   |            /mnt/backup. Target filesystem is read-only.
   |
   |  [Show surrounding entries]
   |
 02:14:07   WARNING    Destination write check failed
 02:14:05   INFO       Starting nightly snapshot

 [Load older entries]
```

Pausing the viewer keeps the selected entry in place; it does not stop host collection.

#### Sources

```text
Logs                                        System: nas-01
----------------------------------------------------------
 Browse   [Sources]   Needs attention (1)

 Find source: [________________]   Type: [All]

 Source           Host access   Collection       Action
 ---------------------------------------------------------
 backup.service   Allowed       Always           Change
 proxy            Listed only   Off              Request
 worker           Allowed       Debug: 12m left   Stop now
 cache            Allowed       Off              Start
```

`proxy` and `cache` are both Off. Only `cache` can start immediately; `proxy` needs host approval.

#### Needs attention

```text
Logs                                    Scope: all systems
-----------------------------------------------------------
 Browse   Sources   [Needs attention (1)]

 [Unacknowledged]   Acknowledged

 1 critical group on 1 system
 ----------------------------------------------------------
 CRITICAL   backup.service                         nas-01

 Backup failed: target is read-only

 Why flagged    Journal priority 2 (critical)
 Occurrences    40
 First seen     02:10:03
 Last seen      02:14:08

 [View context]                         [Acknowledge]
 ----------------------------------------------------------
```

**View context** opens Browse at the occurrence with nearby entries of all severities. **Acknowledge** marks the group reviewed, not recovered; it does not delete logs.

## What needs attention

Severity is a property of a record. Urgency is a product decision. A hundred copies of one error should never become a hundred pages. Follow the [Google SRE guidance on actionable alerts](https://sre.google/sre-book/monitoring-distributed-systems/).

- Start with journal `PRIORITY=0..2` (emergency, alert, critical) from enabled sources and exact structured Docker `level=fatal` or `critical` from opted-in sources/formats. Record the rule and original severity. Journal `3` and application `error` are searchable errors, not urgent by default. An unstructured “0 errors” line, stderr traffic or an unknown numeric level never pages. No generic keyword or regex alert engine in the first release.
- Evaluate on accepted, deduplicated ingest, not a scan of retained text. Group by enrolled agent, source instance and rule; use a known bounded event code such as a journal `MESSAGE_ID` when available. Show a plain label, count, first/last seen, reason and **View context**. A group is a review shortcut, not a claim that every occurrence has one root cause.
- Example: a backup unit emits the same critical event 40 times. Overview shows **1 critical group · 1 system**; opening it shows 40 occurrences and the surrounding unit logs. **Acknowledge** clears it from the shared queue, not from history. Repeats in the same episode update the count; after 15 minutes of quiet, the next occurrence opens a new group. Quiet does not mean the backup recovered. Apply bounded age/count to group metadata; never keep a second copy of the message or pin evidence past retention.
- Display unacknowledged groups on Overview only when nonzero. Evaluate even with no browser connected. Push/Discord is separately opt-in for critical logs **and** gated by the system's existing Alerts toggle. Notify on group open, suppress historical catch-up/replay and cap sends across groups per system; show suppressed counts in the app. Use only a fixed rule label, system and count, never message text or app-supplied mentions. [`sendAlert`](../web/server/utils/alerts.ts) itself writes the notification message to the server console. Existing [push handling](../web/public/sw-custom.js) displays text; do not promise click-through without changing it.

## Collection and storage contract

**Transport.** Give logs separate, exact agent-only POST routes for inventory/policy sync and bounded batch upload, independent of six-second metrics and command traffic. Add these routes to both the [outer Basic-auth exemptions](../web/nuxt.config.ts) and the [authoritative middleware](../web/server/middleware/10-api-auth.ts). Derive system and agent ID from the enrolled bearer token; reject a conflicting identity. Operator-only endpoints handle mode changes, access requests, history, follow, group counts and acknowledgement; keep existing CSRF protection for mutations. No agent can query history or set desired policy. Log traffic must not refresh metric freshness. Older agents/servers continue monitoring metrics without log support.

**Record.** Store server sequence and receive time, source time if known, enrolled agent, source kind and instance ID, display name, stream, normalized and original severity, retained message, and small allowlisted fields/flags. Distinguish source time from receive time and leave absent severity unknown, following the [OpenTelemetry logs model](https://opentelemetry.io/docs/specs/otel/logs/data-model/) without requiring OTLP. Treat container messages and journal user fields as untrusted. Redact known credential fields and bearer headers **before upload**; never claim arbitrary application text is secret-free. Do not collect environment dumps. Render escaped text, neutralize terminal controls, set `Cache-Control: no-store`, and never echo payloads into audit/debug logs or error replies. Existing operator credentials grant fleet-wide access: enable a source only if every operator may read it. Protect the volume and its backups. [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html).

**Delivery.** Start at enable time, not the start of host history. Batch by bytes or one second, whichever comes first. Candidate limits: 8 KiB per message (mark truncation), 64 KiB per encoded batch, 1 MiB agent memory queue, no agent disk spool. Bound lines/frames *while reading* and request bytes *before decoding*. Fair-share readers and rate limits so one container cannot monopolize a host. On overload, back off and publish explicit drop counts or an “unknown gap”; never block metrics. Commit batch identity and records together before acknowledging; retries reuse the same ID and do not count or notify twice. Persist source checkpoints only after acknowledgement. For Docker, use a small replay overlap with bounded occurrence counts at the timestamp boundary; identical genuine lines must survive. Restart/replay after native rotation is best effort, not exactly-once. Limit catch-up by both time and bytes; never replay a whole day's logs to fill a gap. Expose source health even when no lines arrive.

**Store choice.** Use a separate SQLite log database beneath the persistent data root, honoring `SERVOMON_DATA_DIR`. No external daemon. The [shipped Node image](../web/Dockerfile) targets Node 24 and rejects bundled native addons. Its built-in [`node:sqlite`](https://nodejs.org/docs/latest-v24.x/api/sqlite.html) is synchronous: put short transactions and queries on a worker with bounded queues, not on Nitro's event loop. Index by agent, source and receive order; use server sequence for keyset paging, including across equal source timestamps. Limit page size (e.g. 100 entries **and** 256 KiB), search time/range and scanned bytes. On partial scan return a continuation, not “no matches.” Start with literal search and cursor polling in the open viewer; no FTS, regex or always-open fleet tail.

Why not rolled JSON files? Predictable segment removal is attractive for sequential tails, but the app would own cross-segment filtering, retry deduplication, crash recovery and system deletion. Why not Loki? Good fit for operators who already run an archive; a required second deployment and [retention setup](https://grafana.com/docs/loki/latest/operations/storage/retention/) are too high a price for recent context. Revisit an external viewer link if users need weeks of searchable history.

### Rotation that protects the server

Starting values to test, **not measured capacity or a promise of 24 hours**:

| Control | Proposed default | Behavior |
| --- | --- | --- |
| Age | Up to 24 h by server receive time | Expire even the last row from a silent source. Apply cutoff to reads; also clean up while idle. |
| Retained record bytes | 16 MiB per agent; 64 MiB fleet-wide | Charge encoded records, not line count. Before admitting a batch, evict oldest from an over-budget agent first, then oldest globally. At 10 lines/s × 300 bytes, 16 MiB holds about 93 minutes, before record overhead. |
| Physical storage | 96 MiB main DB ceiling; 128 MiB log-directory operating budget | Leave space for indexes, group/checkpoint metadata, WAL and temp files. Limit their cardinality/lifetime too. Measure allocated bytes, not only message lengths. |
| Shared disk reserve | Pause growth before available space falls below 128 MiB | Trim under pressure, otherwise refuse new log writes and show degraded collection. Resume only after headroom returns. Preserve enrollment, metrics and settings first. |

Run age/size cleanup at startup, on ingest pressure and on the existing two-minute task cadence, in bounded batches. Ordinary SQLite deletes free pages **for reuse**; a flat DB file size after rotation is normal. [`max_page_count`](https://www.sqlite.org/pragma.html#pragma_max_page_count) caps the main DB only. [WAL checkpoints](https://www.sqlite.org/wal.html) can stall behind long readers: do not hold a transaction across follow requests, track sidecars, bound transactions and checkpoint/truncate when idle. Do not run [`VACUUM`](https://www.sqlite.org/lang_vacuum.html) on a nearly full disk. On sustained `BUSY`/`FULL` or low space, stop admission without a success acknowledgement. The physical budget is an operating target, **not** a filesystem quota; use a separate quota/volume if hard isolation is required.

Show retained range, used/budget bytes and dropped counts under Logs. [Remove agent](../web/server/api/agents/%5Bid%5D.delete.ts) stops future writes; retain its old enrollment's history until expiry. [Delete system](../web/server/api/systems/%5Bsystem%5D.delete.ts) also removes log rows, groups, settings and checkpoints across enrollments, and prevents an in-flight write from recreating them. Update the confirmation text; never merge past and new source identities merely because host/container names match. Backups have their own lifetime.

## Delivery order and release gates

1. **Spike before choosing shipping defaults.** Sample actual rates and line sizes from a busy proxy, a quiet app and a backup unit with permission; use counts, not private messages, in results. On the [512 MB target](../deploy/fly.toml) with a 1 GB volume, compare measured hours retained against one intended use case: “can I explain this morning why last night's job failed?” Adjust source selection before raising quotas. Verify built-in SQLite in the packaged image on both supported architectures.
2. **Ship Docker end to end behind opt-in.** One selected container, batch ingest, bounded store/rotation, source health, container deep link, search/context and pause/follow. Exercise TTY/non-TTY, unreadable driver, same-name replacement, giant line, offline agent, lost acknowledgement, restart and source rotation. Verify one system cannot write for another, bearer tokens cannot read, and revoked tokens stop writes. A quiet source, an unavailable one and a filtered-out one must look different.
3. **Add selected journal sources and attention groups.** Exercise a failing watched unit, cursor vacuum, duplicate Docker/journal delivery, and a burst of 40 criticals. Expect one group, one eligible notification, retained count 40, no page for ordinary errors, no repeat on replay/restart. Confirm acknowledgement on desktop and phone, app-only review with notifications disabled, and distinct “evidence expired” when a link outlives a row. Target: fresh critical group visible on an already-open Overview within 20 s on a healthy connection; external delivery remains best effort.
4. **Prove safe operation before wider enablement.** Flood one source alongside a quiet one for multiple rotation cycles, keep a reader open, prefill disk with unrelated files, restart during pruning, then remove and delete a system. Record peak DB/sidecar/temp and queue bytes, dropped counts, page latency and metric freshness against a no-logs baseline. Require no log-caused offline transition, no unbounded growth, working operator login, honest gaps and automatic recovery after pressure clears. Inspect desktop/mobile with hundreds of available sources: idle Overview downloads zero raw entries. Document opt-in, effective retention, privilege trade-offs and how to disable collection.

**Controls and sharing are release gates, not setup notes.** On a clean restricted install, inventory must show stopped/locked sources without fetching bodies. Approve 15 minutes for one container or unit; prove a second source remains unreadable. Spoofed unit tags, same-name replacements, replayed approval codes and duplicate/stale policy revisions never widen access. Exercise early stop, grant denial, host revocation during follow, server outage across expiry, and restart after expiry; no later capture or catch-up for that interval. An Always source survives normal restarts, stays Off after being disabled, and cannot resume after grant revocation. Upgrade and recheck the service user's effective permissions. Run these checks for each adapter before offering protected sharing for it.

**CLI release gates:** scan on an unenrolled, unprivileged host with no network; expect a partial local inventory, zero sudo prompts and zero uploads. Cancel a protected scan and a grant apply separately; neither may publish names or change policy. Run one successful protected scan, then verify the web still cannot see or read those sources. Share one as list-only, grant one timed capture, remove it mid-stream while disconnected, then reconnect and re-share. Require immediate local stop, eventual catalog removal, retained history labeled as past data, and no stale capture after re-sharing. Attempt a multi-source apply with one changed identity; no partial grants.

Defer custom file tails, full-text indexing and Docker lifecycle alerts until there is evidence for them. An OOM kill or persistent unhealthy state is useful, but it is an [Engine event](https://docs.docker.com/reference/cli/docker/system/events/), not something reliably inferred from the word “fatal” in stdout.
