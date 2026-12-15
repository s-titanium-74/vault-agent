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

export function nativeTrigramQuery(query: string) {
  const text = Array.from(normalizeTrigramText(query));
  const grams = new Set<string>();
  for (let i = 0; i + 2 < text.length; i++) {
    if (text[i] !== " " && text[i + 2] !== " ")
      grams.add(text.slice(i, i + 3).join(""));
  }
  if (!grams.size) return null;
  return {
    match: Array.from(grams, (gram) => `"${gram}"`).join(" OR "),
    grams: JSON.stringify([...grams]),
    count: grams.size,
  };
}

export const TRIGRAM_MATCH_COUNT_SQL =
  "(SELECT count(*) FROM json_each(?) q WHERE instr(t.lexical_text,q.value)>0)";
