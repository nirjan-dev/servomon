import { z } from "zod";
import { findAgentBySystem, logEnrollmentOf } from "../../../utils/agentStore";
import { authenticate } from "../../../utils/auth";
import { currentSource, DOCKER_SOURCE_ID, reviewedCaptureGrant } from "../../../utils/logSources";
import { logStore } from "../../../utils/logStore";

const system = z.string().max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const schema = z.union([
  z.object({ system, notifications: z.boolean() }).strict(),
  z.object({ system, source: z.string().regex(DOCKER_SOURCE_ID), format: z.enum(["off", "json", "logfmt"]) }).strict(),
]);

export default defineEventHandler(async (event) => {
  const parsed = schema.safeParse(await readBody(event).catch(() => null));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid attention settings" });
  const settings = parsed.data;
  let saved: boolean;
  if ("source" in settings) {
    const source = await currentSource(settings.system, settings.source);
    if (!source) throw createError({ statusCode: 404, statusMessage: "Source not listed by this system" });
    const grant = source.grant ?? await reviewedCaptureGrant(source);
    if (!grant) throw createError({ statusCode: 403, statusMessage: "Host does not allow capture for this source" });
    saved = await logStore.setAttentionFormat({ ...settings, enrollment: source.enrollment, grant });
  } else {
    const agent = await findAgentBySystem(settings.system);
    if (!agent) throw createError({ statusCode: 404, statusMessage: "System not enrolled" });
    saved = await logStore.setAttentionNotifications(settings.system, logEnrollmentOf(agent), settings.notifications);
  }
  if (!saved) throw createError({ statusCode: 404, statusMessage: "System not enrolled" });
  const timestamp = Date.now();
  await useStorage("audit").setItem(`${timestamp}-${Math.random().toString(36).slice(2, 10)}`, {
    event: "log-attention-settings", actor: authenticate(event)?.username, timestamp, ...settings,
  }).catch(() => console.error("failed to append attention settings audit"));
  setHeader(event, "Cache-Control", "no-store");
  return { saved: true };
});
