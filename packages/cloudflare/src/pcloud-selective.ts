import {
  isPCloudDiffCursor,
  pcloudDiffBatchReady,
  pcloudEventParent,
  PCLOUD_READ_BATCH_SIZE,
  planPCloudDiffEvents,
  SourceError,
  type IndexManifest,
  type PCloudDiffChange,
} from "@vault-agent/core/portable";
import { config, type Env } from "./config.js";
import { mutationEpoch } from "./mutation-state.js";
import { PCLOUD_DELTA_MAX_FILES, pcloudDeltaParent } from "./pcloud-delta.js";
import {
  freshPCloudDiffBaseline,
  getPCloudDiffBaseline,
  pcloudDiffScope,
  pcloudDiffEnabled,
  type PCloudDiffBaseline,
} from "./pcloud-diff.js";
import {
  fallback,
  sourceFallback,
  type FallbackReason,
} from "./pcloud-fallbacks.js";
import { pcloudSource } from "./source.js";

type CursorAdvance = {
  previousCursor: string;
  baseline: PCloudDiffBaseline;
};

export type PCloudSelectivePlan = CursorAdvance & {
  changes: PCloudDiffChange[];
  manifest: IndexManifest;
  total: number;
};

export type PCloudDiffFence = {
  store: string;
  snapshot: string;
  epoch: number;
  job: string;
};

type ProbePlan =
  | { kind: "wait" }
  | { kind: "outside" }
  | { kind: "fallback"; reason: FallbackReason }
  | { kind: "selective"; plan: PCloudSelectivePlan };

function budget(deadline: number) {
  const remaining = deadline - Date.now();
  return remaining > 0 ? AbortSignal.timeout(remaining) : null;
}

async function batchReady(
  env: Env,
  baseline: PCloudDiffBaseline,
  windowMs: number,
) {
  if (windowMs === 0) return true;
  const pending = await env.DB.prepare(
    "SELECT cursor,scope,captured_at,started_at FROM pcloud_diff_pending WHERE id=1",
  ).first<{
    cursor: string;
    scope: string;
    captured_at: number;
    started_at: number;
  }>();
  const now = Date.now();
  if (
    pending?.cursor === baseline.cursor &&
    pending.scope === baseline.scope &&
    pending.captured_at === baseline.captured_at &&
    pending.started_at <= now
  )
    return pcloudDiffBatchReady(pending.started_at, now, windowMs);
  await env.DB.prepare(
    `INSERT INTO pcloud_diff_pending(id,scope,cursor,captured_at,started_at)
       SELECT 1,?,?,?,? WHERE EXISTS (
         SELECT 1 FROM pcloud_diff_baseline WHERE id=1 AND scope=? AND cursor=? AND captured_at=?
       )
       ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,cursor=excluded.cursor,captured_at=excluded.captured_at,started_at=excluded.started_at
       WHERE pcloud_diff_pending.scope<>excluded.scope OR pcloud_diff_pending.cursor<>excluded.cursor
         OR pcloud_diff_pending.captured_at<>excluded.captured_at OR pcloud_diff_pending.started_at>excluded.started_at`,
  )
    .bind(
      baseline.scope,
      baseline.cursor,
      baseline.captured_at,
      now,
      baseline.scope,
      baseline.cursor,
      baseline.captured_at,
    )
    .run();
  return false;
}

