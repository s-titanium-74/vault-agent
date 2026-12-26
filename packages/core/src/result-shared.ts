import { SearchResultItem } from "./schemas.js";
import { createSnippet } from "./snippet.js";

/** A heading that is followed directly by another heading has no text. */
export function hasChunkText(chunk: Record<string, unknown>): boolean {
  return String(chunk.content ?? "").trim() !== "";
}

export function chunkMetadataFromNote(
  note: Record<string, unknown> | null,
): SearchResultItem["metadata"] {
  return {
    aliases: JSON.parse((note?.aliases_json as string) ?? "[]") as string[],
    tags: JSON.parse((note?.tags_json as string) ?? "[]") as string[],
    date: (note?.date_value as string) ?? null,
    created: (note?.created_value as string) ?? null,
    updated: (note?.updated_value as string) ?? null,
    attachmentCount: JSON.parse((note?.attachment_refs_json as string) ?? "[]")
      .length as number,
  };
}

export function chunkRowToResultItem(
  chunk: Record<string, unknown> | null,
  note: Record<string, unknown> | null,
  chunkId: string,
  score: number,
  reason: string,
  versioned = false,
  query = "",
): SearchResultItem {
  if (!chunk) {
    return {
      id: chunkId,
      type: "chunk",
      noteId: chunkId.split(":")[0] ?? "",
      chunkIndex: parseInt(chunkId.split(":")[1] ?? "0"),
      path: "",
      title: null,
      heading: null,
      headingPath: [],
      snippet: "",
      score,
      reason,
      metadata: {
        aliases: [],
        tags: [],
        date: null,
        created: null,
        updated: null,
        attachmentCount: 0,
      },
    };
  }

  const content = (chunk.content as string) ?? "";
  const snippet = createSnippet(content, query);

  return {
    id: chunkId,
    type: "chunk",
    noteId: chunk.note_id as string,
    chunkIndex: chunk.chunk_index as number,
    path: chunk.path as string,
    title: (chunk.title as string) ?? null,
    heading: (chunk.heading as string) ?? null,
    headingPath: JSON.parse(
      (chunk.heading_path_json as string) ?? "[]",
    ) as string[],
    snippet,
    score,
    reason,
    metadata: chunkMetadataFromNote(note),
    ...(versioned && note ? { version: indexedChunkVersion(note, chunk) } : {}),
  };
}

/** Content reference, not a write credential or filesystem generation version. */
export function indexedChunkVersion(
  note: Record<string, unknown>,
  chunk: Record<string, unknown>,
): string {
  return [
    "chunk1",
    note.note_id,
    note.content_hash,
    chunk.content_hash,
    chunk.chunk_index,
  ].join(":");
}

/** Accepts the version of a search result or the note version in the index. */
export function matchesIndexedChunk(
  note: Record<string, unknown>,
  chunk: Record<string, unknown>,
  expectedVersion: string,
): boolean {
  return (
    expectedVersion === note.content_hash ||
    expectedVersion === indexedChunkVersion(note, chunk)
  );
}

export function noteRowToResultItem(
  row: Record<string, unknown>,
  reason: string,
): SearchResultItem {
  return {
    id: row.note_id as string,
    type: "note" as const,
    noteId: row.note_id as string,
    chunkIndex: null as number | null,
    path: row.path as string,
    title: (row.title as string) ?? null,
    heading: null as string | null,
    headingPath: [] as string[],
    snippet: "",
    score: 0,
    reason,
    metadata: chunkMetadataFromNote(row),
  };
}
