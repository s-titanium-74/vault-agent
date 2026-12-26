import { pcloudSource } from "./source.js";
import {
  capturePCloudCursor,
  freshPCloudDiffBaseline,
  probePCloudCursor,
  schedulePCloudDiffRetry,
  type PCloudDiffBaseline,
  type PCloudDiffFailure,
  type PCloudDiffRetry,
} from "../portable/pcloud-diff.js";
import {
  pcloudDiffFileIds,
  pcloudEventParent,
  type PCloudSource,
} from "../portable/pcloud.js";
import { classifyPCloudDiff } from "../portable/pcloud-events.js";
import { sourcePolicy, SourceError } from "../portable/source-policy.js";
import { contentRevision } from "../portable/identifiers.js";
import {
  mutationSequence,
  reconcilePCloudVisibility,
  withMutationPublication,
} from "./mutation-state.js";
import { indexRowsEqual as rowsEqual } from "../portable/index-updates.js";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Config } from "../config.js";
import type { IndexStore } from "../index-store.js";
import type { IndexManifest, IndexResult, IndexWarning } from "../types.js";
import type { IndexRow, SourceEntry } from "../portable/contracts.js";
import {
  planSourceChanges,
  prepareNoteUpdate,
  prepareEmbeddingBatch,
  embeddingInputKey,
  indexRowsEqual,
  type PreparedEmbedding,
  type SourceObservation,
  type IndexedSource,
} from "../portable/index-updates.js";
import { createIndexLinkResolver } from "../portable/index-data.js";
import { hasChunkText } from "../result-shared.js";
import { EmbeddingProvider, validateEmbeddingEndpoint } from "../embedding.js";
import { VaultDiscovery } from "../discovery.js";
import { resolveVaultRelativePath, toVaultRelative } from "../pathsafety.js";
import { noteIdFromPath } from "../identifiers.js";
import { publicIndexErrorCode, IndexError } from "../errors.js";
import {
  INDEX_SCHEMA_VERSION,
  DEFAULT_EXCLUDE_PATTERNS,
  TARGET_CHUNK_SIZE,
  MAX_CHUNK_SIZE,
  INDEXED_EXTENSIONS,
  CHUNK_EMBEDDING_INPUT_CAP,
} from "../schemas.js";

export interface LocalIndexUpdateOptions {
  paths?: readonly string[];
  full?: boolean;
  vaultIdentity: string;
  requireEmbeddings?: boolean;
  cacheSource?: IndexStore;
  publishStagedIndex?: () => void;
  pcloudPoll?: boolean;
}
function savePCloudDiffRetry(
  db: ReturnType<IndexStore["getDb"]>,
  failure: PCloudDiffFailure,
) {
  const retry = schedulePCloudDiffRetry(failure);
  db.prepare(
    `INSERT INTO pcloud_diff_retry(id,scope,reason,attempts,retry_at) VALUES(1,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,reason=excluded.reason,attempts=excluded.attempts,retry_at=excluded.retry_at`,
  ).run(retry.scope, retry.reason, retry.attempts, retry.retry_at);
}

