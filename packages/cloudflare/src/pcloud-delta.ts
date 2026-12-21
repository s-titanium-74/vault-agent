import * as core from "@vault-agent/core/portable";
import { config, type Env } from "./config.js";
import { ftsName } from "./d1.js";
import { descriptor } from "./provider.js";
import {
  DELTA_MAX_BYTES,
  DELTA_MAX_STATEMENTS,
  rebuildDelta,
  prepareDeltaChunkWrites,
  type DeltaFtsWrites,
  type ScanEntry,
} from "./incremental.js";
import { INLINE_NOTE_BYTES, jsonBytes, utf8Bytes } from "./index-row-limits.js";

export const PCLOUD_DELTA_MAX_FILES = 8;
const MAX_CHUNKS = 32;
type ExtendedSize = {
  note_count: number;
  chunk_count: number;
  entry_count: number;
  indexed_bytes: number;
};

export function pcloudFtsInsert(
  env: Env,
  revision: string,
  chunkId: string,
  text: string,
  normalized: string,
  replacing = false,
) {
  const inserts = [
    env.DB.prepare(
      `INSERT INTO ${ftsName(revision)}(rowid,chunk_id,lexical_text)
       SELECT fts_rowid,chunk_id,? FROM pcloud_fts_rows WHERE revision=? AND chunk_id=?`,
    ).bind(text, revision, chunkId),
    env.DB.prepare(
      `INSERT INTO ${core.nativeTrigramTable(revision)}(rowid,chunk_id,lexical_text)
       SELECT fts_rowid,chunk_id,? FROM pcloud_fts_rows WHERE revision=? AND chunk_id=?`,
    ).bind(normalized, revision, chunkId),
  ];
  if (replacing) return inserts;
  return [
    env.DB.prepare(
      `INSERT INTO pcloud_fts_rows(revision,chunk_id,fts_rowid)
       SELECT ?,?,coalesce(max(fts_rowid),0)+1 FROM pcloud_fts_rows WHERE revision=?`,
    ).bind(revision, chunkId, revision),
    ...inserts,
  ];
}

export async function pcloudDeltaParent(
  env: Env,
  store: string,
  semantic: boolean,
) {
  const parent = await env.DB.prepare(
    `SELECT z.entry_count,s.manifest,g.state,g.descriptor
     FROM pcloud_snapshot_sizes z JOIN snapshots s ON s.revision=z.revision
     LEFT JOIN embedding_generations g ON g.revision=s.revision
     WHERE z.revision=? AND z.fts_lookup=1`,
  )
    .bind(store)
    .first<{
      entry_count: number;
      manifest: string;
      state: string | null;
      descriptor: string | null;
    }>();
  if (!parent) return null;
  const manifest = JSON.parse(parent.manifest) as core.IndexManifest;
  if (
    manifest.vaultIdentity !== env.VAULT_ID ||
    manifest.schemaVersion !== core.INDEX_SCHEMA_VERSION ||
    manifest.targetChunkSize !== core.TARGET_CHUNK_SIZE ||
    manifest.maxChunkSize !== core.MAX_CHUNK_SIZE
  )
    return null;
  const expected = descriptor(env.EMBEDDING_MODEL_REVISION);
  if (
    semantic
      ? parent.state !== "ready" ||
        parent.descriptor !== JSON.stringify(expected) ||
        manifest.embeddingModel !== expected.model ||
        manifest.embeddingDimension !== expected.dimension
      : manifest.embeddingModel !== null || manifest.embeddingDimension !== null
  )
    return null;
  return { total: parent.entry_count, manifest };
}

export async function planPCloudDelta(
  env: Env,
  job: string,
  store: string,
  filesAccepted: number,
  semantic: boolean,
) {
  const parent = await pcloudDeltaParent(env, store, semantic);
  if (!parent || filesAccepted !== parent.total) return null;
  const { results } = await env.DB.prepare(
    `SELECT e.path,s.path AS prior,e.kind,s.kind AS prior_kind
     FROM ingestion_entries e LEFT JOIN sources s ON s.revision=? AND s.path=e.path
     LEFT JOIN source_observations o ON o.revision=s.revision AND o.path=s.path
     WHERE e.job=? AND (
       s.path IS NULL OR e.kind IS NOT s.kind OR e.size IS NOT s.size OR e.updated IS NOT s.updated
       OR o.digest IS NOT s.digest OR o.etag IS NOT e.etag OR o.object_version IS NOT e.object_version
     ) ORDER BY e.path LIMIT ?`,
  )
    .bind(store, job, PCLOUD_DELTA_MAX_FILES + 1)
    .all<{
      path: string;
      prior: string | null;
      kind: string;
      prior_kind: string | null;
    }>();
  if (
    !results.length ||
    results.length > PCLOUD_DELTA_MAX_FILES ||
    results.some(
      (row) =>
        row.prior === null || row.kind !== "note" || row.prior_kind !== "note",
    )
  )
    return null;
  return { paths: results.map(({ path }) => path), manifest: parent.manifest };
}

