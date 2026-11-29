import { copiedLogOutput, LOG_AUDIENCE, LOG_RETENTION, SESSION_APPROVAL_MS } from "../../web/shared/logAccess.ts";
import { reviewScope } from "./logReviewScope.ts";
import {
  type Candidate, discardUnusedLogGrant, installLogApproval, type PolicyEntry, readPolicy, scanDocker, scanJournal,
} from "./logSources.ts";
import { findProtectedGrant, LOG_HOST, protectedGrantPresent, protectedSourceId, restrictedProfile, surrenderGrant } from "./protectedLogs.ts";

type Decision = "session" | "reusable" | "deny";
type Review = { request: string; source: string; destination: string; expiresAt: number };
type DecisionResult = { now: number; until: number | null };

// Direct grants still re-resolve the native source; protected grants are
// separately resolved and approved by the host administrator.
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
  const profile = restrictedProfile();
  const protectedReview = entry.protected && protectedSourceId(entry.kind, request.source) &&
    profile?.uid === Deno.uid() && profile?.destination === destination;
  const local = entry.protected ? undefined : await resolveReviewSource(options.socket, request.source, entry);
  console.log(`Local source: ${local?.name ?? entry.name} (${request.source})`);
  console.log(`Request expires: ${new Date(request.expiresAt).toISOString()}`);
  console.log(`Output: ${copiedLogOutput(entry.kind, request.source)}`);
  console.log(`Destination: ${destination}\nAudience: ${LOG_AUDIENCE}\nRetention: ${LOG_RETENTION}.`);
  if (local || protectedReview) {
    console.log("1. Allow this session: start one Debug capture on next sync, up to 15 minutes from approval.");
    console.log("2. Allow future captures: leave capture Off until an operator starts Debug (up to 4 hours) or Always.");
    if (protectedReview) console.log("Protected output requires a separate local host-admin approval before any content can be read.");
  } else {
    console.log("Source unavailable for direct capture by this user. No permissions will be changed; only denial is available.");
  }
  console.log("3. Deny");
  const input = (await options.prompt(local || protectedReview ? "Decision [1/2/3, Enter cancels]: " : "Decision [3, Enter cancels]: "))?.trim();
  if (input === "3") {
    await post<DecisionResult>({ request: request.request, decision: "deny" });
    console.log("Request denied. Local policy unchanged.");
    return 0;
  }
  if ((!local && !protectedReview) || (input !== "1" && input !== "2")) {
    console.log("Cancelled. Local policy unchanged.");
    return 0;
  }
  const decision = input === "1" ? "session" : "reusable";
  const { source, request: requestId } = request;
  try {
    if (protectedReview) {
      console.log(`In a separate terminal, as host administrator, run:\n  sudo ${LOG_HOST} grant '${source}' '${requestId}' '${scope.enrollment}' ${decision}`);
      const answer = await options.prompt("After host approval, type yes to finish this review; Enter cancels: ");
      if (answer?.trim() !== "yes") throw new Error("Review cancelled. Local policy unchanged.");
    }
    const applied = await installLogApproval(options.dir, policy.revision, source, async () => {
      if (local && !await resolveReviewSource(options.socket, local.id, entry)) throw new Error("The exact local source is no longer available");
      if (protectedReview) {
        const current = restrictedProfile();
        if (!current || current.uid !== Deno.uid() || current.destination !== destination) {
          throw new Error("Protected profile changed during review. Local policy unchanged.");
        }
      }
      const grant = protectedReview ? findProtectedGrant(entry.kind, source, requestId, scope.enrollment, decision) : undefined;
      if (protectedReview && !grant) throw new Error("No matching host-admin grant. Local policy unchanged.");
      const sentAt = Date.now();
      const result = await post<DecisionResult>({ request: requestId, decision });
      if (grant && !protectedGrantPresent(grant)) throw new Error("Host-admin grant withdrawn. Local policy unchanged.");
      const approval = { ...scope, request: requestId, ...(grant ? { handle: grant.handle } : {}) };
      if (decision === "reusable") return { ...approval, decision };
      const remaining = result.until === null ? 0 : Math.min(SESSION_APPROVAL_MS, result.until - result.now);
      const deadline = Math.min(sentAt + remaining, grant?.deadline ?? Infinity);
      if (!Number.isFinite(deadline) || deadline <= Date.now()) throw new Error("The approved session deadline has passed");
      return { ...approval, decision, deadline };
    });
    console.log(`Approved locally (revision ${applied.revision}). Waiting for agent sync.`);
  } catch (error) {
    if (protectedReview) {
      const grant = findProtectedGrant(entry.kind, source, requestId, scope.enrollment, decision, { includeExpired: true });
      if (grant) await discardUnusedLogGrant(options.dir, source, grant.handle, () => surrenderGrant(grant));
    }
    throw error;
  }
  return 0;
}
