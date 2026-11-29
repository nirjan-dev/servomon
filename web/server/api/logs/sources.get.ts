import { listCatalog } from "../../utils/logSources";

// Operator-only (middleware): every enrolled system's listed log sources.
export default defineEventHandler(async (event) => {
  setHeader(event, "Cache-Control", "no-store");
  return { systems: await listCatalog() };
});
