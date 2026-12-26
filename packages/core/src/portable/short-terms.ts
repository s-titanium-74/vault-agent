import { nativeTrigramTable, normalizeTrigramText } from "./trigram.js";

/** Larger indexes skip the scan, so one search never reads an unbounded index. */
export const SHORT_TERM_SCAN_MAX_CHUNKS = 10_000;
const MAX_SCAN_TERMS = 8;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
// Text that may touch a short term of another script: "AI" is found in
// "このAIは" but not in "maintain". D1 limits a GLOB pattern to 50 bytes.
const TEXT_EDGE = "[ 々-鿿ｦ-ﾟ]";
const HEADING_EDGE = "[^a-z0-9]";

interface ScanTerm {
  text: string;
  /** Match only where the neighboring characters do not continue the word. */
  bounded: boolean;
}

/** Distinct query terms in the normalization of the trigram index. */
export function queryTerms(query: string) {
  return [
    ...new Set(normalizeTrigramText(query).split(" ").filter(Boolean)),
  ].map((text) => {
    const length = Array.from(text).length;
    const cjk = CJK.test(text);
    return {
      text,
      bounded: length < 3 && !cjk,
      short: length < 3 && (cjk || length === 2),
    };
  });
}

/** Whether a character of normalized text may touch a bounded term. */
export function isWordEdge(char: string | undefined): boolean {
  return char === undefined || /[ 々-鿿ｦ-ﾟ]/.test(char);
}

/**
 * Terms for a direct scan of the stored lexical text, or null when every term
 * is long enough for the trigram index.
 */
export function shortTermScan(query: string): ScanTerm[] | null {
  const terms = queryTerms(query);
  if (!terms.some((term) => term.short)) return null;
  return terms
    .sort((a, b) => Number(b.short) - Number(a.short))
    .slice(0, MAX_SCAN_TERMS)
    .map(({ text, bounded }) => ({ text, bounded }));
}

/**
 * One pass over the normalized lexical text for chunks that contain every term.
 * Terms in the title or a heading rank first, then the amount of matched text.
 * `chunk` maps a chunk column to its storage expression.
 */
export function shortTermScanSql(
  terms: readonly ScanTerm[],
  options: {
    revision?: string;
    join: string;
    joinValues?: readonly string[];
    chunk: (column: string) => string;
  },
) {
  const { chunk } = options;
  const headingValues: string[] = [];
  const headings = terms.map(({ text, bounded }) => {
    headingValues.push(
      bounded ? `*${HEADING_EDGE}${text}${HEADING_EDGE}*` : text,
    );
    return bounded ? "(h.headings GLOB ?)" : "(instr(h.headings,?)>0)";
  });
  const amountValues: string[] = [];
  const amounts = terms.map(({ text }) => {
    amountValues.push(text);
    return "length(t.lexical_text)-length(replace(t.lexical_text,?,''))";
  });
  const matchValues: string[] = [];
  const matches = terms.map(({ text, bounded }) => {
    matchValues.push(bounded ? `*${TEXT_EDGE}${text}${TEXT_EDGE}*` : text);
    return bounded
      ? "' '||t.lexical_text||' ' GLOB ?"
      : "instr(t.lexical_text,?)>0";
  });
  return {
    sql: `WITH hits AS MATERIALIZED (
        SELECT t.chunk_id,${chunk("note_id")} AS note_id,${chunk("path")} AS path,
          ' '||lower(coalesce(${chunk("title")},'')||' '||${chunk("heading_path_json")})||' ' AS headings,
          ${amounts.join("+")} AS amount
        FROM ${nativeTrigramTable(options.revision)} t ${options.join}
        WHERE ${matches.join(" AND ")}
      ) SELECT h.chunk_id,h.note_id,h.path FROM hits h
        ORDER BY ${headings.join("+")} DESC,h.amount DESC,h.chunk_id
        LIMIT ${SHORT_TERM_SCAN_MAX_CHUNKS}`,
    values: [
      ...amountValues,
      ...(options.joinValues ?? []),
      ...matchValues,
      ...headingValues,
    ],
  };
}