async function publishedEvidence(
  env: Env,
  store: string,
  ids: readonly string[],
  parentIds: readonly string[],
) {
  const published = new Map<string, { path: string; version: string }>();
  const parents = new Map<string, string>();
  const observations = await env.DB.batch<{ path: string; version: string }>([
    ...ids.map((fileId) =>
      env.DB.prepare(
        `SELECT o.path,o.object_version AS version FROM source_observations o
         JOIN sources s ON s.revision=o.revision AND s.path=o.path
         WHERE o.revision=? AND CASE WHEN json_valid(o.object_version) THEN json_extract(o.object_version,'$[0]') END=?
           AND s.kind='note' AND o.digest=s.digest AND o.etag=o.object_version LIMIT 2`,
      ).bind(store, fileId),
    ),
    ...parentIds.map((parentId) =>
      env.DB.prepare(
        `SELECT o.path,o.object_version AS version FROM source_observations o
         JOIN sources s ON s.revision=o.revision AND s.path=o.path
         WHERE o.revision=? AND CASE WHEN json_valid(o.object_version) THEN json_extract(o.object_version,'$[4]') END=?
           AND s.kind='note' AND o.digest=s.digest AND o.etag=o.object_version LIMIT 1`,
      ).bind(store, parentId),
    ),
  ]);
  for (let i = 0; i < ids.length; i++) {
    const matches = observations[i]!.results;
    if (matches.length > 1) return null;
    if (matches[0]) published.set(ids[i]!, matches[0]);
  }
  for (let i = 0; i < parentIds.length; i++) {
    const match = observations[ids.length + i]!.results[0];
    if (match) parents.set(parentIds[i]!, pcloudEventParent(match.path));
  }
  return { published, parents };
}

export async function planSelectivePCloudDiff(
  env: Env,
  fence: PCloudDiffFence,
  policy: string,
  nextHead: string,
  deadline: number,
): Promise<ProbePlan> {
  const leave = (
    ...reason: Parameters<typeof fallback>
  ): Extract<ProbePlan, { kind: "fallback" }> => ({
    kind: "fallback",
    reason: fallback(...reason),
  });
  if (!pcloudDiffEnabled(env) || !isPCloudDiffCursor(nextHead))
    return leave("DIFF_UNAVAILABLE");
  const baseline = await getPCloudDiffBaseline(env);
  const mutation = await mutationEpoch(env);
  if (!baseline || !isPCloudDiffCursor(baseline.cursor))
    return leave("BASELINE_UNAVAILABLE");
  if (!freshPCloudDiffBaseline(baseline)) return leave("BASELINE_EXPIRED");
  if (BigInt(nextHead) <= BigInt(baseline.cursor))
    return leave("VERSION_MISMATCH");
  if (baseline.scope !== (await pcloudDiffScope(env, policy)))
    return leave("SCOPE_CHANGED");
  const settings = config(env);
  const parent = await pcloudDeltaParent(env, fence.store, settings.semantic);
  if (
    parent &&
    !(await batchReady(env, baseline, settings.pcloudDiffBatchSeconds * 1000))
  )
    return { kind: "wait" };
  const signal = budget(deadline);
  if (!signal) return leave("DEADLINE");
  const source = pcloudSource(env);
  try {
    const events = await source.readDiffEvents(
      baseline.cursor,
      nextHead,
      signal,
    );
    const ids = [...new Set(events.map((item) => item.fileId))];
    const parentIds = [...new Set(events.map((item) => item.parentId))].filter(
      (id) => id !== env.PCLOUD_FOLDER_ID && id !== "0",
    );
    const evidence = await publishedEvidence(env, fence.store, ids, parentIds);
    if (!evidence) return leave("VERSION_MISMATCH");
    const unknownParents = new Set(
      parentIds.filter((id) => !evidence.parents.has(id)),
    );
    for (const [id, path] of await source.readDiffParentPaths(
      unknownParents,
      signal,
    ))
      evidence.parents.set(id, path);
    const changes = planPCloudDiffEvents(
      events,
      evidence.published,
      evidence.parents,
      env.PCLOUD_FOLDER_ID!,
      settings.allowed,
    );
    if (!changes) return leave("EVENTS_UNSUPPORTED");
    if (changes.length > PCLOUD_DELTA_MAX_FILES)
      return leave("FILE_LIMIT", changes.length, PCLOUD_DELTA_MAX_FILES);
    const advance = {
      previousCursor: baseline.cursor,
      baseline: { ...baseline, cursor: nextHead },
    };
    if (!changes.length) {
      const reason = await confirmHead(
        env,
        baseline,
        nextHead,
        policy,
        deadline,
        signal,
      );
      if (reason) return { kind: "fallback", reason };
      return (await advanceOutsideCursor(env, fence, advance, mutation))
        ? { kind: "outside" }
        : { kind: "wait" };
    }
    if (!parent) return leave("INDEX_INCOMPATIBLE");
    const plan = { ...advance, changes, ...parent };
    const reason = await validateSelectivePCloudDiff(
      env,
      plan,
      policy,
      deadline,
    );
    return reason ? { kind: "fallback", reason } : { kind: "selective", plan };
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    return Date.now() >= deadline
      ? leave("DEADLINE")
      : { kind: "fallback", reason: sourceFallback(error) };
  }
}

