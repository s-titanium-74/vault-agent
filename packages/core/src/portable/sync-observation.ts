export type SyncReason =
  | "diff_unavailable"
  | "no_changes"
  | "outside_scope"
  | "apply_diff"
  | "full_verification"
  | "deferred"
  | "resume";

export interface SyncObservation {
  reason: SyncReason;
  result: "unchanged" | "completed" | "in_progress" | "deferred" | "failed";
}
