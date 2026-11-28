<script setup lang="ts">
import type { DropdownMenuItem } from "@nuxt/ui";
import LogAccessRequestControl from "./LogAccessRequestControl.vue";
import { useNow } from "~/composables/useFreshness";
import type { CaptureSelection, LogCapture, LogSource } from "~/composables/useLogSources";

// Collection mode of one source: requested mode vs host-applied state,
// countdown or continuous Always indicator, stop confirmation, replacement
// review, and the start actions the host grant allows.
const props = defineProps<{ system: string; source: LogSource; syncedAt?: number | null; compact?: boolean }>();
const emit = defineEmits<{ change: [selection: CaptureSelection]; reviewReplacement: [sourceId: string]; accessRequested: [] }>();

const now = useNow();
const LEASE_MS = 60_000;

const DURATION_LABEL: Record<number, string> = { 15: "15 min", 60: "1 hour", 240: "4 hours" };
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

const REASON = computed<Record<NonNullable<LogCapture["reason"]>, string>>(() =>
  props.source.kind === "journal"
    ? {
        unsupported: "This journal source can't be read back",
        missing: "The journal or unit was not found",
        denied: "The agent can't read the system journal",
        error: "The agent couldn't read this journal source",
      }
    : {
        unsupported: "The container's logging driver can't be read back",
        missing: "The container no longer exists",
        denied: "The agent can't read the Docker socket",
        error: "The agent couldn't read the container's logs",
      }
);

const hostOffline = computed(() => props.syncedAt != null && now.value - props.syncedAt > LEASE_MS);

const capture = computed(() => {
  const c = props.source.capture;
  return c && (c.until === null || c.until > now.value) ? c : null;
});

const justExpired = computed(() => {
  const c = props.source.capture;
  return Boolean(c && c.until !== null && c.until <= now.value);
});

const remaining = computed(() => {
  if (!capture.value || capture.value.until === null) return "";
  const minutes = Math.max(1, Math.ceil((capture.value.until - now.value) / 60_000));
  if (minutes < 60) return `${minutes} min left`;
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""} left`;
});

const applied = computed(() => {
  const c = capture.value;
  if (!c) return null;
  if (hostOffline.value) return { label: "Host offline · lease expired", color: "warning" as const };
  if (c.applied === "reading") {
    return {
      label: props.source.retainedEntries === 0 ? "Applied: Collecting · Quiet" : "Applied: Collecting",
      color: "success" as const,
    };
  }
  if (c.applied === "waiting") {
    return {
      label: props.source.kind === "journal" ? "Applied: Waiting for journal" : "Applied: Waiting for container",
      color: "info" as const,
    };
  }
  if (c.applied === "failed") return { label: REASON.value[c.reason ?? "error"], color: "error" as const };
  return { label: "Pending on host", color: "warning" as const };
});

const replaced = computed(() => props.source.lastCapture?.endReason === "replaced" || Boolean(props.source.replacedBy));
const endBadge = computed(() => {
  if (capture.value || props.source.stopPending || replaced.value) return null;
  const reason = justExpired.value ? "expired" : props.source.lastCapture?.endReason;
  if (reason === "revoked") return { label: "Permission lost · grant revoked", color: "warning" as const };
  if (reason === "expired") return { label: "Debug session expired", color: "neutral" as const };
  if (reason === "missing") {
    return {
      label: props.source.kind === "journal" ? "Capture stopped: journal source missing" : "Capture stopped: container missing",
      color: "warning" as const,
    };
  }
  if (props.source.replaces) return { label: "New replacement · Off", color: "info" as const };
  return null;
});

const debugItems = computed<DropdownMenuItem[]>(() =>
  props.source.debugMinutes.map((minutes) => ({
    label: `Debug for ${DURATION_LABEL[minutes] ?? `${minutes} min`}`,
    icon: "i-lucide-bug-play",
    onSelect: () => emit("change", minutes),
  })),
);
</script>

<template>
  <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
    <template v-if="capture">
      <span class="flex flex-col text-sm">
        <span v-if="capture.mode === 'always'" class="font-medium text-highlighted">Requested: Always</span>
        <span v-else class="font-medium text-highlighted">
          Requested: Debug · <span class="tabular-nums">{{ remaining }}</span>
        </span>
        <span v-if="capture.mode === 'always'" class="text-xs text-muted">Continuous across restarts</span>
        <span v-else-if="capture.until !== null" class="text-xs text-muted">Until {{ timeFormat.format(capture.until) }}</span>
      </span>
      <UBadge v-if="applied" :label="applied.label" :color="applied.color" variant="subtle" class="max-w-64 whitespace-normal" />
      <UBadge v-if="source.dropped > 0" :label="`${source.dropped} dropped`" color="warning" variant="outline" />
      <UBadge
        v-if="source.gaps.length > 0"
        :label="`${source.gaps.length} gap${source.gaps.length === 1 ? '' : 's'}`"
        color="warning"
        variant="outline"
      />
      <UButton
        label="Stop now"
        icon="i-lucide-square"
        color="error"
        variant="soft"
        size="sm"
        :aria-label="`Stop capturing ${source.name}`"
        @click="emit('change', null)"
      />
    </template>
    <template v-else>
      <span class="text-sm text-muted">Off</span>
      <UBadge v-if="source.stopPending" label="Stop pending on host" color="warning" variant="subtle" />
      <span v-else-if="replaced" class="flex flex-wrap items-center gap-1.5 text-xs font-medium text-warning">
        <span>Capture stopped: container replaced ·</span>
        <UButton
          label="Review replacement"
          color="warning"
          variant="subtle"
          size="xs"
          @click="emit('reviewReplacement', source.replacedBy ?? source.id)"
        />
      </span>
      <UBadge v-else-if="endBadge" :label="endBadge.label" :color="endBadge.color" variant="subtle" />
      <UBadge
        v-if="hostOffline && source.retainedEntries > 0"
        label="Offline · retained history"
        color="warning"
        variant="subtle"
      />
      <UBadge v-if="source.dropped > 0" :label="`${source.dropped} dropped`" color="warning" variant="outline" />
      <UBadge
        v-if="source.gaps.length > 0"
        :label="`${source.gaps.length} gap${source.gaps.length === 1 ? '' : 's'}`"
        color="warning"
        variant="outline"
      />
      <template v-if="source.state !== 'missing'">
        <UDropdownMenu v-if="debugItems.length" :items="debugItems" :content="{ align: 'start' }">
          <UButton
            label="Debug"
            icon="i-lucide-bug-play"
            trailing-icon="i-lucide-chevron-down"
            color="neutral"
            variant="outline"
            size="sm"
            :aria-label="`Start a debug capture of ${source.name}`"
          />
        </UDropdownMenu>
        <UButton
          v-if="source.allowAlways"
          label="Always"
          icon="i-lucide-play"
          color="neutral"
          variant="outline"
          size="sm"
          :aria-label="`Start Always capture of ${source.name}`"
          @click="emit('change', 'always')"
        />
        <span v-if="!debugItems.length && !source.allowAlways && !compact" class="text-xs text-muted">
          Host allows listing only
        </span>
      </template>
    </template>
    <LogAccessRequestControl
      v-if="source.requestDestination || source.accessRequest"
      :key="`${system}:${source.id}`"
      :system="system"
      :source="source"
      @requested="emit('accessRequested')"
    />
  </div>
</template>