async function confirmHead(
  env: Env,
  baseline: PCloudDiffBaseline,
  head: string,
  policy: string,
  deadline: number,
  signal: AbortSignal,
) {
  if ((await pcloudSource(env).readDiffHead(signal)) !== head)
    return fallback("SOURCE_CHANGED");
  if (Date.now() >= deadline) return fallback("DEADLINE");
  if (!freshPCloudDiffBaseline(baseline)) return fallback("BASELINE_EXPIRED");
  if (baseline.scope !== (await pcloudDiffScope(env, policy)))
    return fallback("SCOPE_CHANGED");
  return null;
}

async function advanceOutsideCursor(
  env: Env,
  fence: PCloudDiffFence,
  { previousCursor, baseline }: CursorAdvance,
  mutation: number | null,
) {
  const result = await env.DB.prepare(
    `UPDATE pcloud_diff_baseline SET cursor=?
     WHERE id=1 AND cursor=? AND scope=? AND captured_at=?
     AND EXISTS (SELECT 1 FROM ingestion_state s JOIN ingestion_jobs j ON j.id=s.job
       JOIN deployment d ON d.id=1 JOIN publications p ON p.store=d.revision
       WHERE s.id=1 AND j.id=? AND j.state='complete' AND s.error IS NULL
         AND p.store=? AND p.snapshot=? AND p.epoch=?)
     AND (SELECT epoch FROM r2_mutation_meta WHERE id=1) IS ?`,
  )
    .bind(
      baseline.cursor,
      previousCursor,
      baseline.scope,
      baseline.captured_at,
      fence.job,
      fence.store,
      fence.snapshot,
      fence.epoch,
      mutation,
    )
    .run();
  return result.meta.changes === 1;
}

/** Return the reason a selective plan is no longer safe, or null when confirmed. */
export async function validateSelectivePCloudDiff(
  env: Env,
  plan: PCloudSelectivePlan,
  policy: string,
  deadline: number,
  retryTransientErrors = false,
): Promise<FallbackReason | null> {
  if (!pcloudDiffEnabled(env)) return fallback("DIFF_UNAVAILABLE");
  const baseline = await getPCloudDiffBaseline(env);
  if (!baseline) return fallback("BASELINE_UNAVAILABLE");
  if (
    baseline.cursor !== plan.previousCursor ||
    baseline.captured_at !== plan.baseline.captured_at
  )
    return fallback("VERSION_MISMATCH");
  if (!freshPCloudDiffBaseline(baseline)) return fallback("BASELINE_EXPIRED");
  if (
    baseline.scope !== plan.baseline.scope ||
    baseline.scope !== (await pcloudDiffScope(env, policy))
  )
    return fallback("SCOPE_CHANGED");
  const signal = budget(deadline);
  if (!signal) return fallback("DEADLINE");
  const source = pcloudSource(env);
  try {
    for (
      let offset = 0;
      offset < plan.changes.length;
      offset += PCLOUD_READ_BATCH_SIZE
    ) {
      const confirmed = await Promise.all(
        plan.changes
          .slice(offset, offset + PCLOUD_READ_BATCH_SIZE)
          .map((change) => source.confirmDiffChange(change, signal)),
      );
      if (!confirmed.every(Boolean)) return fallback("SOURCE_CHANGED");
    }
    return await confirmHead(
      env,
      baseline,
      plan.baseline.cursor,
      policy,
      deadline,
      signal,
    );
  } catch (error) {
    if (
      !(error instanceof SourceError) ||
      (retryTransientErrors &&
        (error.code === "SOURCE_RATE_LIMITED" ||
          error.code === "SOURCE_TEMPORARY_UNAVAILABLE" ||
          error.code === "SOURCE_AUTH_FAILED"))
    )
      throw error;
    return Date.now() >= deadline
      ? fallback("DEADLINE")
      : sourceFallback(error);
  }
}
