# Log sources

The host decides which log sources Servomon may know about and whether their output may be captured. The dashboard decides when to capture, within that permission. Nothing is shared by default.

Run ordinary log commands on the monitored machine as the agent's service user. Standard installs normally use the account that ran the installer; restricted installs use the dedicated `servomon-agent` account. Only `logs review` requires enrollment and contacts the server.

```sh
servomon-agent logs scan                               # list local candidates; shares nothing
servomon-agent logs manage                             # interactive picker: find, list, permit capture or hide, review, apply
servomon-agent logs share <source-id> --list-only      # list one or more exact sources
servomon-agent logs share <source-id> --timed-only     # also allow Debug sessions of up to 1 hour
servomon-agent logs share <source-id> --allow-capture  # also allow Debug up to 4 hours and continuous Always capture
servomon-agent logs remove <source-id>                 # hide them again and stop any capture
servomon-agent logs review <code>                      # review a dashboard request on the enrolled host
servomon-agent logs status                             # what this host shares, and the last dashboard sync
```

## What a scan finds

`logs scan` lists every Docker container the invoking user can see, running or stopped, with its exposure on this host. Each source has an exact ID, `docker:<engine-id>/<full-container-id>`. Names are for reading only: a container recreated under the same name is a new source and starts **Hidden**.

On systemd hosts, the scan also lists concrete service units and, when readable, the kernel journal. Journal IDs are `journal:<machine-id>/<unit.service>` and `journal:<machine-id>/kernel`; service names alone never identify a source. Unit templates are not selectable, but concrete instances are. Docker and journal availability are reported separately; Docker is not required to share journal sources.

If the user can't read Docker or the journal, `logs scan` reports unavailable coverage rather than assuming sources don't exist. Ordinary scans and capture never request elevation.

## Exposure levels

| Level | Effect |
|---|---|
| **Hidden** (default) | Servomon doesn't know the source exists. |
| **List only** | The dashboard lists the source's name, kind and state under **Logs › Sources**. Log contents are not read or uploaded. Every operator of the server can see listed sources. |
| **Timed only** (`--timed-only`) | Listed, and operators may capture the source's output in Debug sessions of at most 1 hour each. |
| **Allow capture** (`--allow-capture`) | Listed, and operators may capture its output in Debug sessions of 15 minutes, 1 hour or 4 hours, or continuously with **Always**. |

Directly granting capture permission starts Off. Every change of exposure creates a new grant, so a source shared again starts Off and never resumes an earlier session. Captured output is kept on the server for up to 24 hours, and every operator of the server can read it.

Direct grants permit capture only for the approved destination and enrollment. If you set up sharing before enrolling, set `SERVER_URL` first: the first enrollment at that destination binds the grant. After changing destination or enrolling again, share the source again to grant content access. Unbound grants created by older releases also need explicit re-sharing; until then the source stays List only.

`share` requires the level flag. New or widened sharing needs an exact source from the current scan; a downgrade can use a stored ID. `manage` (`list`, `timed`, `capture`, `hide` with row numbers) and `share` show a preview before applying. Changes apply all at once or not at all: if another change was applied since the preview, or a source being widened no longer exists (for example, its container was recreated), nothing changes.

`remove` uses the stored source ID, so it works while Docker or the server is unavailable. It stops a running capture of that source on the host within seconds, without waiting for the server. A later scan never brings a removed source back; share it again to list it. Removing a source doesn't delete the container, its own logs or anything Servomon already stored.

## Dashboard sync

The running agent sends the listed sources to the server on its own route, separate from metrics. Local changes reach the dashboard within seconds while the server is reachable, and the agent checks in every 15 seconds for container states and newly started sessions. `logs status` shows **dashboard sync pending** until the server acknowledges the current local revision.

In **Logs › Sources**, each system shows its listed sources with search, kind and access filters, the collection mode and a link to its logs. A system whose agent can't list Docker shows **Docker inventory unavailable · Set up sharing on host**. A system whose agent hasn't reported sources yet (for example, an older agent) says so instead of showing an empty list.

## Requesting access from the dashboard

For a **List only** source, select **Request access** in Sources or Browse. Review the exact source, what would be copied, destination, audience, and retention. Send the request and give its single-use `servomon-agent logs review <code>` command to the owner of the enrolled host. Copy it before closing the dialog; it expires after 10 minutes. No logs are collected while awaiting approval.

