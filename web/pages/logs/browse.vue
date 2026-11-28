<script setup lang="ts">
import { h, resolveComponent } from "vue";
import type { TableColumn } from "@nuxt/ui";
import LogCaptureControl from "~/components/LogCaptureControl.vue";
import {
  type LogEntry,
  type LogSeverity,
  type LogStream,
  SEVERITY_COLOR,
  SEVERITY_LABEL,
  useLogEntries,
} from "~/composables/useLogEntries";
import { containerIdOf, useLogSources } from "~/composables/useLogSources";
import { PAGE_CONTENT } from "~/utils/layout";

// Browse: captured entries for one system, newest first. System, source and
// time window live in the URL so system and container links land here
// scoped; the find text, severity and stream filters stay in this page.
const route = useRoute();
const router = useRouter();
const { systems, loaded: catalogLoaded, setCapture } = useLogSources();
const { entries, older, partial, loading, failed, following, load, loadOlder, setFollowing, context } = useLogEntries();

const UButton = resolveComponent("UButton");
const UBadge = resolveComponent("UBadge");

const ALL = "all";
const RANGES = [
  { label: "Last 15 min", value: "15m", ms: 15 * 60_000 },
  { label: "Last hour", value: "1h", ms: 60 * 60_000 },
  { label: "Last 6 hours", value: "6h", ms: 6 * 60 * 60_000 },
  { label: "Last 24 hours", value: "24h", ms: 24 * 60 * 60_000 },
];

function queryParam(name: string): string | undefined {
  const value = route.query[name];
  return typeof value === "string" && value ? value : undefined;
}

function setQuery(patch: Record<string, string | undefined>) {
  void router.replace({ query: { ...route.query, ...patch } });
}

const system = computed({
  get: () => queryParam("system") ?? systems.value[0]?.system ?? "",
  set: (value: string) => setQuery({ system: value, source: undefined }),
});
const sourceFilter = computed({
  get: () => queryParam("source") ?? ALL,
  set: (value: string) => setQuery({ source: value === ALL ? undefined : value }),
});
const range = computed({
  get: () => RANGES.find((r) => r.value === queryParam("range")) ?? RANGES[0]!,
  set: (value) => setQuery({ range: value.value === RANGES[0]!.value ? undefined : value.value }),
});
const rangeValue = computed({ get: () => range.value.value, set: (v: string) => (range.value = RANGES.find((r) => r.value === v)!) });

const severities = ref<LogSeverity[]>([]);
const stream = ref<LogStream | typeof ALL>(ALL);
const find = ref("");
// Search once typing pauses rather than on every keystroke.
const appliedFind = ref("");
let findTimer: ReturnType<typeof setTimeout> | undefined;
watch(find, (text) => {
  clearTimeout(findTimer);
  findTimer = setTimeout(() => (appliedFind.value = text), 400);
});
onUnmounted(() => clearTimeout(findTimer));

const catalogEntry = computed(() => systems.value.find((s) => s.system === system.value));
const selectedSource = computed(() => catalogEntry.value?.sources.find((s) => s.id === sourceFilter.value));

// Sources with retained entries, including ones no longer listed by the host.
const retained = ref<{ source: string; name: string | null }[]>([]);
watch(
  system,
  async (name) => {
    retained.value = [];
    if (!name) return;
    try {
      retained.value = (await $fetch<{ sources: { source: string; name: string | null }[] }>("/api/logs/retained", { query: { system: name } })).sources;
    } catch (error) {
      console.log({ error });
    }
  },
  { immediate: true },
);

const systemItems = computed(() => systems.value.map((s) => ({ label: s.system, value: s.system })));
const sourceItems = computed(() => {
  const listed = catalogEntry.value?.sources ?? [];
  const items = [{ label: "All sources", value: ALL }, ...listed.map((s) => ({ label: s.name, value: s.id }))];
  for (const r of retained.value) {
    if (!listed.some((s) => s.id === r.source)) items.push({ label: `${r.name ?? containerIdOf(r.source).slice(0, 12)} (not listed)`, value: r.source });
  }
  if (sourceFilter.value !== ALL && !items.some((i) => i.value === sourceFilter.value)) {
    items.push({ label: containerIdOf(sourceFilter.value).slice(0, 12), value: sourceFilter.value });
  }
  return items;
});
const severityItems = (Object.keys(SEVERITY_LABEL) as LogSeverity[]).map((value) => ({
  label: value === "unknown" ? "Unknown" : value[0]!.toUpperCase() + value.slice(1),
  value,
}));
const streamItems = [
  { label: "All streams", value: ALL },
  { label: "stdout", value: "stdout" },
  { label: "stderr", value: "stderr" },
  { label: "TTY", value: "tty" },
  { label: "Journal", value: "journal" },
  { label: "Kernel", value: "kernel" },
];

const narrowed = computed(() => severities.value.length > 0 || stream.value !== ALL || Boolean(find.value.trim()));
function clearFilters() {
  severities.value = [];
  stream.value = ALL;
  find.value = "";
}

