import { logStore } from "../../../utils/logStore";

// Overview only needs counts. This call never walks or returns log records.
export default defineEventHandler((event) => {
  setHeader(event, "Cache-Control", "no-store");
  return logStore.attentionSummary();
});
