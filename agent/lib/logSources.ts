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

export type SourceKind = "docker";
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
/** `missing`: a listed source the engine no longer reports; `unknown`: the engine could not be asked. */
export type SourceState = DockerState | "missing" | "unknown";

export type Candidate = {
  id: string;
  kind: SourceKind;
  name: string;
  state: SourceState;
  engine: string;
  containerId: string;
};

export type KindCoverage = { status: "ok" } | { status: "unavailable"; reason: EngineFailure; detail: string };

export type Scan = { docker: KindCoverage; sources: Candidate[] };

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

/** Display names come from the engine; keep them printable and short. */
export function displayName(raw: string): string {
  // deno-lint-ignore no-control-regex
  const clean = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  return clean.slice(0, MAX_NAME) || "(unnamed)";
}

type EngineInfo = { ID?: unknown };
type EngineContainer = { Id?: unknown; Names?: unknown; State?: unknown };

/** Lists containers (running and stopped) the invoking user can see. Metadata only. */
export async function scanDocker(socket: string): Promise<Scan> {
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

/** One source's exposure moving from `from` to `to`, as previewed to the host owner. */
export type ExposureChange = {
  id: string;
  kind: SourceKind;
  engine: string;
  containerId: string;
  name: string;
  from: Exposure;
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
    from,
    to,
  };
}

const LOCK_FILE = "log-sources.lock";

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
): Promise<Policy> {
  const lock = await Deno.open(`${dir}/${LOCK_FILE}`, { create: true, write: true, mode: 0o600 });
  try {
    await lock.lock(true);
    const policy = await readPolicy(dir);
    if (policy.revision !== baseRevision) {
      throw new PolicyConflict(`the local policy changed since this preview (revision ${baseRevision} -> ${policy.revision})`);
    }
    const widening = changes.filter((change) => EXPOSURE_RANK[change.to] > EXPOSURE_RANK[change.from]);
    const current = new Map<string, Candidate>();
    if (widening.length) {
      const scan = await rescan();
      if (scan.docker.status !== "ok") throw new PolicyConflict(`cannot re-check Docker sources: ${scan.docker.detail}`);
      for (const source of scan.sources) current.set(source.id, source);
    }
    for (const change of widening) {
      if (!current.has(change.id)) {
        throw new PolicyConflict(`${change.name} (${change.id}) is no longer on this engine`);
      }
    }
    const now = Date.now();
    for (const change of changes) {
      policy.sources[change.id] = {
        kind: change.kind,
        engine: change.engine,
        containerId: change.containerId,
        name: current.get(change.id)?.name ?? change.name,
        exposure: change.to,
        ...(MAX_SESSION_MS[change.to] ? { grant: crypto.randomUUID() } : {}),
        updatedAt: now,
      };
    }
    policy.revision++;
    const path = `${dir}/${POLICY_FILE}`;
    const tmp = `${path}.tmp-${Deno.pid}`;
    await Deno.writeTextFile(tmp, JSON.stringify(policy, null, 2) + "\n", { mode: 0o600 });
    await Deno.rename(tmp, path);
    return policy;
  } finally {
    lock.close();
  }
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
export type CaptureReport = {
  session: string;
  /** `waiting`: the container is not running (or the stream ended) and will be reopened. */
  state: "reading" | "waiting" | "failed";
  /** Why a reader failed: `unsupported` logging driver, `missing` container, socket `denied`, other `error`. */
  reason?: "unsupported" | "missing" | "denied" | "error";
};

/**
 * Body of `POST /api/logs/sync`: the sources this host lists and whether each
 * kind could be inventoried. Bounded metadata only: no labels, commands,
 * environment or log samples. Hidden sources are never included.
 */
export type InventoryPayload = {
  revision: number;
  coverage: { docker: { status: "ok" } | { status: "unavailable"; reason: EngineFailure } };
  sources: {
    id: string;
    kind: SourceKind;
    name: string;
    state: SourceState;
    access: Exclude<Exposure, "hidden">;
    grant?: string;
    replacedBy?: string;
  }[];
  /** What the agent is doing for each capture session it knows (see logCapture.ts). */
  captures: CaptureReport[];
};

export function inventoryPayload(policy: Policy, scan: Scan, captures: CaptureReport[]): InventoryPayload {
  const current = new Map(scan.sources.map((source) => [source.id, source]));
  const sources: InventoryPayload["sources"] = [];
  for (const [id, entry] of Object.entries(policy.sources)) {
    if (entry.exposure === "hidden") continue;
    const found = current.get(id);
    const replacedBy = !found && scan.docker.status === "ok"
      ? scan.sources.find((s) => s.id !== id && s.kind === entry.kind && s.name === entry.name)?.id
      : undefined;
    sources.push({
      id,
      kind: entry.kind,
      name: found?.name ?? entry.name,
      state: found?.state ?? (scan.docker.status === "ok" ? "missing" : "unknown"),
      access: entry.exposure,
      ...(entry.grant ? { grant: entry.grant } : {}),
      ...(replacedBy ? { replacedBy } : {}),
    });
  }
  return {
    revision: policy.revision,
    coverage: {
      docker: scan.docker.status === "ok" ? { status: "ok" } : { status: "unavailable", reason: scan.docker.reason },
    },
    sources,
    captures,
  };
}
