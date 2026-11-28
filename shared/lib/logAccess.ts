export const REVIEW_CODE = /^[a-f0-9]{32}$/;
export const SESSION_APPROVAL_MS = 15 * 60_000;
export const LOG_AUDIENCE = "All Servomon operators at this destination";
export const LOG_RETENTION = "Up to 24 hours after receipt; storage limits can shorten this";

export function canonicalLogDestination(value: string): string | null {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    const destination = url.href.replace(/\/+$/, "");
    return destination.length <= 512 ? destination : null;
  } catch {
    return null;
  }
}

export function copiedLogOutput(kind: "docker" | "journal", source: string): string {
  if (kind === "docker") return "This exact container’s stdout/stderr (combined for TTY), with timestamps, stream, severity and truncation flags";
  const output = source.endsWith("/kernel") ? "Kernel journal warnings and worse" : "This exact systemd unit’s journal messages (excluding Docker container entries)";
  return `${output}, with timestamps, priority, unit, boot ID, message ID when present and truncation flags`;
}
