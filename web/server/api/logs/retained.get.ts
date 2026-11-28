import { logStore } from "../../utils/logStore";

// Operator-only: retained range, drops and diagnostics for one system,
// including sources no longer listed by a host.
const SYSTEM = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export default defineEventHandler(async (event) => {
  const system = getQuery(event).system;
  if (typeof system !== "string" || system.length > 128 || !SYSTEM.test(system)) {
    throw createError({ statusCode: 400, statusMessage: "Invalid system" });
  }
  setHeader(event, "Cache-Control", "no-store");
  return await logStore.retained(system);
});
