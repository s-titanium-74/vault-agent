import {
  escapeFTSQuery,
  textToTrigrams,
  nativeTrigramQuery,
  nativeTrigramTable,
  NATIVE_TRIGRAM_SCHEMA_VERSION,
  matchFallbackNotes,
  shortTermScan,
  shortTermScanSql,
  noteMatchesSearchFilters,
  type MetadataLexicalStore,
  type IndexRow,
  type IndexManifest,
  type NormalizedSearchFilters,
  type PageRequest,
  type AggregateIndexView,
} from "@vault-agent/core/portable";
import { CloudError } from "./errors.js";
import { LIVE_VECTOR, vectorKeySql } from "./shared-vectors.js";

const SEARCH_PAGE_SIZE = 32;
const FILTER_DATA = `json_object(
  'path', n.path,
  'tags_json', json_extract(n.data,'$.tags_json'),
  'frontmatter_fields_json', json_extract(n.data,'$.frontmatter_fields_json')
)`;

export function ftsName(revision: string) {
  if (!/^[a-f0-9]{64}$/.test(revision))
    throw new CloudError("INDEX_INCOMPATIBLE", 409);
  return `fts_${revision}`;
}
export class D1MetadataStore implements MetadataLexicalStore {
  constructor(
    readonly db: D1Database,
    readonly vaultId: string,
    readonly revision: string,
    readonly manifest: IndexManifest,
    readonly allowed: (path: string) => boolean,
    readonly incremental = false,
    readonly suppressed: ReadonlySet<string> = new Set(),
    readonly versionedReferences = false,
  ) {}
  async getManifest() {
    return this.manifest;
  }
  async rows(sql: string, values: (string | number | null)[] = []) {
    const result = await this.db
      .prepare(sql)
      .bind(...values)
      .all<IndexRow>();
    if (!result.success) throw new CloudError("INDEX_UNAVAILABLE", 503);
    return result.results;
  }
  decode(row: IndexRow): IndexRow {
    const data: IndexRow = JSON.parse(String(row.data));
    if (!this.allowed(String(data.path)))
      throw new CloudError("SOURCE_EXCLUDED", 403);
    return data;
  }
  visible(row: IndexRow) {
    return !this.suppressed.has(String(JSON.parse(String(row.data)).path));
  }
  searchable(path: unknown) {
    return (
      typeof path === "string" &&
      !this.suppressed.has(path) &&
      this.allowed(path)
    );
  }
  async getNote(id: string) {
    const rows = await this.rows(
      "SELECT data FROM indexed_notes WHERE revision=? AND note_id=?",
      [this.revision, id],
    );
    return rows[0] && this.visible(rows[0]) ? this.decode(rows[0]) : null;
  }
  async getChunk(note: string, index: number) {
    return this.getChunkById(`${note}:${index}`);
  }
  async getChunkById(id: string) {
    const rows = await this.rows(
      "SELECT data FROM chunks WHERE revision=? AND chunk_id=?",
      [this.revision, id],
    );
    return rows[0] && this.visible(rows[0]) ? this.decode(rows[0]) : null;
  }
  async getChunks(id: string, request: PageRequest) {
    const offset = this.page(request);
    const rows = await this.rows(
      "SELECT data FROM chunks WHERE revision=? AND note_id=? ORDER BY chunk_index LIMIT ? OFFSET ?",
      [this.revision, id, request.limit + 1, offset],
    );
    return this.resultPage(rows, request.limit, offset);
  }
  page(request: PageRequest) {
    request.signal?.throwIfAborted();
    const offset = request.cursor === undefined ? 0 : Number(request.cursor);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(request.limit) ||
      request.limit < 1 ||
      request.limit > 500
    )
      throw new CloudError("INVALID_CURSOR");
    return offset;
  }
  resultPage(rows: IndexRow[], limit: number, offset: number) {
    return {
      items: rows
        .slice(0, limit)
        .filter((r) => this.visible(r))
        .map((r) => this.decode(r)),
      cursor: rows.length > limit ? String(offset + limit) : undefined,
    };
  }
  async listNotes(request: PageRequest) {
    const offset = this.page(request);
    return this.resultPage(
      await this.rows(
        "SELECT data FROM indexed_notes WHERE revision=? ORDER BY path LIMIT ? OFFSET ?",
        [this.revision, request.limit + 1, offset],
      ),
      request.limit,
      offset,
    );
  }
  async notes() {
    const rows = await this.rows(
      "SELECT data FROM indexed_notes WHERE revision=? ORDER BY path LIMIT 501",
      [this.revision],
    );
    if (rows.length > 500) throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
    return rows.filter((r) => this.visible(r)).map((r) => this.decode(r));
  }
  async orientationPage(
    after: string,
    limit: number,
    fields: "path" | "tags" | "facets",
  ) {
    const projection = {
      path: "path",
      tags: "path,json_extract(data,'$.tags_json') AS tags_json",
      facets: `path,json_extract(data,'$.tags_json') AS tags_json,
        json_extract(data,'$.has_frontmatter') AS has_frontmatter,
        json_extract(data,'$.frontmatter_fields_json') AS frontmatter_fields_json,
        json_extract(data,'$.frontmatter_title') AS frontmatter_title,
        json_extract(data,'$.aliases_json') AS aliases_json,
        json_extract(data,'$.date_value') AS date_value,
        json_extract(data,'$.created_value') AS created_value,
        json_extract(data,'$.updated_value') AS updated_value`,
    };
    const rows = await this.rows(
      `SELECT ${projection[fields]} FROM indexed_notes WHERE revision=? AND path>? ORDER BY path LIMIT ?`,
      [this.revision, after, limit + 1],
    );
    const page = rows.slice(0, limit);
    return {
      items: page.filter((row) => this.searchable(row.path)),
      cursor: rows.length > limit ? String(page.at(-1)!.path) : undefined,
    };
  }
  /**
   * Runs a ranked query that ends with a limit. Every execution reads all
   * matching chunks, so the rest is not read page by page.
   */
  private async rankedCandidates(
    sql: string,
    values: (string | number)[],
    limit: number,
    filters?: NormalizedSearchFilters,
  ) {
    const read = async (rows: number) => {
      const found = await this.rows(sql, [...values, rows]);
      const visible = found.filter((row) => this.searchable(row.note_path));
      return { visible, complete: rows < 0 || found.length < rows };
    };
    let { visible, complete } = await read(filters ? -1 : limit);
    if (!complete && visible.length < limit) ({ visible } = await read(-1));
    return (await this.filterRows(visible, limit, filters)).map(
      ({ note_id: _id, note_path: _path, ...candidate }) => candidate,
    );
  }
  /** The first rows, in order, whose note matches the filters. */
  private async filterRows(
    rows: IndexRow[],
    limit: number,
    filters?: NormalizedSearchFilters,
  ) {
    if (!filters) return rows.slice(0, limit);
    const matches: IndexRow[] = [];
    const allowed = new Map<unknown, boolean>();
    for (
      let start = 0, size = 100;
      start < rows.length && matches.length < limit;
      start += size, size *= 2
    ) {
      const page = rows.slice(start, start + size);
      const unknown = new Set(
        page.map((row) => row.note_id).filter((id) => !allowed.has(id)),
      );
      const notes = unknown.size
        ? await this.rows(
            `SELECT n.note_id,${FILTER_DATA} AS note_data FROM indexed_notes n
             WHERE n.revision=? AND n.note_id IN (SELECT value FROM json_each(?))`,
            [this.revision, JSON.stringify([...unknown])],
          )
        : [];
      for (const note of notes)
        allowed.set(
          note.note_id,
          noteMatchesSearchFilters(JSON.parse(String(note.note_data)), filters),
        );
      matches.push(...page.filter((row) => allowed.get(row.note_id)));
    }
    return matches.slice(0, limit);
  }
  async searchLexical(
    query: string,
    limit: number,
    filters?: NormalizedSearchFilters,
  ) {
    const match = escapeFTSQuery(query);
    if (!match) return [];
    const fts = ftsName(this.revision);
    return this.rankedCandidates(
      `SELECT f.chunk_id, bm25(${fts}) AS rank, n.note_id, n.path AS note_path
       FROM ${fts} f JOIN chunks c ON c.revision=? AND c.chunk_id=f.chunk_id
       JOIN indexed_notes n ON n.revision=c.revision AND n.note_id=c.note_id
       WHERE ${fts} MATCH ? ORDER BY rank, f.rowid LIMIT ?`,
      [this.revision, match],
      limit,
      filters,
    );
  }
  async searchTrigrams(
    query: string,
    limit: number,
    filters?: NormalizedSearchFilters,
  ) {
    if (this.manifest.schemaVersion >= NATIVE_TRIGRAM_SCHEMA_VERSION) {
      const native = nativeTrigramQuery(query);
      if (!native) return [];
      const table = nativeTrigramTable(this.revision);
      return this.rankedCandidates(
        `WITH matches AS MATERIALIZED (
          SELECT t.chunk_id,${native.matchedSql} AS matched_grams
          FROM ${table} t WHERE ${table} MATCH ?
        ) SELECT m.chunk_id,m.matched_grams,? AS total_query_grams,
            CAST(m.matched_grams AS REAL)/? AS coverage,n.note_id,n.path AS note_path
          FROM matches m
          CROSS JOIN chunks c ON c.revision=? AND c.chunk_id=m.chunk_id
          CROSS JOIN indexed_notes n ON n.revision=c.revision AND n.note_id=c.note_id
          WHERE coverage>=0.3 ORDER BY coverage DESC,m.chunk_id LIMIT ?`,
        [native.match, native.count, native.count, this.revision],
        limit,
        filters,
      );
    }
    const grams = textToTrigrams(query);
    if (!grams.length) return [];
    return this.rankedCandidates(
      `SELECT g.chunk_id, COUNT(DISTINCT gram) AS matched_grams, ? AS total_query_grams,
              CAST(COUNT(DISTINCT gram) AS REAL)/? AS coverage, n.note_id, n.path AS note_path
       FROM grams g JOIN chunks c ON c.revision=g.revision AND c.chunk_id=g.chunk_id
       JOIN indexed_notes n ON n.revision=c.revision AND n.note_id=c.note_id
       WHERE g.revision=? AND gram IN (SELECT value FROM json_each(?))
       GROUP BY g.chunk_id HAVING coverage>=0.3 ORDER BY coverage DESC, g.chunk_id LIMIT ?`,
      [grams.length, grams.length, this.revision, JSON.stringify(grams)],
      limit,
      filters,
    );
  }
  async searchShortTerms(
    query: string,
    limit: number,
    filters?: NormalizedSearchFilters,
  ) {
    const terms = shortTermScan(query);
    if (!terms || this.manifest.schemaVersion < NATIVE_TRIGRAM_SCHEMA_VERSION)
      return [];
    const scan = shortTermScanSql(terms, {
      revision: this.revision,
      join: "JOIN chunks c ON c.revision=? AND c.chunk_id=t.chunk_id",
      joinValues: [this.revision],
      chunk: (column) => `json_extract(c.data,'$.${column}')`,
    });
    // One scan returns every hit: paging would repeat it for each page.
    const hits = (await this.rows(scan.sql, scan.values)).filter((row) =>
      this.searchable(row.path),
    );
    return this.filterRows(hits, limit, filters);
  }
  async searchNotes(
    query: string,
    limit: number,
    filters?: NormalizedSearchFilters,
  ) {
    const matches: IndexRow[] = [];
    let afterPath = "";
    while (matches.length < limit) {
      const page = await this.rows(
        `SELECT n.path,i.data FROM notes n JOIN indexed_notes i USING(revision,note_id)
         WHERE n.revision=? AND n.path>?
         AND (json_extract(n.data,'$.oversized') OR json_extract(n.data,'$.empty'))
         ORDER BY n.path LIMIT ?`,
        [this.revision, afterPath, SEARCH_PAGE_SIZE],
      );
      const notes = page
        .filter((row) => this.searchable(row.path))
        .map((row) => this.decode(row))
        .filter((note) => noteMatchesSearchFilters(note, filters));
      matches.push(...matchFallbackNotes(notes, query, limit - matches.length));
      if (page.length < SEARCH_PAGE_SIZE) break;
      afterPath = String(page.at(-1)!.path);
    }
    return matches;
  }

  async vectorCandidates(ids: string[], filters?: NormalizedSearchFilters) {
    const workFields = this.incremental
      ? "w.vector_id, w.input_key"
      : "NULL AS vector_id, NULL AS input_key";
    const workJoin = this.incremental
      ? "LEFT JOIN vector_work w ON w.revision=c.revision AND w.chunk_id=c.chunk_id"
      : "";
    const rows = await this.rows(
      `SELECT c.chunk_id, json_extract(c.data,'$.path') AS chunk_path,
              json_extract(c.data,'$.content_hash') AS chunk_hash,
              n.path AS note_path, json_extract(n.data,'$.content_hash') AS note_hash,
              s.digest AS source_digest, ${filters ? FILTER_DATA : "NULL"} AS note_data,
              ${workFields}
       FROM json_each(?) requested
       JOIN chunks c ON c.revision=? AND c.chunk_id=requested.value
       JOIN indexed_notes n ON n.revision=c.revision AND n.note_id=c.note_id
       LEFT JOIN sources s ON s.revision=n.revision AND s.path=n.path AND s.kind='note'
       ${workJoin}`,
      [JSON.stringify(ids), this.revision],
    );
    return new Map(rows.map((row) => [row.chunk_id, row]));
  }

  /** Chunks of this revision that use the given shared vectors, in match order. */
  async sharedVectorCandidates(
    ids: string[],
    filters?: NormalizedSearchFilters,
  ) {
    return this.rows(
      `SELECT v.vector_id, c.chunk_id, json_extract(c.data,'$.path') AS chunk_path,
              n.path AS note_path, json_extract(n.data,'$.content_hash') AS note_hash,
              s.digest AS source_digest, ${filters ? FILTER_DATA : "NULL"} AS note_data
       FROM json_each(?) requested
       JOIN shared_vectors v ON v.vector_id=requested.value AND v.${LIVE_VECTOR}
       JOIN vector_members m ON m.revision=? AND m.input_key=${vectorKeySql("v.vector_id")}
       JOIN chunks c ON c.revision=m.revision AND c.chunk_id=m.chunk_id
       JOIN indexed_notes n ON n.revision=c.revision AND n.note_id=c.note_id
       LEFT JOIN sources s ON s.revision=n.revision AND s.path=n.path AND s.kind='note'
       ORDER BY requested.key, c.chunk_id LIMIT 1000`,
      [JSON.stringify(ids), this.revision],
    );
  }

  async aggregate(): Promise<AggregateIndexView> {
    const notes = await this.notes();
    const raw = await this.rows(
      "SELECT data FROM chunks WHERE revision=? ORDER BY chunk_id LIMIT 2001",
      [this.revision],
    );
    if (
      raw.length > 2000 ||
      raw.reduce(
        (sum, r) => sum + new TextEncoder().encode(String(r.data)).length,
        0,
      ) >
        16 * 1024 * 1024
    )
      throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
    const chunks = new Map(
      raw
        .filter((r) => this.visible(r))
        .map((r) => {
          const c = this.decode(r);
          return [String(c.chunk_id), c] as const;
        }),
    );
    return {
      getManifest: () => this.manifest,
      getAllNotes: () => notes,
      getAllChunkIds: () => [...chunks.keys()],
      getChunkById: (id) => chunks.get(id) ?? null,
    };
  }
}
