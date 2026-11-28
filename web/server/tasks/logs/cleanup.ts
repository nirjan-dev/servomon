import { expireLogs } from "../../utils/logStore";

export default defineTask({
  meta: {
    name: "logs:cleanup",
    description: "Delete captured log entries older than the 24 h age cap",
  },
  async run() {
    return { result: { expired: await expireLogs() } };
  },
});
