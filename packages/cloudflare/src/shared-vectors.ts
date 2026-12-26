import * as core from "@vault-agent/core/portable";
import type { Env } from "./config.js";
import {
  descriptor,
  ProviderOperations,
  WorkersAIEmbeddingProvider,
} from "./provider.js";

export const SHARED_VECTOR_LAYOUT = 2;
// SQLite uses a partial index only when a query repeats its condition.
export const LIVE_VECTOR = "state IN ('pending','ready')";
export const UNFINISHED_VECTOR = "state<>'ready'";
/** No synchronization job can add or publish vector members. */
export const NO_ACTIVE_JOB =
  "NOT EXISTS(SELECT 1 FROM ingestion_jobs WHERE state NOT IN ('complete','failed','uploading','preparing'))";

const MEMBER_PAGE = 20;
// Four inputs at the provider's 8,000-byte limit fit its 32,000-byte batch.
const SUBMIT_BATCH = 4;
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

type Work = {
  vector_id: string;
  input_key: string;
  submitted: number | null;
  error: string | null;
};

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

/** Add a pending vector for each input without a live one; IDs are never reused. */
export async function addSharedVectors(env: Env, keys: Iterable<string>) {
  const { namespace } = await sharedVectorIdentity(
    env.VAULT_ID,
    env.EMBEDDING_MODEL_REVISION,
  );
  const rows = await Promise.all(
    [...new Set(keys)].map(async (key) => [
      await core.contentRevision(
        JSON.stringify([namespace, key, crypto.randomUUID()]),
      ),
      key,
    ]),
  );
  return env.DB.prepare(
    `INSERT OR IGNORE INTO shared_vectors(vector_id,input_key,state)
     SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),'pending' FROM json_each(?)`,
  ).bind(JSON.stringify(rows));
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
    `UPDATE shared_vectors SET state='pending',submitted=NULL,error=NULL,due=0
     WHERE state='ready' AND vector_id IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(ids));
}

async function recordMembers(env: Env, revision: string, cursor: string) {
  const { results: chunks } = await env.DB.prepare(
    `SELECT c.chunk_id,json_extract(c.data,'$.embedding_input_text') AS text
     FROM chunks c WHERE c.revision=? AND c.chunk_id>?
     AND NOT EXISTS(SELECT 1 FROM vector_members m WHERE m.revision=c.revision AND m.chunk_id=c.chunk_id)
     ORDER BY c.chunk_id LIMIT ?`,
  )
    .bind(revision, cursor, MEMBER_PAGE)
    .all<{ chunk_id: string; text: string }>();
  if (!chunks.length) return null;
  const model = descriptor(env.EMBEDDING_MODEL_REVISION);
  const members = await Promise.all(
    chunks.map(async ({ chunk_id, text }) => [
      chunk_id,
      await core.embeddingInputKey(model, text),
    ]),
  );
  const keys = [...new Set(members.map(([, key]) => key!))];
  const { results: ready } = await env.DB.prepare(
    `SELECT vector_id FROM shared_vectors WHERE ${LIVE_VECTOR} AND state='ready'
     AND input_key IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(keys))
    .all<{ vector_id: string }>();
  const ids = ready.map(({ vector_id }) => vector_id);
  const stored = await storedVectors(env, ids);
  const missing = ids.filter((id) => !stored.has(id));
  return {
    cursor: chunks.at(-1)!.chunk_id,
    statements: [
      env.DB.prepare(
        `INSERT OR REPLACE INTO vector_members(revision,chunk_id,input_key)
         SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)`,
      ).bind(revision, JSON.stringify(members)),
      await addSharedVectors(env, keys),
      ...(missing.length ? [markMissing(env, missing)] : []),
    ],
  };
}

const USED_BY_REVISION =
  "EXISTS(SELECT 1 FROM vector_members m WHERE m.input_key=v.input_key AND m.revision=?)";

