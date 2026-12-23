import { isPCloudDiffCursor } from "./pcloud.js";
import { SourceError } from "./source-policy.js";

const minute = 60_000;
const day = 24 * 60 * minute;
/** Consecutive temporary failures reported as "not checked" before a scan. */
const DEFERRED_FAILURES = 2;
const RETRY_MINUTES = [1, 5, 15, 30, 60];

export interface PCloudDiffBaseline {
  cursor: string;
  scope: string;
  captured_at: number;
}

export type PCloudDiffFailureCause =
  | "permission_denied"
  | "rate_limited"
  | "timeout"
  | "provider_error"
  | "source_changed"
  | "invalid";

/** Classify a provider failure without retaining its message. */
export function pcloudDiffFailureCause(
  error: SourceError,
): PCloudDiffFailureCause {
  switch (error.code) {
    case "SOURCE_DIFF_PERMISSION_DENIED":
    case "SOURCE_AUTH_FAILED":
      return "permission_denied";
    case "SOURCE_RATE_LIMITED":
      return "rate_limited";
    case "SOURCE_TEMPORARY_UNAVAILABLE":
      return error.timedOut ? "timeout" : "provider_error";
    case "SOURCE_REVISION_MISMATCH":
    case "SOURCE_NOT_FOUND":
      return "source_changed";
    default:
      return "invalid";
  }
}

export interface PCloudDiffFailure {
  scope: string;
  cause: PCloudDiffFailureCause;
  reason: "permission_denied" | "temporary_failure";
  attempts: number;
  delayMs: number;
}

export interface PCloudDiffRetry extends Omit<
  PCloudDiffFailure,
  "delayMs" | "cause"
> {
  retry_at: number;
}

export function schedulePCloudDiffRetry({
  scope,
  reason,
  attempts,
  delayMs,
}: PCloudDiffFailure): PCloudDiffRetry {
  return { scope, reason, attempts, retry_at: Date.now() + delayMs };
}

export interface PCloudDiffProbe {
  result: "unchanged" | "changed" | "deferred";
  reason:
    | PCloudDiffRetry["reason"]
    | "disabled"
    | "uninitialized"
    | "full_verification"
    | "scope_changed"
    | "deadline"
    | "head_changed"
    | "head_unchanged";
  pages: number;
  files: number;
  retryAt?: number;
  nextHead?: string;
  /** With a deferred result, persist it and keep the baseline. */
  failure?: PCloudDiffFailure;
  /** The head is readable again, so an earlier retry record is obsolete. */
  recovered?: true;
}

export function pcloudFullVerificationDue(capturedAt: number) {
  return capturedAt + day;
}

export function freshPCloudDiffBaseline(baseline: PCloudDiffBaseline) {
  const now = Date.now();
  return (
    Number.isSafeInteger(baseline.captured_at) &&
    now >= baseline.captured_at &&
    now < pcloudFullVerificationDue(baseline.captured_at)
  );
}

type ReadHead = (signal?: AbortSignal) => Promise<string>;

async function readHead(
  read: ReadHead,
  scope: string,
  previous: PCloudDiffRetry | null,
  firstAttempt: number,
  signal?: AbortSignal,
): Promise<
  | { baseline: PCloudDiffBaseline; failure: null }
  | { baseline: null; failure: PCloudDiffFailure }
> {
  const captured_at = Date.now();
  let cause: PCloudDiffFailureCause = "invalid";
  let providerDelay = 0;
  try {
    const cursor = await read(signal);
    if (isPCloudDiffCursor(cursor))
      return { baseline: { cursor, scope, captured_at }, failure: null };
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    cause = pcloudDiffFailureCause(error);
    providerDelay = error.retryAfterMs ?? 0;
  }
  const reason: PCloudDiffRetry["reason"] =
    cause === "permission_denied" ? cause : "temporary_failure";
  const attempts = Math.min(
    Math.max(
      previous?.scope === scope && previous.reason === reason
        ? previous.attempts + 1
        : 1,
      reason === "temporary_failure" ? firstAttempt : 1,
    ),
    RETRY_MINUTES.length,
  );
  const delayMs =
    reason === "permission_denied"
      ? 6 * 60 * minute
      : Math.max(
          RETRY_MINUTES[attempts - 1]! * minute,
          Math.min(providerDelay, day),
        );
  return {
    baseline: null,
    failure: { scope, cause, reason, attempts, delayMs },
  };
}