async function advanceOutsidePCloudCursor(
  store: IndexStore,
  remote: PCloudSource,
  config: Config,
  prior: PCloudDiffBaseline,
  head: string,
  sequence: number,
  priorManifest: string,
  deadline: number,
) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  const signal = AbortSignal.timeout(remaining);
  const db = store.getDb();
  const pcloud = config.vault.pcloud!;
  if (!pcloud.folder_id) return false;
  try {
    const events = await remote.readDiffEvents(prior.cursor, head, signal);
    const published = new Map<string, { path: string; version: string }>();
    const knownFile = db.prepare(
      `SELECT path,version FROM pcloud_observations
       WHERE CASE WHEN json_valid(version) THEN json_extract(version,'$[0]') END=? LIMIT 2`,
    );
    const knownParent = db.prepare(
      `SELECT path FROM pcloud_observations
       WHERE CASE WHEN json_valid(version) THEN json_extract(version,'$[4]') END=? LIMIT 1`,
    );
    const allParents = db.prepare(
      `SELECT CASE WHEN json_valid(version) THEN json_extract(version,'$[4]') END AS id,min(path) AS path
       FROM pcloud_observations GROUP BY 1`,
    );
    for (const id of pcloudDiffFileIds(events)) {
      const matches = knownFile.all(id) as { path: string; version: string }[];
      if (matches.length > 1) return false;
      if (matches[0]) published.set(id, matches[0]);
    }
    const plan = await classifyPCloudDiff(
      remote,
      events,
      published,
      {
        find: async (ids) =>
          new Map(
            ids.flatMap((id) => {
              const match = knownParent.get(id) as { path: string } | undefined;
              return match ? [[id, pcloudEventParent(match.path)]] : [];
            }),
          ),
        all: async () =>
          new Map(
            (allParents.all() as { id: string; path: string }[]).map(
              ({ id, path }) => [id, pcloudEventParent(path)],
            ),
          ),
      },
      pcloud.folder_id,
      sourcePolicy(pcloud.includes, config.vault.exclude),
      signal,
    );
    if (
      plan?.length !== 0 ||
      // A newer head only adds events for the next check.
      BigInt(await remote.readDiffHead(signal)) < BigInt(head) ||
      Date.now() >= deadline ||
      !freshPCloudDiffBaseline(prior)
    )
      return false;
    return withMutationPublication(
      store.getDbPath(),
      sequence,
      () =>
        JSON.stringify(store.getManifest()) === priorManifest &&
        db
          .prepare(
            "UPDATE pcloud_diff_baseline SET cursor=? WHERE id=1 AND cursor=? AND scope=? AND captured_at=?",
          )
          .run(head, prior.cursor, prior.scope, prior.captured_at).changes ===
          1,
    );
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    return false;
  }
}

