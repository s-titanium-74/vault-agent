import {
  isPCloudDiffCursor,
  matchPCloudDiffModifications,
  SourceError,
  type IndexManifest,
} from "@vault-agent/core/portable";
import { config, type Env } from "./config.js";
import { pcloudDeltaParent } from "./pcloud-delta.js";
import {
  freshPCloudDiffBaseline,
  getPCloudDiffBaseline,
  pcloudDiffScope,
  pcloudDiffEnabled,
  type PCloudDiffBaseline,
} from "./pcloud-diff.js";
import { pcloudSource } from "./source.js";

const MAX_FILES = 4;

export type PCloudSelectiveEntry = {
  path: string;
  size: number;
  updated: string;
  version: string;
};

export type PCloudSelectivePlan = {
  previousCursor: string;
  baseline: PCloudDiffBaseline;
  entries: PCloudSelectiveEntry[];
  manifest: IndexManifest;
  total: number;
};

function budget(deadline: number) {
  const remaining = deadline - Date.now();
  return remaining > 0 ? AbortSignal.timeout(remaining) : null;
}

export async function planSelectivePCloudDiff(
  env: Env,
  {
    store,
    policy,
    nextHead,
  }: { store: string; policy: string; nextHead: string },
  deadline: number,
): Promise<PCloudSelectivePlan | null> {
  if (!pcloudDiffEnabled(env) || !isPCloudDiffCursor(nextHead)) return null;
  const baseline = await getPCloudDiffBaseline(env);
  if (
    !baseline ||
    !freshPCloudDiffBaseline(baseline) ||
    !isPCloudDiffCursor(baseline.cursor) ||
    BigInt(nextHead) <= BigInt(baseline.cursor) ||
    baseline.scope !== (await pcloudDiffScope(env, policy))
  )
    return null;
  const settings = config(env);
  const parent = await pcloudDeltaParent(env, store, settings.semantic);
  const signal = budget(deadline);
  if (!parent || !signal) return null;

  let modifications;
  try {
    modifications = await pcloudSource(env).readDiffModifications(
      baseline.cursor,
      nextHead,
      signal,
    );
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    return null;
  }
  const ids = [...new Set(modifications.map((item) => item.fileId))];
  if (!ids.length || ids.length > MAX_FILES || ids.length > parent.total)
    return null;

  const published = new Map<string, { path: string; version: string }>();
  const observations = await env.DB.batch<{ path: string; version: string }>(
    ids.map((fileId) =>
      env.DB.prepare(
        `SELECT o.path,o.object_version AS version FROM source_observations o
       JOIN sources s ON s.revision=o.revision AND s.path=o.path
       WHERE o.revision=? AND CASE WHEN json_valid(o.object_version) THEN json_extract(o.object_version,'$[0]') END=?
         AND s.kind='note' AND o.digest=s.digest AND o.etag=o.object_version LIMIT 2`,
      ).bind(store, fileId),
    ),
  );
  for (let i = 0; i < ids.length; i++) {
    const matches = observations[i]?.results;
    const match = matches?.[0];
    if (!match || matches.length !== 1 || !settings.allowed(match.path))
      return null;
    published.set(ids[i]!, match);
  }

  const entries = matchPCloudDiffModifications(modifications, published);
  if (!entries) return null;
  const plan = {
    previousCursor: baseline.cursor,
    baseline: { ...baseline, cursor: nextHead },
    entries,
    ...parent,
  };
  return (await validateSelectivePCloudDiff(env, plan, policy, deadline))
    ? plan
    : null;
}

export async function validateSelectivePCloudDiff(
  env: Env,
  plan: PCloudSelectivePlan,
  policy: string,
  deadline: number,
  retryTransientErrors = false,
) {
  if (!pcloudDiffEnabled(env)) return false;
  const baseline = await getPCloudDiffBaseline(env);
  if (
    !baseline ||
    baseline.cursor !== plan.previousCursor ||
    baseline.scope !== plan.baseline.scope ||
    baseline.captured_at !== plan.baseline.captured_at ||
    !freshPCloudDiffBaseline(baseline) ||
    baseline.scope !== (await pcloudDiffScope(env, policy))
  )
    return false;
  const signal = budget(deadline);
  if (!signal) return false;
  const source = pcloudSource(env);
  const confirmed = await Promise.allSettled(
    plan.entries.map(({ path }) => source.observeOwnedNote(path, signal)),
  );
  const propagate = (error: unknown) => {
    if (
      !(error instanceof SourceError) ||
      (retryTransientErrors &&
        (error.code === "SOURCE_RATE_LIMITED" ||
          error.code === "SOURCE_TEMPORARY_UNAVAILABLE" ||
          error.code === "SOURCE_AUTH_FAILED"))
    )
      throw error;
  };
  for (const result of confirmed)
    if (result.status === "rejected") propagate(result.reason);
  if (
    !confirmed.every(
      (result, i) =>
        result.status === "fulfilled" &&
        result.value?.version === plan.entries[i]!.version,
    )
  )
    return false;
  try {
    if ((await source.readDiffHead(signal)) !== plan.baseline.cursor)
      return false;
  } catch (error) {
    propagate(error);
    return false;
  }
  return (
    Date.now() < deadline &&
    freshPCloudDiffBaseline(baseline) &&
    baseline.scope === (await pcloudDiffScope(env, policy))
  );
}
