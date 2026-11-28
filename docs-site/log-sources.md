# Log sources

The host decides which log sources Servomon may know about. The dashboard only lists what the host shares; nothing is shared by default.

Run these commands on the monitored machine as the agent's service user, the account that owns `/opt/servomon-agent` (by default, the account that ran the installer). They don't need `sudo`, a network connection or an enrolled agent, and they never contact the server themselves.

```sh
servomon-agent logs scan                               # list local candidates; shares nothing
servomon-agent logs manage                             # interactive picker: find, list or hide, review, apply
servomon-agent logs share <source-id> --list-only      # list one or more exact sources
servomon-agent logs remove <source-id>                 # hide them again
servomon-agent logs status                             # what this host shares, and the last dashboard sync
```

## What a scan finds

`logs scan` lists every Docker container the invoking user can see, running or stopped, with its exposure on this host. Each source has an exact ID, `docker:<engine-id>/<full-container-id>`. Names are for reading only: a container recreated under the same name is a new source and starts **Hidden**.

If the user can't read the Docker socket, the scan says **Docker inventory unavailable** instead of showing an empty list. It never asks for elevated access.

## Exposure levels

| Level | Effect |
|---|---|
| **Hidden** (default) | Servomon doesn't know the source exists. |
| **List only** | The dashboard lists the source's name, kind and state under **Logs › Sources**. Log contents are not read or uploaded. Every operator of the server can see listed sources. |

`share` requires the level flag and only accepts sources the current scan finds. `manage` and `share` show a preview before applying. Changes apply all at once or not at all: if another change was applied since the preview, or a source being shared no longer exists (for example, its container was recreated), nothing changes.

`remove` uses the stored source ID, so it works while Docker or the server is unavailable. A later scan never brings a removed source back; share it again to list it. Removing a source doesn't delete the container, its own logs or anything Servomon already stored.

## Dashboard sync

The running agent sends the listed sources to the server on its own route, separate from metrics. Local changes reach the dashboard within seconds while the server is reachable, and the agent refreshes container states every minute. `logs status` shows **dashboard sync pending** until the server acknowledges the current local revision.

In **Logs › Sources**, each system shows its listed sources with search, kind and access filters. A system whose agent can't list Docker shows **Docker inventory unavailable · Set up sharing on host**. A system whose agent hasn't reported sources yet (for example, an older agent) says so instead of showing an empty list.

Deleting a system from the dashboard also deletes its log source list.
