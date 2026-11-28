<script setup lang="ts">
import { h, resolveComponent } from "vue";
import type { TableColumn } from "@nuxt/ui";
import LogCaptureControl from "~/components/LogCaptureControl.vue";
import { ageLabel, useNow } from "~/composables/useFreshness";
import {
  type LogEntry,
  type LogSeverity,
  type LogStream,
  SEVERITY_COLOR,
  SEVERITY_LABEL,
  useLogEntries,
} from "~/composables/useLogEntries";
import { containerIdOf, type LogCoverageGap, useLogSources } from "~/composables/useLogSources";
import { PAGE_CONTENT } from "~/utils/layout";

// Browse: captured entries for one system, newest first. System, source and
// time window live in the URL so system and container links land here
// scoped; the find text, severity and stream filters stay in this page.
const route = useRoute();
const router = useRouter();
const { systems, loaded: catalogLoaded, setCapture, refresh: refreshCatalog } = useLogSources();
const { entries, older, partial, loading, failed, following, load, loadOlder, setFollowing, context } = useLogEntries();
const now = useNow();
const LEASE_MS = 60_000;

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
  set: (value: string) => setQuery({ system: value, source: undefined, around: undefined }),
});
const sourceFilter = computed({
  get: () => queryParam("source") ?? ALL,
  set: (value: string) => setQuery({ source: value === ALL ? undefined : value, around: undefined }),
});
const range = computed({
  get: () => RANGES.find((r) => r.value === queryParam("range")) ?? RANGES[0]!,
  set: (value) => setQuery({ range: value.value === RANGES[0]!.value ? undefined : value.value }),
});
const rangeValue = computed({ get: () => range.value.value, set: (v: string) => (range.value = RANGES.find((r) => r.value === v)!) });
const linkedEvidence = computed(() => {
  const seq = Number(queryParam("around"));
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
});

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
type RetainedSummary = {
  source: string;
  name: string | null;
  entries: number;
  oldest: number;
  newest: number;
  dropped: number;
  lastBatchAt: number | null;
  gaps: LogCoverageGap[];
};
const retained = ref<RetainedSummary[]>([]);
async function refreshRetained(name: string) {
  if (!name) {
    retained.value = [];
    return;
  }
  try {
    retained.value = (await $fetch<{ sources: RetainedSummary[] }>("/api/logs/retained", { query: { system: name } })).sources;
  } catch (error) {
    console.log({ error });
  }
}
watch(system, (name) => void refreshRetained(name), { immediate: true });
watch(systems, () => void refreshRetained(system.value));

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
const surrounding = ref<{ entries: LogEntry[]; focus: number | null } | null>(null);
const surroundingExpanded = ref<Record<string, boolean>>({});
const contextFailed = ref(false);
let contextRequest = 0;
// On narrow screens the time, severity and stream filters fold behind a button.
const moreFilters = ref(false);

function reload() {
  if (!system.value) return;
  expanded.value = {};
  if (linkedEvidence.value) return;
  clearSurrounding();
  void load({
    system: system.value,
    source: sourceFilter.value === ALL ? undefined : sourceFilter.value,
    from: Date.now() - range.value.ms,
    severities: severities.value.length ? severities.value : undefined,
    streams: stream.value === ALL ? undefined : [stream.value],
    text: appliedFind.value.trim() || undefined,
  });
}

watch([system, sourceFilter, range, severities, stream, appliedFind, linkedEvidence], reload, { immediate: true, deep: true });

function clearSurrounding() {
  contextRequest++;
  surrounding.value = null;
  contextFailed.value = false;
}

async function showSurrounding(seq: number) {
  const id = ++contextRequest;
  contextFailed.value = false;
  try {
    const result = await context(system.value, seq);
    if (id !== contextRequest) return;
    surrounding.value = result;
    surroundingExpanded.value = result.focus === null ? {} : { [`c${result.focus}`]: true };
  } catch {
    if (id !== contextRequest) return;
    if (linkedEvidence.value) contextFailed.value = true;
    else useToast().add({ title: "Couldn't load surrounding entries", color: "error" });
  }
}

watch([system, linkedEvidence], ([name, seq]) => {
  if (!name || !seq) return;
  clearSurrounding();
  setFollowing(false);
  void showSurrounding(seq);
}, { immediate: true });