const expanded = ref<Record<string, boolean>>({});
const surrounding = ref<{ entries: LogEntry[]; focus: number | null; from: LogEntry } | null>(null);
const surroundingExpanded = ref<Record<string, boolean>>({});
// On narrow screens the time, severity and stream filters fold behind a button.
const moreFilters = ref(false);

function reload() {
  if (!system.value) return;
  expanded.value = {};
  surrounding.value = null;
  void load({
    system: system.value,
    source: sourceFilter.value === ALL ? undefined : sourceFilter.value,
    from: Date.now() - range.value.ms,
    severities: severities.value.length ? severities.value : undefined,
    streams: stream.value === ALL ? undefined : [stream.value],
    text: appliedFind.value.trim() || undefined,
  });
}

watch([system, sourceFilter, range, severities, stream, appliedFind], reload, { immediate: true, deep: true });

async function showSurrounding(entry: LogEntry) {
  try {
    const result = await context(system.value, entry.seq);
    surrounding.value = { ...result, from: entry };
    surroundingExpanded.value = result.focus === null ? {} : { [`c${result.focus}`]: true };
  } catch (error) {
    console.log({ error });
    useToast().add({ title: "Couldn't load surrounding entries", color: "error" });
  }
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const entryTime = (entry: LogEntry) => entry.time ?? entry.receivedAt;
const sourceLabel = (entry: LogEntry) => entry.sourceName ?? containerIdOf(entry.source).slice(0, 12);

function columns(withSource: boolean, focus: number | null = null): TableColumn<LogEntry>[] {
  return [
    {
      id: "expand",
      header: () => h("span", { class: "sr-only" }, "Details"),
      cell: ({ row }) =>
        h(UButton, {
          icon: row.getIsExpanded() ? "i-lucide-chevron-down" : "i-lucide-chevron-right",
          color: "neutral",
          variant: "ghost",
          size: "xs",
          square: true,
          "aria-label": row.getIsExpanded() ? "Hide entry details" : "Show entry details",
          "aria-expanded": row.getIsExpanded(),
          onClick: () => row.toggleExpanded(),
        }),
      meta: { class: { th: "w-10", td: "align-top" } },
    },
    {
      id: "time",
      header: "Time",
      cell: ({ row }) =>
        h(
          "time",
          { class: "font-mono text-xs tabular-nums whitespace-nowrap", datetime: new Date(entryTime(row.original)).toISOString() },
          timeFormat.format(entryTime(row.original)),
        ),
      meta: { class: { th: "w-26 sm:w-28", td: "align-top" } },
    },
    {
      id: "severity",
      header: "Severity",
      cell: ({ row }) =>
        h(UBadge, {
          label: SEVERITY_LABEL[row.original.severity],
          color: SEVERITY_COLOR[row.original.severity],
          variant: row.original.severity === "unknown" ? "outline" : "subtle",
          size: "sm",
          class: "font-mono",
          "aria-label": `Severity ${row.original.severity}`,
        }),
      meta: { class: { th: "w-20", td: "align-top" } },
    },
    ...(withSource
      ? [{
        id: "source",
        header: "Source",
        cell: ({ row }) => h("span", { class: "block truncate font-mono text-xs text-muted" }, sourceLabel(row.original)),
        meta: { class: { th: "hidden w-36 md:table-cell", td: "hidden md:table-cell align-top" } },
      } satisfies TableColumn<LogEntry>]
      : []),
    {
      id: "message",
      header: "Message",
      cell: ({ row }) =>
        h("span", { class: "flex min-w-0 items-center gap-2" }, [
          row.original.seq === focus ? h(UBadge, { label: "This entry", size: "sm", variant: "subtle", class: "shrink-0" }) : null,
          h("span", { class: "truncate font-mono text-xs text-highlighted" }, row.original.message.split("\n", 1)[0]),
        ]),
    },
  ];
}

const listColumns = computed(() => columns(sourceFilter.value === ALL));
const contextColumns = computed(() => columns(false, surrounding.value?.focus ?? null));

// Fixed layout: column widths come from the headers, so long messages truncate instead of widening the table.
const tableUi = {
  base: "w-full table-fixed",
  th: "px-2 py-2 text-xs font-medium text-muted sm:px-3",
  td: "px-2 py-1.5 sm:px-3",
  thead: "bg-muted/60",
};

const emptyText = computed(() => {
  if (narrowed.value) return `No entries match the filters in the ${range.value.label.toLowerCase()}.`;
  if (selectedSource.value && !selectedSource.value.capture) {
    return `No entries in the ${range.value.label.toLowerCase()}. Collection is off for ${selectedSource.value.name}.`;
  }
  return `No entries in the ${range.value.label.toLowerCase()}.`;
});
</script>

<template>
  <div :class="PAGE_CONTENT">
    <UEmpty
      v-if="catalogLoaded && !systems.length"
      icon="i-lucide-scroll-text"
      title="No enrolled agents"
      description="Captured logs appear here once an agent is enrolled and its host owner permits capture."
      :actions="[{ label: 'Agents', to: '/agents', color: 'neutral', variant: 'outline' }]"
    />

    <template v-else>
      <div class="flex flex-wrap items-center gap-2" role="search" aria-label="Filter log entries">
        <USelect v-model="system" :items="systemItems" aria-label="System" placeholder="System" class="w-full sm:w-44" />
        <USelect v-model="sourceFilter" :items="sourceItems" aria-label="Source" class="w-full sm:w-56" />
        <UInput
          v-model="find"
          icon="i-lucide-search"
          placeholder="Find text"
          aria-label="Find literal text in messages"
          class="min-w-0 flex-1 sm:w-64 sm:flex-none"
        />
        <UButton
          label="Filters"
          icon="i-lucide-sliders-horizontal"
          color="neutral"
          variant="outline"
          class="sm:hidden"
          :aria-expanded="moreFilters"
          aria-controls="log-more-filters"
          @click="moreFilters = !moreFilters"
        />
        <div id="log-more-filters" :class="[moreFilters ? 'flex' : 'hidden', 'w-full flex-wrap gap-2 sm:contents']">
          <USelect v-model="rangeValue" :items="RANGES" aria-label="Time window" class="w-full sm:w-40" />
          <USelect
            v-model="severities"
            :items="severityItems"
            multiple
            placeholder="All severities"
            aria-label="Severity"
            class="w-full sm:w-44"
          />
          <USelect v-model="stream" :items="streamItems" aria-label="Docker stream" class="w-full sm:w-36" />
        </div>
        <UButton v-if="narrowed" label="Clear filters" color="neutral" variant="ghost" size="sm" @click="clearFilters" />
      </div>

      <AppPanel>
        <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span class="text-sm font-medium text-highlighted">Collection</span>
            <LogCaptureControl
              v-if="selectedSource"
              :system="system"
              :source="selectedSource"
              @change="(minutes) => setCapture(system, selectedSource!, minutes)"
            />
            <span v-else-if="sourceFilter === ALL" class="text-sm text-muted">
              Pick a source to start or stop a debug capture.
            </span>
            <span v-else class="text-sm text-muted">Not listed by the host: showing retained history only.</span>
          </div>
          <div class="flex items-center gap-2">
            <span class="text-sm text-muted" aria-live="polite">Live view: {{ following ? "following" : "paused" }}</span>
            <UButton
              :label="following ? 'Pause' : 'Follow'"
              :icon="following ? 'i-lucide-pause' : 'i-lucide-play'"
              color="neutral"
              variant="outline"
              size="sm"
              :disabled="Boolean(surrounding)"
              @click="setFollowing(!following)"
            />
          </div>
        </div>
      </AppPanel>

      <UAlert
        v-if="failed"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        title="Couldn't load log entries"
        :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: reload }]"
      />

      <AppPanel v-if="surrounding" flush>
        <template #header>
          <h2 class="text-sm font-semibold text-highlighted">
            Surrounding entries
            <span class="font-normal text-muted">
              · {{ sourceLabel(surrounding.from) }} · all severities, no text filter
            </span>
          </h2>
        </template>
        <template #actions>
          <UButton label="Back to results" icon="i-lucide-arrow-left" color="neutral" variant="outline" size="sm" @click="surrounding = null" />
        </template>
        <UTable
          v-model:expanded="surroundingExpanded"
          :data="surrounding.entries"
          :columns="contextColumns"
          :get-row-id="(e: LogEntry) => `c${e.seq}`"
          :ui="tableUi"
          empty="This entry is no longer retained."
        >
          <template #expanded="{ row }">
            <LogEntryDetails :entry="row.original" />
          </template>
        </UTable>
      </AppPanel>

      <AppPanel v-show="!surrounding" flush>
        <template #header>
          <h2 class="text-sm font-semibold text-highlighted">
            Entries <span class="font-normal text-muted">· newest first</span>
          </h2>
        </template>
        <USkeleton v-if="loading && !entries.length" class="m-4 h-32" />
        <UTable
          v-else
          v-model:expanded="expanded"
          :data="entries"
          :columns="listColumns"
          :get-row-id="(e: LogEntry) => String(e.seq)"
          :ui="tableUi"
          :empty="emptyText"
        >
          <template #expanded="{ row }">
            <LogEntryDetails :entry="row.original" surrounding-action @surrounding="showSurrounding(row.original)" />
          </template>
        </UTable>
        <div v-if="older !== null || partial" class="flex flex-wrap items-center gap-3 border-t border-default p-3">
          <span v-if="partial" class="text-sm text-muted">
            Search stopped at its scan limit; older entries in this window were not examined yet.
          </span>
          <UButton
            :label="partial ? 'Continue searching' : 'Load older entries'"
            icon="i-lucide-chevrons-down"
            color="neutral"
            variant="outline"
            size="sm"
            :loading="loading"
            @click="loadOlder"
          />
        </div>
      </AppPanel>
    </template>
  </div>
</template>
