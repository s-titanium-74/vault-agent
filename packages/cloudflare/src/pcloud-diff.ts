import {
  capturePCloudCursor,
  contentRevision,
  probePCloudCursor,
  type PCloudDiffBaseline,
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

export async function capturePCloudDiffBaseline(env: Env, policy: string) {
  if (!pcloudDiffEnabled(env)) return null;
  const source = pcloudSource(env);
  return capturePCloudCursor(
    (signal) => source.readDiffHead(signal),
    await pcloudDiffScope(env, policy),
  );
}

export async function probePCloudDiff(
  env: Env,
  policy: string,
  deadline: number,
): ReturnType<typeof probePCloudCursor> {
  if (!pcloudDiffEnabled(env))
    return { result: "changed" as const, pages: 0, files: 0 };
  const source = pcloudSource(env);
  return probePCloudCursor(
    await getPCloudDiffBaseline(env),
    () => pcloudDiffScope(env, policy),
    (signal) => source.readDiffHead(signal),
    deadline,
  );
}

export function pcloudDiffBaselineStatements(
  env: Env,
  baseline?: PCloudDiffBaseline | null,
) {
  if (!pcloudDiffEnabled(env)) return [];
  if (!baseline)
    return [env.DB.prepare("DELETE FROM pcloud_diff_baseline WHERE id=1")];
  return [
    env.DB.prepare(
      `INSERT INTO pcloud_diff_baseline(id,cursor,scope,captured_at) VALUES(1,?,?,?)
     ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor,scope=excluded.scope,captured_at=excluded.captured_at`,
    ).bind(baseline.cursor, baseline.scope, baseline.captured_at),
  ];
}
