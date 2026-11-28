import { z } from "zod";
import { authenticate } from "../../utils/auth";
import { SOURCE_ID } from "../../utils/logSources";
import { LogStoreBusy, logStore } from "../../utils/logStore";

const target = z.object({
  system: z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  source: z.string().regex(SOURCE_ID),
  confirmed: z.literal(true),
}).strict();

// Operator-only and CSRF-checked by API auth. The worker fences retries and
// erases the exact source in one transaction, across all its enrollments.
export default defineEventHandler(async (event) => {
  const parsed = target.safeParse(await readBody(event).catch(() => null));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid or unconfirmed log purge" });
  const { system, source } = parsed.data;
  let result;
  try {
    result = await logStore.purgeSource(system, source);
  } catch (error) {
    if (error instanceof LogStoreBusy) throw createError({ statusCode: 503, statusMessage: "Log store busy" });
    throw error;
  }
  const timestamp = Date.now();
  try {
    await useStorage("audit").setItem(`${timestamp}-${Math.random().toString(36).slice(2, 10)}`, {
      event: "log-history-purged", actor: authenticate(event)?.username, system, source, timestamp, ...result,
    });
  } catch (error) {
    console.error("failed to append audit log", error);
  }
  setHeader(event, "Cache-Control", "no-store");
  return result;
});