type StagedNote = { note: core.IndexRow; chunks: core.IndexRow[] };
type ChangedNote = ScanEntry & {
  processed: number;
  prior_digest: string | null;
  previous: string | null;
  staged: string | null;
};

async function membershipAffectsLinks(
  env: Env,
  store: string,
  membership: ReadonlyMap<string, core.IndexRow>,
) {
  if (!membership.size) return false;
  const paths = JSON.stringify([...membership.keys()]);
  const names = JSON.stringify([
    ...new Set([...membership.values()].flatMap(core.indexLinkNames)),
  ]);
  const candidates = await env.DB.prepare(
    `SELECT n.path,l.value AS link FROM indexed_notes n
     LEFT JOIN json_each(json_extract(n.data,'$.wikilinks_json')) l
     WHERE n.revision=? AND n.path NOT IN (SELECT value FROM json_each(?))
       AND (json_type(n.data,'$.wikilinks_json') IS NOT 'text'
        OR json_extract(l.value,'$.target') IN (SELECT value FROM json_each(?))
        OR json_type(l.value,'$.targetPath')='text')
     LIMIT 257`,
  )
    .bind(store, paths, names)
    .all<{ path: string; link: string | null }>();
  const namesSet = new Set<string>(JSON.parse(names));
  return (
    candidates.results.length > 256 ||
    candidates.results.some(({ path, link }) => {
      if (!link) return true;
      const raw = JSON.parse(link) as core.WikilinkInfo;
      const explicit = core.indexedWikilinkPath(raw, path);
      return (
        namesSet.has(raw.target) || (!!explicit && membership.has(explicit))
      );
    })
  );
}

export function pcloudFtsDelete(
  env: Env,
  store: string,
  id: string,
  removed: boolean,
) {
  return [
    env.DB.prepare(
      `DELETE FROM ${ftsName(store)} WHERE rowid=(SELECT fts_rowid FROM pcloud_fts_rows WHERE revision=? AND chunk_id=?)`,
    ).bind(store, id),
    env.DB.prepare(
      `DELETE FROM ${core.nativeTrigramTable(store)} WHERE rowid=(SELECT fts_rowid FROM pcloud_fts_rows WHERE revision=? AND chunk_id=?)`,
    ).bind(store, id),
    ...(removed
      ? [
          env.DB.prepare(
            "DELETE FROM pcloud_fts_rows WHERE revision=? AND chunk_id=?",
          ).bind(store, id),
        ]
      : []),
  ];
}

function pcloudFtsWrites(env: Env, store: string): DeltaFtsWrites {
  return {
    delete: (id, removed) => pcloudFtsDelete(env, store, id, removed),
    insert: (id, text, normalized, replacing) =>
      pcloudFtsInsert(env, store, id, text, normalized, replacing),
  };
}

