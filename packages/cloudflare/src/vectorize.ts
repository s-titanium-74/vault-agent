import {
  contentRevision,
  EmbeddingProviderError,
  noteMatchesSearchFilters,
  type VectorStore,
  type VectorEntry,
  type VectorMutation,
  type NormalizedSearchFilters,
} from "@vault-agent/core/portable";
import type { D1MetadataStore } from "./d1.js";
import { CloudError } from "./errors.js";
import {
  descriptor,
  DIMENSION,
  MODEL,
  ProviderOperations,
  validVector,
} from "./provider.js";
import {
  SHARED_VECTOR_LAYOUT,
  sharedVectorIdentity,
} from "./shared-vectors.js";

export type VectorBinding = Pick<
  Vectorize,
  "query" | "getByIds" | "upsert" | "deleteByIds" | "describe"
>;
/**
 * Searches both vector layouts. Vector IDs and mutations here belong to the
 * revision-based layout; shared-vectors.ts maintains shared vectors.
 */
export class VectorizeStore implements VectorStore {
  private layout?: Promise<number | null>;
  readonly vaultId: string;
  readonly minimumScore = 0;
  constructor(
    readonly index: VectorBinding | undefined,
    readonly metadata: D1MetadataStore,
    readonly modelRevision: string,
    readonly operations = new ProviderOperations(),
  ) {
    this.vaultId = metadata.vaultId;
  }
  async identity() {
    const generation = await contentRevision(
      JSON.stringify(descriptor(this.modelRevision)),
    );
    const namespace = await contentRevision(
      JSON.stringify([this.vaultId, this.metadata.revision, generation]),
    );
    return { generation, namespace };
  }
  async id(chunkId: string, inputKey?: string, publicationId?: string) {
    return contentRevision(
      JSON.stringify(
        inputKey
          ? [
              (await this.identity()).namespace,
              chunkId,
              inputKey,
              publicationId ?? null,
            ]
          : [(await this.identity()).namespace, chunkId],
      ),
    );
  }
  private vectorLayout() {
    return (this.layout ??= this.metadata.db
      .prepare(
        "SELECT vector_layout FROM embedding_generations WHERE revision=?",
      )
      .bind(this.metadata.revision)
      .first<number>("vector_layout"));
  }
  async available() {
    if (
      !this.index ||
      this.metadata.manifest.embeddingModel !== MODEL ||
      this.metadata.manifest.embeddingDimension !== DIMENSION
    )
      return false;
    const row = await this.metadata.db
      .prepare(
        "SELECT generation,descriptor,state FROM embedding_generations WHERE revision=?",
      )
      .bind(this.metadata.revision)
      .first<{ generation: string; descriptor: string; state: string }>();
    const { generation } = await this.identity();
    if (
      !row ||
      row.state !== "ready" ||
      row.generation !== generation ||
      row.descriptor !== JSON.stringify(descriptor(this.modelRevision))
    )
      return false;
    try {
      return (
        (await this.operations.run(() => this.index!.describe())).dimensions ===
        DIMENSION
      );
    } catch {
      return false;
    }
  }
  score(distance: number) {
    return Math.max(0, Math.min(1, 1 - distance / 2));
  }
  async query(
    vector: Float32Array,
    limit: number,
    filters?: NormalizedSearchFilters,
  ) {
    if (
      !this.index ||
      !validVector(vector) ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    )
      throw new EmbeddingProviderError("Cloud vectors are unavailable.");
    const shared = (await this.vectorLayout()) === SHARED_VECTOR_LAYOUT;
    const { generation, namespace } = shared
      ? await sharedVectorIdentity(this.vaultId, this.modelRevision)
      : await this.identity();
    const candidateLimit = filters ? 100 : Math.min(100, limit);
    this.operations.counts.vectorQueries++;
    const response = await this.operations.run(() =>
      this.index!.query(vector, {
        namespace,
        topK: candidateLimit,
        returnValues: false,
        returnMetadata: "none",
      }),
    );
    if (!response || !Array.isArray(response.matches))
      throw new EmbeddingProviderError("Invalid vector response.");
    const matches = response.matches.slice(0, candidateLimit);
    this.operations.counts.vectorCandidates += matches.length;
    if (!matches.length) return [];
    if (shared) return this.sharedMatches(matches, limit, filters);
    const records = await this.operations.run(() =>
      this.index!.getByIds(matches.map((m) => m.id)),
    );
    if (!Array.isArray(records))
      throw new EmbeddingProviderError("Invalid vector response.");
    const byId = new Map(records.map((record) => [record.id, record]));
    const eligible = matches.flatMap((match) => {
      const record = byId.get(match.id);
      const meta = record?.metadata;
      if (
        record?.namespace !== namespace ||
        meta?.generation !== generation ||
        typeof meta.chunkId !== "string" ||
        typeof meta.contentHash !== "string" ||
        !Number.isFinite(match.score) ||
        match.score < -1 ||
        match.score > 1
      )
        return [];
      return [
        {
          match,
          chunkId: meta.chunkId,
          contentHash: meta.contentHash,
          inputKey: meta.inputKey,
        },
      ];
    });
    if (!eligible.length) return [];
    const rows = await this.metadata.vectorCandidates(
      [...new Set(eligible.map(({ chunkId }) => chunkId))],
      filters,
    );
    const results: { chunk_id: string; distance: number }[] = [];
    const seen = new Set<string>();
    for (const { match, chunkId, contentHash, inputKey } of eligible) {
      const row = rows.get(chunkId);
      if (
        !row ||
        row.chunk_hash !== contentHash ||
        !this.metadata.searchable(row.chunk_path) ||
        !this.metadata.searchable(row.note_path) ||
        seen.has(match.id) ||
        match.id !== (row.vector_id ?? (await this.id(chunkId))) ||
        (row.vector_id !== null && inputKey !== row.input_key) ||
        (filters &&
          !noteMatchesSearchFilters(JSON.parse(String(row.note_data)), filters))
      )
        continue;
      if (
        typeof row.source_digest !== "string" ||
        row.source_digest !== row.note_hash
      )
        throw new CloudError("SOURCE_REVISION_MISMATCH", 409);
      seen.add(match.id);
      results.push({ chunk_id: chunkId, distance: 1 - match.score });
    }
    return results.slice(0, limit);
  }
  /** D1 decides which chunks a returned ID stands for. */
  private async sharedMatches(
    matches: VectorizeMatch[],
    limit: number,
    filters?: NormalizedSearchFilters,
  ) {
    const scores = new Map(
      matches
        .filter(({ score }) => score >= -1 && score <= 1)
        .map(({ id, score }) => [id, score]),
    );
    if (!scores.size) return [];
    const results: { chunk_id: string; distance: number }[] = [];
    for (const row of await this.metadata.sharedVectorCandidates(
      [...scores.keys()],
      filters,
    )) {
      if (
        !this.metadata.searchable(row.chunk_path) ||
        !this.metadata.searchable(row.note_path) ||
        (filters &&
          !noteMatchesSearchFilters(JSON.parse(String(row.note_data)), filters))
      )
        continue;
      if (
        typeof row.source_digest !== "string" ||
        row.source_digest !== row.note_hash
      )
        throw new CloudError("SOURCE_REVISION_MISMATCH", 409);
      results.push({
        chunk_id: String(row.chunk_id),
        distance: 1 - scores.get(String(row.vector_id))!,
      });
    }
    return results.slice(0, limit);
  }
  async upsert(entries: readonly VectorEntry[]): Promise<VectorMutation> {
    if (!this.index || !entries.length || entries.length > 100)
      throw new EmbeddingProviderError("Invalid vector batch.");
    const { generation, namespace } = await this.identity();
    const staging = await this.metadata.db
      .prepare(
        "SELECT g.generation FROM embedding_generations g WHERE g.revision=? AND g.state='pending' AND NOT EXISTS (SELECT 1 FROM deployment WHERE revision=g.revision)",
      )
      .bind(this.metadata.revision)
      .first<{ generation: string }>();
    if (staging?.generation !== generation)
      throw new EmbeddingProviderError("Generation is not writable.");
    const records: VectorizeVector[] = [];
    for (const entry of entries) {
      const chunk = await this.metadata.getChunkById(entry.chunkId);
      if (
        !validVector(entry.values) ||
        !chunk ||
        entry.contentHash !== chunk.content_hash
      )
        throw new EmbeddingProviderError("Invalid vector batch.");
      records.push({
        id: await this.id(entry.chunkId),
        namespace,
        values: entry.values,
        metadata: {
          chunkId: entry.chunkId,
          contentHash: entry.contentHash,
          generation,
        },
      });
    }
    this.operations.counts.vectorWrites += records.length;
    const result = await this.operations.run(() => this.index!.upsert(records));
    if (!result || typeof result.mutationId !== "string" || !result.mutationId)
      throw new EmbeddingProviderError("Invalid vector receipt.");
    return { id: result.mutationId, state: "pending" };
  }
  async delete(chunkIds: readonly string[]): Promise<VectorMutation> {
    if (!this.index || !chunkIds.length || chunkIds.length > 100)
      throw new EmbeddingProviderError("Invalid vector batch.");
    const active = await this.metadata.db
      .prepare("SELECT revision FROM deployment WHERE id=1")
      .first<{ revision: string }>();
    if (active?.revision === this.metadata.revision)
      throw new EmbeddingProviderError("Active generation cannot be deleted.");
    const ids = await Promise.all(chunkIds.map((id) => this.id(id)));
    this.operations.counts.vectorDeletes += ids.length;
    const result = await this.operations.run(() =>
      this.index!.deleteByIds(ids),
    );
    if (!result || typeof result.mutationId !== "string" || !result.mutationId)
      throw new EmbeddingProviderError("Invalid vector receipt.");
    return { id: result.mutationId, state: "pending" };
  }
  async mutationStatus(
    mutation: VectorMutation,
  ): Promise<VectorMutation["state"]> {
    // V2 has no per-mutation completion API. UUIDs cannot be ordered. The
    // publisher must persist receipts and verify visibility separately.
    return mutation.state;
  }
  async visible(entries: readonly VectorEntry[]) {
    if (!this.index || !entries.length || entries.length > 16)
      throw new EmbeddingProviderError("Invalid visibility batch.");
    const { namespace, generation } = await this.identity();
    if (entries.some((entry) => !validVector(entry.values))) return false;
    const results = await Promise.allSettled(
      entries.map(async (entry) => {
        const id = await this.id(entry.chunkId);
        this.operations.counts.vectorQueries++;
        const response = await this.operations.run(() =>
          this.index!.query(entry.values, {
            namespace,
            topK: 1,
            filter: { chunkId: entry.chunkId },
            returnMetadata: "all",
            returnValues: false,
          }),
        );
        if (!response || !Array.isArray(response.matches))
          throw new EmbeddingProviderError("Invalid vector response.");
        this.operations.counts.vectorCandidates += response.matches.length;
        return response.matches.some(
          (m) =>
            m.id === id &&
            m.metadata?.contentHash === entry.contentHash &&
            m.metadata?.generation === generation,
        );
      }),
    );
    let visible = true;
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      visible &&= result.value;
    }
    return visible;
  }
}
