import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { boundedString } from "../../utils/apiBody";
import { verifyOperator } from "../../utils/auth";
import { auditLogAccess, hashReviewCode, readAccessBody } from "../../utils/logAccess";
import { currentSource, logDestinationSchema, SOURCE_ID } from "../../utils/logSources";
import { logStore } from "../../utils/logStore";

const schema = z.object({
  system: z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  enrollment: boundedString(1, 128),
  source: z.string().regex(SOURCE_ID),
  destination: logDestinationSchema,
}).strict();

export default defineEventHandler(async (event) => {
  const parsed = schema.safeParse(await readAccessBody(event));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid access request" });
  const operator = verifyOperator(getHeader(event, "authorization"));
  if (!operator) throw createError({ statusCode: 403, statusMessage: "Operator access required" });
  const { system, source, destination } = parsed.data;
  const target = await currentSource(system, source);
  if (!target) throw createError({ statusCode: 404, statusMessage: "Source not listed by this system" });
  if (target.enrollment !== parsed.data.enrollment || target.access !== "list" || target.state === "missing" || target.reviewDestination !== destination) {
    throw createError({ statusCode: 409, statusMessage: "Source or destination changed; refresh the catalog before requesting access" });
  }
  const code = randomBytes(16).toString("hex");
  const scope = { system, source, destination, request: randomUUID() };
  const result = await logStore.createAccess({ ...scope, enrollment: target.enrollment, codeHash: hashReviewCode(code) });
  if (result.status === "retired") throw createError({ statusCode: 404, statusMessage: "Agent not found" });
  if (result.status === "conflict") throw createError({ statusCode: 409, statusMessage: "An access request or grant already exists for this source" });
  if (result.status !== "created") throw createError({ statusCode: 429, statusMessage: "Too many log access requests; try again after a request expires" });
  await auditLogAccess("log-access-requested", { ...scope, agentId: target.agentId, operator: operator.username });
  setResponseStatus(event, 201);
  return { code, expiresAt: result.expiresAt };
});
