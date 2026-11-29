// `servomon-agent logs …`: the host owner's local control over which log
// sources Servomon may list or capture. Only `review` needs enrollment and
// contacts the server. Protected host-admin operations use a separate executable.

import { REVIEW_CODE } from "../../web/shared/logAccess.ts";
import { resolveDockerSocket } from "./dockerSocket.ts";
import { reviewLogAccess } from "./logReview.ts";
import { approvalInScope, directGrantScope, type DirectGrantScope, pendingGrantMatches, type ReviewScope } from "./logReviewScope.ts";
import { activeProtectedGrant, protectedSnapshots, RESTRICTED_STATE, restrictedProfile } from "./protectedLogs.ts";
import {
  applyChanges,
  type Candidate,
  changeFor,
  directGrantInScope,
  type Exposure,
  type ExposureChange,
  exposureOf,
  type KindCoverage,
  MAX_SESSION_MS,
  type Policy,
  PolicyConflict,
  type PolicyEntry,
  readPolicy,
  readSyncState,
  type Scan,
  scanAll,
} from "./logSources.ts";

export type LogsCommand =
  | { action: "scan" }
  | { action: "status" }
  | { action: "manage" }
  | { action: "share"; ids: string[]; exposure: Exposure }
  | { action: "remove"; ids: string[] }
  | { action: "review"; code: string };

const SHARE_FLAGS: Record<string, Exclude<Exposure, "hidden">> = {
  "--list-only": "list",
  "--timed-only": "timed",
  "--allow-capture": "capture",
};

const USAGE = [
  "Usage: servomon-agent logs <command>",
  "  scan                                  list local log sources (nothing is shared)",
  "  scan --protected docker|journal       host-admin launcher: one-time local metadata scan",
  "  manage                                pick sources to list, permit capture or hide, review, then apply",
  "  share <source-id>... --list-only      let Servomon list these sources (names only, no log contents)",
  "  share <source-id>... --timed-only     also let operators capture output in Debug sessions of up to 1 hour",
  "  share <source-id>... --allow-capture  also let operators capture output in Debug sessions of up to 4 hours or Always",
  "  remove <source-id>...                 hide these sources from Servomon again and stop any capture",
  "  review <code>                         review a dashboard access request in a local terminal",
  "  status                                show what this host exposes and the last dashboard sync",
].join("\n");

/** Parses `logs …`; null when args are not a logs command. */
export function parseLogsCommand(args: string[]): LogsCommand | Error | null {
  const [command, action, ...rest] = args;
  if (command !== "logs") return null;
  if ((action === "scan" || action === "status" || action === "manage") && rest.length === 0) return { action };
  if (action === "review" && rest.length === 1 && REVIEW_CODE.test(rest[0])) return { action, code: rest[0] };
  if (action === "share") {
    const ids = rest.filter((arg) => !arg.startsWith("--"));
    const flags = rest.filter((arg) => arg.startsWith("--"));
    if (flags.length !== 1 || !Object.hasOwn(SHARE_FLAGS, flags[0])) {
      return new Error(`logs share needs exactly one exposure level: ${Object.keys(SHARE_FLAGS).join(", ")}\n${USAGE}`);
    }
    if (!ids.length) return new Error("logs share needs at least one source ID\n" + USAGE);
    return { action, ids: [...new Set(ids)], exposure: SHARE_FLAGS[flags[0]] };
  }
  if (action === "remove") {
    if (!rest.length || rest.some((arg) => arg.startsWith("--"))) return new Error(USAGE);
    return { action, ids: [...new Set(rest)] };
  }
  return new Error(USAGE);
}

/** The agent's install directory: next to the compiled binary, or the working directory under `deno run`. */
export function agentDir(): string {
  if (!Deno.build.standalone) return Deno.cwd();
  if (restrictedProfile()) return RESTRICTED_STATE;
  const exec = Deno.execPath();
  return exec.slice(0, exec.lastIndexOf("/")) || "/";
}

/** Reads plain KEY=VALUE lines from the agent's .env; unreadable means empty. */
export async function readAgentEnv(dir: string): Promise<Record<string, string>> {
  let raw: string;
  try {
    raw = await Deno.readTextFile(`${dir}/.env`);
  } catch {
    return {};
  }
  const env: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return env;
}

const EXPOSURE_LABEL: Record<Exposure, string> = {
  hidden: "Hidden",
  list: "List only",
  timed: "Timed only",
  capture: "Allow capture",
};

function table(rows: string[][]): string {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd()).join("\n");
}

