import { z } from "zod";
import { boundedString } from "../../utils/apiBody";
import { SOURCE_ID } from "../../utils/logSources";
import { LogStoreBusy, logStore } from "../../utils/logStore";

// Operator-only (middleware): reads captured entries. A POST so literal
// search text stays out of URLs and proxy logs. Pages are newest first and
// keyset-paged by server sequence (`before` = the previous page's `older`);
// `after` returns only newer entries (Follow); `around` returns an entry with
// its neighbours from the same source, ignoring every other filter.
const PAGE_LIMIT = 100;
const PAGE_BYTES = 256 * 1024;
const SCAN_LIMIT = 20_000;
const CONTEXT_COUNT = 10;
const SYSTEM = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const bodySchema = z
  .object({
    system: z.string().max(128).regex(SYSTEM),
    source: z.string().regex(SOURCE_ID).optional(),
    from: z.number().int().nonnegative().optional(),
    to: z.number().int().nonnegative().optional(),
    severities: z.array(z.enum(["emergency", "alert", "critical", "error", "warning", "notice", "info", "debug", "unknown"])).max(9).optional(),
    streams: z.array(z.enum(["stdout", "stderr", "tty", "journal", "kernel"])).max(5).optional(),
    text: boundedString(0, 256).optional(),
    before: z.number().int().positive().optional(),
    after: z.number().int().nonnegative().optional(),
    cursorGeneration: z.number().int().nonnegative().optional(),
    around: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
  })
  .strict();

export default defineEventHandler(async (event) => {
  const parsed = bodySchema.safeParse(await readBody(event).catch(() => null));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid log query" });
  const { around, limit, ...filters } = parsed.data;
  setHeader(event, "Cache-Control", "no-store");
  try {
    if (around !== undefined) return await logStore.context({ system: filters.system, around, count: CONTEXT_COUNT });
    const page = await logStore.query({
      ...filters,
      text: filters.text?.trim() || undefined,
      limit: Math.min(limit ?? PAGE_LIMIT, PAGE_LIMIT),
      scanLimit: SCAN_LIMIT,
      maxBytes: PAGE_BYTES,
    });
    if (!page) throw createError({ statusCode: 409, statusMessage: "Log history was purged; reload this view" });
    return page;
  } catch (error) {
    if (error instanceof LogStoreBusy) throw createError({ statusCode: 503, statusMessage: "Log store busy" });
    throw error;
  }
});
