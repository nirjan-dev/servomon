import { z } from "zod";
import { apiBodyValidator, boundedString } from "../../utils/apiBody";
import { deleteEnrollRequest, getEnrollRequest, setEnrollRequest } from "../../utils/ticketStore";
import { createAgentRecord, getAgent, isSystemTaken, saveAgent, withAgentRegistryLock } from "../../utils/agentStore";

// S1: operator-only. Approves a pending request: issues the agent token and
// persists the enrolled agent. Denial is a separate route.
//
// Serialize the name/id check and registry write with other approvals and revocations.
const validateApproval = apiBodyValidator(z.object({ code: boundedString(1, 32) }));

export default defineEventHandler(async (event) => {
  const body = await readValidatedBody(event, validateApproval);
  if (!body.success) {
    throw createError({ statusCode: 400, message: "Invalid approval request", data: body.error.issues });
  }
  return withAgentRegistryLock(async () => {
    const record = getEnrollRequest(body.data.code);
    if (!record || record.status !== "pending" || record.expiresAt < Date.now()) {
      deleteEnrollRequest(body.data.code);
      throw createError({ statusCode: 410, statusMessage: "Enrollment request not available" });
    }
    if ((await isSystemTaken(record.system)) || (await getAgent(record.agentId))) {
      deleteEnrollRequest(body.data.code);
      throw createError({ statusCode: 409, statusMessage: "System name or agent id already enrolled" });
    }
    const { record: agent, token } = createAgentRecord(record.system, record.fingerprint);
    await saveAgent({ ...agent, agentId: record.agentId });
    record.status = "approved";
    record.token = token;
    setEnrollRequest(record);
    return { agentId: record.agentId, system: record.system };
  });
});
