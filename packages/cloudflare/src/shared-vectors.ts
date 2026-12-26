import * as core from "@vault-agent/core/portable";
import type { Env } from "./config.js";
import {
  descriptor,
  ProviderOperations,
  WorkersAIEmbeddingProvider,
} from "./provider.js";

export const SHARED_VECTOR_LAYOUT = 2;
export const LIVE_VECTOR =
  "state IN ('pending','submitted','uploaded','ready')";
// SQLite uses a partial index only when a query repeats its condition.
export const QUEUED_VECTOR = "state NOT IN ('ready','uploaded')";
/** A vector ID is `<input key>-<incarnation>`, so its input needs no index. */
const KEY_LENGTH = 40;
const INCARNATION_LENGTH = 12;
export const vectorKeySql = (id: string) => `substr(${id},1,${KEY_LENGTH})`;
const vectorOfKey = (id: string, key: string) =>
  `${id}>=${key}||'-' AND ${id}<${key}||'.'`;
export async function vectorInputKey(modelRevision: string, text: string) {
  const key = await core.embeddingInputKey(descriptor(modelRevision), text);
  return key.slice(0, KEY_LENGTH);
}

/** No synchronization job can add or publish vector members. */
export const NO_ACTIVE_JOB =
  "NOT EXISTS(SELECT 1 FROM ingestion_jobs WHERE state NOT IN ('complete','failed','uploading','preparing'))";

const CHUNK_PAGE = 20;
// Four inputs at the provider's 8,000-byte limit fit its 32,000-byte batch.
const UPLOAD_BATCH = 4;
const CONFIRM_BATCH = 16;
/** Upload and confirmation batches of the active index in one scheduled run. */
export const CRON_CATCH_UP_BATCHES = 8;
const LOOKUP_BATCH = 20;
const RESUBMIT_AFTER = 600000;
const DELETE_BATCH = 100;
const SWEEP_PAGE = 500;
// An upload that started before its vector was retired finishes in this time.
const DELETE_DELAY = 45000;
const AUDIT_RANGES = 1024;
const AUDIT_LIMIT = 100;

type Vector = {
  vector_id: string;
  state: string;
  /** Upload time of submitted and uploaded vectors, otherwise a retry time. */
  due: number;
  error: string | null;
};
type Input = { id: string; text: string };

export async function sharedVectorIdentity(
  vaultId: string,
  modelRevision: string,
) {
  const generation = await core.contentRevision(
    JSON.stringify(descriptor(modelRevision)),
  );
  const namespace = await core.contentRevision(
    JSON.stringify(["shared-vectors", vaultId, generation]),
  );
  return { generation, namespace };
}

/** Queue the inputs of an incremental publication; deleted IDs are never reused. */
export function queueSharedVectors(env: Env, keys: Iterable<string>) {
  const unique = [...new Set(keys)];
  return [
    // Catch-up does not look for vectors that only an unfinished build uploaded.
    env.DB.prepare(
      `UPDATE shared_vectors SET state='submitted' WHERE state='uploaded' AND vector_id IN (
         SELECT v.vector_id FROM json_each(?) k CROSS JOIN shared_vectors v
         ON ${vectorOfKey("v.vector_id", "k.value")})`,
    ).bind(JSON.stringify(unique)),
    env.DB.prepare(
      `INSERT INTO shared_vectors(vector_id,state) SELECT k.value,'pending' FROM json_each(?) k
       WHERE NOT EXISTS(SELECT 1 FROM shared_vectors v
         WHERE ${vectorOfKey("v.vector_id", vectorKeySql("k.value"))} AND v.${LIVE_VECTOR})`,
    ).bind(
      JSON.stringify(
        unique.map(
          (key) =>
            `${key}-${crypto.randomUUID().replaceAll("-", "").slice(0, INCARNATION_LENGTH)}`,
        ),
      ),
    ),
  ];
}

/** Members are given as [input key, chunk ID]. */
export function removeVectorMembers(
  env: Env,
  revision: string,
  members: readonly string[][],
) {
  return env.DB.prepare(
    `DELETE FROM vector_members WHERE revision=? AND (input_key,chunk_id) IN (
       SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))`,
  ).bind(revision, JSON.stringify(members));
}