On the host, review the local source and deadline in a terminal. **Allow this session** permits one Debug capture at the next check-in, ending within 15 minutes of approval. A stopped or expired session cannot restart. **Allow future captures** permits Debug (up to 4 hours) or Always and starts Off. **Deny** does not change local sharing. Requests and approvals belong only to the exact source, enrollment, and Servomon destination. They do not install anything or broaden the service user's access to Docker or the journal.

To withdraw either reviewed permission while keeping the source listed, run `servomon-agent logs share <source-id> --list-only`; `logs remove <source-id>` also hides it. Both stop local collection without contacting the server. The dashboard records the withdrawal on the next successful sync; any logs already copied remain until retention or explicit purge.

## Protected Docker and journal sources

Use the [restricted install](/agent-install#restricted-install-for-protected-logs) so the collector cannot open the raw Docker socket or read the system journal. The privileged host helper is separate from the agent and never receives enrollment tokens, dashboard access codes, passwords, or log requests from the network.

1. In a local terminal **as the host administrator**, run one of:

   ```sh
   servomon-agent logs scan --protected docker
   servomon-agent logs scan --protected journal
   ```

   Confirm the one-time scan when prompted. It writes a local metadata snapshot for the picker and named `share`, but does not publish it, read messages, start a reader or grant future scans. It covers rootful Docker at `/run/docker.sock` or canonical system service units; protected kernel and other journal namespaces are not supported. Re-scan if Docker replaced a container or to refresh the snapshot.
2. Pick an exact ID to list. Run `sudo -u servomon-agent -- servomon-agent logs share SOURCE --list-only` as an administrator, or use `logs manage` as the dedicated account. `refresh` reloads new snapshot rows into an open picker. Protected contents cannot be enabled with `--timed-only` or `--allow-capture`; those still work for sources accessible on standard installs.
3. On **Logs › Sources**, use **Request access** as usual. Back on this host, run `sudo -u servomon-agent -- servomon-agent logs review CODE` in one terminal. Review the destination and choose one session, future captures or deny. Allowing either option displays a fixed helper command for the **host administrator** to run in a second local terminal. The helper independently checks the native source and shows its name, exact ID, pinned destination, enrollment fingerprint, audience and duration. Enter `yes` there only if that is the intended share. Then enter `yes` in the waiting review before the request expires. A one-session grant ends within 15 minutes of the host approval; reusable access starts Off. A cancelled or denied review grants no content permission. If a review terminal is interrupted after the administrator approved, use the host-admin revoke command below before leaving the host.
4. To stop and withdraw access while keeping the name listed, use `logs share SOURCE --list-only` as the collector; use `logs remove SOURCE` to also hide it. The local exporter closes open streams without asking Docker, the journal or the dashboard. If the exporter is unavailable, or only administrator access is available, run `sudo /usr/local/libexec/servomon-log-host revoke SOURCE` on the host and confirm. No backend needs to be online. Revocation does not recall delivered records.

Docker authorization follows the full container ID on the scanned engine, never a name or replacement. Journal authorization matches only the exact trusted `_SYSTEMD_UNIT`; manager messages about the service, kernel records, adjacent units, and Docker journald copies are excluded. The exporter sends bounded records on a Unix socket authenticated by the collector UID, not access to the upstream socket, raw journal files, or commands. The dashboard may show the last state observed at approval; the applied capture status reports native reader failures.

Direct access on a standard install is different: access to a rootful Docker socket is root-equivalent, and `systemd-journal` membership can expose the whole system journal. Servomon's source grants limit what it collects, not what that OS account can read. Prefer restricted sharing if the collector must not have either broad privilege. Restricted hosts still report host metrics but cannot report container metrics or execute remote actions.

## Debug and Always capture

On a source the host permits, **Debug** (in **Logs › Sources** and in the Browse header) starts a capture for 15 minutes, 1 hour or 4 hours; **Always** (available under `--allow-capture` or **Allow future captures**) collects continuously across browser closes and restarts until turned off or the host revokes access. Only modes and durations the grant allows are offered, and the server refuses others. The control shows the requested mode versus what the host applied:

- **Pending on host**: the agent hasn't picked the session up yet (it checks in every 15 seconds).
- **Applied: Collecting**, **Applied: Waiting for container**, or **Applied: Waiting for journal**: the agent is reading a source or waiting to reopen its stream.
- **Stop pending on host**: **Stop now** took effect on the server (new uploads are refused immediately) and is waiting for the host's next sync confirmation.
- **Capture stopped: container replaced · Review replacement**: an **Always** container was recreated under the same name with a new ID. Collection stops, old history stays with the old ID, and the replacement starts **Off** without inheriting the grant.
- An error such as *The container's logging driver can't be read back*: the container uses a logging driver (for example `none`) that Docker can't replay.

Capture doesn't need the browser to stay open, change application verbosity or restart a workload. It never backfills before the session starts, and an expired Debug session never restarts on its own. Each reader holds a run lease of at most 60 seconds, renewed on sync. A disconnected host stops reading at lease expiry. **Stop now** fences uploads at the server immediately; **Stop pending on host** means the host hasn't confirmed that stop yet.

Browse shows known gaps after a lease lapses. If an authorized Always or unexpired Debug capture resumes, the missed interval ends at the next successful sync. If the lease already lapsed before Stop, host revocation, container replacement or the Debug deadline, the interval ends when the capture ends instead. The gap is not backfilled, even if the agent restarts while offline. These intervals are based on lease times, not proof that everything before the lease expired arrived: an unreachable agent can lose unsent logs even before the lease lapses.

The agent reads stdout and stderr (or the combined TTY stream) through the Docker Engine. For selected service units it collects normal journal context, and for the kernel it collects warnings and worse. Journal capture skips container records from Docker's journald driver to avoid duplicate collection. It starts at the journal tail and resumes from the last acknowledged cursor while its lease remains valid. If rotation invalidates that cursor, the agent marks a gap and tries up to 200 entries from the last 15 minutes, never earlier than the session start. After a lease lapse it follows the live tail instead of using the old cursor.

For either source kind, the agent keeps at most 8 KiB per line (longer lines are marked truncated), redacts well-known credential fields such as `password=` and `Authorization:` headers, and uploads in batches of at most 64 KiB. Arbitrary application output can still contain secrets. Log uploads never count as metric check-ins.

### Keep backup evidence and debug a proxy

1. On the host, use `logs scan` to copy the exact backup unit ID and proxy container ID. On a standard installation with native access, run `servomon-agent logs share BACKUP_ID --allow-capture` and `servomon-agent logs share PROXY_ID --timed-only`. On a restricted installation, use protected review for reusable access to the backup and list the proxy without approving it yet.
2. In **Logs › Sources**, select **Always** for the backup. Wait for **Applied: Collecting** before relying on it. Closing the dashboard does not stop collection.
3. Next morning, open **Logs › Browse**, choose the backup unit and a range long enough to include the run (for example, **Last 24 hours**). Open an entry or its surrounding entries to read the context. Retained history remains available even while the host is offline. If journal criticals were collected, **Needs attention** can link back to the evidence.
4. Open the exact proxy source. With a direct timed-only grant, choose **Debug › Debug for 15 min**; it also offers 1 hour, but not 4 hours or Always. For a list-only protected proxy, request access and have the host owner choose **Allow this session**. The approved run starts at the next check-in; do not grant reusable access if the proxy must remain temporary. Check the applied state and deadline. **Follow** controls only your tab; closing it neither renews nor stops Debug.
5. To finish early, click **Stop now**. During a disconnect, the dashboard shows **Stop pending on host** until the host checks in; refreshing the tab is not confirmation. If instead the session reaches its deadline, it shows **Debug session expired**. To withdraw permission locally even when the dashboard is unreachable, use `logs share PROXY_ID --list-only` or `logs remove PROXY_ID`. Browse remains the place to check gaps, expiry and retained evidence after reconnecting; a new Debug run needs a deliberate start within a current host grant.

## Browse

**Logs › Browse** shows captured entries for one system, newest first, for the last 15 minutes by default. Filter by source, time window, severity (including **Unknown**), stream and literal text; the search text never goes into the page URL. Expand an entry for the full message and its details, and **Show surrounding entries** for the entries around it from the same source, without the other filters. **Follow** adds new entries while the tab is visible; **Pause** stops it. Neither changes what the host collects.

Docker severity comes only from a structured level in the line (JSON `level`/`severity`, or `level=`); stderr is not treated as an error. Journal severity comes from syslog priority when present, and the entry details show the unit, boot ID and priority.

The **Logs** button on a system page opens Browse for that system; the **Logs** link on a container row opens it for that exact container, if the host lists it.

## Retention, storage pressure and purging

Browse shows the time range actually retained, charged record bytes, measured log files and recent drops. The following are built-in limits, not volume quotas or coverage promises.

| Limit | Default |
|---|---|
| Age | Up to 24 hours from **server receipt**, with no minimum retained row count. |
| Charged record bytes | 16 MiB per enrollment and 64 MiB across the server, including record overhead. |
| Debug | At most 4 MiB per enrollment and 16 MiB across the server, **inside** the limits above. Oldest Debug records rotate first; Debug cannot evict eligible Always evidence. Always also rotates when it exhausts its own allowance. |
| Host buffering | 8 KiB per line, 64 KiB per batch, and a 1 MiB memory-only queue per agent. Debug cannot fill capacity reserved for Always. Bursts can drop records, and reported drops don't require the source to emit another line. There is no log spool on disk. |
| Log files | 96 MiB SQLite database ceiling and 128 MiB operating budget including WAL and sidecars. |
| Shared volume | 128 MiB free-space reserve, plus 4 MiB of write headroom. Admission can pause below 132 MiB free. |

If Browse shows **Log storage paused new writes**, check shared free space first. Free unrelated space or grow the volume; don't delete SQLite sidecars or vacuum a nearly full disk. Log writes resume automatically at the next successful check-in. Sustained pressure can prevent lease renewal; if a lease lapses, expect a coverage gap, not backfill. Metrics, login and enrollment use resources outside the log write gate, but still need space on the same filesystem. Server refusal observations are best effort and don't survive a restart; queue drops, quota shedding and rotation are separate effects.

**Small-server sizing check.** On Node 24 with a 1 GiB tmpfs data volume and a 512 MiB server cgroup, an installed agent flooded one Debug source through repeated 4 MiB rotations. The same enrollment's Always backup evidence stayed readable. The reserve refused new log writes at 112.3 MiB free and admitted fresh logs again after space was freed. Peak log files were 5.71 MiB and peak cgroup memory was 91.9 MiB (67.1 MiB before logging). For a 30-row filtered Browse query, p95 rose from 9 ms to 18 ms; p95 age of the newest metric stayed between 5.7 s and 5.8 s.

A separate generated upload workload filled 63.97 MiB of charged Always history across four enrollments. Log files peaked at 69.1 MiB and server memory at 155.4 MiB, within the defaults above. These are sizing checks, not persistent-disk latency benchmarks or coverage guarantees. Keep the defaults initially, start with a few quiet Always sources, and track the oldest retained time, drops and shared volume headroom before expanding.

To erase one source, pick it in **Logs › Browse**, choose **Purge this source's retained history**, and confirm the exact system and source ID. This removes its retained logs and associated attention evidence from Servomon, not other sources, host logs, backups or exports. Purge does not change host grants or capture mode. An active capture resumes with fresh output when the host checks in; use **Stop now** separately to stop future collection.

Removing an enrollment refuses future uploads but preserves retained history. Deleting a system also deletes its source inventory, retained log data, associated log policies and attention evidence across its enrollments. Retired capture IDs and their host checkpoints cannot be reused.

## Needs attention

**Logs › Needs attention** groups emergencies, alerts and criticals (journal priorities 0–2) from captured journal sources. Captured Docker sources participate only if you select **JSON level** or **logfmt level** for that exact source under **Attention settings**. Only the structured `level` field with a value of `fatal` or `critical` qualifies. A new host grant starts Docker grouping Off. Ordinary errors, plain text and stderr alone never create groups.

A group counts matching events from one source. A new event after 15 quiet minutes starts a new group. **View context** opens nearby retained logs; evidence can expire before the group. **Acknowledge** marks the group reviewed for all operators without deleting evidence or suggesting recovery. Overview shows only the count of groups awaiting review, not log text.

External notifications are **Off** by default. Enable **Send critical log notifications** separately for each system in **Attention settings**. They require that system's **Alerts** toggle and an existing push or Discord configuration. Each new episode can trigger at most one attempt, subject to a 15-minute limit per system. Catch-up, events without a verifiable position or fresh source timestamp, and retries do not notify. Notices contain only a fixed reason, the system name and an occurrence count. The queue remains useful even if delivery is disabled or unsuccessful.

Stopping capture or removing host permission does not erase history.
