import type { IndexRow, MetadataLexicalStore } from "./contracts.js";
import type { SearchResultItem } from "../schemas.js";
import {
  chunkRowToResultItem,
  hasChunkText,
  noteRowToResultItem,
} from "../result-shared.js";
export { noteRowToResultItem } from "../result-shared.js";

/** Following chunks to read for one heading without text. */
const MAX_FOLLOWED_CHUNKS = 8;

/** Null when the chunk is not available or has no text. */
export async function chunkToResultItem(
  store: MetadataLexicalStore,
  id: string,
  score: number,
  reason: string,
  query?: string,
): Promise<SearchResultItem | null> {
  const chunk = await store.getChunkById(id);
  const note = chunk ? await store.getNote(chunk.note_id as string) : null;
  if (!chunk || !note || !hasChunkText(chunk)) return null;
  return toResultItem(store, chunk, note, score, reason, query);
}

/**
 * Like chunkToResultItem, but a heading without text leads to its first
 * subsection with text, or to the note.
 */
export async function headingToResultItem(
  store: MetadataLexicalStore,
  id: string,
  score: number,
  reason: string,
  query?: string,
): Promise<SearchResultItem | null> {
  const chunk = await store.getChunkById(id);
  const note = chunk ? await store.getNote(chunk.note_id as string) : null;
  if (!chunk || !note) return null;
  if (hasChunkText(chunk))
    return toResultItem(store, chunk, note, score, reason, query);
  const path = headingPath(chunk);
  const index = Number(chunk.chunk_index);
  for (let i = index + 1; i <= index + MAX_FOLLOWED_CHUNKS; i++) {
    const next = await store.getChunk(String(chunk.note_id), i);
    if (!next) break;
    const nextPath = headingPath(next);
    if (
      nextPath.length <= path.length ||
      path.some((heading, depth) => heading !== nextPath[depth])
    )
      break;
    if (hasChunkText(next))
      return toResultItem(store, next, note, score, reason, query);
  }
  return { ...noteRowToResultItem(note, reason), score };
}

/** Keep the first item of each ID, and a note only without a chunk of it. */
export function distinctResults(items: SearchResultItem[]): SearchResultItem[] {
  const chunkNotes = new Set(
    items.filter(({ type }) => type === "chunk").map(({ noteId }) => noteId),
  );
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return item.type === "chunk" || !chunkNotes.has(item.noteId);
  });
}

function headingPath(chunk: IndexRow): string[] {
  return JSON.parse(String(chunk.heading_path_json ?? "[]"));
}

function toResultItem(
  store: MetadataLexicalStore,
  chunk: IndexRow,
  note: IndexRow,
  score: number,
  reason: string,
  query?: string,
) {
  return chunkRowToResultItem(
    chunk,
    note,
    String(chunk.chunk_id ?? `${chunk.note_id}:${chunk.chunk_index}`),
    score,
    reason,
    store.versionedReferences,
    query,
  );
}