function coverageLine(coverage: KindCoverage, count: number): string {
  if (coverage.status === "ok") {
    return `Docker: ${count} container${count === 1 ? "" : "s"} visible to ${Deno.env.get("USER") ?? `uid ${Deno.uid()}`}.`;
  }
  const hint = coverage.reason === "denied"
    ? " This user cannot read the Docker socket. On restricted installs the host administrator can run: servomon-agent logs scan --protected docker."
    : "";
  return `Docker inventory unavailable: ${coverage.detail}.${hint}`;
}

function journalCoverageLine(coverage: KindCoverage, count: number): string {
  if (coverage.status === "ok") {
    return `Journal: ${count} source${count === 1 ? "" : "s"} visible to ${Deno.env.get("USER") ?? `uid ${Deno.uid()}`}.`;
  }
  return `Journal inventory unavailable: ${coverage.detail}.`;
}

type Context = {
  dir: string;
  socket: string;
  serverUrl: string | null;
  token: string | null;
  scope: ReviewScope | null;
  directScope: DirectGrantScope;
};

async function context(): Promise<Context> {
  const dir = agentDir();
  const env = await readAgentEnv(dir);
  // Use the engine and server the installed agent is configured for, unless overridden here.
  for (const key of ["DOCKER_SOCKET", "DOCKER_HOST", "SERVOMON_MACHINE_ID_FILE"]) {
    if (!Deno.env.get(key) && env[key]) Deno.env.set(key, env[key]);
  }
  const serverUrl = Deno.env.get("SERVER_URL") || env.SERVER_URL || null;
  const token = Deno.env.get("AGENT_TOKEN") || env.AGENT_TOKEN || null;
  const directScope = directGrantScope(serverUrl, token);
  const { destination, enrollment } = directScope;
  const scope = destination && enrollment ? { destination, enrollment } : null;
  return {
    dir,
    socket: restrictedProfile() ? "/run/servomon-logs-no-direct-docker.sock" : await resolveDockerSocket(),
    serverUrl,
    token,
    scope,
    directScope,
  };
}

async function scanForEdits(socket: string): Promise<Scan> {
  const found = await scanAll(socket);
  const live = new Set(found.sources.map((source) => source.id));
  for (const source of protectedSnapshots()) {
    if (!live.has(source.id)) found.sources.push(source);
  }
  return found;
}

async function scan(ctx: Context): Promise<number> {
  const [found, policy]: [Scan, Policy] = await Promise.all([scanAll(ctx.socket), readPolicy(ctx.dir)]);
  console.log(coverageLine(found.docker, found.sources.filter((s) => s.kind === "docker").length));
  console.log(journalCoverageLine(found.journal, found.sources.filter((s) => s.kind === "journal").length));
  const rows = found.sources.map((s) => [s.name, s.kind, s.state, EXPOSURE_LABEL[exposureOf(policy, s.id)], s.id]);
  // Listed sources the engine/host no longer reports stay visible, so they can be removed.
  const seen = new Set(found.sources.map((s) => s.id));
  for (const [id, entry] of Object.entries(policy.sources)) {
    if (entry.exposure === "hidden" || seen.has(id)) continue;
    const kindCov = entry.kind === "journal" ? found.journal : found.docker;
    if (kindCov.status === "ok") rows.push([entry.name, entry.kind, "missing", EXPOSURE_LABEL[entry.exposure], id]);
  }
  if (rows.length) console.log(`\n${table([["Name", "Kind", "State", "Exposure", "Source ID"], ...rows])}\n`);
  console.log("Local scan only: nothing was shared or uploaded.");
  if (found.sources.length) {
    console.log("Share one with: servomon-agent logs share <source-id> --list-only | --timed-only | --allow-capture");
  }
  return 0;
}

function destination(ctx: Context): string {
  if (!ctx.serverUrl) return "No Servomon server is configured yet; listed sources sync once the agent is set up.";
  return `Destination: ${ctx.serverUrl}${ctx.token ? "" : " (not enrolled yet)"}. Every operator of that server can see listed sources.`;
}