function closeSurrounding() {
  clearSurrounding();
  if (linkedEvidence.value) setQuery({ around: undefined });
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

const hostOffline = computed(() => {
  const syncedAt = catalogEntry.value?.syncedAt;
  return syncedAt != null && now.value - syncedAt > LEASE_MS;
});

const selectedRetained = computed(() =>
  sourceFilter.value === ALL ? null : retained.value.find((r) => r.source === sourceFilter.value) ?? null,
);

const scopeDropped = computed(() => {
  if (selectedSource.value) return selectedSource.value.dropped;
  if (selectedRetained.value) return selectedRetained.value.dropped;
  const catalogDrops = (catalogEntry.value?.sources ?? []).reduce((sum, s) => sum + s.dropped, 0);
  const retainedDrops = retained.value
    .filter((r) => !(catalogEntry.value?.sources ?? []).some((s) => s.id === r.source))
    .reduce((sum, r) => sum + r.dropped, 0);
  return catalogDrops + retainedDrops;
});

const scopeGaps = computed<LogCoverageGap[]>(() => {
  if (selectedSource.value) return selectedSource.value.gaps;
  if (selectedRetained.value) return selectedRetained.value.gaps;
  const all: LogCoverageGap[] = [];
  for (const s of catalogEntry.value?.sources ?? []) all.push(...s.gaps);
  for (const r of retained.value) {
    if (!(catalogEntry.value?.sources ?? []).some((s) => s.id === r.source)) all.push(...r.gaps);
  }
  return all;
});

const scopeRetainedEntries = computed(() => {
  if (selectedSource.value) return selectedSource.value.retainedEntries;
  if (selectedRetained.value) return selectedRetained.value.entries;
  return retained.value.reduce((sum, r) => sum + r.entries, 0);
});

const permissionLost = computed(() => {
  if (catalogEntry.value?.coverage?.docker.status === "unavailable" && catalogEntry.value.coverage.docker.reason === "denied") {
    return "Permission lost: the agent can't read this host's Docker socket.";
  }
  if (selectedSource.value?.capture?.applied === "failed" && selectedSource.value.capture.reason === "denied") {
    return "Permission lost: the agent can't read this host's Docker socket.";
  }
  if (selectedSource.value?.lastCapture?.endReason === "revoked") {
    return `Permission lost: the host grant for ${selectedSource.value.name} was revoked or narrowed.`;
  }
  if (sourceFilter.value !== ALL && !selectedSource.value && selectedRetained.value) {
    return "Permission lost: this source is no longer shared by the host; showing retained history only.";
  }
  return null;
});

const captureExpired = computed(() => {
  const s = selectedSource.value;
  if (!s) return null;
  if (s.capture && s.capture.until !== null && s.capture.until <= now.value) {
    return `Debug capture expired at ${timeFormat.format(s.capture.until)}.`;
  }
  if (!s.capture && s.lastCapture?.endReason === "expired") {
    const at = s.lastCapture.endedAt ?? s.lastCapture.until;
    return at ? `Debug capture expired at ${timeFormat.format(at)}.` : "Debug capture expired.";
  }
  return null;
});

const replacementReviewId = ref<string | null>(null);
function reviewReplacement(targetId: string) {
  if (catalogEntry.value?.sources.some((s) => s.id === targetId)) {
    sourceFilter.value = targetId;
    replacementReviewId.value = null;
  } else {
    replacementReviewId.value = targetId;
  }
}

function gapText(gap: LogCoverageGap): string {
  if (gap.reason === "cursor") {
    return `Unverifiable cursor continuity at ${timeFormat.format(gap.from)} (bounded catch-up).`;
  }
  return `Missed interval ${timeFormat.format(gap.from)}–${timeFormat.format(gap.to)} while the host lease was expired (no backfill).`;
}

const lastCheckedText = computed(() => {
  const syncedAt = catalogEntry.value?.syncedAt;
  return syncedAt == null ? "" : ` Host last checked ${ageLabel(Math.max(0, now.value - syncedAt))}.`;
});

const activelyCollecting = computed(() => {
  if (hostOffline.value) return false;
  if (selectedSource.value) {
    const c = selectedSource.value.capture;
    return Boolean(c && (c.until === null || c.until > now.value) && (c.applied === "reading" || c.applied === "waiting"));
  }
  return (catalogEntry.value?.sources ?? []).some((s) => {
    const c = s.capture;
    return Boolean(c && (c.until === null || c.until > now.value) && (c.applied === "reading" || c.applied === "waiting"));
  });
});

const emptyText = computed(() => {
  const windowLabel = range.value.label.toLowerCase();
  if (narrowed.value) return `No matches for the active filters in the ${windowLabel}.${lastCheckedText.value}`;
  if (selectedSource.value && (selectedSource.value.lastCapture?.endReason === "replaced" || selectedSource.value.replacedBy)) {
    return `Capture stopped: container replaced · Review replacement. No entries for this container in the ${windowLabel}.`;
  }
  if (hostOffline.value && scopeRetainedEntries.value > 0) {
    return `Agent offline (${ageLabel(Math.max(0, now.value - (catalogEntry.value?.syncedAt ?? now.value)))}) · retained history is available outside the ${windowLabel}.`;
  }
  if (permissionLost.value) return `${permissionLost.value} No entries in the ${windowLabel}.`;
  if (captureExpired.value) return `${captureExpired.value} No retained entries in the ${windowLabel}.`;
  if (activelyCollecting.value) {
    const target = selectedSource.value ? ` from ${selectedSource.value.name}` : "";
    return `Quiet: no log output${target} in the ${windowLabel}.${lastCheckedText.value}`;
  }
  if (selectedSource.value && !selectedSource.value.capture) {
    return `No entries in the ${windowLabel}. Collection is off for ${selectedSource.value.name}.${lastCheckedText.value}`;
  }
  return `No entries in the ${windowLabel}.${lastCheckedText.value}`;
});
</script>

<template>
  <div :class="PAGE_CONTENT">
    <UEmpty
      v-if="catalogLoaded && !systems.length && !system"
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
              :synced-at="catalogEntry?.syncedAt ?? null"
              @change="(selection) => setCapture(system, selectedSource!, selection)"
              @review-replacement="reviewReplacement"
              @access-requested="refreshCatalog"
            />
            <span v-else-if="sourceFilter === ALL" class="text-sm text-muted">
              Pick a source to start or stop a capture.{{ lastCheckedText }}
            </span>
            <span v-else class="text-sm text-warning">
              Permission lost: not listed by the host · showing retained history only.
            </span>
          </div>
          <div class="flex items-center gap-2">
            <span class="text-sm text-muted" aria-live="polite">Live view: {{ following ? "following" : "paused" }}</span>
            <UButton
              :label="following ? 'Pause' : 'Follow'"
              :icon="following ? 'i-lucide-pause' : 'i-lucide-play'"
              color="neutral"
              variant="outline"
              size="sm"
              :disabled="Boolean(surrounding || linkedEvidence)"
              @click="setFollowing(!following)"
            />
          </div>
        </div>
      </AppPanel>

      <UAlert
        v-if="selectedSource && (selectedSource.lastCapture?.endReason === 'replaced' || selectedSource.replacedBy)"
        color="warning"
        variant="subtle"
        icon="i-lucide-refresh-cw"
        title="Capture stopped: container replaced · Review replacement"
        :description="
          replacementReviewId
            ? `Container ${containerIdOf(selectedSource.id).slice(0, 12)} was replaced by ${containerIdOf(replacementReviewId).slice(0, 12)}, which starts Off with no inherited grant. Share it on the host with: servomon-agent logs share ${replacementReviewId} --allow-capture`
            : `Always capture stopped because ${selectedSource.name} was recreated with a new container ID. History below is scoped to the old container; the replacement starts Off.`
        "
        :actions="
          selectedSource.replacedBy
            ? [{ label: 'Review replacement', color: 'warning', variant: 'outline', onClick: () => reviewReplacement(selectedSource!.replacedBy!) }]
            : []
        "
      />

      <UAlert
        v-if="hostOffline && (entries.length > 0 || scopeRetainedEntries > 0)"
        color="warning"
        variant="subtle"
        icon="i-lucide-wifi-off"
        :title="`Agent offline since ${timeFormat.format(catalogEntry!.syncedAt!)} · showing retained history`"
        description="The host has not renewed its log sync lease in over 60 seconds. Disconnected readers stop within 60 seconds of their last renewal."
      />

      <UAlert
        v-if="permissionLost"
        color="warning"
        variant="subtle"
        icon="i-lucide-shield-alert"
        title="Permission lost"
        :description="`${permissionLost} Retained entries remain readable until they expire.`"
      />

      <UAlert
        v-if="captureExpired && !selectedSource?.capture"
        color="neutral"
        variant="subtle"
        icon="i-lucide-clock"
        title="Capture session expired"
        :description="`${captureExpired} Start a new session to collect fresh output.`"
      />

      <UAlert
        v-if="scopeGaps.length > 0 || scopeDropped > 0"
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        :title="
          scopeGaps.length > 0 && scopeDropped > 0
            ? `Coverage gap and ${scopeDropped} dropped record${scopeDropped === 1 ? '' : 's'}`
            : scopeGaps.length > 0
              ? `Coverage gap (${scopeGaps.length})`
              : `${scopeDropped} record${scopeDropped === 1 ? '' : 's'} dropped`
        "
        :description="
          [
            ...scopeGaps.slice(0, 3).map(gapText),
            ...(scopeDropped > 0 ? [`${scopeDropped} record${scopeDropped === 1 ? ' was' : 's were'} dropped when the host queue was full.`] : []),
          ].join(' ')
        "
      />
      <UAlert
        v-if="failed"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        title="Couldn't load log entries"
        :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: reload }]"
      />

      <AppPanel v-if="surrounding || linkedEvidence" flush>
        <template #header>
          <h2 class="text-sm font-semibold text-highlighted">
            Surrounding entries
            <span class="font-normal text-muted">
              · all severities, no text filter
            </span>
          </h2>
        </template>
        <template #actions>
          <UButton label="Back to results" icon="i-lucide-arrow-left" color="neutral" variant="outline" size="sm" @click="closeSurrounding" />
        </template>
        <UAlert v-if="contextFailed" title="Couldn't load retained evidence" color="error"
          :actions="[{ label: 'Retry', onClick: () => linkedEvidence && showSurrounding(linkedEvidence) }]" />
        <USkeleton v-else-if="!surrounding" class="m-4 h-24" />
        <UTable
          v-else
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

      <AppPanel v-show="!surrounding && !linkedEvidence" flush>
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
            <LogEntryDetails :entry="row.original" surrounding-action @surrounding="showSurrounding(row.original.seq)" />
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
