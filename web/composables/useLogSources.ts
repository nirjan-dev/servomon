import { onMounted, onUnmounted } from "vue";

// Log source catalog from GET /api/logs/sources: the sources each host's
// local policy lets Servomon list, per enrolled system. Hidden sources never
// reach the server, so they never appear here.

export type LogSourceKind = "docker";
/** Host exposure granted by the host owner; later levels extend this. */
export type LogSourceAccess = "list";
export type LogSourceState =
  | "created" | "running" | "paused" | "restarting" | "removing" | "exited" | "dead"
  | "missing" | "unknown";

export type LogSource = {
  /** `docker:<engineId>/<fullContainerId>`; names are display-only. */
  id: string;
  kind: LogSourceKind;
  name: string;
  state: LogSourceState;
  access: LogSourceAccess;
};

export type SourceCoverage = {
  docker: { status: "ok" } | { status: "unavailable"; reason: "denied" | "missing" | "error" };
};

export type LogCatalogSystem = {
  system: string;
  /** null until the system's current agent first syncs (older agents never do). */
  syncedAt: number | null;
  coverage: SourceCoverage | null;
  sources: LogSource[];
};

export const ACCESS_LABEL: Record<LogSourceAccess, string> = { list: "List only" };
export const KIND_LABEL: Record<LogSourceKind, string> = { docker: "Docker" };

const POLL_MS = 15_000;

/** Fetches the catalog on mount and every 15 s while the page is open. */
export function useLogSources() {
  const systems = useState<LogCatalogSystem[]>("logs:sources", () => []);
  const loaded = useState<boolean>("logs:sources-loaded", () => false);
  const failed = ref(false);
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

  onMounted(() => {
    void refresh();
    timer = setInterval(() => void refresh(), POLL_MS);
  });
  onUnmounted(() => clearInterval(timer));

  return { systems, loaded, failed, refresh };
}
