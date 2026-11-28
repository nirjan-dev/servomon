<script setup lang="ts">
import { h, resolveComponent } from "vue";
import LogCaptureControl from "~/components/LogCaptureControl.vue";
import type { TableColumn } from "@nuxt/ui";
import { ageLabel, useNow } from "~/composables/useFreshness";
import {
  ACCESS_LABEL,
  type CaptureSelection,
  containerIdOf,
  KIND_LABEL,
  type LogCatalogSystem,
  type LogSource,
  type LogSourceAccess,
  type LogSourceKind,
  type SourceCoverage,
  useLogSources,
} from "~/composables/useLogSources";
import { PAGE_CONTENT } from "~/utils/layout";

const { systems, loaded, failed, setCapture, refresh } = useLogSources();
const now = useNow();
const route = useRoute();
const router = useRouter();

const UBadge = resolveComponent("UBadge");

// The system scope may live in the URL (`?system=`); free-text search never does.
const ALL = "all";
const systemFilter = computed({
  get: () => (typeof route.query.system === "string" ? route.query.system : ALL),
  set: (value: string) => router.replace({ query: { ...route.query, system: value === ALL ? undefined : value } }),
});
const search = ref("");
const kindFilter = ref<LogSourceKind | typeof ALL>(ALL);
const accessFilter = ref<LogSourceAccess | typeof ALL>(ALL);
const replacementNotice = ref<{ system: string; oldName: string; oldId: string; replacementId: string; listed: boolean } | null>(null);
const systemItems = computed(() => [
  { label: "All systems", value: ALL },
  ...systems.value.map((s) => ({ label: s.system, value: s.system })),
]);
const kindItems = [{ label: "All kinds", value: ALL }, ...Object.entries(KIND_LABEL).map(([value, label]) => ({ label, value }))];
const accessItems = [{ label: "Any access", value: ALL }, ...Object.entries(ACCESS_LABEL).map(([value, label]) => ({ label, value }))];

const filtering = computed(() => Boolean(search.value.trim()) || kindFilter.value !== ALL || accessFilter.value !== ALL);

function matches(source: LogSource): boolean {
  const needle = search.value.trim().toLowerCase();
  if (needle && !source.name.toLowerCase().includes(needle) && !source.id.includes(needle)) return false;
  if (kindFilter.value !== ALL && source.kind !== kindFilter.value) return false;
  return accessFilter.value === ALL || source.access === accessFilter.value;
}

const shown = computed(() =>
  systems.value
    .filter((s) => systemFilter.value === ALL || s.system === systemFilter.value)
    .map((s) => ({ ...s, visible: s.sources.filter(matches) })),
);

const UNAVAILABLE_REASON: Record<string, string> = {
  denied: "Permission lost: the agent can't read this host's Docker socket.",
  missing: "No Docker engine was found on this host.",
  error: "The Docker engine didn't answer the agent.",
};

const JOURNAL_UNAVAILABLE_REASON: Record<string, string> = {
  denied: "The agent can't read this host's system journal.",
  missing: "No systemd journal was found on this host.",
  error: "The system journal didn't answer the agent.",
};

function dockerUnavailable(coverage: SourceCoverage | null): string | null {
  const docker = coverage?.docker;
  return docker?.status === "unavailable" ? UNAVAILABLE_REASON[docker.reason] ?? UNAVAILABLE_REASON.error! : null;
}

const LEASE_MS = 60_000;
function isHostOffline(system: LogCatalogSystem): boolean {
  return system.syncedAt != null && now.value - system.syncedAt > LEASE_MS;
}

function journalUnavailable(coverage: SourceCoverage | null): string | null {
  const journal = coverage?.journal;
  return journal?.status === "unavailable" ? JOURNAL_UNAVAILABLE_REASON[journal.reason] ?? JOURNAL_UNAVAILABLE_REASON.error! : null;
}

function hasRetainedHistory(system: LogCatalogSystem): boolean {
  return system.sources.some((s) => s.retainedEntries > 0);
}

