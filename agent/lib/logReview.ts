import { copiedLogOutput, LOG_AUDIENCE, LOG_RETENTION, SESSION_APPROVAL_MS } from "../../shared/lib/logAccess.ts";
import { reviewScope } from "./logReviewScope.ts";
import { type Candidate, installLogApproval, type PolicyEntry, readPolicy, scanDocker, scanJournal } from "./logSources.ts";

type Decision = "session" | "reusable" | "deny";
type Review = { request: string; source: string; destination: string; expiresAt: number };
type DecisionResult = { now: number; until: number | null };

// Direct-read resolver. Protected sharing can substitute a scoped local exporter
// here without trusting a display name or widening the installed agent's permissions.
async function resolveReviewSource(socket: string, id: string, entry: PolicyEntry): Promise<Candidate | undefined> {
  if (entry.kind === "docker") {
    const { docker, sources } = await scanDocker(socket);
    return docker.status === "ok" ? sources.find((source) => source.id === id) : undefined;
  }
  const { journal, sources } = await scanJournal();
  return journal.status === "ok" ? sources.find((source) => source.id === id) : undefined;
}

export async function reviewLogAccess(options: {
  dir: string;
  socket: string;
  serverUrl: string;
  token: string;
  code: string;
  prompt(message: string): Promise<string | null>;
}): Promise<number> {
  const scope = reviewScope(options.serverUrl, options.token);
  if (!scope) throw new Error("Configure a valid Servomon destination and enrollment before reviewing requests");
  const { destination } = scope;
  const endpoint = `${destination}/api/logs/access-review`;
  async function post<T>(decision?: { request: string; decision: Decision }): Promise<T> {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
      body: JSON.stringify({ code: options.code, ...decision }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 410) throw new Error("This log access request expired");
      if (response.status === 404) throw new Error("No pending log access request for this enrollment");
      if (response.status === 409) throw new Error("Source or request changed; ask the operator to refresh the catalog");
      throw new Error(`Server refused log access review (${response.status})`);
    }
    return await response.json() as T;
  }

  const request = await post<Review>();
  if (request.destination !== destination || !Number.isFinite(request.expiresAt) ||
    typeof request.source !== "string" || !/^[0-9a-f-]{36}$/.test(request.request)) {
    throw new Error("Review does not match the configured destination or has an invalid scope");
  }
  const policy = await readPolicy(options.dir);
  const entry = Object.hasOwn(policy.sources, request.source) ? policy.sources[request.source] : undefined;
  if (entry?.exposure !== "list") throw new Error("Requested source is not list-only on this host");
  const local = await resolveReviewSource(options.socket, request.source, entry);
  console.log(`Local source: ${local?.name ?? entry.name} (${request.source})`);
  console.log(`Request expires: ${new Date(request.expiresAt).toISOString()}`);
  console.log(`Output: ${copiedLogOutput(entry.kind, request.source)}`);
  console.log(`Destination: ${destination}\nAudience: ${LOG_AUDIENCE}\nRetention: ${LOG_RETENTION}.`);
  if (local) {
    console.log("1. Allow this session: start one Debug capture on next sync, up to 15 minutes from approval.");
    console.log("2. Allow future captures: leave capture Off until an operator starts Debug (up to 4 hours) or Always.");
  } else {
    console.log("Source unavailable for direct capture by this user. No permissions will be changed; only denial is available.");
  }
  console.log("3. Deny");
  const input = (await options.prompt(local ? "Decision [1/2/3, Enter cancels]: " : "Decision [3, Enter cancels]: "))?.trim();
  if (input === "3") {
    await post<DecisionResult>({ request: request.request, decision: "deny" });
    console.log("Request denied. Local policy unchanged.");
    return 0;
  }
  if (!local || (input !== "1" && input !== "2")) {
    console.log("Cancelled. Local policy unchanged.");
    return 0;
  }
  const decision = input === "1" ? "session" : "reusable";
  const applied = await installLogApproval(options.dir, policy.revision, local.id, async () => {
    if (!await resolveReviewSource(options.socket, local.id, entry)) throw new Error("The exact local source is no longer available");
    const sentAt = Date.now();
    const result = await post<DecisionResult>({ request: request.request, decision });
    const approval = { ...scope, request: request.request };
    if (decision === "reusable") return { ...approval, decision };
    const remaining = result.until === null ? 0 : Math.min(SESSION_APPROVAL_MS, result.until - result.now);
    const deadline = sentAt + remaining;
    if (!Number.isFinite(deadline) || deadline <= Date.now()) throw new Error("The approved session deadline has passed");
    return { ...approval, decision, deadline };
  });
  console.log(`Approved locally (revision ${applied.revision}). Waiting for agent sync.`);
  return 0;
}
