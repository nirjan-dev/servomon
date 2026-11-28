<script setup lang="ts">
import { containerIdOf, useLogSources } from "~/composables/useLogSources";
import { ATTENTION_REASON, type AttentionFormat, type AttentionGroup, type AttentionNotification, type AttentionPage, type AttentionSettings } from "~/shared/logAttention";
import { PAGE_CONTENT } from "~/utils/layout";

const reviewed = ref(false);
const cursors = ref<(number | undefined)[]>([undefined]);
const before = computed(() => cursors.value.at(-1));
const page = ref<AttentionPage | null>(null);
const pageFailed = ref(false);
let request = 0;

async function refresh() {
  const id = ++request;
  try {
    const result = await $fetch<AttentionPage>("/api/logs/attention", { query: { acknowledged: reviewed.value, before: before.value }, timeout: 5_000 });
    if (id !== request) return;
    page.value = result;
    pageFailed.value = false;
  } catch {
    if (id === request) pageFailed.value = true;
  }
}
watch([reviewed, before], () => {
  page.value = null;
  pageFailed.value = false;
  void refresh();
});
function showReviewed(value: boolean) {
  reviewed.value = value;
  cursors.value = [undefined];
}
let timer: ReturnType<typeof setInterval>;
function refreshVisiblePage() {
  if (document.visibilityState === "visible") void refresh();
}
onMounted(() => {
  void refresh();
  timer = setInterval(refreshVisiblePage, 10_000);
  document.addEventListener("visibilitychange", refreshVisiblePage);
});
onUnmounted(() => {
  clearInterval(timer);
  document.removeEventListener("visibilitychange", refreshVisiblePage);
});

const heading = ref<HTMLElement>();
const acknowledging = ref<number | null>(null);
const toast = useToast();
async function acknowledge(group: AttentionGroup) {
  acknowledging.value = group.id;
  try {
    await $fetch("/api/logs/attention/acknowledge", { method: "POST", body: { id: group.id } });
    await refresh();
    await nextTick();
    heading.value?.focus();
  } catch {
    toast.add({ title: "Couldn't acknowledge group", color: "error" });
  } finally {
    acknowledging.value = null;
  }
}

const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const NOTIFICATION_LABEL: Record<AttentionNotification, string> = {
  off: "Critical log notifications off",
  "system-disabled": "1 notification suppressed: system alerts off",
  historical: "1 notification suppressed: historical or unverified occurrence",
  "rate-limited": "1 notification suppressed: system rate limit",
  attempted: "Notification attempted",
};

const { systems, failed: catalogFailed } = useLogSources();
const selectedSystem = ref<string>();
const settingsSystem = computed(() => systems.value.find((system) => system.system === selectedSystem.value) ?? systems.value[0]);
const systemItems = computed(() => systems.value.map(({ system }) => ({ label: system, value: system })));
const dockerItems = computed(() => settingsSystem.value?.sources
  .filter((source) => source.kind === "docker" && source.access !== "list")
  .map((source) => ({ label: `${source.name} (${containerIdOf(source.id).slice(0, 12)})`, value: source.id })) ?? []);
const selectedDocker = ref<string>();
const settings = ref<AttentionSettings | null>(null);
const settingsFailed = ref(false);
const saving = ref(false);
let settingsRequest = 0;
async function refreshSettings(system: string | undefined, clear = true) {
  const id = ++settingsRequest;
  settingsFailed.value = false;
  if (clear) settings.value = null;
  if (!system) return;
  try {
    const result = await $fetch<AttentionSettings>("/api/logs/attention/settings", { query: { system } });
    if (id === settingsRequest) settings.value = result;
  } catch {
    if (id === settingsRequest) settingsFailed.value = true;
  }
}
watch(() => settingsSystem.value?.system, (system) => {
  selectedDocker.value = undefined;
  void refreshSettings(system);
}, { immediate: true });

const formats = [{ label: "Off", value: "off" }, { label: "JSON level", value: "json" }, { label: "logfmt level", value: "logfmt" }];
async function save(patch: { notifications: boolean } | { source: string; format: AttentionFormat }) {
  const system = settingsSystem.value?.system;
  if (!system || saving.value) return;
  saving.value = true;
  try {
    await $fetch("/api/logs/attention/settings", { method: "PUT", body: { system, ...patch } });
  } catch {
    toast.add({ title: "Couldn't save attention settings", color: "error" });
  } finally {
    if (system === settingsSystem.value?.system) await refreshSettings(system, false);
    saving.value = false;
  }
}
</script>

