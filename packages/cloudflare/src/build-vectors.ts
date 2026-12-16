import * as core from "@vault-agent/core/portable";
import { config, type Env } from "./config.js";
import { D1MetadataStore } from "./d1.js";
import { WorkersAIEmbeddingProvider } from "./provider.js";
import { VectorizeStore } from "./vectorize.js";

// Four inputs at the provider's 8,000-byte limit fit its 32,000-byte batch.
const VECTOR_BATCH_SIZE = 4;

export async function buildVectorBatch(
  env: Env,
  revision: string,
  manifest: core.IndexManifest,
  cursor: string,
) {
  const { results: rows } = await env.DB.prepare(
    `SELECT c.chunk_id,json_extract(c.data,'$.content_hash') AS hash,
            json_extract(c.data,'$.embedding_input_text') AS text,v.receipt
     FROM chunks c LEFT JOIN ingestion_vectors v ON v.revision=c.revision AND v.chunk_id=c.chunk_id
     WHERE c.revision=? AND c.chunk_id>? AND coalesce(v.visible,0)=0
     ORDER BY c.chunk_id LIMIT ?`,
  )
    .bind(revision, cursor, VECTOR_BATCH_SIZE)
    .all<{
      chunk_id: string;
      hash: string;
      text: string;
      receipt: string | null;
    }>();
  if (!rows.length) return null;

  const settings = config(env);
  const prepared = await core.prepareEmbeddingBatch(
    rows.map((row) => ({
      chunkId: row.chunk_id,
      contentHash: row.hash,
      text: row.text,
    })),
    {
      enabled: settings.semantic,
      provider: new WorkersAIEmbeddingProvider(
        env.AI!,
        env.EMBEDDING_MODEL_REVISION,
      ),
      cache: {
        async get(key) {
          const row = await env.DB.prepare(
            "SELECT values_json FROM embedding_cache WHERE key=?",
          )
            .bind(key)
            .first<{ values_json: string }>();
          try {
            return row ? Float32Array.from(JSON.parse(row.values_json)) : null;
          } catch {
            return null;
          }
        },
      },
    },
  );
  if (prepared.length !== rows.length)
    throw new core.EmbeddingProviderError("Cloud embeddings are unavailable.");
  const generated = new Map(
    prepared
      .filter((entry) => entry.generated)
      .map((entry) => [entry.cacheKey, entry.values]),
  );
  if (generated.size) {
    const now = Date.now();
    return {
      cursor,
      statements: Array.from(generated, ([key, values]) =>
        env.DB.prepare(
          "INSERT OR REPLACE INTO embedding_cache VALUES(?,?,?)",
        ).bind(key, JSON.stringify(Array.from(values)), now),
      ),
    };
  }

  const vectors = new VectorizeStore(
    env.VECTORS,
    new D1MetadataStore(
      env.DB,
      env.VAULT_ID,
      revision,
      manifest,
      settings.allowed,
    ),
    env.EMBEDDING_MODEL_REVISION,
  );
  const unsubmitted = prepared.filter((_, i) => !rows[i]!.receipt);
  if (unsubmitted.length) {
    // IDs are deterministic if a provider write succeeds before the lease is lost.
    const receipt = await vectors.upsert(unsubmitted);
    return {
      cursor,
      statements: unsubmitted.map((entry) =>
        env.DB.prepare(
          "INSERT OR REPLACE INTO ingestion_vectors VALUES(?,?,?,?,0)",
        ).bind(revision, entry.chunkId, entry.cacheKey, receipt.id),
      ),
    };
  }
  if (!(await vectors.visible(prepared))) return { cursor, statements: [] };
  return {
    cursor: rows.at(-1)!.chunk_id,
    statements: [
      env.DB.prepare(
        "UPDATE ingestion_vectors SET visible=1 WHERE revision=? AND chunk_id IN (SELECT value FROM json_each(?))",
      ).bind(revision, JSON.stringify(rows.map((row) => row.chunk_id))),
    ],
  };
}
