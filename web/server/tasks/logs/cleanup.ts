import { expireLogs } from "../../utils/logStore";

export default defineTask({
  meta: {
    name: "logs:cleanup",
    description: "Trim expired logs and enforce log storage limits",
  },
  async run() {
    return { result: { expired: await expireLogs() } };
  },
});