function syncLabel(system: LogCatalogSystem): string {
  if (system.syncedAt == null) return "No inventory yet";
  const age = ageLabel(Math.max(0, now.value - system.syncedAt));
  if (isHostOffline(system)) {
    return hasRetainedHistory(system) ? `Agent offline · last synced ${age} · retained history available` : `Agent offline · last synced ${age}`;
  }
  return `Last synced ${age}`;
}

function reviewReplacement(entry: LogCatalogSystem, source: LogSource, replacementId: string) {
  const listed = entry.sources.some((s) => s.id === replacementId);
  replacementNotice.value = {
    system: entry.system,
    oldName: source.name,
    oldId: source.id,
    replacementId,
    listed,
  };
  if (listed) {
    search.value = source.name;
  }
}
const STATE_COLOR: Record<string, "success" | "warning" | "info" | "neutral" | "error"> = {
  running: "success",
  active: "success",
  paused: "warning",
  restarting: "info",
  activating: "info",
  deactivating: "info",
  reloading: "info",
  failed: "error",
  missing: "error",
};

// Keep columns stable so catalog polling does not remount an open row dialog.
const columns: TableColumn<LogSource>[] = [
  {
    accessorKey: "name",
    header: "Source",
    cell: ({ row }) => h("span", { class: "font-mono text-highlighted break-all" }, row.original.name),
  },
  {
    accessorKey: "kind",
    header: "Kind",
    cell: ({ row }) => KIND_LABEL[row.original.kind],
    meta: { class: { th: "hidden sm:table-cell", td: "hidden sm:table-cell" } },
  },
  {
    accessorKey: "state",
    header: "State",
    cell: ({ row }) =>
      h(UBadge, {
        label: row.original.state,
        color: STATE_COLOR[row.original.state] ?? "neutral",
        variant: "subtle",
        class: "capitalize",
      }),
  },
  {
    accessorKey: "access",
    header: "Host access",
    cell: ({ row }) => h(UBadge, { label: ACCESS_LABEL[row.original.access], color: "neutral", variant: "outline" }),
  },
  {
    id: "collection",
    header: "Requested / applied",
  },
  {
    accessorKey: "id",
    header: "ID",
    // Short container ID for reading; the full source ID is the identity.
    cell: ({ row }) =>
      h("span", { class: "font-mono text-xs text-muted", title: row.original.id }, containerIdOf(row.original.id).slice(0, 12)),
    meta: { class: { th: "hidden md:table-cell", td: "hidden md:table-cell" } },
  },
  {
    id: "logs",
    header: () => h("span", { class: "sr-only" }, "Logs"),
  },
];
</script>

