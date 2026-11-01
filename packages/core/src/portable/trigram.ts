/** Shared SQLite/D1 format. Runtime adapters only bind and execute these plans. */
export const NATIVE_TRIGRAM_SCHEMA_VERSION = 4;
export const TRIGRAM_MIN_COVERAGE = 0.3;
export function normalizeTrigramText(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, " ");
}
export function textToTrigrams(text: string): string[] {
  const points = Array.from(normalizeTrigramText(text));
  const grams = new Set<string>();
  for (let i = 0; i <= points.length - 3; i++) {
    const gram = points.slice(i, i + 3).join("");
    if (Array.from(gram.trim()).length === 3) grams.add(gram);
  }
  return [...grams];
}
function tableName(table: string) {
  if (!/^(trigram_chunks|tri_[a-f0-9]{64})$/.test(table))
    throw new Error("Invalid trigram table identifier");
  return table;
}
export function nativeTrigramCreateSql(table: string) {
  return `CREATE VIRTUAL TABLE ${tableName(table)} USING fts5(chunk_id UNINDEXED,lexical_text,tokenize='trigram case_sensitive 1')`;
}
export function nativeTrigramInsert(table: string, id: string, text: string) {
  return {
    sql: `INSERT INTO ${tableName(table)}(chunk_id,lexical_text) VALUES(?,?)`,
    values: [id, normalizeTrigramText(text)],
  };
}
export function nativeTrigramDelete(table: string, id: string) {
  return {
    sql: `DELETE FROM ${tableName(table)} WHERE chunk_id=?`,
    values: [id],
  };
}
export function nativeTrigramSearch(
  table: string,
  query: string,
  limit: number,
  scope: { revision?: string; allowedNoteIds?: readonly string[] } = {},
) {
  const name = tableName(table),
    grams = textToTrigrams(query);
  if (!grams.length || scope.allowedNoteIds?.length === 0) return null;
  const match = grams.map((g) => `"${g.replace(/"/g, '""')}"`).join(" OR ");
  const values: (string | number)[] = [JSON.stringify(grams)];
  const revision = scope.revision === undefined ? "" : " AND c.revision=?";
  if (scope.revision !== undefined) values.push(scope.revision);
  values.push(match);
  const filter =
    scope.allowedNoteIds === undefined
      ? ""
      : " AND c.note_id IN (SELECT value FROM json_each(?))";
  if (scope.allowedNoteIds !== undefined)
    values.push(JSON.stringify(scope.allowedNoteIds));
  values.push(grams.length, grams.length, TRIGRAM_MIN_COVERAGE, limit);
  return {
    sql: `WITH matched AS MATERIALIZED (
      SELECT t.chunk_id,(SELECT count(*) FROM json_each(?) q WHERE instr(t.lexical_text,q.value)>0) AS matched_grams
      FROM ${name} t JOIN chunks c ON c.chunk_id=t.chunk_id${revision}
      WHERE ${name} MATCH ?${filter}
    ) SELECT chunk_id,matched_grams,? AS total_query_grams,CAST(matched_grams AS REAL)/? AS coverage
      FROM matched WHERE coverage>=? ORDER BY coverage DESC,chunk_id LIMIT ?`,
    values,
  };
}