export function capturePCloudCursor(
  read: ReadHead,
  scope: string,
  previous: PCloudDiffRetry | null = null,
) {
  // The caller scans anyway, so its next check follows the second delay.
  return readHead(read, scope, previous, 2);
}

export async function probePCloudCursor(
  baseline: PCloudDiffBaseline | null,
  scope: () => Promise<string>,
  read: ReadHead | null,
  deadline: number,
  retry: PCloudDiffRetry | null = null,
): Promise<PCloudDiffProbe> {
  const changed = { result: "changed" as const, pages: 0, files: 0 };
  if (!read) return { ...changed, reason: "disabled" };
  if (Date.now() >= deadline)
    return { ...changed, result: "deferred", reason: "deadline" };
  if (!baseline && !retry) return { ...changed, reason: "uninitialized" };
  const currentScope = await scope();
  if (retry && retry.scope !== currentScope)
    return { ...changed, reason: "scope_changed" };
  if (retry) {
    const waiting = Date.now() < retry.retry_at;
    if (waiting || !baseline || retry.reason === "permission_denied")
      return {
        ...changed,
        result: waiting ? "deferred" : "changed",
        reason: retry.reason,
        retryAt: retry.retry_at,
      };
  }
  if (baseline?.scope !== currentScope)
    return { ...changed, reason: "scope_changed" };
  if (!isPCloudDiffCursor(baseline.cursor))
    return { ...changed, reason: "uninitialized" };
  if (!freshPCloudDiffBaseline(baseline))
    return { ...changed, reason: "full_verification" };
  const remaining = deadline - Date.now();
  if (remaining < 1)
    return { ...changed, result: "deferred", reason: "deadline" };
  const { baseline: sample, failure } = await readHead(
    read,
    currentScope,
    retry,
    1,
    AbortSignal.timeout(remaining),
  );
  const observed = { ...changed, pages: 1 };
  const sameScope = currentScope === (await scope());
  if (Date.now() >= deadline)
    return { ...observed, result: "deferred", reason: "deadline" };
  if (!sameScope) return { ...observed, reason: "scope_changed" };
  if (failure) {
    const deferred =
      failure.reason === "temporary_failure" &&
      failure.cause !== "source_changed" &&
      failure.attempts <= DEFERRED_FAILURES;
    if (deferred)
      // No scan ran, so the regular verification must not move.
      failure.delayMs = Math.min(
        failure.delayMs,
        Math.max(
          0,
          pcloudFullVerificationDue(baseline.captured_at) - Date.now(),
        ),
      );
    return {
      ...observed,
      ...(deferred ? { result: "deferred" as const } : {}),
      reason: failure.reason,
      failure,
      retryAt: schedulePCloudDiffRetry(failure).retry_at,
    };
  }
  const readable = {
    ...observed,
    ...(retry ? { recovered: true as const } : {}),
  };
  if (!freshPCloudDiffBaseline(baseline))
    return { ...readable, reason: "full_verification" };
  if (sample.cursor === baseline.cursor)
    return { ...readable, result: "unchanged", reason: "head_unchanged" };
  return {
    ...readable,
    reason: "head_changed",
    ...(BigInt(sample.cursor) > BigInt(baseline.cursor)
      ? { nextHead: sample.cursor }
      : {}),
  };
}

/** Keep the first observation of a changed head as the start of its batch. */
export function pcloudDiffBatchReady(
  startedAt: number,
  now = Date.now(),
  windowMs = 120_000,
) {
  return now - startedAt >= windowMs;
}
