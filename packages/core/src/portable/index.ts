export type * from "./contracts.js";
export * from "./trigram.js";
export * from "./short-terms.js";
export {
  escapeFTSQuery,
  textToTrigrams,
  matchFallbackNotes,
} from "../index-store-fts.js";
export {
  SourceError,
  canonicalSourcePath,
  sourcePolicy,
  guidanceKind,
} from "./source-policy.js";
export {
  contentRevision,
  noteIdFromPath,
  createVaultId,
} from "./identifiers.js";
export { isValidNoteId, parseChunkId } from "./id-validation.js";
export { chunkNote } from "./chunking.js";
export * from "../markdown-shared.js";
export * from "../schemas.js";
export * from "../search-filters.js";
export * from "../errors.js";
export * from "../freshness.js";
export * from "../result-shared.js";
export { createSnippet } from "../snippet.js";
export { search, fuseResults } from "./search.js";
export { getRelated } from "./related.js";
export { getNote, getChunk } from "./retrieval.js";
export { noteFromRow, chunkFromRows } from "../retrieval-shared.js";
export { EmbeddingProviderError } from "./embedding.js";
export type {
  Chunk,
  Frontmatter,
  WikilinkInfo,
  IndexManifest,
} from "../types.js";
export {
  getOverview,
  getTree,
  getTags,
  getFacets,
  orientationAccumulators,
  type OrientationContext,
} from "../orientation-shared.js";
export {
  getNoteLinks,
  getBacklinks,
  getBrokenLinks,
  getOrphanNotes,
  getLinkSummary,
  createLinkGraphAccumulator,
  type LinkGraphRequest,
  type LinkGraphMetadataContext,
} from "../link-graph-shared.js";
export {
  getMetadataProfile,
  getStyleProfile,
  createMetadataProfileAccumulator,
  createStyleProfileAccumulator,
  parseProfileHeadingPath,
  profileAttachmentReferenceCount,
  type ProfileMetadataContext,
} from "../profile-shared.js";

export { prepareSourceNote, uploadKind, uploadLimit } from "./ingestion.js";
export {
  prepareIndexRows,
  createIndexLinkResolver,
  indexLinkInputs,
  indexLinkNames,
  indexLinkLookupKeys,
  resolveIndexLinkRow,
  type IndexNote,
} from "./index-data.js";
export {
  indexedWikilinkPath,
  resolveIndexedWikilink,
} from "../markdown-shared.js";
export {
  planSourceChanges,
  prepareNoteUpdate,
  prepareEmbeddingBatch,
  embeddingInputKey,
  indexRowsEqual,
  prepareIndexDelta,
  reuseResolvedIndexLinks,
  sameIndexLinkTarget,
  type IndexedSource,
  type SourceObservation,
  type SourceChange,
  type IndexEmbeddingInput,
  type IndexEmbeddingCache,
  type PreparedEmbedding,
} from "./index-updates.js";

export * from "./pcloud.js";
export * from "./pcloud-diff.js";
export * from "./mutation-schemas.js";
export {
  prepareMutationBatch,
  mutationRequestDigest,
  mutationBatchSummary,
  type MutationPreparationContext,
  type MutationSnapshot,
  type PreparedMutationBatch,
  type PreparedMutationItem,
} from "./mutations.js";
export {
  previewMutationBatch,
  type MutationNoteDiff,
} from "./mutation-preview.js";
export { planCleanupBatch } from "./cleanup-budget.js";
export type { SyncObservation, SyncReason } from "./sync-observation.js";
export * from "./pcloud-events.js";
