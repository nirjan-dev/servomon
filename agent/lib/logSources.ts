// Log source catalog on the host: discovery (scan), the local exposure policy
// that decides which sources Servomon may list, and the inventory the running
// agent syncs to the dashboard.
//
// Identity: a Docker source is one container on one engine, keyed by the
// engine ID and the full container ID: `docker:<engineId>/<containerId>`.
// Names are display-only and never identify a source; a recreated container
// with the same name is a new, Hidden source.
//
// Exposure: every source is Hidden unless the local policy says otherwise. A
// scan never writes the policy, so scanning cannot publish or unhide anything.

import { EngineError, type EngineFailure, engineGetJson } from "./dockerEngine.ts";
import { approvalInScope, type DirectGrantScope, type HostApproval, pendingGrantMatches, type ReviewScope, sameLogScope } from "./logReviewScope.ts";
import { activeProtectedGrant, restrictedProfile, revokeProtectedGrant } from "./protectedLogs.ts";

export type SourceKind = "docker" | "journal";
/**
 * Host exposure levels, narrowest first: `list` publishes metadata only;
 * `timed` lets operators capture output in Debug sessions of at most one
 * hour; `capture` allows Debug sessions of up to four hours.
 */
export type Exposure = "hidden" | "list" | "timed" | "capture";

const EXPOSURE_RANK: Record<Exposure, number> = { hidden: 0, list: 1, timed: 2, capture: 3 };

/** Longest Debug session each capture-capable exposure allows, counted from the session start. */
export const MAX_SESSION_MS: Partial<Record<Exposure, number>> = { timed: 60 * 60_000, capture: 4 * 60 * 60_000 };

export type DockerState = "created" | "running" | "paused" | "restarting" | "removing" | "exited" | "dead";
export type JournalState = "active" | "inactive" | "failed" | "activating" | "deactivating" | "reloading";
/** `missing`: a listed source the engine no longer reports; `unknown`: the engine could not be asked. */
export type SourceState = DockerState | JournalState | "missing" | "unknown";

export type Candidate = {
  id: string;
  kind: SourceKind;
  name: string;
  state: SourceState;
  engine: string;
  containerId: string;
  protected?: true;
};

export type KindCoverage = { status: "ok" } | { status: "unavailable"; reason: EngineFailure; detail: string };

export type Scan = { docker: KindCoverage; journal: KindCoverage; sources: Candidate[] };

export type PolicyEntry = {
  kind: SourceKind;
  engine: string;
  containerId: string;
  /** Last known display name, for status and removal without a scan. */
  name: string;
  exposure: Exposure;
  /**
   * Identifies one capture grant (timed/capture only). Every change of
   * exposure issues a new one, and the server ends sessions bound to an old
   * one, so a re-shared source starts Off.
   */
  grant?: string;
  /** The destination and enrollment of a direct grant; absent on legacy, unscoped policy. */
  grantScope?: DirectGrantScope;
  /** A reviewed grant overlays list-only exposure and never changes that base level. */
  approval?: HostApproval;
  protected?: true;
  updatedAt: number;
};

export type Policy = { version: 1; revision: number; sources: Record<string, PolicyEntry> };

export const POLICY_FILE = "log-sources.json";

const CONTAINER_ID = /^[0-9a-f]{64}$/;
const DOCKER_STATES: Record<DockerState, true> = {
  created: true, running: true, paused: true, restarting: true, removing: true, exited: true, dead: true,
};
const ENGINE_ID = /^[A-Za-z0-9:-]{1,128}$/;
const MAX_NAME = 128;

export function dockerSourceId(engine: string, containerId: string): string {
  return `docker:${engine}/${containerId}`;
}
export function journalSourceId(machineId: string, target: string): string {
  return `journal:${machineId}/${target}`;
}

/** Display names come from the engine; keep them printable and short. */
export function displayName(raw: string): string {
  // deno-lint-ignore no-control-regex
  const clean = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  return clean.slice(0, MAX_NAME) || "(unnamed)";
}

type EngineInfo = { ID?: unknown };
type EngineContainer = { Id?: unknown; Names?: unknown; State?: unknown };

const MACHINE_ID = /^[0-9a-f]{32}$/;
const SERVICE_UNIT = /^[A-Za-z0-9_.@-]{1,128}\.service$/;
const JOURNAL_SUB_STATES: Record<string, SourceState> = {
  running: "running",
  exited: "exited",
  dead: "inactive",
  failed: "failed",
  activating: "activating",
  deactivating: "deactivating",
  reloading: "reloading",
};
const JOURNAL_ACTIVE_STATES: Record<string, SourceState> = {
  active: "active",
  inactive: "inactive",
  failed: "failed",
  activating: "activating",
  deactivating: "deactivating",
  reloading: "reloading",
};

