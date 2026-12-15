import {
  createLinkGraphAccumulator,
  type IndexRow,
  type LinkGraphMetadataContext,
  type LinkGraphRequest,
} from "@vault-agent/core/portable";
import type { D1MetadataStore } from "./d1.js";
import { CloudError } from "./errors.js";

const operations = new Set<string>([
  "vault_links",
  "vault_backlinks",
  "vault_broken_links",
  "vault_orphans",
  "vault_link_summary",
]);
const MAX_QUERIES = 768;
const MAX_NOTES = 50_000;
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
const MAX_LINKS = 250_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const TIME_BUDGET_MS = 15_000;

export function isLinkGraphOperation(
  operation: string,
): operation is LinkGraphRequest["operation"] {
  return operations.has(operation);
}

function budgetExceeded(): never {
  throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
}

export async function readPCloudLinkGraph(
  metadata: D1MetadataStore,
  request: LinkGraphRequest,
  context: LinkGraphMetadataContext,
) {
  const deadline = Date.now() + TIME_BUDGET_MS;
  const encoder = new TextEncoder();
  let queries = 0;
  let notes = 0;
  let catalogBytes = 0;
  let links = 0;
  let retainedBytes = 0;
  const graph = createLinkGraphAccumulator(context, request, {
    visitLink() {
      if (++links > MAX_LINKS || Date.now() >= deadline) budgetExceeded();
    },
    retainEdge(edge, replaced) {
      if (replaced)
        retainedBytes -= encoder.encode(JSON.stringify(replaced)).byteLength;
      retainedBytes += encoder.encode(JSON.stringify(edge)).byteLength;
      if (retainedBytes > MAX_RESPONSE_BYTES) budgetExceeded();
    },
  });

  async function scan(
    projection: "title" | "links_json",
    pageSize: number,
    add: (row: IndexRow) => void,
  ) {
    let cursor = "";
    for (;;) {
      if (++queries > MAX_QUERIES || Date.now() >= deadline) budgetExceeded();
      const rows = await metadata.rows(
        `SELECT note_id,path,json_extract(data,'$.${projection}') AS ${projection}
         FROM indexed_notes WHERE revision=? AND path>? ORDER BY path LIMIT ?`,
        [metadata.revision, cursor, pageSize + 1],
      );
      if (Date.now() >= deadline) budgetExceeded();
      for (const row of rows.slice(0, pageSize)) {
        if (metadata.searchable(row.path)) add(row);
      }
      if (rows.length <= pageSize) return;
      cursor = String(rows[pageSize - 1]!.path);
    }
  }

  let found = !("noteId" in request);
  await scan("title", 96, (row) => {
    notes++;
    for (const value of [row.note_id, row.path, row.title]) {
      if (typeof value === "string")
        catalogBytes += encoder.encode(value).byteLength;
    }
    if (notes > MAX_NOTES || catalogBytes > MAX_CATALOG_BYTES) budgetExceeded();
    if ("noteId" in request && request.noteId === row.note_id) found = true;
    graph.addNote(row);
  });
  if (found) await scan("links_json", 32, graph.addLinks);
  const result = graph.finish();
  if (
    Date.now() >= deadline ||
    encoder.encode(JSON.stringify(result.data)).byteLength > MAX_RESPONSE_BYTES
  )
    budgetExceeded();
  return result;
}