<template>
  <div :class="PAGE_CONTENT">
    <div class="flex flex-wrap items-center gap-2" role="search" aria-label="Filter log sources">
      <UInput
        v-model="search"
        icon="i-lucide-search"
        placeholder="Find source"
        aria-label="Find source by name or ID"
        class="w-full sm:w-64"
      />
      <USelect v-model="systemFilter" :items="systemItems" aria-label="System" class="w-full sm:w-44" />
      <USelect v-model="kindFilter" :items="kindItems" aria-label="Kind" class="w-full sm:w-36" />
      <USelect v-model="accessFilter" :items="accessItems" aria-label="Host access" class="w-full sm:w-36" />
    </div>

    <UAlert
      v-if="failed"
      color="error"
      variant="subtle"
      icon="i-lucide-circle-alert"
      title="Couldn't load log sources"
      description="Retrying automatically."
    />
    <UAlert
      v-if="replacementNotice"
      color="warning"
      variant="subtle"
      icon="i-lucide-refresh-cw"
      :title="`Replacement container for ${replacementNotice.oldName} on ${replacementNotice.system} starts Off`"
      :description="
        replacementNotice.listed
          ? `Container ${containerIdOf(replacementNotice.oldId).slice(0, 12)} was replaced by ${containerIdOf(replacementNotice.replacementId).slice(0, 12)}. Old history stays scoped to the previous ID, and the replacement starts Off without inheriting capture.`
          : `Container ${containerIdOf(replacementNotice.oldId).slice(0, 12)} was replaced by ${containerIdOf(replacementNotice.replacementId).slice(0, 12)}. The replacement did not inherit a host grant; share it on the host with: servomon-agent logs share ${replacementNotice.replacementId} --allow-capture`
      "
      :actions="[{ label: 'Dismiss', color: 'neutral', variant: 'outline', onClick: () => (replacementNotice = null) }]"
    />

    <USkeleton v-if="!loaded" class="h-48 w-full" />

    <UEmpty
      v-else-if="!systems.length"
      icon="i-lucide-scroll-text"
      title="No enrolled agents"
      description="Log sources appear here once an agent is enrolled and its host owner lists some."
      :actions="[{ label: 'Agents', to: '/agents', color: 'neutral', variant: 'outline' }]"
    />

    <template v-else>
      <AppPanel v-for="entry in shown" :key="entry.system" flush>
        <template #header>
          <h2 class="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold text-highlighted">
            <NuxtLink :to="`/systems/${entry.system}`" class="font-mono hover:underline">{{ entry.system }}</NuxtLink>
            <span class="font-normal text-muted tabular-nums">
              {{ entry.sources.length }} listed<template v-if="filtering"> · {{ entry.visible.length }} shown</template>
            </span>
          </h2>
        </template>
        <template #actions>
          <span class="text-xs text-muted">{{ syncLabel(entry) }}</span>
        </template>

        <div class="flex flex-col">
          <div v-if="dockerUnavailable(entry.coverage)" class="p-4">
            <UAlert
              color="warning"
              variant="subtle"
              icon="i-lucide-container"
              title="Docker inventory unavailable · Set up sharing on host"
              :description="`${dockerUnavailable(entry.coverage)}${entry.sources.length ? ' Container states below may be out of date.' : ''}`"
            />
          </div>
          <div v-if="isHostOffline(entry) && hasRetainedHistory(entry)" class="px-4 pt-3">
            <UAlert
              color="warning"
              variant="subtle"
              icon="i-lucide-wifi-off"
              title="Agent offline · retained history available"
              :description="`${syncLabel(entry)}. You can still browse retained entries while the host is unreachable.`"
            />
          </div>
          <div v-if="journalUnavailable(entry.coverage)" class="p-4 pt-0">
            <UAlert
              color="warning"
              variant="subtle"
              icon="i-lucide-scroll-text"
              title="Journal inventory unavailable · Set up sharing on host"
              :description="journalUnavailable(entry.coverage)!"
            />
          </div>

          <p v-if="entry.syncedAt == null" class="p-4 text-sm text-muted">
            This agent hasn't reported log sources. Upgrade it, then choose sources on the host with
            <code class="font-mono">servomon-agent logs manage</code>.
          </p>
          <p v-else-if="!entry.sources.length && !dockerUnavailable(entry.coverage)" class="p-4 text-sm text-muted">
            The host lists no log sources. Choose some on the host with
            <code class="font-mono">servomon-agent logs manage</code>.
          </p>
          <p v-else-if="entry.sources.length && !entry.visible.length" class="p-4 text-sm text-muted">
            No sources match the filters.
          </p>
          <UTable
            v-else-if="entry.visible.length"
            :data="entry.visible"
            :columns="columns"
            :get-row-id="(row: LogSource) => row.id"
            :ui="{
              th: 'px-2.5 py-2.5 text-xs font-medium text-muted sm:px-4',
              td: 'px-2.5 py-2.5 sm:px-4',
              thead: 'bg-muted/60',
            }"
          >
            <template #collection-cell="{ row }">
              <LogCaptureControl
                :system="entry.system"
                :source="row.original"
                :synced-at="entry.syncedAt"
                compact
                @change="(selection: CaptureSelection) => setCapture(entry.system, row.original, selection)"
                @review-replacement="(targetId) => reviewReplacement(entry, row.original, targetId)"
                @access-requested="refresh"
              />
            </template>
            <template #logs-cell="{ row }">
              <UButton
                label="Logs"
                icon="i-lucide-scroll-text"
                color="neutral"
                variant="ghost"
                size="sm"
                :to="{ path: '/logs/browse', query: { system: entry.system, source: row.original.id } }"
                :aria-label="`Browse logs of ${row.original.name}`"
              />
            </template>
          </UTable>
        </div>
      </AppPanel>
    </template>
  </div>
</template>