function printPreview(ctx: Context, policy: Policy, changes: ExposureChange[]): void {
  console.log(`Changes to local log policy (revision ${policy.revision} -> ${policy.revision + 1}):`);
  console.log(table(changes.map((c) => ["", EXPOSURE_LABEL[c.from], "->", EXPOSURE_LABEL[c.to], c.name, c.id])));
  if (changes.some((c) => c.to === "list")) {
    console.log("List only publishes each source's name, kind and state. Log contents are not read or uploaded.");
  }
  if (changes.some((c) => c.to === "timed")) {
    console.log("Timed only also lets operators capture the source's output in Debug sessions of at most 1 hour each.");
  }
  if (changes.some((c) => c.to === "capture")) {
    console.log("Allow capture also lets operators capture the source's output in Debug sessions of up to 4 hours or Always.");
  }
  if (changes.some((c) => c.to === "timed" || c.to === "capture")) {
    console.log(
      "Capture starts Off: nothing is read until an operator starts a session. Captured output is stored on the server " +
        "for up to 24 hours and every operator of that server can read it.",
    );
    if (!ctx.scope) console.log("Capture permission stays pending until the first enrollment at the approved destination.");
  }
  if (changes.some((c) => c.from === "timed" || c.from === "capture" || policy.sources[c.id]?.approval)) {
    console.log("Any running capture of a changed source stops; sharing again never resumes it.");
  }
  if (changes.some((c) => c.to === "hidden")) {
    console.log("Hidden sources leave the dashboard catalog at the next sync. Logs already stored by Servomon are kept.");
  }
  console.log(destination(ctx));
}

async function apply(ctx: Context, policy: Policy, changes: ExposureChange[]): Promise<number> {
  if (ctx.serverUrl && !ctx.directScope.destination && changes.some((c) => MAX_SESSION_MS[c.to])) {
    return reject("Configure a valid Servomon destination before granting capture.");
  }
  try {
    const applied = await applyChanges(ctx.dir, policy.revision, changes, () => scanForEdits(ctx.socket), ctx.directScope);
    console.log(`Applied locally (revision ${applied.revision}). The running agent syncs it to the dashboard.`);
    return 0;
  } catch (error) {
    if (!(error instanceof PolicyConflict)) throw error;
    console.error(`Conflict: ${error.message}. Nothing was changed; review and try again.`);
    return 1;
  }
}

function reject(message: string): number {
  console.error(`${message}\nNothing was changed.`);
  return 1;
}

/**
 * Policy changes run as the agent's service user (the install directory's
 * owner). Any other account, root included, would leave a policy the running
 * agent cannot read or that the host owner did not delegate.
 */
async function foreignUser(ctx: Context): Promise<string | null> {
  const owner = (await Deno.stat(ctx.dir)).uid;
  const uid = Deno.uid();
  if (owner === null || uid === null || owner === uid) return null;
  return `Run logs changes as the agent's service user (uid ${owner}, owner of ${ctx.dir}), not as uid ${uid}.`;
}

function exposureChanges(ctx: Context, entry: PolicyEntry | undefined, to: Exposure): boolean {
  if ((entry?.exposure ?? "hidden") !== to || entry?.approval) return true;
  if (!MAX_SESSION_MS[to]) return false;
  return !entry?.grant || entry.grantScope?.destination !== ctx.directScope.destination ||
    entry.grantScope?.enrollment !== ctx.directScope.enrollment;
}

async function share(ctx: Context, ids: string[], to: Exposure): Promise<number> {
  const denied = await foreignUser(ctx);
  if (denied) return reject(denied);
  const [found, policy] = await Promise.all([scanForEdits(ctx.socket), readPolicy(ctx.dir)]);
  const candidates = new Map(found.sources.map((source) => [source.id, source as Candidate | (PolicyEntry & { id: string })]));
  if (to === "list") {
    // Downgrades and clearing reviewed grants must also work offline.
    for (const id of ids) {
      const entry = policy.sources[id];
      if (!candidates.has(id) && entry && entry.exposure !== "hidden") candidates.set(id, { id, ...entry });
    }
  }
  const unknown = ids.filter((id) => !candidates.has(id));
  if (unknown.length) {
    if (unknown.some((id) => id.startsWith("docker:")) && found.docker.status !== "ok") return reject(coverageLine(found.docker, 0));
    if (unknown.some((id) => id.startsWith("journal:")) && found.journal.status !== "ok") return reject(journalCoverageLine(found.journal, 0));
    if (found.docker.status !== "ok" && found.journal.status !== "ok") return reject(coverageLine(found.docker, 0));
    return reject(`Not a source on this host: ${unknown.join(", ")}\nUse the exact Source ID from: servomon-agent logs scan`);
  }
  const changes = ids
    .filter((id) => exposureChanges(ctx, policy.sources[id], to))
    .map((id) => changeFor(candidates.get(id)!, exposureOf(policy, id), to));
  if (!changes.length) {
    console.log("Already shared at that level; nothing to change.");
    return 0;
  }
  printPreview(ctx, policy, changes);
  return await apply(ctx, policy, changes);
}

