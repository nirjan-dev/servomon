import { expireLogs, logStore } from "../utils/logStore";

// Log store lifecycle: expire old entries at startup (the two-minute
// `logs:cleanup` task keeps it bounded afterwards) and close the database
// worker on shutdown.
export default defineNitroPlugin((nitro) => {
  expireLogs().catch((error) => console.error("[logs] startup cleanup failed", error.message));
  nitro.hooks.hook("close", () => logStore.close());
});
