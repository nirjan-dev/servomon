import { createHash } from "node:crypto";
import { canonicalLogDestination } from "../../web/shared/logAccess.ts";

export type ReviewScope = { destination: string; enrollment: string };
/** Null fields are allowed only for grants explicitly shared before enrollment. */
export type DirectGrantScope = { destination: string | null; enrollment: string | null };
export type HostApproval = ReviewScope & { request: string; handle?: string } & (
  | { decision: "session"; deadline: number }
  | { decision: "reusable" }
);

export function directGrantScope(serverUrl: string | null, token: string | null): DirectGrantScope {
  return {
    destination: serverUrl ? canonicalLogDestination(serverUrl) : null,
    enrollment: token ? createHash("sha256").update(token).digest("hex") : null,
  };
}

export function reviewScope(serverUrl: string, token: string): ReviewScope | null {
  const { destination, enrollment } = directGrantScope(serverUrl, token);
  return destination && enrollment ? { destination, enrollment } : null;
}

export function sameLogScope(grant?: DirectGrantScope, scope?: ReviewScope | null): boolean {
  return !!grant && !!scope && grant.destination === scope.destination && grant.enrollment === scope.enrollment;
}

export function pendingGrantMatches(grant: DirectGrantScope | undefined, scope: DirectGrantScope): boolean {
  return !!grant && (grant.enrollment === null || grant.destination === null) &&
    (grant.destination === null || grant.destination === scope.destination) &&
    (grant.enrollment === null || grant.enrollment === scope.enrollment);
}

export function approvalInScope(approval?: HostApproval, scope?: ReviewScope | null): HostApproval | undefined {
  if (!approval || !sameLogScope(approval, scope)) return;
  if (approval.decision === "reusable" || (approval.decision === "session" && Number.isFinite(approval.deadline))) return approval;
}
