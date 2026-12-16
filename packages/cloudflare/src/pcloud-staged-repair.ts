import * as core from "@vault-agent/core/portable";
import type { Env } from "./config.js";
import { D1MetadataStore } from "./d1.js";
import { pcloudFtsDelete } from "./pcloud-delta.js";
import { VectorizeStore } from "./vectorize.js";

type Observed = { size: number; version: string; updated: string };
type Candidate = {
  path: string;
  observation: string | null;
  note_id: string | null;
  changed: number;
};

export async function nextStagedPCloudChange(
  env: Env,
  job: string,
  revision: string,
  after: string,
) {
  const { results } = await env.DB.prepare(
    `WITH paths AS (
       SELECT path FROM (
         SELECT path FROM ingestion_entries WHERE job=?1 AND path>?3
         ORDER BY path LIMIT 64
       )
       UNION
       SELECT path FROM (
         SELECT path FROM pcloud_scan_nodes WHERE job=?1 AND pass='repair'
           AND kind='note' AND path>?3 ORDER BY path LIMIT 64
       )
       ORDER BY path LIMIT 64
     )
     SELECT p.path,r.observation,n.note_id,
       (e.path IS NULL OR r.path IS NULL OR e.kind IS NOT 'note'
        OR e.size IS NOT json_extract(r.observation,'$.size')
        OR e.etag IS NOT json_extract(r.observation,'$.version')
        OR e.object_version IS NOT json_extract(r.observation,'$.version')
        OR e.updated IS NOT json_extract(r.observation,'$.updated')) AS changed
     FROM paths p
     LEFT JOIN ingestion_entries e ON e.job=?1 AND e.path=p.path
     LEFT JOIN pcloud_scan_nodes r ON r.job=?1 AND r.pass='repair' AND r.path=p.path AND r.kind='note'
     LEFT JOIN notes n ON n.revision=?2 AND n.path=p.path
     ORDER BY p.path`,
  )
    .bind(job, revision, after)
    .all<Candidate>();
  const change = results.find((row) => row.changed);
  return { change, cursor: change?.path ?? results.at(-1)?.path };
}

export async function prepareStagedPCloudChange(
  env: Env,
  job: string,
  revision: string,
  manifest: core.IndexManifest,
  semantic: boolean,
  change: Candidate,
) {
  const { path, note_id: noteId, observation } = change;
  const { results: chunks } = await env.DB.prepare(
    "SELECT chunk_id FROM chunks WHERE revision=? AND note_id=? ORDER BY chunk_index LIMIT 16",
  )
    .bind(revision, noteId)
    .all<{ chunk_id: string }>();
  if (chunks.length) {
    const ids = chunks.map(({ chunk_id }) => chunk_id);
    if (semantic) {
      const vectors = new VectorizeStore(
        env.VECTORS,
        new D1MetadataStore(
          env.DB,
          env.VAULT_ID,
          revision,
          manifest,
          () => true,
        ),
        env.EMBEDDING_MODEL_REVISION,
      );
      const externalIds = await Promise.all(ids.map((id) => vectors.id(id)));
      const external = await vectors.operations.run(() =>
        env.VECTORS!.getByIds(externalIds),
      );
      if (external.length) {
        await vectors.delete(ids);
        return { done: false, chunksRemoved: 0, statements: [] };
      }
    }
    const selected = JSON.stringify(ids);
    return {
      done: false,
      chunksRemoved: chunks.length,
      statements: [
        ...ids.flatMap((id) => pcloudFtsDelete(env, revision, id, true)),
        env.DB.prepare(
          "DELETE FROM ingestion_vectors WHERE revision=? AND chunk_id IN (SELECT value FROM json_each(?))",
        ).bind(revision, selected),
        env.DB.prepare(
          "DELETE FROM chunks WHERE revision=? AND chunk_id IN (SELECT value FROM json_each(?))",
        ).bind(revision, selected),
      ],
    };
  }
  const actual = observation ? (JSON.parse(observation) as Observed) : null;
  return {
    done: true,
    chunksRemoved: 0,
    statements: [
      ...(noteId
        ? [
            env.DB.prepare(
              "DELETE FROM pcloud_link_names WHERE job=? AND note_id=?",
            ).bind(job, noteId),
            env.DB.prepare(
              "DELETE FROM pcloud_large_note_data WHERE revision=? AND note_id=?",
            ).bind(revision, noteId),
            env.DB.prepare(
              "DELETE FROM notes WHERE revision=? AND note_id=?",
            ).bind(revision, noteId),
          ]
        : []),
      env.DB.prepare(
        "DELETE FROM source_observations WHERE revision=? AND path=?",
      ).bind(revision, path),
      env.DB.prepare("DELETE FROM sources WHERE revision=? AND path=?").bind(
        revision,
        path,
      ),
      actual
        ? env.DB.prepare(
            `INSERT INTO ingestion_entries(job,path,kind,size,etag,updated,object_version)
             VALUES(?,?,'note',?,?,?,?)
             ON CONFLICT(job,path) DO UPDATE SET kind='note',size=excluded.size,
               etag=excluded.etag,updated=excluded.updated,object_version=excluded.object_version,
               processed=0,digest=NULL`,
          ).bind(
            job,
            path,
            actual.size,
            actual.version,
            actual.updated,
            actual.version,
          )
        : env.DB.prepare(
            "DELETE FROM ingestion_entries WHERE job=? AND path=?",
          ).bind(job, path),
    ],
  };
}