/** Build publication writes for the changed-note subset. The caller fences the commit. */
export async function preparePCloudDeltaCommit(
  env: Env,
  job: string,
  store: string,
  manifest: core.IndexManifest,
  semantic: boolean,
  paths: readonly string[],
  selective?: readonly core.PCloudDiffChange[],
) {
  if (!paths.length || paths.length > PCLOUD_DELTA_MAX_FILES)
    return rebuildDelta;
  const [current, changes] = await Promise.all([
    env.DB.prepare(
      `SELECT note_count,chunk_count,entry_count,indexed_bytes FROM pcloud_snapshot_sizes
       WHERE revision=? AND fts_lookup=1`,
    )
      .bind(store)
      .first<ExtendedSize>(),
    env.DB.prepare(
      `SELECT e.*,selected.value AS selected_path,s.kind AS prior_kind,s.digest AS prior_digest,n.data AS previous,d.data AS staged
       FROM json_each(?) selected LEFT JOIN ingestion_entries e ON e.job=? AND e.path=selected.value
       LEFT JOIN sources s ON s.revision=? AND s.path=selected.value
       LEFT JOIN indexed_notes n ON n.revision=s.revision AND n.path=s.path
       LEFT JOIN prepared_deltas d ON d.job=e.job AND d.path=e.path
       ORDER BY selected.value LIMIT ?`,
    )
      .bind(JSON.stringify(paths), job, store, PCLOUD_DELTA_MAX_FILES)
      .all<
        ChangedNote & { selected_path: string; prior_kind: string | null }
      >(),
  ]);
  const allowed = config(env).allowed;
  if (!current || changes.results.length !== paths.length) return rebuildDelta;

  const intended = new Map(selective?.map((change) => [change.path, change]));
  const membership = new Map<string, core.IndexRow>();
  const noteWrites: { old: string | null; row: core.IndexRow }[] = [];
  const removals: { row: core.IndexRow; bytes: number }[] = [];
  const replacementChunks: core.IndexRow[] = [];
  const replacementNotes: string[] = [];
  for (const change of changes.results) {
    const path = change.selected_path;
    if (!allowed(path)) return rebuildDelta;
    const event = intended.get(path);
    const addition = event?.current && event.addition;
    if (addition && (change.previous !== null || change.prior_kind !== null))
      return rebuildDelta;
    if (
      !addition &&
      (change.prior_kind !== "note" ||
        !change.previous ||
        utf8Bytes(change.previous) > INLINE_NOTE_BYTES)
    )
      return rebuildDelta;
    const previous = change.previous
      ? (JSON.parse(change.previous) as core.IndexRow)
      : null;
    if (previous && previous.content_hash !== change.prior_digest)
      return rebuildDelta;
    if (event && !event.current) {
      if (!previous || change.processed !== null) return rebuildDelta;
      membership.set(path, previous);
      removals.push({ row: previous, bytes: utf8Bytes(change.previous!) });
      replacementNotes.push(String(previous.note_id));
      continue;
    }
    if (
      !change.processed ||
      change.kind !== "note" ||
      !change.digest ||
      !change.etag ||
      !change.object_version
    )
      return rebuildDelta;
    if (change.staged) {
      const staged = JSON.parse(change.staged) as StagedNote;
      if (
        !staged.note ||
        !staged.chunks ||
        staged.note.content_hash !== change.digest ||
        replacementChunks.length + staged.chunks.length > MAX_CHUNKS
      )
        return rebuildDelta;
      if (!previous && core.indexLinkInputs(staged.note).length !== 0)
        return rebuildDelta;
      const row = previous
        ? core.reuseResolvedIndexLinks(previous, staged.note)
        : staged.note;
      if (!row || jsonBytes(row) > INLINE_NOTE_BYTES) return rebuildDelta;
      if (previous) replacementNotes.push(String(previous.note_id));
      else membership.set(path, row);
      replacementChunks.push(...staged.chunks);
      noteWrites.push({ old: change.previous, row });
    } else {
      if (!previous || change.prior_digest !== change.digest)
        return rebuildDelta;
      const row = {
        ...previous,
        file_size: change.size,
        mtime_ms: Date.parse(change.updated),
      };
      if (!core.indexRowsEqual(previous, row))
        noteWrites.push({ old: change.previous, row });
    }
  }
  if (await membershipAffectsLinks(env, store, membership)) return rebuildDelta;

  const { results: oldChunks } = await env.DB.prepare(
    `SELECT c.chunk_id,c.data,f.chunk_id AS indexed_chunk FROM json_each(?) selected
     JOIN chunks c ON c.revision=? AND c.note_id=selected.value
     LEFT JOIN pcloud_fts_rows m ON m.revision=c.revision AND m.chunk_id=c.chunk_id
     LEFT JOIN ${ftsName(store)} f ON f.rowid=m.fts_rowid
     LIMIT ?`,
  )
    .bind(JSON.stringify(replacementNotes), store, MAX_CHUNKS + 1)
    .all<{ chunk_id: string; data: string; indexed_chunk: string | null }>();
  if (
    oldChunks.length > MAX_CHUNKS ||
    oldChunks.some((row) => row.indexed_chunk !== row.chunk_id)
  )
    return rebuildDelta;
  const previousChunks = oldChunks.map(
    (row) => JSON.parse(row.data) as core.IndexRow,
  );
  const chunkDelta = core.prepareIndexDelta(
    previousChunks,
    replacementChunks,
    "chunk_id",
  );
  const observations = changes.results
    .filter((change) => change.path != null)
    .map(({ path, size, digest, etag, updated, object_version }) => ({
      path,
      size,
      digest,
      etag,
      updated,
      object_version,
    }));
  const preparedBytes =
    noteWrites.reduce((sum, n) => sum + jsonBytes(n.row), 0) +
    chunkDelta.upserts.reduce((sum, c) => sum + jsonBytes(c), 0) +
    jsonBytes(observations);
  if (preparedBytes > DELTA_MAX_BYTES) return rebuildDelta;

  const chunksAfter =
    current.chunk_count + replacementChunks.length - previousChunks.length;
  const noteDelta =
    noteWrites.filter((write) => write.old === null).length - removals.length;
  const notesAfter = current.note_count + noteDelta;
  const entriesAfter = current.entry_count + noteDelta;
  const encoder = new TextEncoder();
  const replacedIds = new Set(
    [...chunkDelta.upserts, ...chunkDelta.removals].map((row) => row.chunk_id),
  );
  const bytesAfter =
    current.indexed_bytes +
    noteWrites.reduce(
      (sum, n) =>
        sum +
        jsonBytes(n.row) -
        (n.old === null ? 0 : encoder.encode(n.old).length),
      0,
    ) +
    chunkDelta.upserts.reduce((sum, c) => sum + jsonBytes(c), 0) -
    removals.reduce((sum, n) => sum + n.bytes, 0) -
    oldChunks.reduce(
      (sum, c) =>
        sum + (replacedIds.has(c.chunk_id) ? encoder.encode(c.data).length : 0),
      0,
    );
  if (
    !Number.isSafeInteger(notesAfter) ||
    notesAfter < 0 ||
    !Number.isSafeInteger(entriesAfter) ||
    entriesAfter < 0 ||
    !Number.isSafeInteger(chunksAfter) ||
    chunksAfter < 0 ||
    !Number.isSafeInteger(bytesAfter) ||
    bytesAfter < 0
  )
    return rebuildDelta;

  const { statements, lexicalInserts, lexicalBytes } =
    await prepareDeltaChunkWrites(
      env,
      job,
      store,
      manifest,
      semantic,
      previousChunks,
      chunkDelta,
      pcloudFtsWrites(env, store),
    );
  for (const { row } of removals)
    statements.push(
      env.DB.prepare("DELETE FROM notes WHERE revision=? AND note_id=?").bind(
        store,
        row.note_id,
      ),
      env.DB.prepare(
        "DELETE FROM source_observations WHERE revision=? AND path=?",
      ).bind(store, row.path),
      env.DB.prepare("DELETE FROM sources WHERE revision=? AND path=?").bind(
        store,
        row.path,
      ),
    );
  for (const { row } of noteWrites)
    statements.push(
      env.DB.prepare(
        `INSERT INTO notes(revision,note_id,path,data) VALUES(?,?,?,?)
         ON CONFLICT(revision,note_id) DO UPDATE SET data=excluded.data`,
      ).bind(store, row.note_id, row.path, JSON.stringify(row)),
    );
  for (const row of chunkDelta.upserts)
    statements.push(
      env.DB.prepare(
        `INSERT INTO chunks VALUES(?,?,?,?,?) ON CONFLICT(revision,chunk_id)
       DO UPDATE SET note_id=excluded.note_id,chunk_index=excluded.chunk_index,data=excluded.data`,
      ).bind(
        store,
        row.chunk_id,
        row.note_id,
        row.chunk_index,
        JSON.stringify(row),
      ),
    );
  statements.push(...lexicalInserts);
  for (const observation of observations) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO sources(revision,path,kind,size,digest,updated) VALUES(?,?,'note',?,?,?)
         ON CONFLICT(revision,path) DO UPDATE SET size=excluded.size,digest=excluded.digest,updated=excluded.updated`,
      ).bind(
        store,
        observation.path,
        observation.size,
        observation.digest,
        observation.updated,
      ),
      env.DB.prepare(
        `INSERT INTO source_observations VALUES(?,?,?,?,?) ON CONFLICT(revision,path)
         DO UPDATE SET digest=excluded.digest,etag=excluded.etag,object_version=excluded.object_version`,
      ).bind(
        store,
        observation.path,
        observation.digest,
        observation.etag,
        observation.object_version,
      ),
    );
  }
  if (
    preparedBytes + lexicalBytes > DELTA_MAX_BYTES ||
    statements.length + 10 > DELTA_MAX_STATEMENTS
  )
    return rebuildDelta;
  const nextManifest = {
    ...manifest,
    noteCount: notesAfter,
    chunkCount: chunksAfter,
  };
  statements.push(
    env.DB.prepare(
      "UPDATE snapshots SET manifest=?,note_count=?,entry_count=?,chunk_count=?,indexed_bytes=? WHERE revision=?",
    ).bind(
      JSON.stringify(nextManifest),
      Math.min(notesAfter, 500),
      Math.min(entriesAfter, 500),
      Math.min(chunksAfter, 2000),
      Math.min(bytesAfter, 16777216),
      store,
    ),
    env.DB.prepare(
      "UPDATE pcloud_snapshot_sizes SET note_count=?,entry_count=?,chunk_count=?,indexed_bytes=? WHERE revision=?",
    ).bind(notesAfter, entriesAfter, chunksAfter, bytesAfter, store),
  );
  Object.assign(manifest, nextManifest);
  return {
    fits: true,
    statements,
    changedNotes: noteWrites.length + removals.length,
    changedChunks: chunkDelta.upserts.length,
  };
}
