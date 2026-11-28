import { logStore } from "../../utils/logStore";

// Operator-only (middleware): sources with retained entries for one system,
// including sources no longer listed or captured, with their retained range.
const SYSTEM = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export default defineEventHandler(async (event) => {
  const system = getQuery(event).system;
  if (typeof system !== "string" || system.length > 128 || !SYSTEM.test(system)) {
    throw createError({ statusCode: 400, statusMessage: "Invalid system" });
  }
  setHeader(event, "Cache-Control", "no-store");
  return { sources: await logStore.retained(system) };
});