<template>
  <div :class="PAGE_CONTENT">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 ref="heading" tabindex="-1" class="text-base font-semibold text-highlighted">{{ reviewed ? "Acknowledged groups" : "Needs attention" }}</h2>
      <div class="flex flex-wrap gap-1" role="group" aria-label="Group review state">
        <UButton label="Unacknowledged" color="neutral" :variant="reviewed ? 'ghost' : 'outline'" :aria-pressed="!reviewed" @click="showReviewed(false)" />
        <UButton label="Acknowledged" color="neutral" :variant="reviewed ? 'outline' : 'ghost'" :aria-pressed="reviewed" @click="showReviewed(true)" />
      </div>
    </div>
    <p class="text-sm text-muted">Acknowledging marks a group reviewed for everyone. It does not delete evidence or mean the issue recovered.</p>

    <UAlert v-if="pageFailed" color="error" title="Couldn't load attention groups" :actions="[{ label: 'Retry', onClick: refresh }]" />
    <USkeleton v-else-if="!page" class="h-28 w-full" />
    <UEmpty v-else-if="!page.groups.length" icon="i-lucide-circle-check" :title="reviewed ? 'No acknowledged groups retained' : 'No groups need review'" />
    <ul v-else class="space-y-2" aria-label="Critical log groups">
      <li v-for="group in page.groups" :key="group.id">
        <AppPanel>
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 space-y-1">
              <h3 class="font-medium break-all text-highlighted">{{ group.sourceName }} <span class="font-normal text-muted">· {{ group.system }}</span></h3>
              <p class="text-sm">{{ ATTENTION_REASON[group.rule] }} <span v-if="group.code" class="break-all text-muted">· {{ group.code }}</span></p>
              <p class="text-sm text-muted">{{ group.count }} {{ group.count === 1 ? "occurrence" : "occurrences" }} · {{ NOTIFICATION_LABEL[group.notification] }}</p>
              <dl class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                <div> <dt class="inline font-medium">First seen:</dt> <dd class="inline">{{ dates.format(group.firstSeen) }}</dd> </div>
                <div> <dt class="inline font-medium">Last seen:</dt> <dd class="inline">{{ dates.format(group.lastSeen) }}</dd> </div>
              </dl>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <UButton v-if="group.evidence !== null" label="View context" color="neutral" variant="outline" size="sm"
                :to="{ path: '/logs/browse', query: { system: group.system, source: group.source, range: '24h', around: group.evidence } }" />
              <span v-else class="text-sm text-muted">Evidence no longer retained</span>
              <UButton v-if="!reviewed" label="Acknowledge" color="neutral" variant="soft" size="sm" :loading="acknowledging === group.id"
                :disabled="acknowledging !== null" @click="acknowledge(group)" />
            </div>
          </div>
        </AppPanel>
      </li>
    </ul>
    <div v-if="before !== undefined || page?.older" class="flex gap-2">
      <UButton label="Newer groups" color="neutral" variant="outline" :disabled="before === undefined" @click="cursors.pop()" />
      <UButton label="Older groups" color="neutral" variant="outline" :disabled="!page?.older" @click="page?.older && cursors.push(page.older)" />
    </div>

    <AppPanel>
      <details>
        <summary class="cursor-pointer font-medium text-highlighted">Attention settings</summary>
        <div class="mt-3 space-y-4 text-sm">
          <p class="text-muted">Captured journal priorities 0–2 always group. Docker groups only exact fatal or critical levels in the configured format. Neither option starts capture.</p>
          <USelect :model-value="settingsSystem?.system" :items="systemItems" aria-label="Settings system" placeholder="Select an enrolled system" class="w-full sm:w-60"
            :disabled="saving || !systemItems.length" @update:model-value="selectedSystem = $event" />
          <p v-if="catalogFailed || settingsFailed" role="alert" class="text-error">
            Couldn't load attention settings.
            <UButton v-if="settingsFailed" label="Retry" color="neutral" variant="link" @click="refreshSettings(settingsSystem?.system)" />
          </p>
          <template v-else-if="settings">
            <div class="space-y-1">
              <USwitch :model-value="settings.notifications" label="Send critical log notifications" :disabled="saving"
                @update:model-value="save({ notifications: $event })" />
              <p class="text-muted">Uses configured push and Discord only if system Alerts are on. Sends no log text, at most once per system every 15 minutes.</p>
            </div>
            <div v-if="dockerItems.length" class="flex flex-wrap gap-2">
              <USelect v-model="selectedDocker" :items="dockerItems" aria-label="Docker source" placeholder="Select a Docker source" class="w-full sm:w-60" :disabled="saving" />
              <USelect v-if="selectedDocker && dockerItems.some((item) => item.value === selectedDocker)" :model-value="settings.formats[selectedDocker] ?? 'off'"
                :items="formats" aria-label="Docker critical log format" :disabled="saving" class="w-full sm:w-40" @update:model-value="save({ source: selectedDocker!, format: $event })" />
            </div>
          </template>
        </div>
      </details>
    </AppPanel>
  </div>
</template>
