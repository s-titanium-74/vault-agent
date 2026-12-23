import {
  PCloudDiffPageError,
  pcloudDiffFailureCause,
  type PCloudDiffFailureCause,
  type SourceError,
} from "@vault-agent/core/portable";

const codes = [
  "FILE_LIMIT",
  "COMPARE_CHUNK_LIMIT",
  "COMPARE_BYTE_LIMIT",
  "CHANGED_CHUNK_LIMIT",
  "BYTE_LIMIT",
  "STATEMENT_LIMIT",
  "ROW_SIZE_LIMIT",
  "INDEX_SIZE_LIMIT",
  "LINK_INPUT_CHANGED",
  "LINK_TARGET_AFFECTED",
  "LINK_LOOKUP_LIMIT",
  "MEMBERSHIP_CHANGED",
  "SCOPE_CHANGED",
  "VERSION_MISMATCH",
  "INDEX_INCOMPATIBLE",
  "BASELINE_UNAVAILABLE",
  "BASELINE_EXPIRED",
  "DIFF_UNAVAILABLE",
  "DIFF_TIMEOUT",
  "DIFF_RATE_LIMITED",
  "DIFF_PROVIDER_ERROR",
  "DIFF_PERMISSION_DENIED",
  "DIFF_RETRY",
  "DIFF_INVALID",
  "DIFF_EVENT_LIMIT",
  "DIFF_RESPONSE_LIMIT",
  "DIFF_FOLDER_LIMIT",
  "EVENTS_UNSUPPORTED",
  "SOURCE_CHANGED",
  "DEADLINE",
  "PREVIOUS_JOB_INCOMPLETE",
  "PREVIOUS_DELTA_FAILED",
  "REBUILD_REQUESTED",
  "PARTIAL_NOTE_CHANGED",
  "FILE_UNSTABLE",
  "SOURCE_MEMBERSHIP_CHANGED",
  "REOBSERVATION_CHANGED",
  "REOBSERVATION_LIMIT",
  "REPAIR_UNAVAILABLE",
] as const;
const stages = [
  "detection",
  "scanning",
  "planning",
  "pcloud_selective",
  "delta_files",
  "delta_prepare",
  "validating",
  "publishing",
  "files",
  "pcloud_repair_scan",
] as const;

/** Fixed, content-free explanation for leaving an update path. */
export type FallbackReason = {
  code: (typeof codes)[number];
  observed?: number;
  limit?: number;
};
export type PCloudTransition = FallbackReason & {
  from: "selective" | "scan";
  to: "scan" | "rebuild";
  stage: string;
};

export const fallback = (
  code: FallbackReason["code"],
  observed?: number,
  limit?: number,
): FallbackReason => ({
  code,
  ...(observed === undefined ? {} : { observed }),
  ...(limit === undefined ? {} : { limit }),
});

const causeCodes: Record<PCloudDiffFailureCause, FallbackReason["code"]> = {
  permission_denied: "DIFF_PERMISSION_DENIED",
  rate_limited: "DIFF_RATE_LIMITED",
  timeout: "DIFF_TIMEOUT",
  provider_error: "DIFF_PROVIDER_ERROR",
  source_changed: "SOURCE_CHANGED",
  invalid: "DIFF_INVALID",
};
export const causeFallback = (cause: PCloudDiffFailureCause) =>
  fallback(causeCodes[cause]);

const pageCodes = {
  event_limit: "DIFF_EVENT_LIMIT",
  response_limit: "DIFF_RESPONSE_LIMIT",
  folder_limit: "DIFF_FOLDER_LIMIT",
  unsupported: "EVENTS_UNSUPPORTED",
} as const;
/** Describe a failed provider read or an unusable change page. */
export const sourceFallback = (error: SourceError) =>
  error instanceof PCloudDiffPageError
    ? fallback(pageCodes[error.reason], error.observed, error.limit)
    : causeFallback(pcloudDiffFailureCause(error));

/** Admit only known values from persisted job data into logs. */
export function loggedTransitions(value: unknown): PCloudTransition[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: Partial<PCloudTransition> | null) => {
    const code = codes.find((known) => known === item?.code);
    const stage = stages.find((known) => known === item?.stage);
    if (
      !item ||
      !code ||
      !stage ||
      (item.from !== "selective" && item.from !== "scan") ||
      (item.to !== "scan" && item.to !== "rebuild")
    )
      return [];
    const count = (n: unknown) =>
      Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : undefined;
    return [
      {
        from: item.from,
        to: item.to,
        stage,
        ...fallback(code, count(item.observed), count(item.limit)),
      },
    ];
  });
}
