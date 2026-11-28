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
  mode: "debug" | "always";
  startedAt: number;
  until: number | null;
  applied: "pending" | "reading" | "waiting" | "failed";
  reason: "unsupported" | "missing" | "denied" | "error" | null;
};

export type LogLastCapture = {
  session: string;
  mode: "debug" | "always";
  startedAt: number;
  until: number | null;
  endedAt: number | null;
  endReason: "stopped" | "expired" | "revoked" | "replaced" | "missing" | null;
  replacedBy: string | null;
};

export type LogCoverageGap = {
  session: string;
  from: number;
  to: number;
  reason: "lease" | "cursor" | "reset" | string;
};

export type CaptureSelection = number | "always" | null;

export type LogSource = {
  /** `docker:<engineId>/<fullContainerId>`; names are display-only. */
  id: string;
  kind: LogSourceKind;
  name: string;
  state: LogSourceState;
  access: LogSourceAccess;
  requestDestination: string | null;
  requestEnrollment: string | null;
  accessRequest: {
    status: "pending" | "approved-session" | "approved-reusable" | "denied" | "expired" | "revoked";
    expiresAt: number;
    until: number | null;
    active: boolean;
  } | null;
  /** Debug durations (minutes) the host grant allows; empty when capture is not permitted. */
  debugMinutes: number[];
  /** True only when the host grant permits continuous Always capture. */
  allowAlways: boolean;
  capture: LogCapture | null;
  /** Dashboard stop took effect on the server and is waiting for the host's next sync confirmation. */
  stopPending: boolean;
  lastCapture: LogLastCapture | null;
  replacedBy: string | null;
  replaces: string | null;
  dropped: number;
  lastBatchAt: number | null;
  retainedEntries: number;
  oldestRetainedAt: number | null;
  newestRetainedAt: number | null;
  gaps: LogCoverageGap[];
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

  /** Starts Always (`"always"`), a Debug session for `minutes`, or stops capture with `null`. */
  async function setCapture(system: string, source: LogSource, selection: CaptureSelection) {
    const body =
      selection === null
        ? { system, source: source.id, mode: "off" as const }
        : selection === "always"
          ? { system, source: source.id, mode: "always" as const }
          : { system, source: source.id, mode: "debug" as const, minutes: selection };
    try {
      await $fetch("/api/logs/capture", { method: "POST", body });
      toast.add({
        title:
          selection === null
            ? `Stop requested for ${source.name}`
            : selection === "always"
              ? `Always capture of ${source.name} requested`
              : `Debug capture of ${source.name} requested`,
        description:
          selection === null
            ? "New uploads are refused from now on. Stop pending on host until its next check-in."
            : "The host starts collecting at its next check-in.",
        color: "success",
      });
    } catch (error) {
      console.log({ error });
      toast.add({
        title: selection === null ? "Couldn't stop capture" : "Couldn't start capture",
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
