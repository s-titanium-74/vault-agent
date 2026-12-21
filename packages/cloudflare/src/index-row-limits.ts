import type { IndexRow } from "@vault-agent/core/portable";
import { CloudError } from "./errors.js";

export const INLINE_NOTE_BYTES = 256 * 1024;
export const PCLOUD_NOTE_BYTES = 1024 * 1024;
export const CHUNK_ROW_BYTES = 256 * 1024;
export const PCLOUD_CHUNK_PAGE_ROWS = 128;
export const PCLOUD_CHUNK_PAGE_BYTES = 512 * 1024;
const encoder = new TextEncoder();

export const utf8Bytes = (text: string) => encoder.encode(text).length;
export const jsonBytes = (value: unknown) => utf8Bytes(JSON.stringify(value));

export function checkPCloudRows(note: IndexRow, chunks: readonly IndexRow[]) {
  if (jsonBytes(note) > PCLOUD_NOTE_BYTES)
    throw new CloudError("INDEX_NOTE_ROW_TOO_LARGE", 413);
  if (chunks.some((chunk) => jsonBytes(chunk) > CHUNK_ROW_BYTES))
    throw new CloudError("INDEX_CHUNK_ROW_TOO_LARGE", 413);
}

export function pcloudChunkPage(chunks: readonly IndexRow[], offset: number) {
  const page: string[] = [];
  let bytes = 2; // JSON array brackets.
  for (const chunk of chunks.slice(offset, offset + PCLOUD_CHUNK_PAGE_ROWS)) {
    const row = JSON.stringify(chunk);
    const rowBytes = utf8Bytes(row);
    if (rowBytes > CHUNK_ROW_BYTES)
      throw new CloudError("INDEX_CHUNK_ROW_TOO_LARGE", 413);
    const size = rowBytes + (page.length ? 1 : 0);
    if (bytes + size > PCLOUD_CHUNK_PAGE_BYTES) break;
    page.push(row);
    bytes += size;
  }
  return { json: "[" + page.join(",") + "]", end: offset + page.length };
}