/** Lists containers (running and stopped) the invoking user can see. Metadata only. */
export async function scanDocker(socket: string): Promise<{ docker: KindCoverage; sources: Candidate[] }> {
  try {
    const info = await engineGetJson<EngineInfo>(socket, "/info");
    const engine = typeof info.ID === "string" && ENGINE_ID.test(info.ID) ? info.ID : null;
    if (!engine) throw new EngineError("error", "engine did not report a usable ID");
    const containers = await engineGetJson<EngineContainer[]>(socket, "/containers/json?all=1");
    if (!Array.isArray(containers)) throw new EngineError("error", "engine sent an unexpected container list");
    const sources: Candidate[] = [];
    for (const container of containers) {
      if (typeof container.Id !== "string" || !CONTAINER_ID.test(container.Id)) continue;
      const names = Array.isArray(container.Names) ? container.Names : [];
      const name = typeof names[0] === "string" ? names[0].replace(/^\//, "") : container.Id.slice(0, 12);
      const state = typeof container.State === "string" && Object.hasOwn(DOCKER_STATES, container.State)
        ? container.State as DockerState
        : "unknown";
      sources.push({
        id: dockerSourceId(engine, container.Id),
        kind: "docker",
        name: displayName(name),
        state,
        engine,
        containerId: container.Id,
      });
    }
    sources.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return { docker: { status: "ok" }, sources };
  } catch (error) {
    if (!(error instanceof EngineError)) throw error;
    return { docker: { status: "unavailable", reason: error.reason, detail: error.message }, sources: [] };
  }
}

async function runCommand(cmd: string, args: string[], timeoutMs = 5_000): Promise<{ code: number; stdout: string; stderr: string } | null> {
  try {
    const out = await new Deno.Command(cmd, {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(timeoutMs),
    }).output();
    return {
      code: out.code,
      stdout: new TextDecoder().decode(out.stdout),
      stderr: new TextDecoder().decode(out.stderr),
    };
  } catch {
    return null;
  }
}

async function readMachineId(): Promise<string | null> {
  let path = Deno.env.get("SERVOMON_MACHINE_ID_FILE");
  if (!path) {
    try {
      const envRaw = await Deno.readTextFile(".env");
      const match = /^SERVOMON_MACHINE_ID_FILE\s*=\s*(.+)$/m.exec(envRaw);
      if (match) path = match[1].trim();
    } catch {
      // use default
    }
  }
  try {
    const id = (await Deno.readTextFile(path || "/etc/machine-id")).trim().toLowerCase();
    return MACHINE_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Lists loaded, transient and installed/inactive system service units plus
 * kernel where readable. Templates (`foo@.service`) are excluded; concrete
 * instances (`foo@bar.service`) are kept.
 */
export async function scanJournal(): Promise<{ journal: KindCoverage; sources: Candidate[] }> {
  const machineId = await readMachineId();
  if (!machineId) {
    return { journal: { status: "unavailable", reason: "missing", detail: "no /etc/machine-id found" }, sources: [] };
  }
  const [loaded, files, probe] = await Promise.all([
    runCommand("systemctl", ["list-units", "--all", "--type=service", "--plain", "--no-legend", "--no-pager"]),
    runCommand("systemctl", ["list-unit-files", "--type=service", "--plain", "--no-legend", "--no-pager"]),
    runCommand("journalctl", ["--system", "-n", "0", "--show-cursor", "--no-pager"]),
  ]);
  const units = new Map<string, SourceState>();
  if (loaded && loaded.code === 0) {
    for (const line of loaded.stdout.split("\n")) {
      const parts = line.trim().split(/\s+/);
      const [unit, load, active, sub] = parts;
      if (!unit || !SERVICE_UNIT.test(unit) || unit.endsWith("@.service") || load === "not-found" || load === "masked") continue;
      units.set(unit, JOURNAL_SUB_STATES[sub] ?? JOURNAL_ACTIVE_STATES[active] ?? "unknown");
    }
  }
  if (files && files.code === 0 && loaded && loaded.code === 0) {
    for (const line of files.stdout.split("\n")) {
      const [unit, fileState] = line.trim().split(/\s+/);
      if (!unit || !SERVICE_UNIT.test(unit) || unit.endsWith("@.service")) continue;
      if (fileState === "masked" || fileState === "masked-runtime" || fileState === "alias") continue;
      if (!units.has(unit)) units.set(unit, "inactive");
    }
  }
  const probeText = `${probe?.stdout ?? ""}\n${probe?.stderr ?? ""}`;
  const probeDenied = !probe ? false : /permission denied|insufficient permissions/i.test(probeText);
  const probeMissing = !probe || /no journal files were found/i.test(probeText);
  const journalReadable = Boolean(probe && probe.code === 0 && !probeDenied && !probeMissing);
  if (journalReadable) {
    const kprobe = await runCommand("journalctl", ["--system", "-k", "-n", "0", "--show-cursor", "--no-pager"]);
    const ktext = `${kprobe?.stdout ?? ""}\n${kprobe?.stderr ?? ""}`;
    if (kprobe && kprobe.code === 0 && !/permission denied|insufficient permissions|no journal files were found/i.test(ktext)) {
      units.set("kernel", "active");
    }
  }
  if (!units.size) {
    if (probeDenied) {
      return { journal: { status: "unavailable", reason: "denied", detail: "permission denied reading system journal" }, sources: [] };
    }
    if (!loaded || loaded.code !== 0) {
      const detail = loaded?.stderr.trim().split("\n")[0] || "systemd is not running on this host";
      const reason: EngineFailure = /permission denied|access denied/i.test(detail) ? "denied" : "missing";
      return { journal: { status: "unavailable", reason, detail }, sources: [] };
    }
  }
  const sources: Candidate[] = [...units.entries()].map(([target, state]) => ({
    id: journalSourceId(machineId, target),
    kind: "journal",
    name: displayName(target),
    state,
    engine: machineId,
    containerId: target,
  }));
  sources.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  if (probeDenied) {
    return {
      journal: { status: "unavailable", reason: "denied", detail: "permission denied reading system journal" },
      sources,
    };
  }
  return { journal: { status: "ok" }, sources };
}

export async function scanAll(socket: string): Promise<Scan> {
  const restrictedDocker = {
    docker: { status: "unavailable", reason: "denied", detail: "restricted profile has no direct Docker access" },
    sources: [],
  } as const;
  const restricted = restrictedProfile();
  const [d, j] = await Promise.all([restricted ? restrictedDocker : scanDocker(socket), scanJournal()]);
  const visibleJournal = restricted ? j.sources.filter((source) => source.containerId !== "kernel").map((source): Candidate => ({
    ...source, protected: true,
  })) : j.sources;
  const sources = [...d.sources, ...visibleJournal];
  sources.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { docker: d.docker, journal: j.journal, sources };
}

export function emptyPolicy(): Policy {
  return { version: 1, revision: 0, sources: {} };
}

export async function readPolicy(dir: string): Promise<Policy> {
  let raw: string;
  try {
    raw = await Deno.readTextFile(`${dir}/${POLICY_FILE}`);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return emptyPolicy();
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<Policy>;
  if (parsed.version !== 1 || typeof parsed.revision !== "number" || typeof parsed.sources !== "object" || !parsed.sources) {
    throw new Error(`${dir}/${POLICY_FILE} is not a valid log source policy`);
  }
  return parsed as Policy;
}

export function exposureOf(policy: Policy, id: string): Exposure {
  return policy.sources[id]?.exposure ?? "hidden";
}

export function directGrantInScope(entry: PolicyEntry, scope?: ReviewScope | null): string | undefined {
  return !entry.protected && MAX_SESSION_MS[entry.exposure] && sameLogScope(entry.grantScope, scope) ? entry.grant : undefined;
}

/** Pin an explicitly pending grant before it can be published or used. Never claim legacy grants. */
export async function bindDirectGrants(dir: string, policy: Policy, scope: ReviewScope | null): Promise<Policy> {
  if (!scope) return policy;
  const pending = (entry: PolicyEntry) => !entry.protected && MAX_SESSION_MS[entry.exposure] &&
    entry.grant && pendingGrantMatches(entry.grantScope, scope);
  if (!Object.values(policy.sources).some(pending)) return policy;
  return await withPolicyLock(dir, async (current) => {
    let changed = false;
    for (const entry of Object.values(current.sources)) {
      if (!pending(entry)) continue;
      entry.grantScope = scope;
      changed = true;
    }
    if (changed) await writePolicy(dir, current);
    return current;
  });
}

/** One source's exposure moving from `from` to `to`, as previewed to the host owner. */
export type ExposureChange = {
  id: string;
  kind: SourceKind;
  engine: string;
  containerId: string;
  name: string;
  from: Exposure;
  protected?: true;
  to: Exposure;
};

/** The policy or the sources changed between preview and apply; nothing was written. */
export class PolicyConflict extends Error {}

export function changeFor(candidate: Candidate | PolicyEntry & { id: string }, from: Exposure, to: Exposure): ExposureChange {
  return {
    id: candidate.id,
    kind: candidate.kind,
    engine: candidate.engine,
    containerId: candidate.containerId,
    name: candidate.name,
    ...(candidate.protected ? { protected: true as const } : {}),
    from,
    to,
  };
}

const LOCK_FILE = "log-sources.lock";

async function withPolicyLock<T>(dir: string, act: (policy: Policy) => Promise<T>): Promise<T> {
  const lock = await Deno.open(`${dir}/${LOCK_FILE}`, { create: true, write: true, mode: 0o600 });
  try {
    await lock.lock(true);
    return await act(await readPolicy(dir));
  } finally {
    lock.close();
  }
}

async function writePolicy(dir: string, policy: Policy): Promise<void> {
  policy.revision++;
  const path = `${dir}/${POLICY_FILE}`;
  const tmp = `${path}.tmp-${Deno.pid}`;
  await Deno.writeTextFile(tmp, JSON.stringify(policy, null, 2) + "\n", { mode: 0o600 });
  await Deno.rename(tmp, path);
}

function updatePolicy(dir: string, baseRevision: number, update: (policy: Policy) => void | Promise<void>): Promise<Policy> {
  return withPolicyLock(dir, async (policy) => {
    if (policy.revision !== baseRevision) {
      throw new PolicyConflict(`the local policy changed since this preview (revision ${baseRevision} -> ${policy.revision})`);
    }
    await update(policy);
    await writePolicy(dir, policy);
    return policy;
  });
}

/** Installs a reviewed grant only after the exact list-only policy is rechecked under its lock. */
export function installLogApproval(
  dir: string,
  baseRevision: number,
  id: string,
  confirm: () => Promise<HostApproval>,
): Promise<Policy> {
  return updatePolicy(dir, baseRevision, async (policy) => {
    const entry = policy.sources[id];
    if (entry?.exposure !== "list") throw new PolicyConflict("this source is no longer list-only");
    entry.approval = await confirm();
    entry.updatedAt = Date.now();
  });
}

/** Avoid withdrawing a grant that another review committed while this one was pending. */
export function discardUnusedLogGrant(dir: string, id: string, handle: string, discard: () => Promise<void>): Promise<void> {
  return withPolicyLock(dir, async (policy) => {
    if (policy.sources[id]?.approval?.handle !== handle) await discard();
  });
}

/**
 * Applies previewed changes all-or-nothing. Rejects with PolicyConflict when
 * the policy moved past `baseRevision`, or when a source being newly exposed
 * is no longer reported by its engine (`rescan` re-resolves them at apply
 * time). Hiding needs no scan. Writes are atomic (temp file + rename) and
 * serialized with an exclusive lock, so concurrent managers cannot interleave.
 */
export async function applyChanges(
  dir: string,
  baseRevision: number,
  changes: ExposureChange[],
  rescan: () => Promise<Scan>,
  scope: DirectGrantScope,
): Promise<Policy> {
  return updatePolicy(dir, baseRevision, async (policy) => {
    const widening = changes.filter((change) =>
      EXPOSURE_RANK[change.to] > EXPOSURE_RANK[change.from] || (change.to === change.from && MAX_SESSION_MS[change.to])
    );
    const current = new Map<string, Candidate>();
    if (widening.length) {
      const scan = await rescan();
      if (widening.some((c) => c.kind === "docker" && !c.protected) && scan.docker.status !== "ok") {
        throw new PolicyConflict(`cannot re-check Docker sources: ${scan.docker.detail}`);
      }
      if (widening.some((c) => c.kind === "journal" && !c.protected) && scan.journal.status !== "ok" && !scan.sources.some((s) => s.kind === "journal")) {
        throw new PolicyConflict(`cannot re-check journal sources: ${scan.journal.detail}`);
      }
      for (const source of scan.sources) current.set(source.id, source);
    }
    for (const change of widening) {
      if (!current.has(change.id)) {
        throw new PolicyConflict(`${change.name} (${change.id}) is no longer on this ${change.kind === "docker" ? "engine" : "host"}`);
      }
      if (current.get(change.id)?.protected && change.to !== "list") {
        throw new PolicyConflict("protected output requires a local dashboard request review; first share the source as list-only");
      }
    }
    const withdrawals = changes.filter((change) => policy.sources[change.id]?.approval?.handle);
    if (withdrawals.length > 1) throw new PolicyConflict("withdraw one protected content grant at a time");
    if (withdrawals.length) {
      const { id } = withdrawals[0];
      await revokeProtectedGrant(id, policy.sources[id]);
    }
    const now = Date.now();
    for (const change of changes) {
      policy.sources[change.id] = {
        kind: change.kind,
        engine: change.engine,
        containerId: change.containerId,
        name: current.get(change.id)?.name ?? change.name,
        ...((current.get(change.id)?.protected ?? change.protected) ? { protected: true as const } : {}),
        exposure: change.to,
        ...(MAX_SESSION_MS[change.to] ? { grant: crypto.randomUUID(), grantScope: scope } : {}),
        updatedAt: now,
      };
    }
  });
}

/** The running agent's last acknowledged inventory sync. */
export type SyncState = { syncedAt: number; revision: number };

export const SYNC_STATE_FILE = "log-sync.json";

export async function readSyncState(dir: string): Promise<SyncState | null> {
  try {
    const parsed = JSON.parse(await Deno.readTextFile(`${dir}/${SYNC_STATE_FILE}`)) as Partial<SyncState>;
    if (typeof parsed.syncedAt === "number" && typeof parsed.revision === "number") return parsed as SyncState;
  } catch {
    // never synced, or unreadable by this user
  }
  return null;
}

export async function writeSyncState(dir: string, state: SyncState): Promise<void> {
  const path = `${dir}/${SYNC_STATE_FILE}`;
  const tmp = `${path}.tmp-${Deno.pid}`;
  await Deno.writeTextFile(tmp, JSON.stringify(state) + "\n", { mode: 0o600 });
  await Deno.rename(tmp, path);
}

/** The agent's applied state for one capture session, reported on every sync. */
export type CaptureReport = { session: string } & (
  | {
    /** `waiting`: the source is not running (or the stream ended) and will be reopened. */
    state: "reading" | "waiting" | "failed";
    reason?: "unsupported" | "missing" | "denied" | "error";
    drops?: CaptureDrops;
  }
  | { state: "stopped"; reason?: never; drops: CaptureDrops }
);

/** Cumulative queue overflow count for this session and agent process. */
type CaptureDrops = { epoch: string; count: number };

/**
 * Body of `POST /api/logs/sync`: the sources this host lists and whether each
 * kind could be inventoried. Bounded metadata only: no labels, commands,
 * environment or log samples. Hidden sources are never included.
 */
export type InventoryPayload = {
  revision: number;
  reviewDestination?: string;
  coverage: {
    docker: { status: "ok" } | { status: "unavailable"; reason: EngineFailure };
    journal: { status: "ok" } | { status: "unavailable"; reason: EngineFailure };
  };
  sources: {
    id: string;
    kind: SourceKind;
    name: string;
    state: SourceState;
    access: Exclude<Exposure, "hidden">;
    grant?: string;
    approval?: string;
    replacedBy?: string;
  }[];
  /** What the agent is doing for each capture session it knows (see logCapture.ts). */
  captures: CaptureReport[];
};

export function inventoryPayload(policy: Policy, scan: Scan, captures: CaptureReport[], scope?: ReviewScope | null): InventoryPayload {
  const current = new Map(scan.sources.map((source) => [source.id, source]));
  const sources: InventoryPayload["sources"] = [];
  for (const [id, entry] of Object.entries(policy.sources)) {
    if (entry.exposure === "hidden") continue;
    const found = current.get(id);
    const kindCoverage = entry.kind === "journal" ? scan.journal : scan.docker;
    const replacedBy = !found && entry.kind === "docker" && scan.docker.status === "ok"
      ? scan.sources.find((s) => s.kind === "docker" && s.name === entry.name)?.id
      : undefined;
    const grant = entry.protected ? activeProtectedGrant(id, entry) : undefined;
    const approval = entry.exposure === "list" && (!entry.protected || grant) ? approvalInScope(entry.approval, scope) : undefined;
    const directGrant = directGrantInScope(entry, scope);
    sources.push({
      id,
      kind: entry.kind,
      name: grant?.source.name ?? found?.name ?? entry.name,
      state: grant?.source.state ?? found?.state ?? (kindCoverage.status === "ok" ? "missing" : "unknown"),
      access: directGrant ? entry.exposure : "list",
      ...(directGrant ? { grant: directGrant } : {}),
      ...(approval ? { approval: approval.request } : {}),
      ...(replacedBy ? { replacedBy } : {}),
    });
  }
  return {
    revision: policy.revision,
    ...(scope ? { reviewDestination: scope.destination } : {}),
    coverage: {
      docker: scan.docker.status === "ok" ? { status: "ok" } : { status: "unavailable", reason: scan.docker.reason },
      journal: scan.journal.status === "ok" ? { status: "ok" } : { status: "unavailable", reason: scan.journal.reason },
    },
    sources,
    captures,
  };
}
