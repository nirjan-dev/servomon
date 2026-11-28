import { type DockerLogLine, LogStreamError, type LogStreamFailure } from "./dockerLogs.ts";
import { type JournalLogLine, parseJournalJsonLine } from "./journalLogs.ts";
import type { Candidate, PolicyEntry, SourceKind } from "./logSources.ts";

const ROOT = "/etc/servomon-logs";
export const RESTRICTED_STATE = "/var/lib/servomon-agent";
export const LOG_HOST = "/usr/local/libexec/servomon-log-host";
const INSTALLED_AGENT = "/opt/servomon-agent/servomon-agent";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const DOCKER_ID = /^docker:[A-Za-z0-9:-]{1,128}\/[0-9a-f]{64}$/;
const JOURNAL_ID = /^journal:[0-9a-f]{32}\/[A-Za-z0-9_.@-]{1,128}(?<!@)\.service$/;
const encoder = new TextEncoder();

type Profile = { uid: number; gid: number; destination: string };
export type ProtectedGrant = {
  source: Candidate;
  handle: string;
  request: string;
  enrollment: string;
  decision: "session" | "reusable";
  created: number;
  deadline?: number;
};

export function protectedSourceId(kind: SourceKind, id: string): boolean {
  return (kind === "docker" ? DOCKER_ID : JOURNAL_ID).test(id);
}

function trustedInfo(path: string): Deno.FileInfo {
  const file = Deno.lstatSync(path);
  if (file.uid !== 0 || file.mode === null || (file.mode & 0o022) !== 0) {
    throw new Error("Invalid protected log control file ownership");
  }
  return file;
}

function readControl<T>(path: string, maxBytes: number): T {
  if (!trustedInfo(ROOT).isDirectory) throw new Error("Invalid protected log control directory");
  const info = trustedInfo(path);
  if (!info.isFile || info.size > maxBytes) throw new Error("Invalid protected log control file");
  return JSON.parse(Deno.readTextFileSync(path)) as T;
}

export function restrictedProfile(): Profile | null {
  if (!Deno.build.standalone || Deno.execPath() !== INSTALLED_AGENT) return null;
  let profile: Profile;
  try {
    profile = readControl<Profile>(`${ROOT}/install.json`, 4096);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
  if (!Number.isInteger(profile.uid) || profile.uid <= 0 || typeof profile.destination !== "string") {
    throw new Error("Invalid restricted Servomon installation profile");
  }
  return profile;
}

export function protectedSnapshots(): Candidate[] {
  if (!restrictedProfile()) return [];
  const sources: Candidate[] = [];
  for (const kind of ["docker", "journal"] as const) {
    try {
      const rows = readControl<Candidate[]>(`${ROOT}/scan-${kind}.json`, 1024 * 1024);
      if (!Array.isArray(rows) || rows.length > 1000) continue;
      for (const row of rows) {
        const id = kind === "docker" ? DOCKER_ID : JOURNAL_ID;
        if (row.kind === kind && id.test(row.id) && row.id === `${kind}:${row.engine}/${row.containerId}`) {
          sources.push({ ...row, state: "unknown", protected: true });
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound) && !(error instanceof Deno.errors.PermissionDenied)) throw error;
    }
  }
  return sources;
}

function grantFile(kind: SourceKind, handle: string, includeExpired = false): ProtectedGrant | undefined {
  if (!UUID.test(handle)) return;
  try {
    if (!trustedInfo(`${ROOT}/${kind}`).isDirectory) return;
    const grant = readControl<ProtectedGrant>(`${ROOT}/${kind}/${handle}.json`, 8192);
    if (
      grant.handle === handle && grant.source.kind === kind &&
      (kind === "docker" ? DOCKER_ID : JOURNAL_ID).test(grant.source.id) &&
      UUID.test(grant.request) && FINGERPRINT.test(grant.enrollment) && Number.isFinite(grant.created) &&
      (grant.decision === "reusable" ||
        grant.decision === "session" && Number.isFinite(grant.deadline) && (includeExpired || grant.deadline! > Date.now()))
    ) return grant;
  } catch {
    // Unavailable, malformed and revoked grants all fail closed.
  }
}

export function findProtectedGrant(
  kind: SourceKind,
  source: string,
  request: string,
  enrollment: string,
  decision: string,
  options?: { includeExpired: boolean },
): ProtectedGrant | undefined {
  try {
    for (const entry of Deno.readDirSync(`${ROOT}/${kind}`)) {
      if (!entry.isFile || !entry.name.endsWith(".json")) continue;
      const grant = grantFile(kind, entry.name.slice(0, -5), options?.includeExpired);
      if (
        grant?.source.id === source && grant.request === request && grant.enrollment === enrollment &&
        grant.decision === decision
      ) return grant;
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.PermissionDenied) && !(error instanceof Deno.errors.NotFound)) throw error;
  }
}

