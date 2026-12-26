# Phase 1 Retrieval Specification

Status: Draft

This file is part of the Phase 1 specification. See ../requirements.md for requirements and this directory for the domain specifications.

## Search And Related Limits

Default result limit: 10.

Maximum result limit: 50.

Requests with limits above the maximum are rejected with a validation error rather than silently clamped.

## Snippets

A snippet holds at most 240 characters of chunk text, in UTF-16 code units.

- **Short chunks.** Content that fits the limit after trimming is the complete
  snippet. A long chunk already discloses the same amount of text, so the
  maximum per result does not depend on the chunk length. This is the default
  behavior and has no setting.
- **Long chunks in search.** The snippet surrounds the best match for the query.
  It uses the normalization of the trigram index and the word boundaries of the
  [short term scan](#short-term-scan). The best match is the span of up to 240
  characters with the most distinct query terms, then the most distinct query
  trigrams, then the earliest position. Without a complete term, at least 30% of
  the query trigrams must occur in the chunk.
- **No match in the content.** Use the beginning of the content. This applies to
  most results found only by semantic search, and to matches in the title,
  heading, tags or aliases.
- **`related`.** The query is the text of a note or chunk, so no focused span is
  available. Long chunks use the beginning.
- **Edges.** `...` marks omitted text at the start and at the end and does not
  count toward the limit. A snippet never splits a surrogate pair.
- **Empty snippets.** Chunks without text and note-type results have an empty
  snippet.

Snippets are built from the chunk row that a result already needs. They cause no
source request and no additional database read. For the maximum of 50 results,
snippets add at most about 40 KiB of UTF-8 text, far below the MCP output limit.

## Ranking

Lexical search uses SQLite FTS5 ranking.

Lexical search also uses a supplemental trigram candidate index to improve matching for non-whitespace languages. FTS5 and trigram candidate lists are fused before or during lexical ranking.

The trigram index uses the same source text as lexical index text: title, aliases, tags, heading path, and chunk text.

Trigram indexing is chunk-level. The [native trigram index](native-trigram.md)
stores one normalized lexical-text row per chunk and lets FTS5 index its trigrams.

The gram size is 3. Shorter terms use the [short term scan](#short-term-scan).

Trigram candidate ranking uses query gram coverage, such as matched query grams divided by total query grams, rather than raw matched gram count. Trigram candidates are fused with FTS5 candidates using RRF.

Embedding search uses `sqlite-vec` nearest-neighbor results. Embedding
candidate filtering should use the raw vector distance signal before display
score normalization, so a weak candidate is not kept only because it is the best
or only returned neighbor.

Hybrid search uses Reciprocal Rank Fusion to merge lexical and embedding result lists. Hybrid ranking must not directly add raw BM25 scores and raw vector distances.

Default RRF constant: 60.

Hybrid search should retrieve more candidates internally than the requested result limit from each source, then fuse and truncate to the requested limit. The internal candidate multiplier is an implementation detail, but it must not cause result responses to exceed the requested limit.

For `related`, resolved direct wikilinks may be added as a weak supplemental ranking signal. The link signal should be represented as another ranked candidate list and fused with the primary retrieval mode using RRF.

### Short term scan

The trigram index cannot find one- and two-character terms, and the word index
finds them only at the start of a run of text without spaces. When a query
contains such a term, lexical search also reads the normalized lexical text of
the trigram index once and collects the chunks that contain it.

- **Terms.** Normalize the query like the trigram index (lower case, every
  character other than a letter or digit becomes a space) and split it at
  spaces. A term of one or two characters starts a scan when it contains Han,
  Hiragana or Katakana. A two-character term of another script also starts one.
  Queries with only longer terms do not scan and keep their results and cost.
- **Several terms.** A match contains every term, in any order and position.
  Longer terms and single characters of other scripts count as terms too. A scan
  uses at most eight distinct terms and takes the short ones first. Chunks with
  only some of the terms are not collected by the scan.
- **Word boundaries.** A Japanese term matches at any position. A short term of
  another script matches only next to a space or Japanese text, so `AI` matches
  `このAIは` but not `maintain`.
- **Ranking.** Matches rank above word and trigram candidates that the scan did
  not find. Among matches, order by the number of terms found in the title or
  the heading path, then by the amount of matched text, then by chunk ID.
- **Filters.** Filters, exclusions and visibility rules apply before the limit.
- **Limits.** An index with more than 10,000 chunks is not scanned. Search then
  returns the other candidates with a `SHORT_TERM_SCAN_SKIPPED` warning. A legacy
  index without the native trigram table is not scanned either.

`related` does not scan, because its query is the text of a note.

The local server and the Cloudflare edition run the same query. On D1 a scan
reads one row per chunk, up to three more for each matching chunk, and up to
three per matching note when filters are used.

## Search Result Unit

Search and related results are chunk-primary in Phase 1.

Each result represents a chunk by default and includes note-level metadata such as `noteId`, vault-relative `path`, title, and compact allowlisted frontmatter metadata.

Notes without searchable chunks, such as empty or oversized notes, may appear as note-type results when title, path, or compact indexed metadata matches. Note-type results do not include body content and use an empty snippet.

Note body retrieval remains explicit through note retrieval endpoints and CLI commands.

### Headings without text

A heading that is followed directly by another heading, or by nothing, produces
a chunk without text. Such a chunk is never a search or related result.

- Semantic results leave it out. It has no embedding (see
  [indexing](indexing.md#embedding-provider)).
- A lexical match or a resolved link leads to the first following chunk with
  text below the same heading. Search reads at most eight following chunks.
- Without such a chunk, the result is a note-type result with the score and
  reason of the match. It is left out when another result is a chunk of the same
  note, and for `related` when it is the input note.
- Several matches that lead to one chunk give one result, at the best position.
  Lexical search reads further candidates until the limit is reached.

The chunk stays in the index, so chunk IDs, chunk retrieval, heading paths and
links do not change. Chunks with only a few characters of text are normal
results. Their ranking has not been measured.

## Search API

`POST /search` request body:

```json
{
  "query": "search text",
  "mode": "hybrid",
  "limit": 10
}
```

Fields:

- `query`: required non-empty string.
- `mode`: optional search mode. Allowed values are `lexical`, `embedding`, and `hybrid`.
- `limit`: optional integer from 1 to 50. Default is 10.

Maximum query length: 1,000 characters.

Empty or whitespace-only queries are invalid and return `400` with `INVALID_QUERY`.

If `mode` is omitted, the server chooses the default mode based on embedding availability.

Phase 1 does not include structured search filters such as path prefix or tag filters.

If embeddings are configured but unavailable and `mode` is omitted, search falls back to lexical with an `EMBEDDING_UNAVAILABLE` warning.

If `mode` is explicitly `hybrid` and embeddings are unavailable, search falls back to lexical with an `EMBEDDING_UNAVAILABLE` warning.

If `mode` is explicitly `embedding` and embeddings are unavailable, search fails with `503` and `EMBEDDING_UNAVAILABLE`.

## Related API

`POST /related` request body:

```json
{
  "type": "chunk",
  "id": "note-id:0",
  "mode": "embedding",
  "limit": 10
}
```

Fields:

- `type`: required input type. Allowed values are `note` and `chunk`.
- `id`: required note ID or chunk ID matching `type`.
- `mode`: optional retrieval mode. Allowed values are `lexical`, `embedding`, and `hybrid`.
- `limit`: optional integer from 1 to 50. Default is 10.

If `mode` is omitted, related defaults to embedding when embeddings are configured and available. If embeddings are not configured, related defaults to lexical without a warning. If embeddings are configured but unavailable, related falls back to lexical with an `EMBEDDING_UNAVAILABLE` warning.

Resolved links may be used as a supplemental related signal regardless of the requested related mode. The requested mode describes the primary retrieval signal.

Related input handling:

- For note input, related uses the note's chunks, compact metadata, and resolved note links as the source context.
- For chunk input, related uses that chunk's text, embedding, compact metadata, and resolved links from that chunk as the source context.
- For note input, all chunks from the input note are excluded from results.
- For chunk input, the input chunk is excluded from results.
- Resolved linked notes are returned as chunk-primary results using the linked note's first chunk as the representative result.
- Unresolved links are not used for ranking but may remain in explicit retrieval metadata.

For lexical related on a note input, the implementation builds an internal query from the note's chunk text and compact metadata. Related internal query text is capped at 4,000 characters.

Related result `reason` values include `related_embedding`, `related_lexical`, `related_link`, and `related_hybrid`.

If related defaults from embedding to lexical because embeddings are unavailable, the response includes an `EMBEDDING_UNAVAILABLE` warning.

Missing related input notes return `404` with `NOTE_NOT_FOUND`. Missing related input chunks return `404` with `CHUNK_NOT_FOUND`.

## Search And Related Response Shape

`POST /search` successful response data:

```json
{
  "requestedMode": "hybrid",
  "usedMode": "hybrid",
  "limit": 10,
  "results": []
}
```

`POST /related` successful response data:

```json
{
  "input": {
    "type": "chunk",
    "id": "note-id:0"
  },
  "requestedMode": "embedding",
  "usedMode": "embedding",
  "limit": 10,
  "results": []
}
```

Warnings are returned in the top-level response envelope.

Result item shape:

```json
{
  "id": "note-id:0",
  "type": "chunk",
  "noteId": "note-id",
  "chunkIndex": 0,
  "path": "Folder/Note.md",
  "title": "Note title",
  "heading": "Heading",
  "headingPath": ["Parent", "Heading"],
  "snippet": "Short snippet...",
  "score": 0.123,
  "reason": "hybrid_match",
  "metadata": {
    "aliases": [],
    "tags": [],
    "date": null,
    "created": null,
    "updated": null,
    "attachmentCount": 0
  }
}
```

Result items must not include note bodies. The snippet is the only chunk text in a result item and follows the [snippet limit](#snippets).

For note-type results, `id` is the note ID, `type` is `note`, `chunkIndex` is `null`, `heading` is `null`, and `headingPath` is an empty array.

`score` is a normalized display score from 0 to 1, where higher is better.
Returned result items should have a score greater than 0. A score of 0 means
there is no meaningful match and should be filtered from search and related
result lists.

Raw BM25 scores, vector distances, and RRF internals are not included in Phase 1 responses.

`reason` uses stable string values, such as `lexical_match`, `embedding_match`, and `hybrid_match`.

## Note Retrieval API

`GET /notes/{noteId}` returns the original Markdown note content, including YAML frontmatter when present.

The HTTP response is JSON. The `contentType` field for note content is `text/markdown; charset=utf-8`.

Optional query parameters:

- `allowLarge=true`

Successful response data:

```json
{
  "id": "note-id",
  "path": "Folder/Note.md",
  "title": "Note title",
  "metadata": {
    "aliases": [],
    "tags": [],
    "date": null,
    "created": null,
    "updated": null
  },
  "content": "---\ntitle: Note title\n---\n\nMarkdown content",
  "contentType": "text/markdown; charset=utf-8",
  "size": 1234
}
```

Parsed arbitrary frontmatter fields are not returned separately.

Note retrieval may include compact link and attachment summaries:

```json
{
  "links": {
    "resolved": [],
    "unresolved": []
  },
  "attachments": []
}
```

## Chunk Retrieval API

`GET /chunks/{noteId}/{chunkIndex}` returns only the requested chunk content.

The HTTP response is JSON. The `contentType` field for chunk content is `text/markdown; charset=utf-8`.

Successful response data:

```json
{
  "id": "note-id:0",
  "noteId": "note-id",
  "chunkIndex": 0,
  "path": "Folder/Note.md",
  "title": "Note title",
  "heading": "Heading",
  "headingPath": ["Parent", "Heading"],
  "metadata": {
    "aliases": [],
    "tags": [],
    "date": null,
    "created": null,
    "updated": null
  },
  "content": "Chunk Markdown content",
  "contentType": "text/markdown; charset=utf-8",
  "size": 1234,
  "freshness": "fresh"
}
```

The text comes from the index. `freshness` is the state of the index. If it is
not `fresh`, the response also contains the matching warning. A client can send
`expected_version`; if it does not match the indexed chunk, the request fails
with 409 `REVISION_CHANGED`.

Chunk content does not include YAML frontmatter unless the frontmatter text is part of the chunk, which Phase 1 chunking should avoid.

Chunk retrieval may include compact link and attachment summaries for references contained in that chunk.

## Explicit Retrieval Size Limits

Default note retrieval size limit: 200 KiB.

Default attachment download size limit: 10 MiB.

If a note exceeds the note retrieval limit, note retrieval fails unless the request includes the explicit large-content allow option.

If an attachment exceeds the attachment download limit, byte download fails unless the request includes the explicit large-content allow option.

Attachment metadata retrieval is not subject to the attachment byte download size limit because it does not return file contents.

The HTTP query parameter for large-content retrieval is `allowLarge=true`.

The CLI option is `--allow-large`.

## Attachment Retrieval

Attachment metadata retrieval:

```text
GET /attachments/{*vaultRelativePath}
```

Attachment byte download:

```text
GET /attachments/{*vaultRelativePath}?download=true
```

By default, attachment retrieval returns metadata only.

When `download=true`, the server returns file bytes if the attachment is within the configured size limit or `allowLarge=true` is set.

Attachment retrieval must apply the same vault-root path safety checks as note retrieval.

Attachment routes use a wildcard path segment so attachments may live in nested vault subdirectories. The server URL-decodes the wildcard path as UTF-8, treats it as a vault-relative path, and rejects it if normalization or realpath resolution would leave the configured vault root.

Attachment retrieval is allowed only for regular files that are not indexed Markdown notes and are not excluded by default or user-configured vault exclude patterns. Paths with `.md` or `.markdown` extensions must be retrieved through note APIs rather than attachment APIs. Hidden files and directories, `.git/`, `.obsidian/`, `node_modules/`, generated-data directories, and user-excluded paths are not retrievable as attachments.

Attachment paths that resolve to disallowed files return `403` with `ATTACHMENT_NOT_ALLOWED`. Missing allowed attachment paths return `404` with `ATTACHMENT_NOT_FOUND`.

Phase 1 uses the `mime-types` package for attachment `Content-Type` detection.

Unknown attachment content types use `application/octet-stream`.

Attachment metadata response data:

```json
{
  "path": "attachments/file.pdf",
  "fileName": "file.pdf",
  "contentType": "application/pdf",
  "size": 12345,
  "downloadAvailable": true
}
```

Phase 1 attachment metadata does not include file hashes or filesystem timestamps.

Successful attachment byte downloads return raw file bytes with the detected `Content-Type`. They do not use the JSON response envelope.

Attachment byte downloads should include `Content-Disposition: attachment` with the attachment filename where practical.

Attachment download errors still use the standard JSON error envelope.

## Metadata Fallback and Hybrid Ties

For empty or oversized notes, metadata fallback checks title, vault-relative
path, aliases, and tags. A full field match is case-insensitive. One- and
two-character query terms match whole metadata words, with substring matching
retained for Han, Hiragana, and Katakana terms. Longer terms retain substring
matching.

Hybrid search resolves equal RRF scores by preferring a lexical candidate with
an exact metadata field match, then a candidate present in the embedding
results, then ascending result ID. These rules apply before truncation and
leave the RRF score and its display normalization intact.

The synthetic regression uses the Spanish router setup query, an empty
orchard note, and a network setup note ranked first by a fixed vector
response. With SQLite before the fix, top-1 returned the empty note and
top-3 returned the empty note followed by the network note. After the fix,
SQLite and D1 both return only the network note at limits 1 and 3.
