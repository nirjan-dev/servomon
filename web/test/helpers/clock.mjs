// Test clock for the spawned production server (preloaded with --import; not
// part of the app). When SERVOMON_TEST_CLOCK_FILE is set, Date.now() runs
// ahead of real time by the number of milliseconds in that file, so suites
// can cross deadlines and retention ages without waiting.
import { readFileSync } from "node:fs";

const file = process.env.SERVOMON_TEST_CLOCK_FILE;
if (file) {
  const realNow = Date.now.bind(Date);
  let offset = 0;
  let readAt = -Infinity;
  Date.now = () => {
    const now = realNow();
    if (now - readAt > 50) {
      readAt = now;
      try {
        offset = Number(readFileSync(file, "utf8")) || 0;
      } catch {
        offset = 0;
      }
    }
    return now + offset;
  };
}
