import {
  createMetadataProfileAccumulator,
  createStyleProfileAccumulator,
  parseProfileHeadingPath,
  type IndexRow,
  type ProfileMetadataContext,
  type ProfileParams,
} from "@vault-agent/core/portable";
import type { D1MetadataStore } from "./d1.js";
import { CloudError } from "./errors.js";

const NOTE_PAGE = 64;
const HEADING_PAGE = 128;
const MAX_QUERIES = 768;
const KEY_LIMIT = 50_000;
const KEY_BYTES = 8 * 1024 * 1024;
const LEGACY_BYTES = 16 * 1024 * 1024;
const RESPONSE_BYTES = 1024 * 1024;
const TIME_BUDGET_MS = 15_000;

export async function readPCloudProfile(
  metadata: D1MetadataStore,
  operation: "vault_metadata_profile" | "vault_style_profile",
  params: ProfileParams,
  context: Omit<ProfileMetadataContext, "store">,
) {
  const encoder = new TextEncoder();
  const deadline = Date.now() + TIME_BUDGET_MS;
  const bytes = (value: string) => encoder.encode(value).byteLength;
  const exhausted = () => new CloudError("INDEX_BUDGET_EXCEEDED", 413);
  let queries = 0;
  let keys = 0;
  let keyBytes = 0;
  let legacyBytes = 0;
  const retain = (key: string) => {
    keyBytes += bytes(key);
    if (++keys > KEY_LIMIT || keyBytes > KEY_BYTES) throw exhausted();
  };
  async function rows(sql: string, values: (string | number)[]) {
    if (++queries > MAX_QUERIES || Date.now() >= deadline) throw exhausted();
    const page = await metadata.rows(sql, values);
    if (Date.now() >= deadline) throw exhausted();
    return page;
  }
  const coreContext = {
    ...context,
    store: { getManifest: () => metadata.manifest },
  };
  const style =
    operation === "vault_style_profile"
      ? createStyleProfileAccumulator(coreContext, params, retain)
      : null;
  const properties =
    style || createMetadataProfileAccumulator(coreContext, params, retain);
  const fields = [
    "title",
    "tags_json",
    "frontmatter_fields_json",
    "has_frontmatter",
    "frontmatter_title",
    "aliases_json",
    "date_value",
    "created_value",
    "updated_value",
    "frontmatter_degraded",
    "links_json",
    "attachment_refs_json",
    "profile_attachment_count",
  ];
  const projection = fields
    .map((field) => `json_extract(data,'$.${field}') AS ${field}`)
    .join(",");

  async function styleData(notes: IndexRow[]) {
    const headings = new Map<string, string[][]>();
    const legacyNotes = new Map(
      notes
        .filter((note) => note.profile_attachment_count === null)
        .map((note) => [String(note.note_id), note]),
    );
    if (legacyNotes.size) {
      const bodies = await rows(
        `SELECT n.note_id,json_extract(n.data,'$.body_text') AS body_text
        FROM json_each(?) requested JOIN indexed_notes n ON n.revision=? AND n.note_id=requested.value`,
        [JSON.stringify([...legacyNotes.keys()]), metadata.revision],
      );
      for (const body of bodies) {
        if (typeof body.body_text !== "string") continue;
        legacyBytes += bytes(body.body_text);
        if (legacyBytes > LEGACY_BYTES) throw exhausted();
        legacyNotes.get(String(body.note_id))!.body_text = body.body_text;
      }
    }
    const ids = JSON.stringify(notes.map((note) => note.note_id));
    let afterNote = "";
    let afterChunk = -1;
    let headingBytes = 0;
    for (;;) {
      const chunks = await rows(
        `SELECT c.note_id,c.chunk_index,json_extract(c.data,'$.heading_path_json') AS heading
        FROM json_each(?) requested JOIN chunks c ON c.revision=? AND c.note_id=requested.value
        WHERE (c.note_id,c.chunk_index)>(?,?) ORDER BY c.note_id,c.chunk_index LIMIT ?`,
        [ids, metadata.revision, afterNote, afterChunk, HEADING_PAGE],
      );
      for (const chunk of chunks) {
        if (typeof chunk.heading === "string")
          headingBytes += bytes(chunk.heading);
        if (headingBytes > KEY_BYTES) throw exhausted();
        const noteId = String(chunk.note_id);
        const paths = headings.get(noteId) ?? [];
        paths.push(parseProfileHeadingPath(chunk.heading));
        headings.set(noteId, paths);
      }
      if (chunks.length < HEADING_PAGE) return headings;
      afterNote = String(chunks.at(-1)!.note_id);
      afterChunk = Number(chunks.at(-1)!.chunk_index);
    }
  }

  let cursor = "";
  for (;;) {
    const page = await rows(
      `SELECT path,note_id,${projection} FROM indexed_notes
      WHERE revision=? AND path>? ORDER BY path LIMIT ?`,
      [metadata.revision, cursor, NOTE_PAGE],
    );
    const matched = page.filter(
      (note) => metadata.searchable(note.path) && properties.accepts(note),
    );
    const headings = style && matched.length ? await styleData(matched) : null;
    for (const note of matched) {
      if (style) style.add(note, headings?.get(String(note.note_id)) ?? []);
      else properties.add(note, []);
    }
    if (page.length < NOTE_PAGE) break;
    cursor = String(page.at(-1)!.path);
  }
  const result = properties.finish();
  if (
    Date.now() >= deadline ||
    bytes(JSON.stringify(result.data)) > RESPONSE_BYTES
  )
    throw exhausted();
  return result;
}
