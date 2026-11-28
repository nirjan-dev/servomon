import { z } from "zod";
import { logStore } from "../../../utils/logStore";

const schema = z.object({ id: z.number().int().positive().safe() }).strict();

export default defineEventHandler(async (event) => {
  const parsed = schema.safeParse(await readBody(event).catch(() => null));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid acknowledgement" });
  if (!(await logStore.acknowledgeAttention(parsed.data.id))) {
    throw createError({ statusCode: 404, statusMessage: "Attention group no longer retained" });
  }
  setHeader(event, "Cache-Control", "no-store");
  return { acknowledged: true };
});