async function remove(ctx: Context, ids: string[]): Promise<number> {
  // Removal uses the stored identity: no scan, so it works while Docker is down.
  const denied = await foreignUser(ctx);
  if (denied) return reject(denied);
  const policy = await readPolicy(ctx.dir);
  const unknown = ids.filter((id) => !policy.sources[id]);
  if (unknown.length) return reject(`Never shared from this host: ${unknown.join(", ")}`);
  const changes = ids
    .filter((id) => policy.sources[id].exposure !== "hidden")
    .map((id) => changeFor({ id, ...policy.sources[id] }, policy.sources[id].exposure, "hidden"));
  if (!changes.length) {
    console.log("Already hidden; nothing to change.");
    return 0;
  }
  printPreview(ctx, policy, changes);
  return await apply(ctx, policy, changes);
}

/** Reads answers from the terminal one line at a time; null at end of input. */
function lineReader(): () => Promise<string | null> {
  const reader = Deno.stdin.readable.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  return async () => {
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline !== -1) {
        const line = buffered.slice(0, newline).replace(/\r$/, "");
        buffered = buffered.slice(newline + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buffered += value;
    }
  };
}

async function ask(read: () => Promise<string | null>, prompt: string): Promise<string | null> {
  await Deno.stdout.write(new TextEncoder().encode(prompt));
  return await read();
}

const PICKER_HELP = "Commands: list|timed|capture|hide <#...> | find <text> | find (clear) | refresh | apply | quit";
const PICKER_VERBS: Record<string, Exposure> = { list: "list", timed: "timed", capture: "capture", hide: "hidden" };

/**
 * Interactive picker. Only explicit edits count: an unchanged row keeps its
 * exposure, and nothing is written until the reviewed preview is confirmed.
 */
async function manage(ctx: Context): Promise<number> {
  if (!Deno.stdin.isTerminal()) {
    return reject("logs manage needs an interactive terminal. In scripts use: servomon-agent logs share|remove <source-id>");
  }
  const denied = await foreignUser(ctx);
  if (denied) return reject(denied);
  const [found, policy] = await Promise.all([scanForEdits(ctx.socket), readPolicy(ctx.dir)]);
  console.log(coverageLine(found.docker, found.sources.filter((s) => s.kind === "docker").length));
  console.log(journalCoverageLine(found.journal, found.sources.filter((s) => s.kind === "journal").length));
  // Sources this host already exposes stay manageable when the engine no longer reports them.
  const rows: Candidate[] = [...found.sources];
  for (const [id, entry] of Object.entries(policy.sources)) {
    if (entry.exposure !== "hidden" && !rows.some((r) => r.id === id)) {
      const kindCov = entry.kind === "journal" ? found.journal : found.docker;
      rows.push({ id, ...entry, state: kindCov.status === "ok" ? "missing" : "unknown" });
    }
  }
  if (restrictedProfile()) {
    console.log("For protected metadata, run servomon-agent logs scan --protected docker|journal as host administrator in another terminal, then refresh here. Protected output requires review.");
  }
  if (!rows.length) {
    console.log("No log sources to manage.");
    if (!restrictedProfile()) return 0;
  }
  const edits = new Map<string, Exposure>();
  const read = lineReader();
  let filter = "";
  const render = () => {
    const shown = rows
      .map((source, index) => ({ source, number: index + 1 }))
      .filter(({ source }) => source.name.toLowerCase().includes(filter) || source.id.includes(filter));
    console.log(filter ? `\nSources matching "${filter}":` : "\nSources:");
    if (!shown.length) console.log("  (none)");
    else {
      console.log(table([
        ["#", "Exposure", "Name", "Kind", "State", "Source ID"],
        ...shown.map(({ source, number }) => [
          String(number),
          (edits.has(source.id) ? EXPOSURE_LABEL[edits.get(source.id)!] + " *" : exposureLabel(ctx, source.id, policy.sources[source.id])),
          source.name,
          source.kind,
          source.state,
          source.id,
        ]),
      ]));
    }
    console.log(PICKER_HELP);
  };
  render();
  for (;;) {
    const input = await ask(read, "logs> ");
    if (input === null) {
      console.log("\nCancelled. Nothing was changed.");
      return 0;
    }
    const [verb, ...args] = input.trim().split(/[\s,]+/).filter(Boolean);
    if (!verb) continue;
    if (verb === "quit" || verb === "q") {
      console.log("Cancelled. Nothing was changed.");
      return 0;
    }
    if (verb === "find") {
      filter = args.join(" ").toLowerCase();
      render();
      continue;
    }
    if (verb === "refresh") {
      const known = new Set(rows.map((source) => source.id));
      for (const source of (await scanForEdits(ctx.socket)).sources) {
        if (!known.has(source.id)) rows.push(source);
      }
      render();
      continue;
    }
    if (Object.hasOwn(PICKER_VERBS, verb)) {
      const numbers = args.map(Number);
      if (!numbers.length || numbers.some((n) => !Number.isInteger(n) || n < 1 || n > rows.length)) {
        console.log(`Pick row numbers between 1 and ${rows.length}.`);
        continue;
      }
      for (const n of numbers) {
        const source = rows[n - 1];
        const to = PICKER_VERBS[verb];
        if (!exposureChanges(ctx, policy.sources[source.id], to)) edits.delete(source.id);
        else edits.set(source.id, to);
      }
      render();
      continue;
    }
    if (verb === "apply") {
      const changes = rows
        .filter((source) => edits.has(source.id))
        .map((source) => changeFor(source, exposureOf(policy, source.id), edits.get(source.id)!));
      if (!changes.length) {
        console.log("No changes to apply.");
        return 0;
      }
      printPreview(ctx, policy, changes);
      const answer = await ask(read, "Apply these changes? [y/N] ");
      if (!/^(y|yes)$/i.test(answer?.trim() ?? "")) {
        console.log("Cancelled. Nothing was changed.");
        return 0;
      }
      return await apply(ctx, policy, changes);
    }
    console.log(PICKER_HELP);
  }
}

