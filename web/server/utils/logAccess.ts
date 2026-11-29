import { createHash, randomUUID } from "node:crypto";
import type { H3Event } from "h3";

export function hashReviewCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

type AccessEvent = "log-access-requested" | "log-access-approved" | "log-access-denied" | "log-access-revoked";
type AccessAudit = {
  system: string;
  source: string;
  destination: string;
  request: string;
  agentId: string;
  operator?: string;
  decision?: "session" | "reusable" | "deny";
};

export async function auditLogAccess(event: AccessEvent, scope: AccessAudit): Promise<void> {
  const timestamp = Date.now();
  try {
    await useStorage("audit").setItem(`${timestamp}-${randomUUID()}`, { timestamp, event, ...scope });
  } catch {
    console.error("[logs] failed to append access audit event", event);
  }
}

export async function readAccessBody(event: H3Event): Promise<unknown> {
  setHeader(event, "Cache-Control", "no-store");
  return readBoundedJson(event, 2048, "Access request too large");
}

export async function readBoundedJson(event: H3Event, maxBytes: number, statusMessage: string): Promise<unknown> {
  if (Number(getHeader(event, "content-length")) > maxBytes) {
    throw createError({ statusCode: 413, statusMessage });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of event.node.req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw createError({ statusCode: 413, statusMessage });
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    return null;
  }
}
