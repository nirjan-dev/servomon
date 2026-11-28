<script setup lang="ts">
import { copiedLogOutput, LOG_AUDIENCE, LOG_RETENTION } from "../shared/logAccess";
import { useNow } from "~/composables/useFreshness";
import type { LogSource } from "~/composables/useLogSources";

const props = defineProps<{ system: string; source: LogSource }>();
const emit = defineEmits<{ requested: [] }>();
const now = useNow();
const open = ref(false);
const busy = ref(false);
const failure = ref("");
const issued = ref<{ code: string; expiresAt: number } | null>(null);
const format = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function timeLabel(value: number) {
  return format.format(value);
}

const status = computed(() => {
  const request = props.source.accessRequest;
  if (issued.value && request?.expiresAt !== issued.value.expiresAt) return issued.value.expiresAt > now.value ? "pending" : "expired";
  if (!request) return null;
  if ((request.status === "pending" || (request.status === "approved-reusable" && !request.active)) && request.expiresAt <= now.value) {
    return "expired";
  }
  if (request.status === "approved-session" && request.until != null && request.until <= now.value) return "expired";
  return request.status;
});
const canRequest = computed(() => props.source.access === "list" && props.source.state !== "missing" &&
  props.source.requestEnrollment && props.source.requestDestination &&
  (status.value === null || status.value === "expired" || status.value === "denied" || status.value === "revoked"));
const labels = {
  pending: "Awaiting host approval",
  denied: "Host denied access",
  expired: "Access request or approval expired",
  revoked: "Host revoked access",
  "approved-session": "Approved: one session",
  "approved-reusable": "Approved: future captures",
};
const target = shallowRef<{ system: string; source: string; destination: string; enrollment: string; name: string; kind: LogSource["kind"] }>();
watch(open, (value) => {
  if (!value) {
    issued.value = null;
    failure.value = "";
    target.value = undefined;
    return;
  }
  const source = props.source;
  if (source.requestEnrollment && source.requestDestination) {
    target.value = {
      system: props.system, source: source.id, name: source.name, kind: source.kind,
      enrollment: source.requestEnrollment, destination: source.requestDestination,
    };
  }
});

async function requestAccess() {
  if (!target.value || busy.value) return;
  busy.value = true;
  failure.value = "";
  const { system, source, destination, enrollment } = target.value;
  try {
    issued.value = await $fetch<{ code: string; expiresAt: number }>("/api/logs/access-requests", {
      method: "POST", body: { system, source, destination, enrollment },
    });
  } catch (error) {
    failure.value = error instanceof Error && "statusMessage" in error ? String(error.statusMessage) : "Could not request access";
  } finally {
    busy.value = false;
    emit("requested");
  }
}
</script>

<template>
  <span v-if="status" role="status" class="inline-flex max-w-64 flex-wrap items-center gap-1.5">
    <UBadge :label="labels[status]" :color="status.startsWith('approved-') ? 'success' : status === 'pending' ? 'warning' : 'neutral'" variant="subtle" />
    <span v-if="status === 'pending' && (issued || source.accessRequest)" class="text-xs text-muted">
      Code expires {{ timeLabel((issued ?? source.accessRequest)!.expiresAt) }}
    </span>
    <span v-else-if="status.startsWith('approved-') && !source.accessRequest?.active" class="text-xs text-muted">Waiting for host sync</span>
    <span v-else-if="status === 'approved-session' && !source.capture" class="text-xs text-muted">Session ended; cannot be restarted</span>
  </span>
  <UModal
    v-if="canRequest || open"
    v-model:open="open"
    :dismissible="!busy"
    :close="!busy"
    title="Request log access"
    description="Only someone reviewing this request on the enrolled host can approve it."
  >
    <UButton label="Request access" icon="i-lucide-key-round" color="neutral" variant="outline" size="sm" />
    <template #body>
      <div v-if="issued && status === 'pending'" class="space-y-3">
        <p role="status" class="font-medium text-highlighted">Awaiting host approval</p>
        <p class="text-sm">Give this single-use command to the host owner. It expires {{ timeLabel(issued.expiresAt) }}. No logs are copied while approval is pending.</p>
        <pre class="whitespace-pre-wrap break-all rounded-md bg-elevated p-3 text-xs"><code>servomon-agent logs review {{ issued.code }}</code></pre>
        <p class="text-xs text-muted">Copy the command now. The code is not shown again after closing this dialog.</p>
      </div>
      <p v-else-if="issued && status" role="status" class="text-sm">{{ labels[status] }}</p>
      <dl v-else-if="target" class="space-y-3 text-sm">
        <div><dt class="font-medium">Source on {{ target.system }}</dt><dd>{{ target.name }} <code class="break-all text-xs">{{ target.source }}</code></dd></div>
        <div><dt class="font-medium">What will be copied if approved and capturing</dt><dd>{{ copiedLogOutput(target.kind, target.source) }}. No earlier log history is copied. Application output may contain secrets.</dd></div>
        <div><dt class="font-medium">Destination</dt><dd class="break-all">{{ target.destination }}</dd></div>
        <div><dt class="font-medium">Audience</dt><dd>{{ LOG_AUDIENCE }}.</dd></div>
        <div><dt class="font-medium">Retention</dt><dd>{{ LOG_RETENTION }}. Stopping capture does not remove retained logs.</dd></div>
      </dl>
      <p v-if="!issued && target" class="mt-3 text-sm text-muted">The host can start one 15-minute Debug session, allow future captures without starting one, or deny the request.</p>
      <p v-if="failure" role="alert" class="mt-3 text-sm text-error">{{ failure }}</p>
    </template>
    <template #footer>
      <UButton :label="issued ? 'Close' : 'Cancel'" :disabled="busy" color="neutral" variant="outline" @click="open = false" />
      <UButton v-if="!issued" label="Send access request" :loading="busy" :disabled="!target" @click="requestAccess" />
    </template>
  </UModal>
</template>
