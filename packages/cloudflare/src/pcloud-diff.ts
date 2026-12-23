import {
  capturePCloudCursor,
  contentRevision,
  probePCloudCursor,
  schedulePCloudDiffRetry,
  type PCloudDiffBaseline,
  type PCloudDiffFailure,
  type PCloudDiffRetry,
} from "@vault-agent/core/portable";
export {
  freshPCloudDiffBaseline,
  type PCloudDiffBaseline,
} from "@vault-agent/core/portable";
import type { Env } from "./config.js";
import { mutationEpoch } from "./mutation-state.js";
import { isPCloud, pcloudSource } from "./source.js";

export function pcloudDiffEnabled(env: Env) {
  return isPCloud(env) && env.PCLOUD_DIFF_ENABLED !== "false";
}

export async function pcloudDiffScope(env: Env, policy: string) {
  return contentRevision(
    JSON.stringify([
      "pcloud-diff-baseline-v1",
      env.VAULT_ID,
      policy,
      await mutationEpoch(env),
      env.PCLOUD_ACCESS_TOKEN,
    ]),
  );
}

export function getPCloudDiffBaseline(env: Env) {
  return env.DB.prepare(
    "SELECT cursor,scope,captured_at FROM pcloud_diff_baseline WHERE id=1",
  ).first<PCloudDiffBaseline>();
}

function getPCloudDiffRetry(env: Env) {
  return env.DB.prepare(
    "SELECT scope,reason,attempts,retry_at FROM pcloud_diff_retry WHERE id=1",
  ).first<PCloudDiffRetry>();
}

/** Record a failed check only while the baseline it kept is still current. */
export function deferPCloudDiff(env: Env, failure: PCloudDiffFailure) {
  const retry = schedulePCloudDiffRetry(failure);
  return env.DB.prepare(
    `INSERT INTO pcloud_diff_retry(id,scope,reason,attempts,retry_at)
     SELECT 1,scope,?,?,? FROM pcloud_diff_baseline WHERE id=1 AND scope=?
     ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,reason=excluded.reason,attempts=excluded.attempts,retry_at=excluded.retry_at`,
  )
    .bind(retry.reason, retry.attempts, retry.retry_at, retry.scope)
    .run();
}

export function clearPCloudDiffRetry(env: Env) {
  return env.DB.prepare("DELETE FROM pcloud_diff_retry WHERE id=1").run();
}

export async function capturePCloudDiffBaseline(env: Env, policy: string) {
  if (!pcloudDiffEnabled(env)) return { baseline: null, failure: null };
  const source = pcloudSource(env);
  return capturePCloudCursor(
    (signal) => source.readDiffHead(signal),
    await pcloudDiffScope(env, policy),
    await getPCloudDiffRetry(env),
  );
}

export async function probePCloudDiff(
  env: Env,
  policy: string,
  deadline: number,
  allowBaseline = true,
): ReturnType<typeof probePCloudCursor> {
  if (!pcloudDiffEnabled(env))
    return probePCloudCursor(
      null,
      () => pcloudDiffScope(env, policy),
      null,
      deadline,
    );
  const source = pcloudSource(env);
  return probePCloudCursor(
    allowBaseline ? await getPCloudDiffBaseline(env) : null,
    () => pcloudDiffScope(env, policy),
    (signal) => source.readDiffHead(signal),
    deadline,
    await getPCloudDiffRetry(env),
  );
}

export function pcloudDiffBaselineStatements(
  env: Env,
  baseline: PCloudDiffBaseline | null | undefined,
  failure: PCloudDiffFailure | null | undefined,
) {
  if (pcloudDiffEnabled(env) && failure) {
    const retry = schedulePCloudDiffRetry(failure);
    return [
      env.DB.prepare(
        `INSERT INTO pcloud_diff_retry(id,scope,reason,attempts,retry_at) VALUES(1,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,reason=excluded.reason,attempts=excluded.attempts,retry_at=excluded.retry_at`,
      ).bind(retry.scope, retry.reason, retry.attempts, retry.retry_at),
    ];
  }
  return [
    env.DB.prepare("DELETE FROM pcloud_diff_retry WHERE id=1"),
    pcloudDiffEnabled(env) && baseline
      ? env.DB.prepare(
          `INSERT INTO pcloud_diff_baseline(id,cursor,scope,captured_at) VALUES(1,?,?,?)
          ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor,scope=excluded.scope,captured_at=excluded.captured_at`,
        ).bind(baseline.cursor, baseline.scope, baseline.captured_at)
      : env.DB.prepare("DELETE FROM pcloud_diff_baseline WHERE id=1"),
  ];
}
