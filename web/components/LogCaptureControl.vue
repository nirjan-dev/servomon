<script setup lang="ts">
import type { DropdownMenuItem } from "@nuxt/ui";
import { useNow } from "~/composables/useFreshness";
import type { LogCapture, LogSource } from "~/composables/useLogSources";

// Collection mode of one source: what was requested, what the host applied,
// the countdown, and the actions the host grant allows (Debug for 15 min /
// 1 h / 4 h, Stop now). Used in Sources rows and the Browse header.
const props = defineProps<{ system: string; source: LogSource; compact?: boolean }>();
const emit = defineEmits<{ change: [minutes: number | null] }>();

const now = useNow();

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

const capture = computed(() => {
  const c = props.source.capture;
  return c && c.until > now.value ? c : null;
});

const remaining = computed(() => {
  if (!capture.value) return "";
  const minutes = Math.max(1, Math.ceil((capture.value.until - now.value) / 60_000));
  if (minutes < 60) return `${minutes} min left`;
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""} left`;
});

const applied = computed(() => {
  const c = capture.value;
  if (!c) return null;
  if (c.applied === "reading") return { label: "Collecting", color: "success" as const };
  if (c.applied === "waiting") return { label: props.source.kind === "journal" ? "Waiting for journal" : "Waiting for container", color: "info" as const };
  if (c.applied === "failed") return { label: c.reason ? REASON.value[c.reason] : REASON.value.error, color: "error" as const };
  return { label: "Pending on host", color: "warning" as const };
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
        <span class="font-medium text-highlighted">
          Debug · <span class="tabular-nums">{{ remaining }}</span>
        </span>
        <span class="text-xs text-muted">Until {{ timeFormat.format(capture.until) }}</span>
      </span>
      <UBadge v-if="applied" :label="applied.label" :color="applied.color" variant="subtle" class="max-w-64 whitespace-normal" />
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
      <span v-else-if="!compact" class="text-xs text-muted">Host allows listing only</span>
    </template>
  </div>
</template>
