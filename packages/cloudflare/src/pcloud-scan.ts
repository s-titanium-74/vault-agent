import type { PCloudFolder } from "@vault-agent/core/portable";
import type { Env } from "./config.js";
import { CloudError } from "./errors.js";
import { pcloudSource } from "./source.js";

type ScanPass = "scanning" | "validating" | "publishing";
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
  const { folders, notes } = await pcloudSource(env).observeFolder(target);
  const nodes = [
    ...(!queued ? [["folder", target.id, "", null, 1]] : []),
    ...folders.map((folder) => [
      "folder",
      folder.id,
      folder.path,
      folder.parentId,
      0,
    ]),
    ...notes.map((note) => ["note", note.fileId, note.path, target.id, 1]),
  ];
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < nodes.length; i += BATCH_SIZE) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO pcloud_scan_nodes(job,pass,kind,provider_id,path,parent_id,done)
       SELECT ?,?,value->>0,value->>1,value->>2,value->>3,value->>4 FROM json_each(?)`,
      ).bind(job, pass, JSON.stringify(nodes.slice(i, i + BATCH_SIZE))),
    );
  }
  if (queued) {
    statements.push(
      env.DB.prepare(
        "UPDATE pcloud_scan_nodes SET done=1 WHERE job=? AND pass=? AND kind='folder' AND provider_id=?",
      ).bind(job, pass, target.id),
    );
  }
  const versionChecks: D1PreparedStatement[] = [];
  for (let i = 0; i < notes.length; i += BATCH_SIZE) {
    const observed = JSON.stringify(notes.slice(i, i + BATCH_SIZE));
    if (pass === "scanning") {
      statements.push(
        env.DB.prepare(
          `INSERT INTO ingestion_entries(job,path,kind,size,etag,updated,object_version)
         SELECT ?,value->>'path','note',value->>'size',value->>'version',value->>'updated',value->>'version'
         FROM json_each(?)`,
        ).bind(job, observed),
      );
    } else {
      versionChecks.push(
        env.DB.prepare(
          `SELECT 1 FROM json_each(?) actual
         LEFT JOIN ingestion_entries e ON e.job=? AND e.path=actual.value->>'path'
         WHERE e.kind IS NOT 'note' OR e.size IS NOT actual.value->>'size'
           OR e.etag IS NOT actual.value->>'version' OR e.object_version IS NOT actual.value->>'version'
           OR e.updated IS NOT actual.value->>'updated' LIMIT 1`,
        ).bind(observed, job),
      );
    }
  }
  if (versionChecks.length) {
    const results = await env.DB.batch(versionChecks);
    if (results.some((result) => result.results.length > 0))
      throw new CloudError("SOURCE_REVISION_MISMATCH", 409);
  }
  return { statements, noteCount: notes.length };
}

export async function assertPCloudScanComplete(
  env: Env,
  job: string,
  pass: ScanPass,
) {
  const result = await env.DB.prepare(
    `SELECT (SELECT count(*) FROM pcloud_scan_nodes WHERE job=? AND pass=? AND kind='note')
       = (SELECT count(*) FROM ingestion_entries WHERE job=?) AS matched`,
  )
    .bind(job, pass, job)
    .first<{ matched: number }>();
  if (!result?.matched) throw new CloudError("SOURCE_REVISION_MISMATCH", 409);
}