/** Runtime adapter: asynchronous preparation, then one synchronous SQLite publication. */
export async function updateLocalIndex(
  store: IndexStore,
  config: Config,
  options: LocalIndexUpdateOptions,
): Promise<IndexResult> {
  const sourceSequence = mutationSequence(store.getDbPath());
  const priorManifest = store.getManifest();
  const priorSignature = JSON.stringify(priorManifest);
  const remote = config.vault.pcloud ? pcloudSource(config) : null;
  let diffBaseline: PCloudDiffBaseline | null = null;
  let diffFailure: PCloudDiffFailure | null = null;
  let embeddingsIncomplete = false;
  if (remote && config.vault.pcloud?.diff_enabled !== false) {
    const db = store.getDb();
    const scope = (sequence: number) =>
      contentRevision(
        JSON.stringify([
          "local-pcloud-diff-v1",
          options.vaultIdentity,
          INDEX_SCHEMA_VERSION,
          TARGET_CHUNK_SIZE,
          MAX_CHUNK_SIZE,
          config.embedding,
          sequence,
          config.vault.pcloud!.access_token,
          ...(config.vault.pcloud!.folder_path === undefined
            ? []
            : [config.vault.pcloud!.folder_path]),
        ]),
      );
    const readHead = (signal?: AbortSignal) => remote.readDiffHead(signal);
    const captureScope = await scope(sourceSequence);
    let retry = db
      .prepare(
        "SELECT scope,reason,attempts,retry_at FROM pcloud_diff_retry WHERE id=1",
      )
      .get() as PCloudDiffRetry | undefined;
    if (
      options.pcloudPoll &&
      !options.full &&
      !options.requireEmbeddings &&
      priorManifest?.vaultIdentity === options.vaultIdentity
    ) {
      const previous = db
        .prepare(
          "SELECT cursor,scope,captured_at FROM pcloud_diff_baseline WHERE id=1",
        )
        .get() as PCloudDiffBaseline | undefined;
      const deadline = Date.now() + 15000;
      const probe = await probePCloudCursor(
        previous ?? null,
        () => scope(mutationSequence(store.getDbPath())),
        readHead,
        deadline,
        retry,
      );
      if (probe.failure && probe.result === "deferred")
        savePCloudDiffRetry(db, probe.failure);
      if (probe.recovered) {
        db.prepare("DELETE FROM pcloud_diff_retry WHERE id=1").run();
        retry = undefined;
      }
      if (
        probe.result !== "changed" ||
        (previous &&
          probe.nextHead &&
          previous.scope === captureScope &&
          (await advanceOutsidePCloudCursor(
            store,
            remote,
            config,
            previous,
            probe.nextHead,
            sourceSequence,
            priorSignature,
            deadline,
          )))
      )
        return {
          mode: "incremental",
          notesIndexed: 0,
          chunksIndexed: 0,
          notesSkipped: priorManifest.noteCount,
          warnings: [],
        };
      if (probe.failure?.scope === captureScope) diffFailure = probe.failure;
    }
    if (!diffFailure) {
      const capture = await capturePCloudCursor(readHead, captureScope, retry);
      diffBaseline = capture.baseline;
      diffFailure = capture.failure;
    }
  }
  const previousRows = store.getAllNotesForUpdate();
  const previous = new Map(previousRows.map((row) => [String(row.path), row]));
  const before: IndexedSource[] = previousRows.map((row) => ({
    path: String(row.path),
    kind: "note",
    revision: String(row.content_hash),
  }));
  const root = path.resolve(config.vault.root),
    discovery = new VaultDiscovery(root, config.vault.exclude);
  const paths =
    options.paths ??
    (config.vault.pcloud
      ? []
      : discovery.discover().files.map((f) => f.vaultRelativePath));
  const observations: SourceObservation[] = [];
  const reads = new Map<
    string,
    { entry: SourceEntry; text: string; mtimeMs: number }
  >();
  const warnings: IndexWarning[] = [];
  const watched = options.paths !== undefined && !config.vault.pcloud;
  const warn = (kind: string, p: string, size?: number) => {
    const names: Record<string, string> = {
      binary: watched ? "INDEX_FILE_BINARY" : "FILE_BINARY",
      read: watched ? "INDEX_FILE_READ_FAILED" : "FILE_NOT_UTF8",
      encoding: watched ? "INDEX_FILE_NOT_UTF8" : "FILE_NOT_UTF8",
      large: watched ? "INDEX_FILE_TOO_LARGE" : "FILE_TOO_LARGE_FOR_INDEXING",
      frontmatter: watched
        ? "INDEX_FRONTMATTER_PARSE_FAILED"
        : "FRONTMATTER_PARSE_FAILED",
    };
    warnings.push({
      code: names[kind]!,
      message: `Index source ${kind}: ${p}`,
      path: p,
      ...(size === undefined ? {} : { size }),
    });
  };
  const unchanged = new Set<string>();
  const requestedPaths = new Set(options.paths);
  const remoteObserved = remote ? await remote.observe() : null;
  if (remote && remoteObserved) {
    const published = new Map(
      store
        .getDb()
        .prepare("SELECT path, version FROM pcloud_observations")
        .all()
        .map((row) => {
          const { path, version } = row as { path: string; version: string };
          return [path, version] as const;
        }),
    );
    for (const observed of remoteObserved) {
      const old = previous.get(observed.path);
      if (
        !options.full &&
        !requestedPaths.has(observed.path) &&
        priorManifest?.schemaVersion === INDEX_SCHEMA_VERSION &&
        old &&
        typeof old.wikilinks_json === "string" &&
        published.get(observed.path) === observed.version
      ) {
        observations.push({
          path: observed.path,
          source: {
            path: observed.path,
            kind: "note",
            revision: String(old.content_hash),
          },
        });
        unchanged.add(observed.path);
        continue;
      }
      const { entry, bytes } = await remote.readObserved(observed);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new IndexError("SOURCE_NOT_UTF8", "Source is not valid UTF-8.");
      }
      if (text.includes("\0"))
        throw new IndexError("SOURCE_NOT_UTF8", "Source is not valid text.");
      observations.push({
        path: entry.path,
        source: { path: entry.path, kind: "note", revision: entry.revision },
      });
      reads.set(entry.path, {
        entry,
        text,
        mtimeMs: Date.parse(entry.updated),
      });
    }
  } else {
    for (const candidate of new Set(paths)) {
      const absolute = resolveVaultRelativePath(root, candidate),
        p = toVaultRelative(absolute, root);
      if (!p || p === ".") continue;
      if (!INDEXED_EXTENSIONS.includes(path.extname(p).toLowerCase())) continue;
      const observation: SourceObservation = { path: p, source: null };
      observations.push(observation);
      if (
        p.split("/").some((segment) => segment.startsWith(".")) ||
        !discovery.isIndexPathInsideVault(p)
      )
        continue;
      try {
        let current = root,
          symlink = false;
        for (const segment of p.split("/")) {
          current = path.join(current, segment);
          if (
            fs.existsSync(current) &&
            fs.lstatSync(current).isSymbolicLink()
          ) {
            symlink = true;
            break;
          }
        }
        if (symlink || !fs.existsSync(absolute)) continue;
        const stat = fs.statSync(absolute);
        if (!stat.isFile()) continue;
        observation.unavailable = true;
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(
            fs.readFileSync(absolute),
          );
        } catch {
          warn("encoding", p);
          continue;
        }
        if (text.includes("\0")) {
          warn("binary", p);
          continue;
        }
        const after = fs.statSync(absolute);
        if (
          after.size !== stat.size ||
          after.mtimeMs !== stat.mtimeMs ||
          after.ctimeMs !== stat.ctimeMs
        ) {
          warn("read", p);
          continue;
        }
        const revision = createHash("sha256")
          .update(text)
          .digest("hex")
          .slice(0, 32);
        const entry: SourceEntry = {
          path: p,
          kind: "note",
          size: stat.size,
          revision,
          updated: stat.mtime.toISOString(),
        };
        observation.unavailable = false;
        observation.source = { path: p, kind: "note", revision };
        reads.set(p, { entry, text, mtimeMs: stat.mtimeMs });
      } catch {
        observation.unavailable = true;
        warn("read", p);
      }
    }
  }
  const force =
    options.full ||
    (!!priorManifest && priorManifest.schemaVersion !== INDEX_SCHEMA_VERSION);
  const changes = planSourceChanges(before, observations, {
    complete: !watched,
    force,
  });
  const target = new Map(previous);
  const prepared: { note: IndexRow; chunks: IndexRow[] }[] = [];
  const reused: IndexRow[] = [];
  const removed: string[] = [];
  let notesSkipped = unchanged.size;
  const ids = new Map(
    previousRows.map((row) => [String(row.note_id), String(row.path)]),
  );
  for (const change of changes) {
    if (change.action === "remove") {
      target.delete(change.path);
      removed.push(change.path);
      continue;
    }
    if (change.action === "ignore" || change.action === "preserve") continue;
    if (unchanged.has(change.path)) continue;
    const read = reads.get(change.path)!;
    const id = String(
      previous.get(change.path)?.note_id ?? noteIdFromPath(change.path),
    );
    if (ids.has(id) && ids.get(id) !== change.path)
      throw new IndexError(
        "INDEX_ID_COLLISION",
        "Index ID collision requires a full rebuild.",
      );
    ids.set(id, change.path);
    try {
      const update = await prepareNoteUpdate(
        read.entry,
        previous.get(change.path) ?? null,
        async () => read.text,
        { force, noteId: id, mtimeMs: read.mtimeMs },
      );
      target.set(change.path, update.note);
      if (update.action === "reuse") {
        notesSkipped++;
        reused.push(update.note);
        continue;
      }
      prepared.push(update);
      if (update.oversized) warn("large", change.path, read.entry.size);
      if (update.frontmatterDegraded) warn("frontmatter", change.path);
    } catch {
      warn("read", change.path);
    }
  }
  const replacedIds = new Set(prepared.map((p) => String(p.note.note_id)));
  const remainingIds = new Set(
    [...target.values()].map((row) => String(row.note_id)),
  );
  const rawChunks = store
    .getDb()
    .prepare("SELECT * FROM chunks")
    .all() as IndexRow[];
  const chunkRows: IndexRow[] = rawChunks.flatMap((chunk) => {
    return chunk &&
      remainingIds.has(String(chunk.note_id)) &&
      !replacedIds.has(String(chunk.note_id))
      ? [chunk]
      : [];
  });
  for (const p of prepared) chunkRows.push(...p.chunks);
  const embeddable = chunkRows.filter(hasChunkText);
  const vectors: PreparedEmbedding[] = [];
  const required = options.requireEmbeddings ?? config.embedding.require;
  let dimension: number | null = null;
  const model = config.embedding.enabled
    ? config.embedding.model || null
    : null;
  if (config.embedding.enabled) {
    const endpointError = model
      ? validateEmbeddingEndpoint(
          config.embedding.endpoint,
          config.embedding.allow_private_network_endpoint,
        )
      : "Embedding model is required.";
    const unavailable = !store.isVecAvailable();
    if (unavailable || endpointError) {
      diffBaseline = null;
      embeddingsIncomplete = true;
      const code = unavailable
        ? "EMBEDDING_UNAVAILABLE"
        : model
          ? "EMBEDDING_CONFIG_INVALID"
          : "EMBEDDING_NO_MODEL";
      if (required)
        throw new IndexError(
          unavailable ? code : "EMBEDDING_CONFIG_INVALID",
          "Embeddings are unavailable or misconfigured.",
        );
      warnings.push({
        code,
        message:
          "Embeddings are unavailable or misconfigured; lexical indexing remains usable.",
      });
    } else {
      const provider = new EmbeddingProvider(config),
        cacheSource = options.cacheSource ?? store;
      let descriptor = provider.describe();
      const cachedManifest = cacheSource.getManifest();
      if (cachedManifest?.embeddingModel === model)
        descriptor = {
          ...descriptor,
          dimension:
            cacheSource.getEmbeddingDimension() ??
            cachedManifest.embeddingDimension,
        };
      // Discover dimensions from completed preparation even without a manifest.
      const discoveryDescriptor = { ...descriptor, dimension: null };
      if (descriptor.dimension === null) {
        for (const row of embeddable) {
          const text = String(
            row.embedding_input_text ?? row.content ?? "",
          ).slice(0, CHUNK_EMBEDDING_INPUT_CAP);
          const key = await embeddingInputKey(discoveryDescriptor, text);
          const cached =
            store.getEmbeddingCache(key) ?? cacheSource.getEmbeddingCache(key);
          if (cached?.length && cached.every(Number.isFinite)) {
            descriptor = { ...descriptor, dimension: cached.length };
            break;
          }
        }
      }
      const batchSize = Math.min(8, descriptor.maxBatchSize);
      try {
        for (let offset = 0; offset < embeddable.length; offset += batchSize) {
          const batch = embeddable
            .slice(offset, offset + batchSize)
            .map((row) => ({
              chunkId: String(row.chunk_id),
              contentHash: String(row.content_hash),
              text: String(row.embedding_input_text ?? row.content ?? "").slice(
                0,
                CHUNK_EMBEDDING_INPUT_CAP,
              ),
              vectorKey: replacedIds.has(String(row.note_id))
                ? null
                : (row.embedding_key as string | null | undefined),
            }));
          const result = await prepareEmbeddingBatch(batch, {
            enabled: true,
            provider,
            descriptor,
            cache: {
              get: async (key) =>
                store.getEmbeddingCache(key) ??
                cacheSource.getEmbeddingCache(key),
            },
          });
          const current = store.getEmbeddingDimension();
          if (
            result.length &&
            current !== null &&
            result[0]!.values.length !== current
          )
            throw new IndexError(
              "INDEX_EMBEDDING_DIMENSION_MISMATCH",
              "Embedding dimensions changed; a full rebuild is required.",
            );
          const aliases = await Promise.all(
            result.map(async (entry) => ({
              cacheKey: await embeddingInputKey(
                discoveryDescriptor,
                entry.text,
              ),
              values: entry.values,
            })),
          );
          // Reindex writes through to the durable cache, never the active vectors.
          cacheSource.storeEmbeddingCache([...result, ...aliases]);
          vectors.push(...result);
          if (result.length) {
            dimension = result[0]!.values.length;
            descriptor = { ...descriptor, dimension };
          }
        }
        const current = store.getEmbeddingDimension();
        if (dimension !== null && current !== null && dimension !== current)
          throw new IndexError(
            "INDEX_EMBEDDING_DIMENSION_MISMATCH",
            "Embedding dimensions changed; a full rebuild is required.",
          );
      } catch (error) {
        if (required)
          throw new IndexError(
            publicIndexErrorCode(error, "EMBEDDING_FAILED"),
            "Embedding preparation failed; the previous index was preserved.",
          );
        diffBaseline = null;
        embeddingsIncomplete = true;
        dimension ??= store.getEmbeddingDimension();
        warnings.push({
          code: publicIndexErrorCode(error, "EMBEDDING_FAILED"),
          message:
            "Embedding preparation failed; lexical indexing remains usable.",
        });
      }
    }
  }
  const resolve = createIndexLinkResolver(target.values());
  const linked: IndexRow[] = [...target.values()].map(resolve);
  const manifest: IndexManifest = {
    schemaVersion: INDEX_SCHEMA_VERSION,
    vaultIdentity: options.vaultIdentity,
    indexedFileExtensions: [...INDEXED_EXTENSIONS],
    effectiveExcludePatterns: [
      ...DEFAULT_EXCLUDE_PATTERNS,
      ...config.vault.exclude,
    ],
    targetChunkSize: TARGET_CHUNK_SIZE,
    maxChunkSize: MAX_CHUNK_SIZE,
    embeddingModel: model,
    embeddingDimension:
      dimension ?? (model ? store.getEmbeddingDimension() : null),
    noteCount: target.size,
    chunkCount: chunkRows.length,
    indexedAt: Date.now(),
  };
  if (remote && !rowsEqual(remoteObserved, await remote.observe()))
    throw new IndexError(
      "SOURCE_REVISION_MISMATCH",
      "Source changed while preparing the index.",
    );
  withMutationPublication(store.getDbPath(), sourceSequence, (journal) => {
    store.beginTransaction();
    try {
      if (JSON.stringify(store.getManifest()) !== priorSignature)
        throw new IndexError(
          "INDEX_BUSY",
          "Index changed while update data was being prepared.",
        );
      for (const p of removed) store.deleteNoteByPath(p);
      for (const p of prepared) store.upsertPreparedNote(p.note, p.chunks);
      for (const row of reused) {
        const old = previous.get(String(row.path));
        if (old?.file_size !== row.file_size || old?.mtime_ms !== row.mtime_ms)
          store.updateNoteObservation(row);
      }
      for (const row of linked) {
        const old = target.get(String(row.path));
        if (
          !indexRowsEqual(old?.links_json, row.links_json) ||
          !indexRowsEqual(old?.wikilinks_json, row.wikilinks_json)
        )
          store.updateNoteLinks(row);
      }
      store.skipEmptyChunkEmbeddings();
      if (vectors.length) {
        store.initVecTable(dimension!);
        store.storePreparedEmbeddings(vectors);
      }
      if (remoteObserved) {
        const db = store.getDb();
        if (diffBaseline)
          db.prepare(
            `INSERT INTO pcloud_diff_baseline(id,cursor,scope,captured_at) VALUES(1,?,?,?)
          ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor,scope=excluded.scope,captured_at=excluded.captured_at`,
          ).run(
            diffBaseline.cursor,
            diffBaseline.scope,
            diffBaseline.captured_at,
          );
        // A kept cursor could later skip the scan that completes embeddings.
        else if (!diffFailure || embeddingsIncomplete)
          db.prepare("DELETE FROM pcloud_diff_baseline WHERE id=1").run();
        if (diffFailure) savePCloudDiffRetry(db, diffFailure);
        else db.prepare("DELETE FROM pcloud_diff_retry WHERE id=1").run();
        const verified = new Map<string, { noteId: string; digest: string }>();
        const forget = db.prepare(
          "DELETE FROM pcloud_observations WHERE path=?",
        );
        const save = db.prepare(
          "INSERT INTO pcloud_observations VALUES (?,?) ON CONFLICT(path) DO UPDATE SET version=excluded.version WHERE version<>excluded.version",
        );
        for (const path of removed) forget.run(path);
        for (const observed of remoteObserved) {
          const note = target.get(observed.path);
          if (!note) continue;
          const read = reads.get(observed.path);
          if (read && note.content_hash === read.entry.revision)
            save.run(observed.path, observed.version);
          else if (!unchanged.has(observed.path)) continue;
          if (journal)
            verified.set(observed.path, {
              noteId: String(note.note_id),
              digest: String(note.content_hash),
            });
        }
        if (journal)
          reconcilePCloudVisibility(journal, verified, sourceSequence);
      }
      store.setManifest(manifest);
      store.commit();
    } catch (error) {
      store.rollback();
      throw error;
    }
    options.publishStagedIndex?.();
  });
  return {
    mode: options.full ? "full" : "incremental",
    notesIndexed: prepared.length,
    chunksIndexed: prepared.reduce((n, p) => n + p.chunks.length, 0),
    notesSkipped,
    warnings: warnings.slice(0, 100),
  };
}
