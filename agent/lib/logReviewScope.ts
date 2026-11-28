import { createHash } from "node:crypto";
import { canonicalLogDestination } from "../../shared/lib/logAccess.ts";

export type ReviewScope = { destination: string; enrollment: string };
export type HostApproval = ReviewScope & { request: string; handle?: string } & (
  | { decision: "session"; deadline: number }
  | { decision: "reusable" }
);

export function reviewScope(serverUrl: string, token: string): ReviewScope | null {
  const destination = canonicalLogDestination(serverUrl);
  if (!destination || !token) return null;
  return { destination, enrollment: createHash("sha256").update(token).digest("hex") };
}

export function approvalInScope(approval?: HostApproval, scope?: ReviewScope | null): HostApproval | undefined {
  if (!approval || !scope || approval.destination !== scope.destination || approval.enrollment !== scope.enrollment) return;
  if (approval.decision === "reusable" || (approval.decision === "session" && Number.isFinite(approval.deadline))) return approval;
}
