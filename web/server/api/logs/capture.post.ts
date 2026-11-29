import { randomUUID } from "node:crypto";
import { z } from "zod";
import { authenticate } from "../../utils/auth";
import { ALLOW_ALWAYS, currentSource, DEBUG_MINUTES, reviewedCaptureGrant, SOURCE_ID } from "../../utils/logSources";
import { logStore } from "../../utils/logStore";

// Operator-only (middleware, CSRF-checked): sets a source's capture mode.
// `debug` starts a timed session within the host grant; `off` stops it at
// once (the server rejects the session's later uploads). The deadline is
// enforced by the server and the agent, so no browser needs to stay open.
const SYSTEM = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const target = { system: z.string().max(128).regex(SYSTEM), source: z.string().regex(SOURCE_ID) };
const bodySchema = z.discriminatedUnion("mode", [
  z.object({ ...target, mode: z.literal("debug"), minutes: z.union([z.literal(15), z.literal(60), z.literal(240)]) }).strict(),
  z.object({ ...target, mode: z.literal("always") }).strict(),
  z.object({ ...target, mode: z.literal("off") }).strict(),
]);

async function audit(entry: Record<string, unknown>): Promise<void> {
  try {
    await useStorage("audit").setItem(`${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, { timestamp: Date.now(), ...entry });
  } catch (error) {
    console.error("failed to append audit log", error);
  }
}

export default defineEventHandler(async (event) => {
  const parsed = bodySchema.safeParse(await readBody(event).catch(() => null));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid capture request" });
  const { system, source: id } = parsed.data;
  const source = await currentSource(system, id);
  if (!source) throw createError({ statusCode: 404, statusMessage: "Source not listed by this system" });
  const actor = authenticate(event)?.username;
  setHeader(event, "Cache-Control", "no-store");

  if (parsed.data.mode === "off") {
    const { ended } = await logStore.endSession({ enrollment: source.enrollment, source: id, reason: "stopped" });
    if (ended) await audit({ event: "log-capture-stopped", actor, system, source: id });
    return { capture: null };
  }
  const reviewedGrant = await reviewedCaptureGrant(source);
  const grant = source.grant ?? reviewedGrant;
  const access = reviewedGrant ? "capture" : source.access;
  const review = reviewedGrant ? { reviewed: true as const, destination: source.reviewDestination } : {};

  if (parsed.data.mode === "always") {
    if (!grant || !ALLOW_ALWAYS[access]) {
      await audit({ event: "log-capture-rejected", reason: "host-grant", actor, system, source: id, mode: "always" });
      throw createError({ statusCode: 403, statusMessage: "The host grant does not allow Always capture" });
    }
    const started = await logStore.startSession({
      id: randomUUID(),
      enrollment: source.enrollment,
      system,
      source: id,
      name: source.name,
      grant,
      ...review,
      mode: "always",
      durationMs: null,
    });
    if (started.retired) throw createError({ statusCode: 404, statusMessage: "Agent not found" });
    if (started.conflict) throw createError({ statusCode: 409, statusMessage: "This source is already being captured" });
    if (!started.session) throw createError({ statusCode: 403, statusMessage: "The host revoked this grant" });
    await audit({ event: "log-capture-started", actor, system, source: id, mode: "always" });
    const { session, mode, startedAt, until, applied, reason } = started.session;
    return { capture: { session, mode, startedAt, until, applied, reason } };
  }

  const { minutes } = parsed.data;
  if (!grant || !DEBUG_MINUTES[access].includes(minutes)) {
    await audit({ event: "log-capture-rejected", reason: "host-grant", actor, system, source: id, minutes });
    throw createError({ statusCode: 403, statusMessage: "The host grant does not allow this capture" });
  }
  const started = await logStore.startSession({
    id: randomUUID(),
    enrollment: source.enrollment,
    system,
    source: id,
    name: source.name,
    grant,
    ...review,
    mode: "debug",
    durationMs: minutes * 60_000,
  });
  if (started.retired) throw createError({ statusCode: 404, statusMessage: "Agent not found" });
  if (started.conflict) throw createError({ statusCode: 409, statusMessage: "This source is already being captured" });
  if (!started.session) throw createError({ statusCode: 403, statusMessage: "The host revoked this grant" });
  await audit({ event: "log-capture-started", actor, system, source: id, mode: "debug", minutes });
  const { session, mode, startedAt, until, applied, reason } = started.session;
  return { capture: { session, mode, startedAt, until, applied, reason } };
});
