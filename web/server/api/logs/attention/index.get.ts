import { z } from "zod";
import { logStore } from "../../../utils/logStore";

const schema = z.object({
  acknowledged: z.enum(["true", "false"]).optional(),
  before: z.coerce.number().int().positive().safe().optional(),
}).strict();

export default defineEventHandler((event) => {
  const parsed = schema.safeParse(getQuery(event));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid attention query" });
  setHeader(event, "Cache-Control", "no-store");
  return logStore.attentionList({ acknowledged: parsed.data.acknowledged === "true", before: parsed.data.before, limit: 50 });
});
