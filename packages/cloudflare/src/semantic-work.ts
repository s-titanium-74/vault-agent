import type { IndexCleanupBudget } from "./index-cleanup-budget.js";
import { isPCloud } from "./source.js";
import { config, type Env } from "./config.js";
import { descriptor } from "./provider.js";
import {
  catchUpVectors,
  NO_ACTIVE_JOB,
  SHARED_VECTOR_LAYOUT,
  QUEUED_VECTOR,
  vectorKeySql,
} from "./shared-vectors.js";

export async function semanticProgress(env: Env) {
  if (!config(env).semantic)
    return { state: "disabled", pendingInputs: 0, lastError: null };
  const row = await env.DB.prepare(
    `SELECT count(*) AS pending,sum(error IS NOT NULL) AS failed FROM (
       SELECT error FROM vector_work WHERE revision=(SELECT revision FROM deployment WHERE id=1) AND state<>'ready'
       UNION ALL
       SELECT v.error FROM shared_vectors v
       WHERE v.${QUEUED_VECTOR} AND v.state IN ('pending','submitted') AND EXISTS(
         SELECT 1 FROM vector_members m WHERE m.revision=(SELECT revision FROM deployment WHERE id=1)
         AND m.input_key=${vectorKeySql("v.vector_id")}))`,
  ).first<{ pending: number; failed: number }>();
  const pointer = await env.DB.prepare(
    "SELECT coalesce(p.snapshot,d.revision) AS snapshot,g.state,g.descriptor FROM deployment d LEFT JOIN publications p ON p.store=d.revision LEFT JOIN embedding_generations g ON g.revision=d.revision WHERE d.id=1",
  ).first<{ snapshot: string; state: string; descriptor: string }>();
  const incompatible =
    !!pointer &&
    (pointer.state !== "ready" ||
      pointer.descriptor !==
        JSON.stringify(descriptor(env.EMBEDDING_MODEL_REVISION)));
  return {
    state:
      row?.failed || incompatible
        ? "failed"
        : row?.pending
          ? "updating"
          : pointer
            ? "ready"
            : "updating",
    pendingInputs: row?.pending ?? 0,
    activeSnapshot: pointer?.snapshot ?? null,
    lastError: row?.failed || incompatible ? "EMBEDDING_UNAVAILABLE" : null,
  };
}

/** Bounded, resumable catch-up and verification of the active index. */
export async function advanceSemantic(
  env: Env,
  maxBatches?: number,
  deadline?: number,
) {
  if (!config(env).semantic) return;
  // An index with revision-based vectors gets shared ones in its next build.
  const active = await env.DB.prepare(
    `SELECT g.revision FROM deployment d JOIN embedding_generations g ON g.revision=d.revision
     WHERE d.id=1 AND g.state='ready' AND g.vector_layout=? AND g.descriptor=?`,
  )
    .bind(
      SHARED_VECTOR_LAYOUT,
      JSON.stringify(descriptor(env.EMBEDDING_MODEL_REVISION)),
    )
    .first<{ revision: string }>();
  if (active) await catchUpVectors(env, active.revision, maxBatches, deadline);
}

/** Only unreferenced, aged immutable objects and vector versions can be reclaimed. */
export async function cleanupIncremental(env: Env, budget: IndexCleanupBudget) {
  const cutoff = Date.now() - 86400000;
  const limit = budget.units(16, 2);
  if (!limit) return false;
  // Pausing reclamation while a writer prepares avoids reference resurrection races.
  const idle = NO_ACTIVE_JOB;
  const writer = await env.DB.prepare(`SELECT NOT (${idle}) AS busy`).first<{
    busy: number;
  }>();
  if (writer?.busy) return false;
  const objectEligible = `retired<? AND NOT EXISTS(SELECT 1 FROM source_objects o WHERE o.object_key=retired_objects.object_key)
    AND NOT EXISTS(SELECT 1 FROM sources s LEFT JOIN source_objects o ON o.revision=s.revision AND o.path=s.path
     WHERE o.object_key IS NULL AND ?||'/'||s.revision||'/'||s.path=retired_objects.object_key)`;
  const objects = isPCloud(env)
    ? []
    : (
        await env.DB.prepare(
          `SELECT object_key FROM retired_objects WHERE ${objectEligible} AND substr(object_key,1,?)=? LIMIT ?`,
        )
          .bind(
            cutoff,
            env.VAULT_ID,
            env.VAULT_ID.length + 1,
            `${env.VAULT_ID}/`,
            limit,
          )
          .all<{ object_key: string }>()
      ).results;
  if (objects.length) {
    await env.SOURCE!.delete(objects.map(({ object_key }) => object_key));
    await budget.run(
      objects.length * 2,
      [
        env.DB.prepare(
          `DELETE FROM retired_objects WHERE ${objectEligible} AND object_key IN (SELECT value FROM json_each(?))`,
        ).bind(
          cutoff,
          env.VAULT_ID,
          JSON.stringify(objects.map(({ object_key }) => object_key)),
        ),
      ],
      idle,
    );
    return true;
  }
  if (!config(env).semantic) return false;
  const vectorEligible =
    "retired<? AND NOT EXISTS(SELECT 1 FROM vector_work w WHERE w.vector_id=retired_vectors.vector_id)";
  const records = (
    await env.DB.prepare(
      `SELECT vector_id FROM retired_vectors WHERE ${vectorEligible} LIMIT ?`,
    )
      .bind(cutoff, limit)
      .all<{ vector_id: string }>()
  ).results;
  if (!records.length) return false;
  const ids = records.map(({ vector_id }) => vector_id);
  const remaining = await env.VECTORS!.getByIds(ids);
  if (remaining.length) {
    await env.VECTORS!.deleteByIds(remaining.map(({ id }) => id));
    return true;
  }
  await budget.run(
    ids.length * 2,
    [
      env.DB.prepare(
        `DELETE FROM retired_vectors WHERE ${vectorEligible} AND vector_id IN (SELECT value FROM json_each(?))`,
      ).bind(cutoff, JSON.stringify(ids)),
    ],
    idle,
  );
  return true;
}
