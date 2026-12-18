import {
  matchesPCloudObservation,
  type PCloudFolder,
  type PCloudObservation,
} from "@vault-agent/core/portable";
import type { Env } from "./config.js";
import { CloudError } from "./errors.js";
import { pcloudSource } from "./source.js";

type ScanPass = "scanning" | "validating" | "publishing" | "repair";
const BATCH_SIZE = 64;

export async function scanPCloudFolder(env: Env, job: string, pass: ScanPass) {
  const queued = await env.DB.prepare(
    `SELECT provider_id AS id,path,parent_id AS parentId FROM pcloud_scan_nodes
     WHERE job=? AND pass=? AND kind='folder' AND done=0 ORDER BY path LIMIT 1`,
  )
    .bind(job, pass)
    .first<PCloudFolder>();
  const started =
    queued ||
    (await env.DB.prepare(
      "SELECT 1 FROM pcloud_scan_nodes WHERE job=? AND pass=? AND path=''",
    )
      .bind(job, pass)
      .first());
  if (!queued && started) return null;

  const target = queued ?? {
    id: env.PCLOUD_FOLDER_ID!,
    path: "",
    parentId: null,
  };
  const { folders, notes, counts } = await pcloudSource(env).observeScanFolder(
    target,
    pass !== "repair",
  );
  const confirmation = pass === "validating" || pass === "publishing";
  const verifiedCount = (id: string) =>
    confirmation && counts.has(id) ? String(counts.get(id)) : null;
  const nodes = [
    ...(!queued
      ? [["folder", target.id, "", null, 1, verifiedCount(target.id)]]
      : []),
    ...folders.map((folder) => [
      "folder",
      folder.id,
      folder.path,
      folder.parentId,
      counts.has(folder.id) ? 1 : 0,
      verifiedCount(folder.id),
    ]),
    ...(pass === "repair" ? notes : []).map((note) => [
      "note",
      note.fileId,
      note.path,
      target.id,
      1,
      { version: note.version, size: note.size, updated: note.updated },
    ]),
  ];
  const statements: D1PreparedStatement[] = [];
  const checks: D1PreparedStatement[] = [];
  const confirmations: D1PreparedStatement[] = [];
  if (
    pass === "repair" &&
    new Set(nodes.map(([kind, id]) => `${kind}:${id}`)).size !== nodes.length
  )
    throw new CloudError("SOURCE_REVISION_MISMATCH", 409);
  for (let i = 0; i < nodes.length; i += BATCH_SIZE) {
    const batch = JSON.stringify(nodes.slice(i, i + BATCH_SIZE));
    if (pass === "repair") {
      checks.push(
        env.DB.prepare(
          `SELECT 1 FROM json_each(?1) actual
           LEFT JOIN pcloud_scan_nodes path
             ON path.job=?2 AND path.pass='repair' AND path.path=actual.value->>2
           LEFT JOIN pcloud_scan_nodes identity
             ON identity.job=?2 AND identity.pass='repair' AND identity.kind=actual.value->>0
             AND identity.provider_id=actual.value->>1
           WHERE path.rowid IS NOT NULL OR identity.rowid IS NOT NULL LIMIT 1`,
        ).bind(batch, job),
      );
    }
    statements.push(
      env.DB.prepare(
        `INSERT INTO pcloud_scan_nodes(job,pass,kind,provider_id,path,parent_id,done,observation)
       SELECT ?,?,value->>0,value->>1,value->>2,value->>3,value->>4,value->>5 FROM json_each(?)`,
      ).bind(job, pass, batch),
    );
  }
  if (queued) {
    statements.push(
      env.DB.prepare(
        "UPDATE pcloud_scan_nodes SET done=1,observation=? WHERE job=? AND pass=? AND kind='folder' AND provider_id=?",
      ).bind(verifiedCount(target.id), job, pass, target.id),
    );
  }
  for (let i = 0; pass !== "repair" && i < notes.length; i += BATCH_SIZE) {
    const batch = notes.slice(i, i + BATCH_SIZE);
    if (pass === "scanning") {
      checks.push(
        env.DB.prepare(
          `SELECT 1 FROM json_each(?1) actual
           CROSS JOIN ingestion_entries e INDEXED BY pcloud_ingestion_file_id
           WHERE e.job=?2 AND e.kind='note' AND e.etag=e.object_version
             AND json_valid(e.object_version)
             AND json_extract(e.object_version,'$[0]')=actual.value LIMIT 1`,
        ).bind(JSON.stringify(batch.map(({ fileId }) => fileId)), job),
      );
      statements.push(
        env.DB.prepare(
          `INSERT INTO ingestion_entries(job,path,kind,size,etag,updated,object_version)
         SELECT ?,value->>'path','note',value->>'size',value->>'version',value->>'updated',value->>'version'
         FROM json_each(?)`,
        ).bind(job, JSON.stringify(batch)),
      );
    } else {
      confirmations.push(
        env.DB.prepare(
          `SELECT e.path,e.kind,e.size,e.etag AS version,e.updated,e.object_version AS objectVersion
           FROM json_each(?1) actual LEFT JOIN ingestion_entries e
             ON e.job=?2 AND e.path=actual.value
           ORDER BY actual.key`,
        ).bind(JSON.stringify(batch.map(({ path }) => path)), job),
      );
    }
  }
  if (checks.length) {
    const results = await env.DB.batch(checks);
    if (results.some((result) => result.results.length > 0))
      throw new CloudError("SOURCE_REVISION_MISMATCH", 409);
  }
  if (confirmations.length) {
    const planned = (
      await env.DB.batch<PCloudObservation & { objectVersion: string }>(
        confirmations,
      )
    ).flatMap((result) => result.results);
    if (
      planned.length !== notes.length ||
      notes.some((note, index) => {
        const expected = planned[index];
        return (
          expected?.objectVersion !== note.version ||
          !matchesPCloudObservation(note, expected)
        );
      })
    )
      throw new CloudError("SOURCE_REVISION_MISMATCH", 409);
  }
  return { statements, noteCount: notes.length };
}

export async function assertPCloudScanComplete(
  env: Env,
  job: string,
  pass: Exclude<ScanPass, "repair">,
  discovered: number,
) {
  // Confirmation folders from older Workers have no count and keep their
  // individual note rows. A traversal can resume across the format change.
  const result = await env.DB.prepare(
    `SELECT (SELECT count(*) FROM ingestion_entries WHERE job=?1)
       = CASE WHEN ?2='scanning' THEN ?3 ELSE (
         SELECT coalesce(sum(CASE
           WHEN kind='note' THEN 1
           ELSE CAST(observation AS INTEGER)
         END),0) FROM pcloud_scan_nodes WHERE job=?1 AND pass=?2
       ) END AS matched`,
  )
    .bind(job, pass, discovered)
    .first<{ matched: number }>();
  if (!result?.matched) throw new CloudError("SOURCE_REVISION_MISMATCH", 409);
}
