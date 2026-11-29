import { z } from "zod";
import { REVIEW_CODE, SESSION_APPROVAL_MS } from "../../../shared/logAccess";
import type { AgentPrincipal } from "../../utils/auth";
import { auditLogAccess, hashReviewCode, readAccessBody } from "../../utils/logAccess";
import { currentSource } from "../../utils/logSources";
import { logStore } from "../../utils/logStore";

const code = z.string().regex(REVIEW_CODE);
const schema = z.union([
  z.object({ code }).strict(),
  z.object({ code, request: z.string().uuid(), decision: z.enum(["session", "reusable", "deny"]) }).strict(),
]);

export default defineEventHandler(async (event) => {
  const agent = event.context.agent as AgentPrincipal | undefined;
  if (!agent) throw createError({ statusCode: 401, statusMessage: "Authentication required" });
  const parsed = schema.safeParse(await readAccessBody(event));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid access review" });
  const codeHash = hashReviewCode(parsed.data.code);
  const row = await logStore.readAccess({ enrollment: agent.enrollment, codeHash });
  if (!row) throw createError({ statusCode: 404, statusMessage: "No pending request for this enrollment" });
  if (row.status === "expired") throw createError({ statusCode: 410, statusMessage: "The access request expired" });
  const target = await currentSource(agent.system, row.source);
  if (target?.enrollment !== agent.enrollment || target.access !== "list" || target.reviewDestination !== row.destination) {
    throw createError({ statusCode: 409, statusMessage: "Source or destination changed since this request" });
  }
  const { system, source, destination, request, expiresAt } = row;
  if (!("decision" in parsed.data)) return { system, source, destination, request, expiresAt };
  const { decision } = parsed.data;
  const result = await logStore.decideAccess({
    enrollment: agent.enrollment, codeHash, request: parsed.data.request, decision, durationMs: SESSION_APPROVAL_MS,
  });
  if (!result) throw createError({ statusCode: 409, statusMessage: "The request changed, expired, or was already decided" });
  await auditLogAccess(decision === "deny" ? "log-access-denied" : "log-access-approved", {
    system, source, destination, request, agentId: agent.agentId, decision,
  });
  return result;
});
