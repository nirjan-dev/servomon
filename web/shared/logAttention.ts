export const ATTENTION_REASON = {
  "journal-emergency": "Journal priority 0 (emergency)",
  "journal-alert": "Journal priority 1 (alert)",
  "journal-critical": "Journal priority 2 (critical)",
  "docker-fatal": "Structured Docker level: fatal",
  "docker-critical": "Structured Docker level: critical",
} as const;

export type AttentionRule = keyof typeof ATTENTION_REASON;
export type AttentionFormat = "off" | "json" | "logfmt";
export type AttentionNotification = "off" | "system-disabled" | "historical" | "rate-limited" | "attempted";
export type AttentionSummary = { groups: number; systems: number };
export type AttentionGroup = {
  id: number;
  system: string;
  source: string;
  sourceName: string;
  rule: AttentionRule;
  code: string | null;
  firstSeen: number;
  lastSeen: number;
  count: number;
  evidence: number | null;
  acknowledgedAt: number | null;
  notification: AttentionNotification;
};
export type AttentionPage = { groups: AttentionGroup[]; older: number | null };
export type AttentionSettings = { notifications: boolean; formats: Partial<Record<string, Exclude<AttentionFormat, "off">>> };
