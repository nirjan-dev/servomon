import { onMounted, onUnmounted } from "vue";

// Log source catalog from GET /api/logs/sources: the sources each host's
// local policy lets Servomon list, per enrolled system, with the capture the
// dashboard requested for each. Hidden sources never reach the server, so
// they never appear here.

export type LogSourceKind = "docker" | "journal";
/** Host exposure granted by the host owner. */
export type LogSourceAccess = "list" | "timed" | "capture";
export type LogSourceState =
  | "created" | "running" | "paused" | "restarting" | "removing" | "exited" | "dead"
  | "active" | "inactive" | "failed" | "activating" | "deactivating" | "reloading"
  | "missing" | "unknown";

/** A requested capture; `applied` is what the host last reported doing about it. */
export type LogCapture = {
  session: string;
  mode: "debug";
  startedAt: number;
  until: number;
  applied: "pending" | "reading" | "waiting" | "failed";
  reason: "unsupported" | "missing" | "denied" | "error" | null;
};

export type LogSource = {
  /** `docker:<engineId>/<fullContainerId>`; names are display-only. */
  id: string;
  kind: LogSourceKind;
  name: string;
  state: LogSourceState;
  access: LogSourceAccess;
  /** Debug durations (minutes) the host grant allows; empty when capture is not permitted. */
  debugMinutes: number[];
  capture: LogCapture | null;
};

export type SourceCoverage = {
  docker: { status: "ok" } | { status: "unavailable"; reason: "denied" | "missing" | "error" };
  journal?: { status: "ok" } | { status: "unavailable"; reason: "denied" | "missing" | "error" };
};

export type LogCatalogSystem = {
  system: string;
  /** null until the system's current agent first syncs (older agents never do). */
  syncedAt: number | null;
  coverage: SourceCoverage | null;
  sources: LogSource[];
};

export const ACCESS_LABEL: Record<LogSourceAccess, string> = {
  list: "List only",
  timed: "Timed only",
  capture: "Allow capture",
};
export const KIND_LABEL: Record<LogSourceKind, string> = { docker: "Docker", journal: "Journal" };

/** The full container ID inside a Docker source ID. */
export function containerIdOf(sourceId: string): string {
  return sourceId.slice(sourceId.lastIndexOf("/") + 1);
}

const POLL_MS = 15_000;

/** Fetches the catalog on mount and every 15 s while the page is open. */
export function useLogSources() {
  const systems = useState<LogCatalogSystem[]>("logs:sources", () => []);
  const loaded = useState<boolean>("logs:sources-loaded", () => false);
  const failed = ref(false);
  const toast = useToast();
  let timer: ReturnType<typeof setInterval> | undefined;

  async function refresh() {
    try {
      systems.value = (await $fetch<{ systems: LogCatalogSystem[] }>("/api/logs/sources")).systems;
      failed.value = false;
    } catch (error) {
      console.log({ error });
      failed.value = true;
    } finally {
      loaded.value = true;
    }
  }

  /** Starts a Debug session for `minutes`, or stops capture with `null`. */
  async function setCapture(system: string, source: LogSource, minutes: number | null) {
    try {
      await $fetch("/api/logs/capture", {
        method: "POST",
        body: minutes === null ? { system, source: source.id, mode: "off" } : { system, source: source.id, mode: "debug", minutes },
      });
      toast.add({
        title: minutes === null ? `Stopped capturing ${source.name}` : `Debug capture of ${source.name} requested`,
        description: minutes === null ? "New uploads are refused from now on. Captured entries are kept." : "The host starts collecting at its next check-in.",
        color: "success",
      });
    } catch (error) {
      console.log({ error });
      toast.add({
        title: minutes === null ? "Couldn't stop capture" : "Couldn't start capture",
        description: error instanceof Error && "statusMessage" in error ? String(error.statusMessage) : undefined,
        color: "error",
      });
    }
    await refresh();
  }

  onMounted(() => {
    void refresh();
    timer = setInterval(() => void refresh(), POLL_MS);
  });
  onUnmounted(() => clearInterval(timer));

  return { systems, loaded, failed, refresh, setCapture };
}
