import { onMounted, onUnmounted, ref } from "vue";

// Captured log entries for Browse, from POST /api/logs/query (a POST so search
// text never lands in a URL). Pages are newest first and keyset-paged by the
// server's sequence. Follow polls for newer entries only while the tab is
// visible; it never changes what the host collects. The browser keeps at
// most MAX_ROWS entries and nothing is cached across page loads.

export type LogSeverity = "emergency" | "alert" | "critical" | "error" | "warning" | "notice" | "info" | "debug" | "unknown";
export type LogStream = "stdout" | "stderr" | "tty" | "journal" | "kernel";

export type LogRecordMeta = {
  unit: string | null;
  boot: string | null;
  priority: number | null;
  messageId?: string | null;
};

export type LogEntry = {
  seq: number;
  receivedAt: number;
  /** Source time, when the source reported one. */
  time: number | null;
  source: string;
  sourceName: string | null;
  stream: LogStream;
  severity: LogSeverity;
  message: string;
  truncated: boolean;
  meta?: LogRecordMeta | null;
};

export type LogFilters = {
  system: string;
  source?: string;
  from: number;
  severities?: LogSeverity[];
  streams?: LogStream[];
  text?: string;
};

type Page = { entries: LogEntry[]; older: number | null; newer: number | null; partial: boolean; newest: number; cursorGeneration: number };

export const SEVERITY_LABEL: Record<LogSeverity, string> = {
  emergency: "EMERG",
  alert: "ALERT",
  critical: "CRIT",
  error: "ERROR",
  warning: "WARN",
  notice: "NOTICE",
  info: "INFO",
  debug: "DEBUG",
  unknown: "—",
};

export const SEVERITY_COLOR: Record<LogSeverity, "error" | "warning" | "info" | "neutral"> = {
  emergency: "error",
  alert: "error",
  critical: "error",
  error: "error",
  warning: "warning",
  notice: "info",
  info: "neutral",
  debug: "neutral",
  unknown: "neutral",
};

const MAX_ROWS = 1000;
const FOLLOW_MS = 3_000;

export function useLogEntries() {
  const entries = ref<LogEntry[]>([]);
  /** Cursor for older entries; null once the oldest retained entry in range is shown. */
  const older = ref<number | null>(null);
  /** The last page stopped at its scan bound rather than at the end of the range. */
  const partial = ref(false);
  const loading = ref(false);
  const failed = ref(false);
  const following = ref(false);
  let filters: LogFilters | null = null;
  let newest = 0;
  let cursorGeneration = 0;
  let generation = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function fetchPage(body: Record<string, unknown>): Promise<Page> {
    return await $fetch<Page>("/api/logs/query", { method: "POST", body });
  }

  /** Replaces the list with the newest page for these filters. */
  async function load(next: LogFilters) {
    filters = next;
    const current = ++generation;
    loading.value = true;
    entries.value = [];
    older.value = null;
    partial.value = false;
    try {
      const page = await fetchPage({ ...next });
      if (current !== generation) return;
      entries.value = page.entries;
      older.value = page.older;
      partial.value = page.partial;
      newest = page.newest;
      cursorGeneration = page.cursorGeneration;
      failed.value = false;
    } catch (error) {
      if (current !== generation) return;
      console.log({ error });
      entries.value = [];
      older.value = null;
      failed.value = true;
    } finally {
      if (current === generation) loading.value = false;
    }
  }

  async function loadOlder() {
    if (!filters || older.value === null) return;
    const current = generation;
    loading.value = true;
    try {
      const page = await fetchPage({ ...filters, before: older.value, cursorGeneration });
      if (current !== generation) return;
      entries.value = [...entries.value, ...page.entries].slice(0, MAX_ROWS);
      older.value = entries.value.length >= MAX_ROWS ? entries.value.at(-1)!.seq : page.older;
      partial.value = page.partial;
    } catch (error) {
      if (current !== generation) return;
      if (error instanceof Error && "status" in error && error.status === 409) {
        await load(filters);
        return;
      }
      console.log({ error });
      failed.value = true;
    } finally {
      if (current === generation) loading.value = false;
    }
  }

  async function poll() {
    if (!filters || loading.value || document.visibilityState !== "visible") return;
    const current = generation;
    try {
      const page = await fetchPage({ ...filters, after: newest, cursorGeneration });
      if (current !== generation || !following.value) return;
      newest = page.newer ?? Math.max(newest, page.newest);
      if (!page.entries.length) return;
      const merged = [...page.entries, ...entries.value];
      if (merged.length > MAX_ROWS) {
        merged.length = MAX_ROWS;
        older.value = merged.at(-1)!.seq;
      }
      entries.value = merged;
    } catch (error) {
      if (current !== generation) return;
      if (error instanceof Error && "status" in error && error.status === 409) {
        await load(filters);
        return;
      }
      console.log({ error });
    }
  }

  function setFollowing(on: boolean) {
    following.value = on;
    clearInterval(timer);
    if (on) {
      void poll();
      timer = setInterval(() => void poll(), FOLLOW_MS);
    }
  }

  async function context(system: string, around: number): Promise<{ entries: LogEntry[]; focus: number | null }> {
    return await $fetch("/api/logs/query", { method: "POST", body: { system, around } });
  }

  onMounted(() => document.addEventListener("visibilitychange", onVisibility));
  onUnmounted(() => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibility);
  });
  function onVisibility() {
    if (following.value && document.visibilityState === "visible") void poll();
  }

  return { entries, older, partial, loading, failed, following, load, loadOlder, setFollowing, context };
}
