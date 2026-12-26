export const NATIVE_TRIGRAM_SCHEMA_VERSION = 4;

export function normalizeTrigramText(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, " ");
}

export function nativeTrigramTable(revision?: string): string {
  if (revision === undefined) return "trigram_chunks";
  if (!/^[a-f0-9]{64}$/.test(revision))
    throw new Error("Invalid trigram index revision");
  return `tri_${revision}`;
}

export function nativeTrigramCreateSql(revision?: string): string {
  return `CREATE VIRTUAL TABLE ${nativeTrigramTable(revision)} USING fts5(chunk_id UNINDEXED, lexical_text, tokenize='trigram case_sensitive 1')`;
}

/**
 * Keeps the statement below the D1 length limit of 100 KB and bounds the work
 * per chunk. A search query has at most 1,000 characters and never reaches it.
 */
export const MAX_QUERY_TRIGRAMS = 2000;

/** Adds the terms as a balanced tree, because D1 limits the expression depth. */
function sumSql(terms: string[]): string {
  if (terms.length === 1) return terms[0]!;
  const middle = terms.length >> 1;
  return `(${sumSql(terms.slice(0, middle))}+${sumSql(terms.slice(middle))})`;
}

/**
 * `matchedSql` counts the query trigrams in the text of trigram table `t`. It is an
 * expression without a table: D1 bills every row of a list for every chunk.
 */
export function nativeTrigramQuery(query: string) {
  const text = Array.from(normalizeTrigramText(query));
  const distinct = new Set<string>();
  for (let i = 0; i + 2 < text.length; i++) {
    if (text[i] !== " " && text[i + 2] !== " ")
      distinct.add(text.slice(i, i + 3).join(""));
  }
  if (!distinct.size) return null;
  const all = [...distinct];
  const count = Math.min(all.length, MAX_QUERY_TRIGRAMS);
  // Evenly spaced trigrams represent the whole text, so coverage stays comparable.
  const grams = Array.from(
    { length: count },
    (_, i) => all[Math.floor((i * all.length) / count)]!,
  );
  return {
    match: grams.map((gram) => `"${gram}"`).join(" OR "),
    // Normalized trigrams contain only letters, digits and spaces.
    matchedSql: sumSql(
      grams.map((gram) => `(instr(t.lexical_text,'${gram}')>0)`),
    ),
    count,
  };
}