export function activeProtectedGrant(id: string, entry: PolicyEntry): ProtectedGrant | undefined {
  const approval = entry.approval;
  if (!entry.protected || !approval?.handle || !restrictedProfile()) return;
  const grant = grantFile(entry.kind, approval.handle);
  if (
    grant?.source.id === id && grant.request === approval.request && grant.enrollment === approval.enrollment &&
    grant.decision === approval.decision
  ) return grant;
}

export function protectedGrantPresent(grant: ProtectedGrant): boolean {
  return grantFile(grant.source.kind, grant.handle) !== undefined;
}

async function session(
  kind: SourceKind,
  request: string,
  signal: AbortSignal,
  onLine: (line: string) => void,
  onReady?: (renew: (deadline: number) => void) => void,
): Promise<void> {
  let conn: Deno.UnixConn;
  try {
    conn = await Deno.connect({ transport: "unix", path: `/run/servomon-logs-${kind}/reader.sock` });
  } catch {
    throw new LogStreamError("denied", "cannot reach the scoped protected exporter");
  }
  const close = () => {
    try {
      conn.close();
    } catch { /* closed */ }
  };
  if (signal.aborted) return close();
  signal.addEventListener("abort", close, { once: true });
  try {
    const send = async (line: string) => {
      const bytes = encoder.encode(`${line}\n`);
      let offset = 0;
      while (offset < bytes.length) offset += await conn.write(bytes.subarray(offset));
    };
    await send(request);
    let pending = Promise.resolve();
    onReady?.((deadline) => {
      pending = pending.then(() => send(`RENEW ${Math.floor(deadline)}`)).catch(close);
    });
    const buffer = new Uint8Array(8192);
    const decoder = new TextDecoder();
    let line = "";
    for (;;) {
      const count = await conn.read(buffer);
      if (count === null) break;
      line += decoder.decode(buffer.subarray(0, count), { stream: true });
      let newline: number;
      while ((newline = line.indexOf("\n")) !== -1) {
        if (newline > 64 * 1024) throw new LogStreamError("error", "oversized protected log response");
        onLine(line.slice(0, newline));
        line = line.slice(newline + 1);
      }
      if (line.length > 64 * 1024) throw new LogStreamError("error", "oversized protected log response");
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

export async function revokeProtectedGrant(id: string, entry: PolicyEntry): Promise<void> {
  const grant = activeProtectedGrant(id, entry);
  if (!grant) return;
  await surrenderGrant(grant);
}

export async function surrenderGrant(grant: ProtectedGrant): Promise<void> {
  let revoked = false;
  try {
    await session(
      grant.source.kind,
      `REVOKE ${grant.handle} ${grant.enrollment}`,
      AbortSignal.timeout(4000),
      (line) => {
        revoked = line === "OK";
      },
    );
  } catch { /* report explicit host-admin recovery below */ }
  if (!revoked) {
    throw new Error(
      `Cannot revoke protected reader; as host administrator run: sudo ${LOG_HOST} revoke ${grant.source.id}`,
    );
  }
}

const failures: Record<string, LogStreamFailure> = {
  DENIED: "denied",
  MISSING: "missing",
  UNSUPPORTED: "unsupported",
  ERROR: "error",
};

export function followProtected(options: {
  grant: ProtectedGrant;
  sinceNs: bigint;
  cursor?: string | null;
  leaseUntil: number;
  renew: (renew: (deadline: number) => void) => void;
  signal: AbortSignal;
  onDocker?: (line: DockerLogLine) => void;
  onJournal?: (line: JournalLogLine) => void;
  onGap?: () => void;
  onOpen: () => void;
}): Promise<void> {
  const { grant, signal } = options;
  const cursor = /^[A-Za-z0-9;=]{1,256}$/.test(options.cursor ?? "") ? options.cursor : "-";
  return session(
    grant.source.kind,
    `OPEN ${grant.handle} ${grant.enrollment} ${options.sinceNs} ${cursor} ${Math.floor(options.leaseUntil)}`,
    signal,
    (line) => {
      if (line === "OK") return options.onOpen();
      if (line === "GAP") return options.onGap?.();
      if (Object.hasOwn(failures, line)) {throw new LogStreamError(
          failures[line],
          "scoped protected reader unavailable",
        );}
      if (grant.source.kind === "journal") {
        const record = parseJournalJsonLine(encoder.encode(line), grant.source.containerId, 8192, false);
        if (record?.stream === "journal" && record.meta.unit === grant.source.containerId) options.onJournal?.(record);
      } else {
        const { timeNs, stream, message, truncated } = JSON.parse(line);
        if (stream === "stdout" || stream === "stderr" || stream === "tty") {
          options.onDocker?.({ timeNs: /^\d{1,19}$/.test(timeNs) ? BigInt(timeNs) : null, stream, message, truncated });
        }
      }
    },
    options.renew,
  );
}
