import { getAgent, logEnrollmentOf, removeAgent, withAgentRegistryLock } from "../../utils/agentStore";
import { logStore } from "../../utils/logStore";
import { closeAgentSockets } from "../ws";

// S1: operator-only. Removes an enrolled agent: deletes its token and closes
// its live sockets immediately so revocation takes effect at once.
export default defineEventHandler(async (event) => {
  const agentId = getRouterParam(event, "id") ?? "";
  if (!agentId) {
    throw createError({ statusCode: 400, message: "Missing agent id" });
  }
  return withAgentRegistryLock(async () => {
    const agent = await getAgent(agentId);
    if (!agent) throw createError({ statusCode: 404, statusMessage: "Agent not found" });
    await logStore.retireEnrollment(logEnrollmentOf(agent));
    await removeAgent(agentId);
    closeAgentSockets(agentId);
    return { status: "removed" as const };
  });
});