async function storedVectors(env: Env, ids: readonly string[]) {
  const operations = new ProviderOperations();
  const pages: string[][] = [];
  for (let i = 0; i < ids.length; i += LOOKUP_BATCH)
    pages.push(ids.slice(i, i + LOOKUP_BATCH));
  const records = await Promise.all(
    pages.map((page) => operations.run(() => env.VECTORS!.getByIds(page))),
  );
  if (!records.every(Array.isArray))
    throw new core.EmbeddingProviderError("Invalid vector response.");
  return new Map(records.flat().map((record) => [record.id, record]));
}

function markMissing(env: Env, ids: readonly string[]) {
  return env.DB.prepare(
    `UPDATE shared_vectors SET state='pending',error=NULL,due=0
     WHERE state='ready' AND vector_id IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(ids));
}

async function cachedEmbedding(env: Env, key: string) {
  const row = await env.DB.prepare(
    "SELECT values_json FROM embedding_cache WHERE key=?",
  )
    .bind(key)
    .first<{ values_json: string }>();
  try {
    return row ? Float32Array.from(JSON.parse(row.values_json)) : null;
  } catch {
    return null;
  }
}

async function upload(env: Env, inputs: readonly Input[]) {
  const prepared = await core.prepareEmbeddingBatch(
    inputs.map(({ id, text }) => ({ chunkId: id, contentHash: id, text })),
    {
      enabled: true,
      provider: new WorkersAIEmbeddingProvider(
        env.AI!,
        env.EMBEDDING_MODEL_REVISION,
      ),
      cache: { get: (key) => cachedEmbedding(env, key) },
    },
  );
  if (
    prepared.some(
      ({ chunkId, cacheKey }) =>
        !chunkId.startsWith(cacheKey.slice(0, KEY_LENGTH)),
    )
  )
    throw new core.EmbeddingProviderError("Embedding inputs have changed.");
  const { generation, namespace } = await sharedVectorIdentity(
    env.VAULT_ID,
    env.EMBEDDING_MODEL_REVISION,
  );
  const receipt = await new ProviderOperations().run(() =>
    env.VECTORS!.upsert(
      prepared.map(({ chunkId: id, values }) => ({
        id,
        namespace,
        values: Array.from(values),
        // Deployed indexes have a metadata index on this property.
        metadata: { chunkId: id, generation },
      })),
    ),
  );
  if (!receipt?.mutationId)
    throw new core.EmbeddingProviderError("Invalid vector receipt.");
}

const markSubmitted = (env: Env, ids: readonly string[]) =>
  env.DB.prepare(
    `UPDATE shared_vectors SET state='submitted',due=?,error=NULL
     WHERE ${LIVE_VECTOR} AND vector_id IN (SELECT value FROM json_each(?))`,
  ).bind(Date.now(), JSON.stringify(ids));

/** Upload vectors that already have a row. */
async function uploadQueued(
  env: Env,
  revision: string,
  vectors: readonly Vector[],
) {
  const ids = vectors.map(({ vector_id }) => vector_id);
  const { results } = await env.DB.prepare(
    `SELECT requested.value AS id,coalesce((
       SELECT json_extract(c.data,'$.embedding_input_text') FROM vector_members m
       JOIN chunks c ON c.revision=m.revision AND c.chunk_id=m.chunk_id
       WHERE m.revision=? AND m.input_key=${vectorKeySql("requested.value")} LIMIT 1),'') AS text
     FROM json_each(?) requested`,
  )
    .bind(revision, JSON.stringify(ids))
    .all<Input>();
  await upload(env, results);
  return [markSubmitted(env, ids)];
}

/** An accepted mutation proves nothing: a query has to return the vector. */
async function confirm(env: Env, work: readonly Vector[]) {
  const { namespace } = await sharedVectorIdentity(
    env.VAULT_ID,
    env.EMBEDDING_MODEL_REVISION,
  );
  const stored = await storedVectors(
    env,
    work.map(({ vector_id }) => vector_id),
  );
  const operations = new ProviderOperations();
  const visible = (
    await Promise.all(
      work.map(async ({ vector_id: id }) => {
        const record = stored.get(id);
        if (!record) return [];
        const response = await operations.run(() =>
          env.VECTORS!.query(Array.from(record.values), {
            namespace,
            filter: { chunkId: id },
            topK: 1,
            returnValues: false,
            returnMetadata: "none",
          }),
        );
        return response.matches.some((match) => match.id === id) ? [id] : [];
      }),
    )
  ).flat();
  const lost = work
    .filter(
      (row) =>
        !stored.has(row.vector_id) && row.due < Date.now() - RESUBMIT_AFTER,
    )
    .map((row) => row.vector_id);
  return {
    visible: new Set(visible),
    statements: [
      ...(visible.length
        ? [
            env.DB.prepare(
              `UPDATE shared_vectors SET state='ready',error=NULL,due=0
               WHERE ${LIVE_VECTOR} AND vector_id IN (SELECT value FROM json_each(?))`,
            ).bind(JSON.stringify(visible)),
          ]
        : []),
      ...(lost.length
        ? [
            env.DB.prepare(
              `UPDATE shared_vectors SET state='pending',due=0
               WHERE ${LIVE_VECTOR} AND vector_id IN (SELECT value FROM json_each(?))`,
            ).bind(JSON.stringify(lost)),
          ]
        : []),
    ],
  };
}

export type VectorBuildPosition = {
  /** Last chunk whose input is recorded and uploaded. */
  cursor: string;
  /** First input key that is not confirmed, once all chunks are recorded. */
  confirm?: string;
};

/** Record a page of chunks and upload the inputs that have no usable vector. */
async function uploadPage(env: Env, revision: string, cursor: string) {
  const { results: page } = await env.DB.prepare(
    `SELECT chunk_id,json_extract(data,'$.embedding_input_text') AS text,
       json_extract(data,'$.content') AS content
     FROM chunks WHERE revision=? AND chunk_id>? ORDER BY chunk_id LIMIT ?`,
  )
    .bind(revision, cursor, CHUNK_PAGE)
    .all<{ chunk_id: string; text: string; content: string }>();
  if (!page.length) return null;
  const chunks = await Promise.all(
    page.filter(core.hasChunkText).map(async ({ chunk_id, text }) => ({
      chunk_id,
      text,
      key: await vectorInputKey(env.EMBEDDING_MODEL_REVISION, text),
    })),
  );
  const { results: live } = await env.DB.prepare(
    `SELECT k.value AS key,v.vector_id,v.state FROM json_each(?) k CROSS JOIN shared_vectors v
     ON ${vectorOfKey("v.vector_id", "k.value")} AND v.${LIVE_VECTOR}`,
  )
    .bind(JSON.stringify([...new Set(chunks.map(({ key }) => key))]))
    .all<{ key: string; vector_id: string; state: string }>();
  const vectors = new Map(live.map((row) => [row.key, row]));
  const stored = await storedVectors(
    env,
    live.filter(({ state }) => state === "ready").map((row) => row.vector_id),
  );
  const inputs = new Map<string, Input>();
  let end = 0;
  for (const { key, text } of chunks) {
    const vector = vectors.get(key);
    const usable =
      vector &&
      vector.state !== "pending" &&
      (vector.state !== "ready" || stored.has(vector.vector_id));
    if (!usable && !inputs.has(key)) {
      if (inputs.size === UPLOAD_BATCH) break;
      inputs.set(key, {
        // A step that is repeated after a lost checkpoint must use the same ID.
        id:
          vector?.vector_id ??
          `${key}-${revision.slice(0, INCARNATION_LENGTH)}`,
        text,
      });
    }
    end++;
  }
  if (inputs.size) await upload(env, [...inputs.values()]);
  const members = chunks.slice(0, end);
  const created = [...inputs].flatMap(([key, { id }]) =>
    vectors.has(key) ? [] : [id],
  );
  const queued = [...inputs].flatMap(([key, { id }]) =>
    vectors.has(key) ? [id] : [],
  );
  return {
    // A complete page also passes its chunks without text.
    cursor: (end < chunks.length ? members : page).at(-1)!.chunk_id,
    statements: [
      env.DB.prepare(
        `INSERT OR IGNORE INTO vector_members(revision,input_key,chunk_id)
         SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)`,
      ).bind(
        revision,
        JSON.stringify(members.map(({ key, chunk_id }) => [key, chunk_id])),
      ),
      ...(created.length
        ? [
            env.DB.prepare(
              `INSERT OR IGNORE INTO shared_vectors(vector_id,state,due)
               SELECT value,'uploaded',? FROM json_each(?)`,
            ).bind(Date.now(), JSON.stringify(created)),
          ]
        : []),
      ...(queued.length ? [markSubmitted(env, queued)] : []),
    ],
  };
}

/** One step of a full build; null when every vector of the revision is ready. */
export async function buildVectorBatch(
  env: Env,
  revision: string,
  { cursor, confirm: from }: VectorBuildPosition,
): Promise<{
  position: VectorBuildPosition;
  statements: D1PreparedStatement[];
} | null> {
  if (from === undefined) {
    const page = await uploadPage(env, revision, cursor);
    if (page)
      return { position: { cursor: page.cursor }, statements: page.statements };
  }
  // Members are ordered by input key, so each step continues where the last ended.
  const { results: work } = await env.DB.prepare(
    `SELECT DISTINCT v.vector_id,v.state,v.due,v.error
     FROM vector_members m CROSS JOIN shared_vectors v
     ON ${vectorOfKey("v.vector_id", "m.input_key")} AND v.${LIVE_VECTOR} AND v.state<>'ready'
     WHERE m.revision=? AND m.input_key>=? ORDER BY m.input_key LIMIT ?`,
  )
    .bind(revision, from ?? "", CONFIRM_BATCH)
    .all<Vector>();
  if (!work.length) return null;
  const position = (id: string) => ({
    cursor,
    confirm: id.slice(0, KEY_LENGTH),
  });
  const pending = work.filter(({ state }) => state === "pending");
  if (pending.length)
    return {
      position: position(work[0]!.vector_id),
      statements: await uploadQueued(
        env,
        revision,
        pending.slice(0, UPLOAD_BATCH),
      ),
    };
  const { visible, statements } = await confirm(env, work);
  const next = work.find(({ vector_id }) => !visible.has(vector_id));
  return { position: position((next ?? work.at(-1)!).vector_id), statements };
}

async function queuedVectors(
  env: Env,
  revision: string,
  state: "pending" | "submitted",
) {
  const { results } = await env.DB.prepare(
    `SELECT v.vector_id,v.state,v.due,v.error FROM shared_vectors v
     WHERE v.${QUEUED_VECTOR} AND v.state='${state}' AND v.due<=?
     AND EXISTS(SELECT 1 FROM vector_members m
       WHERE m.revision=? AND m.input_key=${vectorKeySql("v.vector_id")})
     ORDER BY v.due LIMIT ?`,
  )
    .bind(
      Date.now(),
      revision,
      state === "pending" ? UPLOAD_BATCH : CONFIRM_BATCH,
    )
    .all<Vector>();
  if (state === "submitted") return results;
  // Retry failed inputs alone: one invalid input must not block the others.
  return results[0]?.error
    ? results.slice(0, 1)
    : results.filter(({ error }) => !error);
}

/** Upload batches of the active index, then confirm submitted vectors. */
export async function catchUpVectors(
  env: Env,
  revision: string,
  maxBatches = 1,
  deadline = Infinity,
) {
  // A failed upload must not prevent the confirmation of other vectors.
  for (const state of ["pending", "submitted"] as const)
    for (let n = 0; n < maxBatches && Date.now() < deadline; n++) {
      const work = await queuedVectors(env, revision, state);
      if (!work.length) break;
      try {
        const statements =
          state === "pending"
            ? await uploadQueued(env, revision, work)
            : (await confirm(env, work)).statements;
        // Vectors that are not visible yet would only be selected again.
        if (!statements.length) break;
        await env.DB.batch(statements);
      } catch {
        await env.DB.prepare(
          `UPDATE shared_vectors SET error='EMBEDDING_UNAVAILABLE',due=?
           WHERE state='${state}' AND vector_id IN (SELECT value FROM json_each(?))`,
        )
          .bind(
            Date.now() + 60000,
            JSON.stringify(work.map(({ vector_id }) => vector_id)),
          )
          .run();
        break;
      }
    }
}

/** Check one clock-selected range of ready vectors; writes only when some are missing. */
export async function auditVectors(env: Env, now = Date.now()) {
  const range = Math.floor(now / 60000) % AUDIT_RANGES;
  const bound = (value: number) => (value * 4).toString(16).padStart(3, "0");
  const { results } = await env.DB.prepare(
    `SELECT vector_id FROM shared_vectors WHERE vector_id>=? AND vector_id<?
     AND state='ready' ORDER BY vector_id LIMIT ?`,
  )
    .bind(
      bound(range),
      // "g" sorts after every hexadecimal digit.
      range === AUDIT_RANGES - 1 ? "g" : bound(range + 1),
      AUDIT_LIMIT,
    )
    .all<{ vector_id: string }>();
  if (!results.length) return;
  const ids = results.map(({ vector_id }) => vector_id);
  const stored = await storedVectors(env, ids);
  const missing = ids.filter((id) => !stored.has(id));
  if (missing.length) await markMissing(env, missing).run();
}

async function dueVectors(env: Env, state: "retired" | "deleting") {
  const { results } = await env.DB.prepare(
    `SELECT vector_id FROM shared_vectors WHERE ${QUEUED_VECTOR} AND state='${state}' AND due<=? ORDER BY due LIMIT ?`,
  )
    .bind(Date.now(), DELETE_BATCH)
    .all<{ vector_id: string }>();
  return results.map(({ vector_id }) => vector_id);
}

async function requestDeletion(env: Env, ids: string[]) {
  const receipt = await new ProviderOperations().run(() =>
    env.VECTORS!.deleteByIds(ids),
  );
  if (!receipt?.mutationId)
    throw new core.EmbeddingProviderError("Invalid vector receipt.");
}

/** Delete vectors that the active index does not use, in bounded steps. */
export async function deleteUnusedVectors(env: Env) {
  const active = await env.DB.prepare(
    `SELECT d.revision||':'||coalesce(p.epoch,0)||':'||coalesce(s.job,'') AS scope,
       w.scope AS swept,w.cursor
     FROM deployment d JOIN embedding_generations g ON g.revision=d.revision
     LEFT JOIN publications p ON p.store=d.revision
     JOIN ingestion_state s ON s.id=1 JOIN vector_sweep w ON w.id=1
     WHERE d.id=1 AND g.state='ready' AND g.vector_layout=${SHARED_VECTOR_LAYOUT} AND ${NO_ACTIVE_JOB}`,
  ).first<{ scope: string; swept: string; cursor: string | null }>();
  if (!active) return;

  const deleting = await dueVectors(env, "deleting");
  if (deleting.length) {
    const stored = await storedVectors(env, deleting);
    const absent = deleting.filter((id) => !stored.has(id));
    if (stored.size) await requestDeletion(env, [...stored.keys()]);
    if (absent.length)
      await env.DB.prepare(
        `DELETE FROM shared_vectors WHERE state='deleting'
         AND vector_id IN (SELECT value FROM json_each(?))`,
      )
        .bind(JSON.stringify(absent))
        .run();
  }

  const retired = await dueVectors(env, "retired");
  if (retired.length) {
    await requestDeletion(env, retired);
    await env.DB.prepare(
      `UPDATE shared_vectors SET state='deleting',due=?
       WHERE state='retired' AND vector_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(Date.now() + DELETE_DELAY, JSON.stringify(retired))
      .run();
  }

  const cursor = active.scope === active.swept ? active.cursor : "";
  if (cursor === null) return;
  const page = await env.DB.prepare(
    `SELECT max(vector_id) AS last,count(*) AS total FROM (
       SELECT vector_id FROM shared_vectors WHERE vector_id>? AND ${LIVE_VECTOR}
       ORDER BY vector_id LIMIT ?)`,
  )
    .bind(cursor, SWEEP_PAGE)
    .first<{ last: string | null; total: number }>();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE shared_vectors SET state='retired',error=NULL,due=?
       WHERE vector_id>? AND vector_id<=? AND ${LIVE_VECTOR} AND ${NO_ACTIVE_JOB}
       AND NOT EXISTS(SELECT 1 FROM vector_members m WHERE m.revision=(SELECT revision FROM deployment WHERE id=1)
         AND m.input_key=${vectorKeySql("shared_vectors.vector_id")})`,
    ).bind(Date.now() + DELETE_DELAY, cursor, page?.last ?? cursor),
    env.DB.prepare(
      `UPDATE vector_sweep SET scope=?,cursor=? WHERE id=1 AND ${NO_ACTIVE_JOB}`,
    ).bind(active.scope, page!.total < SWEEP_PAGE ? null : page!.last),
  ]);
}
