<script setup lang="ts">
import type { LogEntry } from "~/composables/useLogEntries";
import { containerIdOf } from "~/composables/useLogSources";

// Expanded view of one captured entry: the full retained message (rendered
// as escaped text, never HTML) and its metadata.
const props = defineProps<{ entry: LogEntry; surroundingAction?: boolean }>();
const emit = defineEmits<{ surrounding: [] }>();

const format = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const STREAM_LABEL = {
  stdout: "stdout",
  stderr: "stderr",
  tty: "TTY (stdout and stderr combined)",
  journal: "System journal",
  kernel: "Kernel",
} as const;

const PRIORITY_LABEL: Record<number, string> = {
  0: "0 (emergency)",
  1: "1 (alert)",
  2: "2 (critical)",
  3: "3 (error)",
  4: "4 (warning)",
  5: "5 (notice)",
  6: "6 (info)",
  7: "7 (debug)",
};

const details = computed<[string, string][]>(() => {
  const e = props.entry;
  const isJournal = e.source.startsWith("journal:") || e.stream === "journal" || e.stream === "kernel";
  if (isJournal) {
    const unit = e.meta?.unit ?? containerIdOf(e.source);
    const boot = e.meta?.boot ?? "Not reported";
    const p = e.meta?.priority;
    const priority = typeof p === "number" && Object.hasOwn(PRIORITY_LABEL, p) ? PRIORITY_LABEL[p]! : "Unknown";
    return [
      ["Source", e.sourceName ?? unit],
      ["Unit", unit],
      ["Boot ID", boot],
      ["Priority", priority],
      ["Stream", STREAM_LABEL[e.stream]],
      ["Severity", e.severity === "unknown" ? "Unknown" : e.severity],
      ["Source time", e.time === null ? "Not reported" : format.format(e.time)],
      ["Received", format.format(e.receivedAt)],
    ];
  }
  return [
    ["Source", e.sourceName ?? "—"],
    ["Container ID", containerIdOf(e.source)],
    ["Stream", STREAM_LABEL[e.stream]],
    ["Severity", e.severity === "unknown" ? "Unknown (no structured level)" : e.severity],
    ["Source time", e.time === null ? "Not reported" : format.format(e.time)],
    ["Received", format.format(e.receivedAt)],
  ];
});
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
