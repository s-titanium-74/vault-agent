import * as core from "@vault-agent/core/portable";
import type { Env } from "./config.js";
import { utf8Bytes } from "./index-row-limits.js";
import { fallback, type FallbackReason } from "./pcloud-fallbacks.js";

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

const MAX_LINK_KEYS = 256;
const MAX_LINK_CANDIDATES = 512;

/**
 * Resolve added or relinked notes against active membership with the batch's
 * additions and removals applied. `changedPaths` holds only those two.
 */
export async function resolvePCloudDeltaLinks(
  env: Env,
  store: string,
  sources: readonly core.IndexRow[],
  changedPaths: ReadonlySet<string>,
): Promise<{ rows: core.IndexRow[] } | { reason: FallbackReason }> {
  const names = new Set<string>();
  const paths = new Set<string>();
  for (const row of sources) {
    const keys = core.indexLinkLookupKeys(row, core.indexLinkInputs(row));
    for (const name of keys.names) names.add(name);
    for (const path of keys.paths) paths.add(path);
  }
  for (const { size } of [names, paths])
    if (size > MAX_LINK_KEYS)
      return { reason: fallback("LINK_LOOKUP_LIMIT", size, MAX_LINK_KEYS) };
  const byName = new Map<string, Set<string>>();
  const byPath = new Map<string, string>();
  const admit = (row: core.IndexRow) => {
    for (const name of core.indexLinkNames(row)) {
      if (!names.has(name)) continue;
      const ids = byName.get(name) ?? new Set<string>();
      byName.set(name, ids.add(String(row.note_id)));
    }
  };
  if (names.size) {
    const targets = JSON.stringify([...names]);
    // Match the stem, title and alias rules of indexLinkNames, then recheck there.
    const [named, exact] = await env.DB.batch<core.IndexRow>([
      env.DB.prepare(
        `WITH targets AS MATERIALIZED (SELECT value FROM json_each(?)),
         named AS (
           SELECT note_id,path,json_extract(data,'$.title') AS title,
             json_extract(data,'$.aliases_json') AS aliases_json,
             substr(path,length(rtrim(path,replace(path,'/','')))+1) AS file
           FROM indexed_notes WHERE revision=?
         )
         SELECT note_id,path,title,aliases_json FROM named
         WHERE title IN (SELECT value FROM targets)
           OR CASE WHEN lower(file) LIKE '%.markdown' THEN substr(file,1,length(file)-9)
              WHEN lower(file) LIKE '%.md' THEN substr(file,1,length(file)-3) ELSE file END
              IN (SELECT value FROM targets)
           OR EXISTS(SELECT 1 FROM json_each(coalesce(aliases_json,'[]')) a
              WHERE a.value IN (SELECT value FROM targets))
         LIMIT ?`,
      ).bind(targets, store, MAX_LINK_CANDIDATES + 1),
      env.DB.prepare(
        `SELECT n.note_id,n.path FROM json_each(?) targets
         JOIN notes n ON n.revision=? AND n.path=targets.value`,
      ).bind(JSON.stringify([...paths]), store),
    ]);
    if (named!.results.length > MAX_LINK_CANDIDATES)
      return {
        reason: fallback(
          "LINK_LOOKUP_LIMIT",
          named!.results.length,
          MAX_LINK_CANDIDATES,
        ),
      };
    for (const row of named!.results)
      if (!changedPaths.has(String(row.path))) admit(row);
    for (const row of exact!.results)
      if (!changedPaths.has(String(row.path)))
        byPath.set(String(row.path), String(row.note_id));
  }
  for (const row of sources) {
    admit(row);
    byPath.set(String(row.path), String(row.note_id));
  }
  return {
    rows: sources.map((row) => core.resolveIndexLinkRow(row, byPath, byName)),
  };
}