function exposureLabel(ctx: Context, id: string, entry?: PolicyEntry): string {
  const approval = entry?.protected && !activeProtectedGrant(id, entry) ? undefined : approvalInScope(entry?.approval, ctx.scope);
  if (approval?.decision === "reusable") return "Approved: future captures";
  if (approval?.decision === "session") {
    return approval.deadline > Date.now() ? `Approved: single session until ${new Date(approval.deadline).toISOString()}` : "List only (approval expired)";
  }
  if (entry && MAX_SESSION_MS[entry.exposure] && !directGrantInScope(entry, ctx.scope)) {
    if (pendingGrantMatches(entry.grantScope, ctx.directScope)) {
      return `${EXPOSURE_LABEL[entry.exposure]} (pending enrollment)`;
    }
    return "List only (capture needs reapproval)";
  }
  return EXPOSURE_LABEL[entry?.exposure ?? "hidden"];
}

async function status(ctx: Context): Promise<number> {
  const [policy, synced] = await Promise.all([readPolicy(ctx.dir), readSyncState(ctx.dir)]);
  console.log(ctx.serverUrl ? `Server: ${ctx.serverUrl} (${ctx.token ? "enrolled" : "not enrolled"})` : "Server: not configured");
  const entries = Object.entries(policy.sources);
  if (entries.length) {
    console.log(`\n${table([["Name", "Kind", "Exposure", "Source ID"], ...entries.map(([id, e]) => [e.name, e.kind, exposureLabel(ctx, id, e), id])])}\n`);
  } else {
    console.log("No log sources are shared from this host. Find them with: servomon-agent logs scan");
  }
  const last = synced ? `last synced revision ${synced.revision} at ${new Date(synced.syncedAt).toISOString()}` : "never synced";
  if (synced && synced.revision >= policy.revision) {
    console.log(`Dashboard: up to date (${last}).`);
  } else {
    console.log(`Local policy revision ${policy.revision} applied locally; dashboard sync pending (${last}).`);
  }
  return 0;
}

/** Runs a logs command; returns the process exit code. */
export async function runLogsCommand(command: LogsCommand): Promise<number> {
  const ctx = await context();
  switch (command.action) {
    case "scan":
      return await scan(ctx);
    case "status":
      return await status(ctx);
    case "share":
      return await share(ctx, command.ids, command.exposure);
    case "manage":
      return await manage(ctx);
    case "review": {
      if (!Deno.stdin.isTerminal()) return reject("logs review needs an interactive terminal");
      const denied = await foreignUser(ctx);
      if (denied) return reject(denied);
      if (!ctx.serverUrl || !ctx.token) return reject("Enroll this host before reviewing log access requests");
      const read = lineReader();
      return await reviewLogAccess({
        dir: ctx.dir, socket: ctx.socket, serverUrl: ctx.serverUrl, token: ctx.token,
        code: command.code, prompt: (message) => ask(read, message),
      });
    }
    case "remove":
      return await remove(ctx, command.ids);
  }
}
