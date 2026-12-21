import * as core from "@vault-agent/core/portable";
import type { Env } from "./config.js";
import { utf8Bytes } from "./index-row-limits.js";

export async function stagePCloudLinkNames(
  env: Env,
  job: string,
  revision: string,
  cursor: string,
) {
  const { results } = await env.DB.prepare(
    `SELECT note_id,path,json_extract(data,'$.title') AS title,json_extract(data,'$.aliases_json') AS aliases_json
     FROM indexed_notes WHERE revision=? AND note_id>? ORDER BY note_id LIMIT 8`,
  )
    .bind(revision, cursor)
    .all<{
      note_id: string;
      path: string;
      title: string | null;
      aliases_json: string | null;
    }>();
  const statements: D1PreparedStatement[] = [];
  let bytes = 0;
  let last: string | undefined;
  for (const row of results) {
    const json = JSON.stringify(core.indexLinkNames(row));
    const size = utf8Bytes(json);
    if (bytes && bytes + size > 512 * 1024) break;
    statements.push(
      env.DB.prepare(
        "INSERT OR IGNORE INTO pcloud_link_names SELECT ?,value,? FROM json_each(?)",
      ).bind(job, row.note_id, json),
    );
    bytes += size;
    last = row.note_id;
  }
  return { cursor: last, statements };
}

export async function resolvePCloudLinks(
  env: Env,
  job: string,
  revision: string,
  row: core.IndexRow,
) {
  const links = core.indexLinkInputs(row);
  if (!links.length)
    return core.resolveIndexLinkRow(row, new Map(), new Map(), links);
  const { names, paths } = core.indexLinkLookupKeys(row, links);
  const [named, exact] = await env.DB.batch<{
    key: string;
    matches?: string;
    note_id?: string;
  }>([
    env.DB.prepare(
      `SELECT targets.value AS key,(SELECT json_group_array(note_id) FROM (
         SELECT note_id FROM pcloud_link_names WHERE job=? AND name=targets.value ORDER BY note_id LIMIT 2
       )) AS matches FROM json_each(?) targets`,
    ).bind(job, JSON.stringify(names)),
    env.DB.prepare(
      `SELECT n.path AS key,n.note_id FROM json_each(?) targets
       JOIN indexed_notes n ON n.revision=? AND n.path=targets.value`,
    ).bind(JSON.stringify(paths), revision),
  ]);
  const byName = new Map(
    named!.results.map((item) => [
      item.key,
      JSON.parse(item.matches!) as string[],
    ]),
  );
  const byPath = new Map(
    exact!.results.map((item) => [item.key, item.note_id!]),
  );
  return core.resolveIndexLinkRow(row, byPath, byName, links);
}
