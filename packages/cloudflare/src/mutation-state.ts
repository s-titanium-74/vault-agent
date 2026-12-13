import type { Env } from "./config.js";
import { CloudError } from "./errors.js";
import { contentRevision } from "@vault-agent/core/portable";

export async function r2SourceVersion(
  vaultId: string,
  path: string,
  generation: string,
  digest: string,
) {
  return `r2v1.${await contentRevision(JSON.stringify([vaultId, path, generation, digest]))}`;
}

export interface R2MutationPath {
  path: string;
  note_id: string | null;
  owner: string;
  item_index: number;
  state: "saved" | "deleted" | "uncertain";
  digest: string | null;
  object_version: string | null;
  version: string | null;
  updated: number;
}
export async function mutationEpoch(env: Env): Promise<number | null> {
  const exists = await env.DB.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='r2_mutation_meta'",
  ).first();
  if (!exists) return null;
  const row = await env.DB.prepare(
    "SELECT epoch FROM r2_mutation_meta WHERE id=1",
  ).first<{ epoch: number }>();
  if (!row) throw new CloudError("INDEX_UNAVAILABLE", 503);
  return row.epoch;
}
export function mutationPath(env: Env, path: string) {
  return env.DB.prepare("SELECT * FROM r2_mutation_paths WHERE path=?")
    .bind(path)
    .first<R2MutationPath>();
}
/** Index membership never overrides a pending mutation, tombstone or newer generation. */
export async function mutationSuppression(env: Env, store: string) {
  const rows = await env.DB.prepare(
    `SELECT m.path FROM r2_mutation_paths m JOIN sources s ON s.path=m.path AND s.revision=?
     LEFT JOIN source_observations o ON o.revision=s.revision AND o.path=s.path
     WHERE m.state<>'saved' OR m.digest IS NOT s.digest OR (? AND m.object_version IS NOT o.object_version) LIMIT 501`,
  )
    .bind(store, env.SOURCE_PROVIDER === "pcloud" ? 0 : 1)
    .all<{ path: string }>();
  if (rows.results.length > 500)
    throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
  return new Set(rows.results.map((r) => r.path));
}
