import { z } from "zod";
import { ATTENTION_REASON } from "../../../shared/logAttention";
import { getAgent } from "../../utils/agentStore";
import { sendAlert } from "../../utils/alerts";
import type { AgentPrincipal } from "../../utils/auth";
import { SOURCE_ID } from "../../utils/logSources";
import { LogStoragePressure, LogStoreBusy, logStore } from "../../utils/logStore";
import { getSystemConfig } from "../../utils/metricsStore";

// Agent-only (middleware): one bounded batch of records captured for an
// active session of this agent. The batch ID makes retries idempotent: a
// batch already committed is acknowledged without storing it again. Batches
// for sessions that were stopped, expired, revoked or belong to another agent
// or source get 409 and nothing is stored. Never touches metric freshness.
const MAX_BATCH_BYTES = 64 * 1024;
const MAX_MESSAGE_BYTES = 8 * 1024;

const SEVERITIES = ["emergency", "alert", "critical", "error", "warning", "notice", "info", "debug", "unknown"] as const;

const PRINTABLE = /^[^\u0000-\u001f\u007f-\u009f]+$/;
const BOOT_ID = /^[0-9a-f]{32}$/;
const MESSAGE_ID = /^[0-9a-f]{32}$/;

const metaSchema = z
  .object({
    unit: z.string().min(1).max(128).regex(PRINTABLE).nullable(),
    boot: z.string().regex(BOOT_ID).nullable(),
    priority: z.number().int().min(0).max(7).nullable(),
    messageId: z.string().regex(MESSAGE_ID).nullable().optional(),
  })
  .strict();

const recordSchema = z
  .object({
    time: z.number().int().nonnegative().nullable(),
    stream: z.enum(["stdout", "stderr", "tty", "journal", "kernel"]),
    severity: z.enum(SEVERITIES),
    message: z.string().refine((m) => Buffer.byteLength(m) <= MAX_MESSAGE_BYTES),
    truncated: z.boolean(),
    meta: metaSchema.optional(),
    // Native reader position, never interpreted as application text or shown in Browse.
    position: z.string().max(256).regex(PRINTABLE).optional(),
    historical: z.boolean().optional(),
  })
  .strict();

const batchSchema = z
  .object({
    batch: z.string().uuid(),
    session: z.string().uuid(),
    source: z.string().regex(SOURCE_ID),
    /** Records the agent had to drop before this batch (queue full). */
    dropped: z.number().int().nonnegative().max(1e9),
    /** Known or unverifiable gap before this batch (expired lease, rotated/expired cursor). */
    gap: z.union([z.boolean(), z.enum(["cursor", "lease", "reset"])]).optional(),
    records: z.array(recordSchema).min(1).max(1000),
  })
  .strict()
  .refine((batch) => !batch.source.startsWith("docker:") || batch.records.every(
    (record) => !record.position || /^\d{1,25}:[1-9]\d{0,14}$/.test(record.position),
  ));

// Terminal control sequences (CSI/OSC) and other control characters except tab and newline.
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export default defineEventHandler(async (event) => {
  const agent = event.context.agent as AgentPrincipal | undefined;
  if (!agent) throw createError({ statusCode: 401, statusMessage: "Authentication required" });

  const declared = Number(getHeader(event, "content-length") ?? 0);
  if (declared > MAX_BATCH_BYTES) throw createError({ statusCode: 413, statusMessage: "Batch too large" });
  const raw = (await readRawBody(event, "utf8")) ?? "";
  if (Buffer.byteLength(raw) > MAX_BATCH_BYTES) throw createError({ statusCode: 413, statusMessage: "Batch too large" });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw createError({ statusCode: 400, statusMessage: "Invalid batch" });
  }
  const parsed = batchSchema.safeParse(body);
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: "Invalid batch" });
  // A request authenticated just before its agent was removed must not write.
  if (!(await getAgent(agent.agentId))) throw createError({ statusCode: 401, statusMessage: "Authentication required" });

  const records = parsed.data.records.map((r) => {
    const message = r.message.replace(ESCAPES, "");
    return { ...r, message, bytes: Buffer.byteLength(message) };
  });
  let result;
  try {
    const gap = parsed.data.gap === true ? "cursor" : parsed.data.gap || null;
    // Failure reading notification preferences must not interrupt collection.
    const allowSystemAlerts = await getSystemConfig(agent.system).then((config) => config?.enableAlerts !== false, () => false);
    result = await logStore.ingest({ ...parsed.data, gap, agentId: agent.agentId, allowSystemAlerts, records });
  } catch (error) {
    if (error instanceof LogStoreBusy) throw createError({ statusCode: 503, statusMessage: "Log store busy" });
    throw error;
  }
  if (result.status === "inactive") throw createError({ statusCode: 409, statusMessage: "Capture session is not active" });
  if (result.status === "pressure") throw new LogStoragePressure(result.pressure);
  if (result.status === "accepted" && result.notification) {
    const { system, rule, count } = result.notification;
    // Reservation committed with log evidence. Delivery is best effort, off
    // the ACK path; retries never dispatch an already committed reservation.
    event.waitUntil(sendAlert(system, `Critical logs on ${system}: ${ATTENTION_REASON[rule]} (${count} ${count === 1 ? "event" : "events"})`, { criticalLogs: true }));
  }
  setHeader(event, "Cache-Control", "no-store");
  return {
    accepted: result.accepted,
    duplicate: result.status === "duplicate",
    ...(result.status === "accepted" && result.storageDropped > 0 ? { storageDropped: result.storageDropped } : {}),
  };
});
