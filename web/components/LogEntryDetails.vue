<script setup lang="ts">
import type { LogEntry } from "~/composables/useLogEntries";
import { containerIdOf } from "~/composables/useLogSources";

// Expanded view of one captured entry: the full retained message (rendered
// as escaped text, never HTML) and its metadata.
const props = defineProps<{ entry: LogEntry; surroundingAction?: boolean }>();
const emit = defineEmits<{ surrounding: [] }>();

const format = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const STREAM_LABEL = { stdout: "stdout", stderr: "stderr", tty: "TTY (stdout and stderr combined)" } as const;

const details = computed<[string, string][]>(() => [
  ["Source", props.entry.sourceName ?? "—"],
  ["Container ID", containerIdOf(props.entry.source)],
  ["Stream", STREAM_LABEL[props.entry.stream]],
  ["Severity", props.entry.severity === "unknown" ? "Unknown (no structured level)" : props.entry.severity],
  ["Source time", props.entry.time === null ? "Not reported" : format.format(props.entry.time)],
  ["Received", format.format(props.entry.receivedAt)],
]);
</script>

<template>
  <div class="flex flex-col gap-3 py-1">
    <pre class="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/50 p-3 font-mono text-xs text-highlighted">{{ entry.message }}</pre>
    <p v-if="entry.truncated" class="text-xs text-warning">
      Truncated: the original line was longer than the 8 KiB kept per entry.
    </p>
    <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
      <template v-for="[label, value] in details" :key="label">
        <dt class="text-muted">{{ label }}</dt>
        <dd class="min-w-0 break-all font-mono text-default">{{ value }}</dd>
      </template>
    </dl>
    <div v-if="surroundingAction">
      <UButton
        label="Show surrounding entries"
        icon="i-lucide-list-collapse"
        color="neutral"
        variant="outline"
        size="sm"
        @click="emit('surrounding')"
      />
    </div>
  </div>
</template>