async function pendingWork(
  env: Env,
  revision: string,
  dueBefore: number,
  submitted: boolean,
) {
  const { results } = await env.DB.prepare(
    `SELECT v.vector_id,v.input_key,v.submitted,v.error FROM shared_vectors v
     WHERE v.${UNFINISHED_VECTOR} AND v.state='pending' AND v.due<=?
     AND v.submitted IS ${submitted ? "NOT NULL" : "NULL"} AND ${USED_BY_REVISION}
     ORDER BY ${submitted ? "v.submitted" : "v.error IS NOT NULL,v.due"},v.vector_id LIMIT ?`,
  )
    .bind(dueBefore, revision, submitted ? CONFIRM_BATCH : SUBMIT_BATCH)
    .all<Work>();
  if (submitted) return results;
  // Retry failed inputs alone: one invalid input must not block the others.
  return results[0]?.error
    ? results.slice(0, 1)
    : results.filter(({ error }) => !error);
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

async function submit(env: Env, revision: string, work: readonly Work[]) {
  const { results: inputs } = await env.DB.prepare(
    `SELECT requested.value AS input_key,(
       SELECT json_extract(c.data,'$.embedding_input_text') FROM vector_members m
       JOIN chunks c ON c.revision=m.revision AND c.chunk_id=m.chunk_id
       WHERE m.input_key=requested.value AND m.revision=? LIMIT 1) AS text
     FROM json_each(?) requested`,
  )
    .bind(revision, JSON.stringify(work.map(({ input_key }) => input_key)))
    .all<{ input_key: string; text: string | null }>();
  const texts = new Map(inputs.map((row) => [row.input_key, row.text]));
  const prepared = await core.prepareEmbeddingBatch(
    work.map((row) => ({
      chunkId: row.vector_id,
      contentHash: row.input_key,
      text: texts.get(row.input_key) ?? "",
    })),
    {
      enabled: true,
      provider: new WorkersAIEmbeddingProvider(
        env.AI!,
        env.EMBEDDING_MODEL_REVISION,
      ),
      cache: { get: (key) => cachedEmbedding(env, key) },
    },
  );
  if (prepared.some((entry) => entry.cacheKey !== entry.contentHash))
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
  return [
    env.DB.prepare(
      `UPDATE shared_vectors SET submitted=?,error=NULL,due=0
       WHERE state='pending' AND vector_id IN (SELECT value FROM json_each(?))`,
    ).bind(Date.now(), JSON.stringify(work.map(({ vector_id }) => vector_id))),
  ];
}

/** An accepted mutation proves nothing: a query has to return the vector. */
async function confirm(env: Env, work: readonly Work[]) {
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
        !stored.has(row.vector_id) &&
        row.submitted! < Date.now() - RESUBMIT_AFTER,
    )
    .map((row) => row.vector_id);
  return [
    ...(visible.length
      ? [
          env.DB.prepare(
            `UPDATE shared_vectors SET state='ready',error=NULL,due=0
             WHERE state='pending' AND vector_id IN (SELECT value FROM json_each(?))`,
          ).bind(JSON.stringify(visible)),
        ]
      : []),
    ...(lost.length
      ? [
          env.DB.prepare(
            `UPDATE shared_vectors SET submitted=NULL
             WHERE state='pending' AND vector_id IN (SELECT value FROM json_each(?))`,
          ).bind(JSON.stringify(lost)),
        ]
      : []),
  ];
}

/** One step of a full build; null when every vector of the revision is ready. */
export async function buildVectorBatch(
  env: Env,
  revision: string,
  cursor: string,
) {
  const members = await recordMembers(env, revision, cursor);
  if (members) return members;
  const now = Number.MAX_SAFE_INTEGER; // A build does not wait for retry times.
  const unsubmitted = await pendingWork(env, revision, now, false);
  if (unsubmitted.length)
    return { cursor, statements: await submit(env, revision, unsubmitted) };
  const submitted = await pendingWork(env, revision, now, true);
  return submitted.length
    ? { cursor, statements: await confirm(env, submitted) }
    : null;
}

/** Upload batches of the active index, then confirm submitted vectors. */
export async function catchUpVectors(
  env: Env,
  revision: string,
  maxBatches = 1,
  deadline = Infinity,
) {
  // A failed upload must not prevent the confirmation of other vectors.
  for (const submitted of [false, true])
    for (let n = 0; n < maxBatches && Date.now() < deadline; n++) {
      const work = await pendingWork(env, revision, Date.now(), submitted);
      if (!work.length) break;
      try {
        const statements = submitted
          ? await confirm(env, work)
          : await submit(env, revision, work);
        // Vectors that are not visible yet would only be selected again.
        if (!statements.length) break;
        await env.DB.batch(statements);
      } catch {
        await env.DB.prepare(
          `UPDATE shared_vectors SET error='EMBEDDING_UNAVAILABLE',due=?
           WHERE state='pending' AND vector_id IN (SELECT value FROM json_each(?))`,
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
    `SELECT vector_id FROM shared_vectors WHERE ${UNFINISHED_VECTOR} AND state='${state}' AND due<=? ORDER BY due LIMIT ?`,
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
       AND NOT EXISTS(SELECT 1 FROM vector_members m WHERE m.input_key=shared_vectors.input_key
         AND m.revision=(SELECT revision FROM deployment WHERE id=1))`,
    ).bind(Date.now() + DELETE_DELAY, cursor, page?.last ?? cursor),
    env.DB.prepare(
      `UPDATE vector_sweep SET scope=?,cursor=? WHERE id=1 AND ${NO_ACTIVE_JOB}`,
    ).bind(active.scope, page!.total < SWEEP_PAGE ? null : page!.last),
  ]);
}
