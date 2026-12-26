import { MAX_SNIPPET_LENGTH } from "./schemas.js";
import { isWordEdge, queryTerms } from "./portable/short-terms.js";

const OMITTED = "...";
const MAX_TERMS = 32;
// Same share of query trigrams that makes a chunk a trigram candidate.
const MIN_GRAM_COVERAGE = 0.3;

interface Match {
  start: number;
  end: number;
  unit: string;
  weight: number;
}

/**
 * The content when it fits, otherwise the part with the best match for the
 * query, or the beginning when nothing matches.
 */
export function createSnippet(content: string, query = ""): string {
  const text = content.trim();
  if (text.length <= MAX_SNIPPET_LENGTH) return text;
  let start = 0;
  const match = query ? bestMatch(text, query) : null;
  if (match && match.end > MAX_SNIPPET_LENGTH) {
    const context = MAX_SNIPPET_LENGTH - (match.end - match.start);
    start = Math.min(
      Math.max(match.start - Math.floor(context / 2), 0),
      text.length - MAX_SNIPPET_LENGTH,
    );
  }
  let end = start + MAX_SNIPPET_LENGTH;
  if (splitsPair(text, start)) start++;
  if (splitsPair(text, end)) end--;
  return (
    (start > 0 ? OMITTED : "") +
    text.slice(start, end) +
    (end < text.length ? OMITTED : "")
  );
}

function splitsPair(text: string, index: number) {
  return (
    /[\uD800-\uDBFF]/.test(text[index - 1] ?? "") &&
    /[\uDC00-\uDFFF]/.test(text[index] ?? "")
  );
}

/** Trigram index normalization that keeps every character at its position. */
function normalizeInPlace(text: string): string {
  return text.replace(/[\s\S]/gu, (char) => {
    if (!/[\p{L}\p{N}]/u.test(char)) return " ".repeat(char.length);
    const lower = char.toLowerCase();
    return lower.length === char.length ? lower : char;
  });
}

/** The span within one snippet with the most distinct terms, then trigrams. */
function bestMatch(text: string, query: string) {
  const normalized = normalizeInPlace(text);
  const terms = queryTerms(query).slice(0, MAX_TERMS);
  const matches: Match[] = [];
  const grams = new Set<string>();
  for (const { text: term, bounded } of terms) {
    const chars = Array.from(term);
    for (let i = 0; i + 2 < chars.length; i++)
      grams.add(chars.slice(i, i + 3).join(""));
    if (term.length > MAX_SNIPPET_LENGTH) continue;
    for (
      let start = normalized.indexOf(term);
      start !== -1;
      start = normalized.indexOf(term, start + term.length)
    ) {
      const end = start + term.length;
      if (
        !bounded ||
        (isWordEdge(normalized[start - 1]) && isWordEdge(normalized[end]))
      )
        // One complete term outweighs every trigram of the longest query.
        matches.push({ start, end, unit: `term:${term}`, weight: 10_000 });
    }
  }
  const found = new Set<string>();
  const gramMatches: Match[] = [];
  if (grams.size) {
    const chars = Array.from(normalized);
    let start = 0;
    for (let i = 0; i + 2 < chars.length; i++) {
      const gram = chars[i]! + chars[i + 1]! + chars[i + 2]!;
      if (grams.has(gram)) {
        found.add(gram);
        gramMatches.push({
          start,
          end: start + gram.length,
          unit: gram,
          weight: 1,
        });
      }
      start += chars[i]!.length;
    }
  }
  if (matches.length || found.size >= grams.size * MIN_GRAM_COVERAGE)
    matches.push(...gramMatches);
  matches.sort((a, b) => a.start - b.start || a.end - b.end);

  const counts = new Map<string, number>();
  let best: { start: number; end: number } | null = null;
  let bestScore = 0;
  let score = 0;
  let first = 0;
  for (const match of matches) {
    const count = counts.get(match.unit) ?? 0;
    if (count === 0) score += match.weight;
    counts.set(match.unit, count + 1);
    while (match.end - matches[first]!.start > MAX_SNIPPET_LENGTH) {
      const dropped = matches[first++]!;
      const left = counts.get(dropped.unit)! - 1;
      counts.set(dropped.unit, left);
      if (left === 0) score -= dropped.weight;
    }
    if (score > bestScore) {
      bestScore = score;
      best = { start: matches[first]!.start, end: match.end };
    }
  }
  return best;
}
