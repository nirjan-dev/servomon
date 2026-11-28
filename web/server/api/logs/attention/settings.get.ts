import { z } from "zod";
import type { AttentionSettings } from "../../../../shared/logAttention";
import { findAgentBySystem, logEnrollmentOf } from "../../../utils/agentStore";
import { logStore } from "../../../utils/logStore";

const schema = z.object({ system: z.string().max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/) }).strict();

export default defineEventHandler(async (event): Promise<AttentionSettings> => {
  const parsed = schema.safeParse(getQuery(event));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid system" });
  const agent = await findAgentBySystem(parsed.data.system);
  if (!agent) throw createError({ statusCode: 404, statusMessage: "System not enrolled" });
  const { notifications, formats } = await logStore.attentionSettings(agent.system, logEnrollmentOf(agent));
  setHeader(event, "Cache-Control", "no-store");
  return { notifications, formats: Object.fromEntries(formats.map((setting) => [setting.source, setting.format])) };
});
