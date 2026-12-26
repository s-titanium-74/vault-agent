import { cronWriteMeter, type CronWrites } from "./cron-write-meter.js";
import {
  isPCloud,
  pcloudSource,
  pcloudRootIdentity,
  assertPublishedPCloudIndexRoot,
  readPCloudEntries,
  readPCloudEntry,
} from "./source.js";
import { mutationEpoch } from "./mutation-state.js";
import { assertPCloudScanComplete, scanPCloudFolder } from "./pcloud-scan.js";
import {
  nextStagedPCloudChange,
  prepareStagedPCloudChange,
} from "./pcloud-staged-repair.js";
import { resolvePCloudLinks, stagePCloudLinkNames } from "./pcloud-links.js";
import {
  capturePCloudDiffBaseline,
  clearPCloudDiffRetry,
  deferPCloudDiff,
  pcloudDiffBaselineStatements,
  pcloudDiffEnabled,
  pcloudDiffScope,
  probePCloudDiff,
  type PCloudDiffBaseline,
} from "./pcloud-diff.js";
import {
  planSelectivePCloudDiff,
  validateSelectivePCloudDiff,
  type PCloudSelectivePlan,
} from "./pcloud-selective.js";
import {
  pcloudFtsInsert,
  pcloudScanMatchesStore,
  planPCloudDelta,
  preparePCloudDeltaCommit,
} from "./pcloud-delta.js";
import {
  causeFallback,
  fallback,
  loggedTransitions,
  type FallbackReason,
  type PCloudTransition,
} from "./pcloud-fallbacks.js";
import { cloudSourceLimit } from "./source-limits.js";
import {
  maintainMutations,
  type MutationMaintenanceSummary,
} from "./mutation-maintenance.js";
import {
  captureUploadTarget,
  checkUploadTarget,
  acknowledgeUpload,
} from "./upload-baseline.js";
import * as core from "@vault-agent/core/portable";
import {
  deleteCleanupPage,
  indexCleanupBudget,
  type IndexCleanupBudget,
} from "./index-cleanup-budget.js";
import { config, type Env } from "./config.js";
import { CloudError, boundedBytes } from "./errors.js";
import { D1MetadataStore } from "./d1.js";
import { VectorizeStore } from "./vectorize.js";
import {
  auditVectors,
  buildVectorBatch,
  CRON_CATCH_UP_BATCHES,
  deleteUnusedVectors,
  NO_ACTIVE_JOB,
  QUEUED_VECTOR,
  removeVectorMembers,
  SHARED_VECTOR_LAYOUT,
} from "./shared-vectors.js";
import {
  publication,
  stageDeltaFile,
  prepareDeltaCommit,
} from "./incremental.js";
import {
  INLINE_NOTE_BYTES,
  PCLOUD_NOTE_BYTES,
  PCLOUD_CHUNK_PAGE_ROWS,
  PCLOUD_CHUNK_PAGE_BYTES,
  pcloudChunkPage,
  utf8Bytes,
} from "./index-row-limits.js";
import {
  advanceSemantic,
  semanticProgress,
  cleanupIncremental,
} from "./semantic-work.js";
import {
  descriptor,
  MODEL,
  DIMENSION,
  TemporaryEmbeddingError,
} from "./provider.js";

type Data = {
  uploadContract?: number;
  layout?: number;
  observations?: number;
  parentSnapshot?: string | null;
  parentEpoch?: number;
  incremental?: boolean;
  updatePath?: string;
  revision: string;
  parent: string | null;
  cursor?: string;
  signature?: string;
  manifest: core.IndexManifest & { pcloudRoot?: string };
  includes?: string[];
  deletes?: string[];
  requireEmbeddings?: boolean;
  force?: boolean;
  semantic?: boolean;
  embeddingError?: boolean;
  chunkCursor?: string;
  linkCursor?: string;
  linkCatalogCursor?: string;
  linkCatalogReady?: boolean;
  planCursor?: string;
  planHash?: string;
  pcloudDiffBaseline?: PCloudDiffBaseline | null;
  pcloudDiffFailure?: core.PCloudDiffFailure | null;
  pcloudSelective?: PCloudSelectivePlan;
  pcloudDeltaPaths?: string[];
  pcloudFtsLookup?: boolean;
  sizes?: {
    notesCursor: string | null;
    chunksCursor: string | null;
    notes: number;
    chunks: number;
    bytes: number;
  };
  vectorCursor?: string;
  vectorConfirm?: string;
  validateCursor?: string;
  validateSeen?: string[];
  policy?: string;
  filesAccepted?: number;
  filesProcessed?: number;
  chunksProcessed?: number;
  notesSkipped?: number;
  removedPaths?: string[];
  sourceRetryAt?: number;
  sourceRetryCount?: number;
  sourceRecovery?: string;
  pcloudTransitions?: PCloudTransition[];
  pcloudReconciliations?: number;
  pcloudRepairRounds?: number;
  pcloudRepairCursor?: string;
  pcloudFileRepairs?: number;
  pcloudSingleFile?: boolean;
  pcloudChunkWrite?: {
    path: string;
    digest: string;
    offset: number;
    copyFromParent: boolean;
  };
  pcloudResign?: boolean;
  stopPCloudCron?: boolean;
  pcloudRestartCount?: number;
  pcloudRestartAt?: number;
};
type Job = {
  id: string;
  kind: string;
  state: string;
  checkpoint: number;
  data: string;
  created: number;
  error: string | null;
  lease: string | null;
};
type Entry = {
  baseline_job?: string | null;
  upload_attempted?: number;
  path: string;
  kind: core.SourceKind;
  size: number;
  digest: string | null;
  etag: string | null;
  updated: string;
  processed: number;
  object_version?: string | null;
};
type SelectiveAdmission = {
  plan: PCloudSelectivePlan;
  job: string;
  store: string;
  snapshot: string;
  epoch: number;
  policy: string;
};
type SourceProbe = {
  result: "unchanged" | "changed" | "deferred";
  pages: number;
  files: number;
  selective?: SelectiveAdmission;
  diffFailure?: core.PCloudDiffFailure;
  syncReason?: core.SyncReason;
  fallback?: FallbackReason;
  /** A temporary cursor failure that did not start a scan. */
  deferral?: FallbackReason;
};
export const ingestionEnabled = (env: Env) =>
  String(env.INGESTION_ENABLED) === "true";
export const sourcePrefix = (env: Env) => `${env.VAULT_ID}/source/`;

const reusableObservation =
  "s.kind=e.kind AND s.size=e.size AND s.updated=e.updated AND o.digest=s.digest AND o.etag=e.etag AND o.object_version=e.object_version AND length(o.object_version)>0 AND (e.digest IS NULL OR e.digest=s.digest)";
async function admitObservedObject(
  env: Env,
  obj: R2Object,
  allowed: (path: string) => boolean,
): Promise<Entry | null> {
  const path = obj.key.slice(sourcePrefix(env).length);
  let kind: core.SourceKind | null;
  try {
    if (!allowed(path)) return null;
    kind = core.uploadKind(path);
  } catch {
    return null;
  }
  if (!kind || obj.customMetadata?.deleted === "true") return null;
  if (
    path.length > 512 ||
    obj.size > (await cloudSourceLimit(env.DB, path, kind, obj.size))
  )
    throw new CloudError("UPLOAD_TOO_LARGE", 413);
  return {
    path,
    kind,
    size: obj.size,
    etag: obj.etag,
    updated: obj.uploaded.toISOString(),
    object_version: obj.version ?? null,
    digest: null,
    processed: 0,
  };
}
const active = async (env: Env) =>
  (
    await env.DB.prepare("SELECT revision FROM deployment WHERE id=1").first<{
      revision: string;
    }>()
  )?.revision ?? null;
const indexRowLimitErrors = [
  "INDEX_NOTE_ROW_TOO_LARGE",
  "INDEX_CHUNK_ROW_TOO_LARGE",
];
const revisionPattern = /^[a-f0-9]{64}$/;
// A source that never settles must not consume the daily D1 write allowance.
const PCLOUD_RESTART_MINUTES = [5, 30, 120, 360];
const uuidPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function assertId(id: string) {
  if (!uuidPattern.test(id)) throw new CloudError("INVALID_PARAMETER");
}
export async function getJob(env: Env, id: string) {
  assertId(id);
  const row = await env.DB.prepare("SELECT * FROM ingestion_jobs WHERE id=?")
    .bind(id)
    .first<Job>();
  if (!row) throw new CloudError("JOB_NOT_FOUND", 404);
  return row;
}
function publicJob(row: Job) {
  const d = JSON.parse(row.data) as Data;
  const recovery =
    row.error === "INDEX_STORAGE_FULL"
      ? "Free D1 storage or increase available capacity, then start a new scan."
      : row.error === "SOURCE_FOLDER_TOO_LARGE"
        ? "Reduce the number of direct children in the folder, then start a new scan."
        : row.error === "SOURCE_TOO_LARGE" && row.kind === "scan"
          ? "Reduce the source file size, then start a new scan."
          : row.error && indexRowLimitErrors.includes(row.error)
            ? "Reduce the note or chunk index row size, then start a new index job."
            : row.state === "failed" && d.pcloudRestartAt
              ? "The source kept changing. Cron will start a new scan automatically, or start a new index job."
              : d.stopPCloudCron
                ? (d.sourceRetryCount ?? 0) >= 7
                  ? "Source retry limit reached. Resolve the source error, then start a new index job."
                  : "Resolve the source error, then start a new index job."
                : undefined;
  return {
    jobId: row.id,
    state: row.state,
    checkpoint: row.checkpoint,
    parentRevision: d.parentSnapshot ?? d.parent,
    targetRevision: d.revision,
    retryAfterMs: Math.max(1000, (d.sourceRetryAt ?? 0) - Date.now()),
    retryAt: d.sourceRetryAt ?? null,
    sourceRecovery: d.sourceRecovery ?? null,
    error: row.error
      ? { code: row.error, ...(recovery ? { recovery } : {}) }
      : null,
    cleanupPending: true,
    filesAccepted: d.filesAccepted ?? 0,
    filesProcessed: d.filesProcessed ?? 0,
    chunksProcessed: d.chunksProcessed ?? 0,
    mode: d.force ? "full" : "incremental",
    notesIndexed: d.manifest.noteCount,
    chunksIndexed: d.manifest.chunkCount,
    notesSkipped: d.notesSkipped ?? 0,
    warningCount: d.embeddingError ? 1 : 0,
    updatePath: d.updatePath ?? "rebuild",
  };
}
export async function jobStatus(env: Env, id: string) {
  const row = await getJob(env, id);
  return { ...publicJob(row), semantic: await semanticProgress(env) };
}
export function emptyManifest(env: Env): core.IndexManifest {
  return {
    schemaVersion: core.INDEX_SCHEMA_VERSION,
    vaultIdentity: env.VAULT_ID,
    indexedFileExtensions: [".md", ".markdown"],
    effectiveExcludePatterns: [
      ...core.DEFAULT_EXCLUDE_PATTERNS,
      ...JSON.parse(env.EXCLUDE_PATHS),
    ],
    targetChunkSize: core.TARGET_CHUNK_SIZE,
    maxChunkSize: core.MAX_CHUNK_SIZE,
    embeddingModel: null,
    embeddingDimension: null,
    noteCount: 0,
    chunkCount: 0,
    indexedAt: Date.now(),
  };
}
async function policyDigest(env: Env) {
  return core.contentRevision(
    JSON.stringify([
      "ingestion-v4",
      env.SOURCE_PROVIDER ?? "r2",
      env.PCLOUD_REGION ?? null,
      env.PCLOUD_FOLDER_ID ?? null,
      env.INCLUDE_PATHS,
      env.EXCLUDE_PATHS,
      config(env).semantic,
      descriptor(env.EMBEDDING_MODEL_REVISION),
      core.INDEX_SCHEMA_VERSION,
      core.TARGET_CHUNK_SIZE,
      core.MAX_CHUNK_SIZE,
      ...(env.PCLOUD_FOLDER_PATH === undefined ? [] : [env.PCLOUD_FOLDER_PATH]),
    ]),
  );
}
async function sourceSignature(env: Env, entries: Entry[]) {
  return core.contentRevision(
    JSON.stringify([
      "source-signature-v2",
      await policyDigest(env),
      [...entries]
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        .map((e) => [
          e.path,
          e.kind,
          e.size,
          e.etag,
          e.object_version ?? null,
          e.updated,
        ]),
    ]),
  );
}

function stagingSnapshot(env: Env, data: Data) {
  return [
    env.DB.prepare(
      "INSERT INTO snapshots(revision,vault_id,manifest,note_count,chunk_count,entry_count,indexed_bytes,created) VALUES(?,?,?,0,0,0,0,?)",
    ).bind(
      data.revision,
      env.VAULT_ID,
      JSON.stringify(data.manifest),
      Date.now(),
    ),
    env.DB.prepare(
      `CREATE VIRTUAL TABLE fts_${data.revision} USING fts5(chunk_id UNINDEXED,lexical_text,tokenize='unicode61')`,
    ),
    env.DB.prepare(core.nativeTrigramCreateSql(data.revision)),
  ];
}

function requiresReparse(manifest: core.IndexManifest) {
  return (
    manifest.schemaVersion !== core.INDEX_SCHEMA_VERSION ||
    manifest.targetChunkSize !== core.TARGET_CHUNK_SIZE ||
    manifest.maxChunkSize !== core.MAX_CHUNK_SIZE
  );
}

async function pcloudSizePage(
  env: Env,
  revision: string,
  table: "notes" | "chunks",
  cursor: string,
) {
  const id = table === "notes" ? "note_id" : "chunk_id";
  const rows = table === "notes" ? "indexed_notes" : table;
  return (await env.DB.prepare(
    `SELECT max(id) AS last,count(*) AS n,coalesce(sum(bytes),0) AS bytes FROM (
       SELECT ${id} AS id,length(CAST(data AS BLOB)) AS bytes FROM ${rows}
       WHERE revision=? AND ${id}>? ORDER BY ${id} LIMIT 64
     )`,
  )
    .bind(revision, cursor)
    .first<{ last: string | null; n: number; bytes: number }>())!;
}

// One statement captures the durable reader/writer state on either side of LIST.
async function detectionFence(env: Env) {
  return env.DB.prepare(
    "SELECT s.job,s.signature,s.error,j.state,j.checkpoint,json_extract(j.data,'$.stopPCloudCron') AS stop_pcloud_cron,json_extract(j.data,'$.pcloudRestartAt') AS pcloud_restart_at,(json_extract(j.data,'$.pcloudDiffBaseline.captured_at') IS NOT NULL OR json_extract(j.data,'$.pcloudDiffFailure.scope') IS NOT NULL) AS diff_recorded,d.revision AS store,p.snapshot,p.epoch,(SELECT id FROM ingestion_jobs WHERE kind='upload' AND state='applying' ORDER BY created LIMIT 1) AS upload FROM ingestion_state s LEFT JOIN ingestion_jobs j ON j.id=s.job LEFT JOIN deployment d ON d.id=1 LEFT JOIN publications p ON p.store=d.revision WHERE s.id=1",
  ).first<{
    job: string | null;
    signature: string | null;
    error: string | null;
    state: string | null;
    checkpoint: number | null;
    stop_pcloud_cron: number | null;
    pcloud_restart_at: number | null;
    diff_recorded: number | null;
    store: string | null;
    snapshot: string | null;
    epoch: number | null;
    upload: string | null;
  }>();
}

/** Whether a failed pCloud scan keeps Cron from starting another one. */
function pcloudCronHeld(
  state: NonNullable<Awaited<ReturnType<typeof detectionFence>>>,
) {
  if (state.state !== "failed") return false;
  // Jobs that failed before restarts were scheduled have no deadline.
  return state.error === "SOURCE_REVISION_MISMATCH"
    ? Date.now() < (state.pcloud_restart_at ?? 0)
    : !!state.stop_pcloud_cron;
}

async function probeSources(env: Env, deadline: number): Promise<SourceProbe> {
  if (isPCloud(env)) {
    const changed = {
      result: "changed" as const,
      pages: 0,
      files: 0,
      syncReason: "full_verification" as const,
    };
    if (!pcloudDiffEnabled(env))
      return { ...changed, syncReason: "diff_unavailable" };
    const before = await detectionFence(env);
    // An initial build has no publication from which to apply a diff.
    if (!before?.store) return changed;
    if (
      !before.signature ||
      before.error ||
      before.state !== "complete" ||
      before.upload
    )
      return { ...changed, fallback: fallback("PREVIOUS_JOB_INCOMPLETE") };
    const policy = await policyDigest(env);
    const result = await probePCloudDiff(
      env,
      policy,
      deadline,
      !!before.diff_recorded,
    );
    const summary = {
      result: result.result,
      pages: result.pages,
      files: result.files,
      syncReason:
        result.reason === "permission_denied" ||
        result.reason === "temporary_failure"
          ? ("diff_unavailable" as const)
          : result.result === "unchanged"
            ? ("no_changes" as const)
            : result.result === "deferred"
              ? ("deferred" as const)
              : ("full_verification" as const),
      ...(result.result === "changed"
        ? {
            fallback: result.failure
              ? causeFallback(result.failure.cause)
              : fallback(
                  result.reason === "permission_denied" ||
                    result.reason === "temporary_failure"
                    ? "DIFF_RETRY"
                    : result.reason === "full_verification"
                      ? "BASELINE_EXPIRED"
                      : result.reason === "scope_changed"
                        ? "SCOPE_CHANGED"
                        : result.reason === "head_changed"
                          ? "VERSION_MISMATCH"
                          : "BASELINE_UNAVAILABLE",
                ),
          }
        : {}),
    };
    if (!result.nextHead && !result.failure && result.result === "changed")
      return summary;
    const after = await detectionFence(env);
    if (JSON.stringify(before) !== JSON.stringify(after))
      return { ...changed, fallback: fallback("VERSION_MISMATCH") };
    if (result.failure && result.result === "deferred") {
      await deferPCloudDiff(env, result.failure);
      return { ...summary, deferral: causeFallback(result.failure.cause) };
    }
    if (result.failure) return { ...summary, diffFailure: result.failure };
    if (result.recovered) await clearPCloudDiffRetry(env);
    if (
      result.nextHead &&
      before.job &&
      before.snapshot &&
      before.epoch !== null
    ) {
      const fence = {
        store: before.store,
        job: before.job,
        snapshot: before.snapshot,
        epoch: before.epoch,
      };
      const outcome = await planSelectivePCloudDiff(
        env,
        fence,
        policy,
        result.nextHead,
        deadline,
      );
      if (outcome.kind === "wait")
        return { ...summary, result: "deferred", syncReason: "deferred" };
      if (outcome.kind === "outside")
        return { ...summary, result: "unchanged", syncReason: "outside_scope" };
      if (outcome.kind === "fallback")
        return { ...summary, fallback: outcome.reason };
      return {
        ...summary,
        syncReason: "apply_diff",
        // Admission can still lose a publication race.
        fallback: fallback("VERSION_MISMATCH"),
        selective: {
          plan: outcome.plan,
          ...fence,
          policy,
        },
      };
    }
    return summary;
  }
  const bucket = env.SOURCE;
  if (!bucket) throw new CloudError("CONFIG_INVALID", 503);
  const before = await detectionFence(env);
  let pages = 0;
  const entries = new Map<string, Entry>();
  if (
    !before?.store ||
    !before.signature ||
    before.error ||
    before.state !== "complete" ||
    before.upload
  )
    return { result: "changed" as const, pages, files: 0 };
  const allowed = config(env).allowed;
  let cursor: string | undefined;
  while (pages < 8 && Date.now() < deadline) {
    const page = await bucket.list({
      prefix: sourcePrefix(env),
      limit: 100,
      cursor,
      include: ["customMetadata"],
    });
    pages++;
    for (const obj of page.objects) {
      const entry = await admitObservedObject(env, obj, allowed);
      if (!entry) continue;
      if (entries.has(entry.path))
        throw new CloudError("REVISION_CONFLICT", 409);
      entries.set(entry.path, entry);
      if (entries.size > 500)
        throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
    }
    if (!page.truncated) {
      const signature = await sourceSignature(env, [...entries.values()]);
      const after = await detectionFence(env);
      return {
        result:
          signature === before.signature &&
          JSON.stringify(before) === JSON.stringify(after)
            ? ("unchanged" as const)
            : ("changed" as const),
        pages,
        files: entries.size,
      };
    }
    cursor = page.cursor;
  }
  return { result: "deferred" as const, pages, files: entries.size };
}
async function newData(env: Env, parent: string | null): Promise<Data> {
  const current = await publication(env);
  const pcloudRoot = await pcloudRootIdentity(env);
  const manifest = {
    ...emptyManifest(env),
    ...(pcloudRoot ? { pcloudRoot } : {}),
  };
  return {
    layout: 2,
    observations: 1,
    parentSnapshot: current?.snapshot ?? null,
    parentEpoch: current?.epoch ?? 0,
    revision: await core.contentRevision(crypto.randomUUID()),
    parent,
    manifest,
    semantic: config(env).semantic,
    policy: await policyDigest(env),
  };
}
async function insertJob(
  env: Env,
  id: string,
  hash: string,
  kind: string,
  state: string,
  data: Data,
) {
  await env.DB.prepare(
    "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
  )
    .bind(id, hash, kind, state, JSON.stringify(data), Date.now())
    .run();
  const job = await getJob(env, id);
  if (
    (
      await env.DB.prepare("SELECT request_hash FROM ingestion_jobs WHERE id=?")
        .bind(id)
        .first<{ request_hash: string }>()
    )?.request_hash !== hash
  )
    throw new CloudError("IDEMPOTENCY_CONFLICT", 409);
  return job;
}
const jsonSize = (v: unknown) =>
  new TextEncoder().encode(JSON.stringify(v)).length;
function checkedEntry(value: unknown, allowed: (p: string) => boolean): Entry {
  if (!value || typeof value !== "object")
    throw new CloudError("INVALID_PARAMETER");
  const e = value as Record<string, unknown>;
  if (typeof e.path !== "string" || e.path.length > 512 || !allowed(e.path))
    throw new CloudError("SOURCE_EXCLUDED", 403);
  const kind = core.uploadKind(e.path);
  if (
    !kind ||
    kind !== e.kind ||
    !Number.isSafeInteger(e.size) ||
    Number(e.size) < 0 ||
    Number(e.size) > core.uploadLimit(kind)
  )
    throw new CloudError("UPLOAD_TOO_LARGE", 413);
  if (
    typeof e.digest !== "string" ||
    !revisionPattern.test(e.digest) ||
    typeof e.updated !== "string" ||
    !Number.isFinite(Date.parse(e.updated))
  )
    throw new CloudError("INVALID_PARAMETER");
  return {
    path: e.path,
    kind,
    size: Number(e.size),
    digest: e.digest,
    etag: null,
    updated: e.updated,
    processed: 0,
  };
}
export async function createUpload(env: Env, id: string, input: unknown) {
  if (isPCloud(env)) throw new CloudError("CAPABILITY_UNSUPPORTED", 501);
  assertId(id);
  const p = input as {
    vaultId?: unknown;
    parentRevision?: unknown;
    includes?: unknown;
    entries?: unknown;
    deletes?: unknown;
    requireEmbeddings?: unknown;
  };
  if (
    !p ||
    p.vaultId !== env.VAULT_ID ||
    !Array.isArray(p.includes) ||
    !p.includes.length ||
    p.includes.length > 100 ||
    p.includes.some((v) => typeof v !== "string") ||
    !Array.isArray(p.entries) ||
    p.entries.length > 100 ||
    !Array.isArray(p.deletes) ||
    p.deletes.length > 100 ||
    p.entries.length + p.deletes.length > 100 ||
    (p.requireEmbeddings !== undefined &&
      typeof p.requireEmbeddings !== "boolean")
  )
    throw new CloudError("INVALID_PARAMETER");
  if (
    p.parentRevision !== null &&
    (typeof p.parentRevision !== "string" ||
      !revisionPattern.test(p.parentRevision))
  )
    throw new CloudError("INVALID_PARAMETER");
  const hash = await core.contentRevision(JSON.stringify(input));
  const existing = await env.DB.prepare(
    "SELECT id,request_hash FROM ingestion_jobs WHERE id=?",
  )
    .bind(id)
    .first<{ request_hash: string }>();
  if (existing) {
    if (existing.request_hash !== hash)
      throw new CloudError("IDEMPOTENCY_CONFLICT", 409);
    const prior = await getJob(env, id);
    if (prior.state !== "preparing") return publicJob(prior);
  }
  const includes = p.includes as string[];
  const scope = core.sourcePolicy(includes);
  const policy = config(env).allowed;
  const allowed = (path: string) => scope(path) && policy(path);
  const entries = p.entries.map((e) => checkedEntry(e, allowed));
  const deletes = p.deletes.map((path) => {
    if (typeof path !== "string" || !allowed(path) || !core.uploadKind(path))
      throw new CloudError("SOURCE_EXCLUDED", 403);
    return path;
  });
  if (
    new Set([...entries.map((e) => e.path), ...deletes]).size !==
    entries.length + deletes.length
  )
    throw new CloudError("INVALID_PARAMETER");
  if (((await publication(env))?.snapshot ?? null) !== p.parentRevision)
    throw new CloudError("REVISION_CONFLICT", 409);
  const data = await newData(env, await active(env));
  data.uploadContract = 2;
  if (data.parentSnapshot !== p.parentRevision)
    throw new CloudError("REVISION_CONFLICT", 409);
  data.includes = includes;
  data.deletes = deletes;
  data.requireEmbeddings = p.requireEmbeddings === true;
  if (data.requireEmbeddings && !data.semantic)
    throw new CloudError("EMBEDDING_UNAVAILABLE", 503);
  data.filesAccepted = entries.length + deletes.length;
  // Capture preconditions before acknowledging intent. Creation is bounded to 100 files.
  for (const entry of entries)
    Object.assign(entry, await captureUploadTarget(env, entry));
  const deleteEntries: Entry[] = [];
  for (const path of deletes) {
    const entry: Entry = {
      path,
      kind: core.uploadKind(path)!,
      size: 0,
      digest: null,
      etag: null,
      updated: "1970-01-01T00:00:00.000Z",
      processed: 0,
    };
    Object.assign(entry, await captureUploadTarget(env, entry));
    deleteEntries.push(entry);
  }
  const job = await insertJob(env, id, hash, "upload", "preparing", data);
  if (job.state === "preparing") {
    await env.DB.batch([
      ...[...entries, ...deleteEntries].map((e) =>
        env.DB.prepare(
          "INSERT OR IGNORE INTO ingestion_entries(job,path,kind,size,digest,etag,updated,baseline_job) VALUES(?,?,?,?,?,?,?,?)",
        ).bind(
          id,
          e.path,
          e.kind,
          e.size,
          e.digest,
          e.etag,
          e.updated,
          e.baseline_job ?? null,
        ),
      ),
      env.DB.prepare(
        "UPDATE ingestion_jobs SET state='uploading' WHERE id=? AND state='preparing'",
      ).bind(id),
    ]);
  }
  return jobStatus(env, id);
}
export async function addManifest(env: Env, id: string, input: unknown) {
  // Additional immutable pages are keyed by their exact path/descriptor values.
  const job = await getJob(env, id);
  if (job.state !== "uploading") throw new CloudError("JOB_SEALED", 409);
  const d = JSON.parse(job.data) as Data;
  const scope = core.sourcePolicy(d.includes!);
  const policy = config(env).allowed;
  const page = input as { entries?: unknown; deletes?: unknown };
  if (
    !page ||
    !Array.isArray(page.entries) ||
    !Array.isArray(page.deletes) ||
    page.entries.length + page.deletes.length > 100
  )
    throw new CloudError("INVALID_PARAMETER");
  const allowed = (p: string) => scope(p) && policy(p);
  const entries = page.entries.map((e) => checkedEntry(e, allowed));
  for (const path of page.deletes) {
    if (typeof path !== "string" || !allowed(path) || !core.uploadKind(path))
      throw new CloudError("SOURCE_EXCLUDED", 403);
    entries.push({
      path,
      kind: core.uploadKind(path)!,
      size: 0,
      digest: null,
      etag: null,
      updated: "1970-01-01T00:00:00.000Z",
      processed: 0,
    });
  }
  if (new Set(entries.map((e) => e.path)).size !== entries.length)
    throw new CloudError("INVALID_PARAMETER");
  const count = await env.DB.prepare(
    "SELECT count(*) AS n FROM ingestion_entries WHERE job=?",
  )
    .bind(id)
    .first<{ n: number }>();
  if (count!.n > 500) throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
  for (const e of entries) {
    const existing = await env.DB.prepare(
      "SELECT * FROM ingestion_entries WHERE job=? AND path=?",
    )
      .bind(id, e.path)
      .first<Entry>();
    if (existing) {
      if (
        existing.digest !== e.digest ||
        existing.size !== e.size ||
        existing.updated !== e.updated
      )
        throw new CloudError("IDEMPOTENCY_CONFLICT", 409);
      continue;
    }
    const total = await env.DB.prepare(
      "SELECT count(*) AS n FROM ingestion_entries WHERE job=?",
    )
      .bind(id)
      .first<{ n: number }>();
    if (total!.n >= 500) throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
    Object.assign(e, await captureUploadTarget(env, e));
    await env.DB.prepare(
      "INSERT INTO ingestion_entries(job,path,kind,size,digest,etag,updated,baseline_job) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM ingestion_jobs WHERE id=? AND state='uploading')",
    )
      .bind(
        id,
        e.path,
        e.kind,
        e.size,
        e.digest,
        e.etag,
        e.updated,
        e.baseline_job ?? null,
        id,
      )
      .run();
  }
  await env.DB.prepare(
    "UPDATE ingestion_jobs SET data=json_set(data,'$.filesAccepted',(SELECT count(*) FROM ingestion_entries WHERE job=?)) WHERE id=? AND state='uploading'",
  )
    .bind(id, id)
    .run();
  return jobStatus(env, id);
}
export async function uploadFile(
  env: Env,
  id: string,
  path: string,
  request: Request,
) {
  const job = await getJob(env, id);
  if (job.state !== "uploading") throw new CloudError("JOB_SEALED", 409);
  core.canonicalSourcePath(path);
  if (!config(env).allowed(path)) throw new CloudError("SOURCE_EXCLUDED", 403);
  const e = await env.DB.prepare(
    "SELECT * FROM ingestion_entries WHERE job=? AND path=? AND digest IS NOT NULL",
  )
    .bind(id, path)
    .first<Entry>();
  if (!e || !request.body) throw new CloudError("INVALID_PARAMETER");
  const bytes = await boundedBytes(request.body, core.uploadLimit(e.kind));
  if (
    bytes.length !== e.size ||
    (await core.contentRevision(bytes)) !== e.digest
  )
    throw new CloudError("SOURCE_REVISION_MISMATCH", 409);
  await env.SOURCE!.put(`${env.VAULT_ID}/staging/${id}/${path}`, bytes, {
    sha256: e.digest!,
  });
  await env.DB.prepare(
    "UPDATE ingestion_entries SET processed=1 WHERE job=? AND path=? AND EXISTS(SELECT 1 FROM ingestion_jobs WHERE id=? AND state='uploading')",
  )
    .bind(id, path, id)
    .run();
  return jobStatus(env, id);
}
export async function commitUpload(env: Env, id: string) {
  const job = await getJob(env, id);
  if (job.state === "uploading") {
    const missing = await env.DB.prepare(
      "SELECT path FROM ingestion_entries WHERE job=? AND digest IS NOT NULL AND processed=0 LIMIT 1",
    )
      .bind(id)
      .first();
    if (missing) throw new CloudError("UPLOAD_INCOMPLETE", 409);
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE ingestion_entries SET processed=0 WHERE job=? AND EXISTS(SELECT 1 FROM ingestion_jobs WHERE id=? AND state='uploading')",
      ).bind(id, id),
      env.DB.prepare(
        "UPDATE ingestion_jobs SET state='applying',checkpoint=checkpoint+1 WHERE id=? AND state='uploading'",
      ).bind(id),
    ]);
  }
  return jobStatus(env, id);
}

function recordObservation(env: Env, job: Job, data: Data, publish: boolean) {
  const verified =
    isPCloud(env) && job.kind === "scan" && !data.pcloudSelective;
  const time = Date.now();
  return env.DB.prepare(
    `UPDATE ingestion_state SET observed=?,error=NULL
    ${publish ? ",signature=?" : ""}
    ${verified ? ",full_verified_at=?" : ""}
    WHERE id=1 AND job=?`,
  ).bind(
    time,
    ...(publish ? [data.signature] : []),
    ...(verified ? [time] : []),
    job.id,
  );
}

// Every D1 step mutation and checkpoint shares a transaction with a lease guard.
// A delayed worker that lost its fencing token cannot mutate staged rows/publish.
async function fenced(
  env: Env,
  job: Job,
  token: string,
  statements: D1PreparedStatement[],
  state: string,
  data: Data,
) {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR REPLACE INTO ingestion_guard VALUES(1,COALESCE((SELECT 1 FROM ingestion_jobs WHERE id=? AND lease=? AND checkpoint=? AND lease_until>?),0))",
    ).bind(job.id, token, job.checkpoint, Date.now()),
    ...statements,
    ...(state === "complete" && job.kind === "scan" && isPCloud(env)
      ? pcloudDiffBaselineStatements(
          env,
          data.pcloudDiffBaseline,
          data.pcloudDiffFailure,
        )
      : []),
    env.DB.prepare(
      "UPDATE ingestion_jobs SET state=?,data=?,checkpoint=checkpoint+1,lease=NULL,lease_until=0,error=NULL,attempts=0 WHERE id=? AND lease=?",
    ).bind(state, JSON.stringify(data), job.id, token),
  ]);
}
async function startScan(
  env: Env,
  force = false,
  requireEmbeddings = false,
  newScan = false,
  probe?: SourceProbe,
) {
  await assertPublishedPCloudIndexRoot(env);
  if (requireEmbeddings && !config(env).semantic)
    throw new CloudError("EMBEDDING_UNAVAILABLE", 503);
  const existing = await env.DB.prepare(
    "SELECT job FROM ingestion_state WHERE id=1",
  ).first<{ job: string | null }>();
  let restartCount: number | undefined;
  if (existing?.job) {
    const job = await getJob(env, existing.job);
    if (probe && job.state === "failed")
      restartCount = (JSON.parse(job.data) as Data).pcloudRestartCount;
    if (!["complete", "failed"].includes(job.state)) {
      if (
        force ||
        newScan ||
        (requireEmbeddings && !JSON.parse(job.data).requireEmbeddings)
      )
        throw new CloudError("INDEX_BUSY", 409);
      return job.id;
    }
  }
  const id = crypto.randomUUID();
  const data = await newData(env, await active(env));
  data.force = force;
  data.requireEmbeddings = requireEmbeddings;
  data.pcloudRestartCount = restartCount;
  const selective = probe?.selective;
  if (
    probe?.diffFailure &&
    pcloudDiffEnabled(env) &&
    probe.diffFailure.scope === (await pcloudDiffScope(env, data.policy!))
  ) {
    data.pcloudDiffFailure = probe.diffFailure;
    data.pcloudDiffBaseline = null;
  }
  if (
    selective &&
    existing?.job === selective.job &&
    data.parent === selective.store &&
    data.parentSnapshot === selective.snapshot &&
    data.parentEpoch === selective.epoch &&
    data.policy === selective.policy
  ) {
    data.pcloudSelective = selective.plan;
  } else if (probe?.fallback) {
    data.pcloudTransitions = [
      {
        from: "selective",
        to: "scan",
        stage: "detection",
        ...probe.fallback,
      },
    ];
  }
  await insertJob(
    env,
    id,
    id,
    "scan",
    data.pcloudSelective ? "pcloud_selective" : "scanning",
    data,
  );
  const won = await env.DB.prepare(
    "UPDATE ingestion_state SET job=?,error=NULL WHERE id=1 AND job IS ?",
  )
    .bind(id, existing?.job ?? null)
    .run();
  if (!won.meta.changes) {
    await env.DB.prepare(
      "UPDATE ingestion_jobs SET state='failed',error='INDEX_BUSY' WHERE id=?",
    )
      .bind(id)
      .run();
    // Explicit work requirements must retry admission after losing the writer race.
    if (force || newScan || requireEmbeddings)
      throw new CloudError("INDEX_BUSY", 409);
    return (await env.DB.prepare(
      "SELECT job FROM ingestion_state WHERE id=1",
    ).first<{ job: string }>())!.job;
  }
  return id;
}
export async function requestIndex(
  env: Env,
  force: boolean,
  requireEmbeddings: boolean,
  newScan = false,
) {
  return jobStatus(
    env,
    await startScan(env, force, requireEmbeddings, newScan),
  );
}
function ingestionErrorCode(error: unknown) {
  if (error instanceof CloudError || error instanceof core.SourceError)
    return error.code;
  if (error instanceof TemporaryEmbeddingError)
    return "EMBEDDING_TEMPORARY_UNAVAILABLE";
  if (error instanceof core.EmbeddingProviderError)
    return "EMBEDDING_UNAVAILABLE";
  if (error instanceof Error) {
    const capacity =
      /\bSQLITE_FULL\b|Exceeded maximum DB size\.|exceeded D1's maximum account storage limit/i;
    if (
      capacity.test(error.message) ||
      (error.cause instanceof Error && capacity.test(error.cause.message))
    )
      return "INDEX_STORAGE_FULL";
  }
  return "INGESTION_FAILED";
}
function pcloudRevisionChanged(error: unknown) {
  return [
    "SOURCE_REVISION_MISMATCH",
    "SOURCE_NOT_FOUND",
    "SOURCE_EXCLUDED",
  ].includes(ingestionErrorCode(error));
}

async function extendedPCloudSignature(env: Env, d: Data) {
  return (
    (d.filesAccepted ?? 0) > 500 ||
    (d.parent !== null &&
      !!(await env.DB.prepare(
        "SELECT 1 FROM pcloud_snapshot_sizes WHERE revision=?",
      )
        .bind(d.parent)
        .first()))
  );
}

/**
 * A selective publication has no complete observation to sign. Keep its policy
 * readable so that a later complete scan can verify the active index (#135).
 */
const selectiveSignaturePrefix = (policy: string | undefined) =>
  `pcloud-selective-v2:${policy}:`;

async function pcloudSignaturePage(env: Env, job: string, d: Data) {
  const { results } = await env.DB.prepare(
    "SELECT path,size,etag,updated FROM ingestion_entries WHERE job=? AND path>? ORDER BY path LIMIT 100",
  )
    .bind(job, d.planCursor ?? "")
    .all<{ path: string; size: number; etag: string; updated: string }>();
  const seed = ["pcloud-source-signature-v1", d.policy];
  if (!results.length) {
    d.signature =
      d.planHash ?? (await core.contentRevision(JSON.stringify(seed)));
    return false;
  }
  d.planCursor = results.at(-1)!.path;
  d.planHash = await core.contentRevision(
    JSON.stringify([
      d.planHash ?? seed,
      results.map((entry) => [
        entry.path,
        entry.size,
        entry.etag,
        entry.updated,
      ]),
    ]),
  );
  return true;
}

export async function advance(env: Env, id: string, checkpoint?: number) {
  let job = await getJob(env, id);
  if (job.state === "complete") {
    const completed = JSON.parse(job.data) as Data;
    if (
      job.kind === "scan" &&
      config(env).semantic &&
      (await publication(env))?.snapshot === completed.revision
    ) {
      await assertPublishedPCloudIndexRoot(env);
      await advanceSemantic(env);
    }
    return jobStatus(env, id);
  }
  if (["failed", "uploading", "preparing"].includes(job.state))
    return publicJob(job);
  if (checkpoint !== undefined && checkpoint !== job.checkpoint)
    return publicJob(job);
  const d = JSON.parse(job.data) as Data;
  if ((d.sourceRetryAt ?? 0) > Date.now()) return publicJob(job);
  const attempts = await env.DB.prepare(
    "SELECT attempts,lease_until FROM ingestion_jobs WHERE id=?",
  )
    .bind(id)
    .first<{ attempts: number; lease_until: number }>();
  if (attempts!.attempts >= 3 && attempts!.lease_until < Date.now()) {
    const interrupted = JSON.parse(job.data) as Data;
    await env.DB.batch([
      ...(interrupted.incremental && interrupted.signature
        ? [
            env.DB.prepare(
              "INSERT OR IGNORE INTO delta_fallbacks VALUES(?)",
            ).bind(interrupted.signature),
          ]
        : []),
      env.DB.prepare(
        "UPDATE ingestion_jobs SET state='failed',error='INDEX_BUDGET_EXCEEDED' WHERE id=? AND checkpoint=? AND lease_until<?",
      ).bind(id, job.checkpoint, Date.now()),
      env.DB.prepare(
        "UPDATE ingestion_state SET error='INDEX_BUDGET_EXCEEDED' WHERE job=?",
      ).bind(id),
    ]);
    return publicJob(await getJob(env, id));
  }
  const token = crypto.randomUUID();
  const lock = await env.DB.prepare(
    "UPDATE ingestion_jobs SET lease=?,lease_until=?,attempts=attempts+1 WHERE id=? AND checkpoint=? AND data=? AND state=? AND lease_until<?",
  )
    .bind(
      token,
      Date.now() + 120000,
      id,
      job.checkpoint,
      job.data,
      job.state,
      Date.now(),
    )
    .run();
  if (!lock.meta.changes) return publicJob(await getJob(env, id));
  try {
    const retryingSource = (d.sourceRetryCount ?? 0) > 0;
    delete d.sourceRetryAt;
    delete d.sourceRetryCount;
    await step(env, job, token, d, retryingSource);
  } catch (error) {
    const code = ingestionErrorCode(error);
    const pcloudScan = job.kind === "scan" && isPCloud(env);
    const sourceTransient =
      code === "SOURCE_RATE_LIMITED" || code === "SOURCE_TEMPORARY_UNAVAILABLE";
    const retry = JSON.parse(job.data) as Data;
    if (
      pcloudScan &&
      ((sourceTransient && (retry.sourceRetryCount ?? 0) < 7) ||
        code === "EMBEDDING_TEMPORARY_UNAVAILABLE")
    ) {
      retry.sourceRetryCount = Math.min((retry.sourceRetryCount ?? 0) + 1, 7);
      retry.sourceRetryAt =
        Date.now() +
        Math.max(
          1000 * 2 ** retry.sourceRetryCount,
          error instanceof core.SourceError ? (error.retryAfterMs ?? 0) : 0,
        );
      await env.DB.prepare(
        "UPDATE ingestion_jobs SET data=?,error=?,attempts=0,lease=NULL,lease_until=0 WHERE id=? AND lease=?",
      )
        .bind(JSON.stringify(retry), code, id, token)
        .run();
      return jobStatus(env, id);
    }
    delete retry.sourceRetryAt;
    if (pcloudScan) {
      // Writer races and deploy changes can be replanned by the next tick.
      const sourceChanged = code === "SOURCE_REVISION_MISMATCH";
      retry.stopPCloudCron =
        (code.startsWith("SOURCE_") && !sourceChanged) ||
        code === "INDEX_STORAGE_FULL" ||
        code === "INDEX_BUDGET_EXCEEDED" ||
        indexRowLimitErrors.includes(code);
      if (sourceChanged) {
        retry.pcloudRestartCount = Math.min(
          (retry.pcloudRestartCount ?? 0) + 1,
          PCLOUD_RESTART_MINUTES.length,
        );
        retry.pcloudRestartAt =
          Date.now() +
          PCLOUD_RESTART_MINUTES[retry.pcloudRestartCount - 1]! * 60_000;
      }
      retry.sourceRecovery = d.sourceRecovery;
      retry.pcloudTransitions = d.pcloudTransitions;
    }
    await env.DB.batch([
      ...(d.incremental &&
      job.state === "publishing" &&
      d.signature &&
      code !== "REVISION_CONFLICT"
        ? [
            env.DB.prepare(
              "INSERT OR IGNORE INTO delta_fallbacks SELECT ? WHERE EXISTS(SELECT 1 FROM ingestion_jobs WHERE id=? AND lease=?)",
            ).bind(d.signature, id, token),
          ]
        : []),
      env.DB.prepare(
        "UPDATE ingestion_state SET error=? WHERE id=1 AND job=? AND EXISTS(SELECT 1 FROM ingestion_jobs WHERE id=? AND lease=?)",
      ).bind(code, id, id, token),
      env.DB.prepare(
        "UPDATE ingestion_jobs SET state='failed',error=?,data=?,lease=NULL,lease_until=0 WHERE id=? AND lease=?",
      ).bind(code, JSON.stringify(retry), id, token),
    ]);
  }
  job = await getJob(env, id);
  return { ...publicJob(job), semantic: await semanticProgress(env) };
}
function pcloudNoteWrites(
  env: Env,
  revision: string,
  note: core.IndexRow,
  previous?: string,
) {
  const data = JSON.stringify(note);
  const bytes = utf8Bytes(data);
  if (bytes > PCLOUD_NOTE_BYTES)
    throw new CloudError("INDEX_NOTE_ROW_TOO_LARGE", 413);
  const large = bytes > INLINE_NOTE_BYTES;
  const inline = large
    ? JSON.stringify({ oversized: note.oversized, empty: note.empty })
    : data;
  const sql = [
    previous === undefined
      ? env.DB.prepare("INSERT INTO notes VALUES(?,?,?,?)").bind(
          revision,
          note.note_id,
          note.path,
          inline,
        )
      : env.DB.prepare(
          "UPDATE notes SET data=? WHERE revision=? AND note_id=?",
        ).bind(inline, revision, note.note_id),
  ];
  if (large)
    sql.push(
      env.DB.prepare(
        "INSERT INTO pcloud_large_note_data VALUES(?,?,?) ON CONFLICT(revision,note_id) DO UPDATE SET data=excluded.data",
      ).bind(revision, note.note_id, data),
    );
  else if (previous !== undefined && utf8Bytes(previous) > INLINE_NOTE_BYTES)
    sql.push(
      env.DB.prepare(
        "DELETE FROM pcloud_large_note_data WHERE revision=? AND note_id=?",
      ).bind(revision, note.note_id),
    );
  return sql;
}

async function copyPCloudChunkPage(
  env: Env,
  d: Data,
  entry: Entry,
  noteId: unknown,
  digest: string,
) {
  const pending = d.pcloudChunkWrite;
  if (pending && (!pending.copyFromParent || pending.digest !== digest))
    throw new CloudError("REVISION_CONFLICT", 409);
  const offset = pending?.offset ?? 0;
  const { results: sizes } = await env.DB.prepare(
    "SELECT length(CAST(data AS BLOB)) AS bytes FROM chunks WHERE revision=? AND note_id=? ORDER BY chunk_index LIMIT ? OFFSET ?",
  )
    .bind(d.parent, noteId, PCLOUD_CHUNK_PAGE_ROWS + 1, offset)
    .all<{ bytes: number }>();
  let count = 0;
  let bytes = 0;
  for (const size of sizes) {
    if (
      count === PCLOUD_CHUNK_PAGE_ROWS ||
      (count && bytes + size.bytes > PCLOUD_CHUNK_PAGE_BYTES)
    )
      break;
    count++;
    bytes += size.bytes;
  }
  const end = offset + count;
  const more = sizes.length > count;
  d.pcloudChunkWrite = more
    ? { path: entry.path, digest, offset: end, copyFromParent: true }
    : undefined;
  return env.DB.prepare(
    "INSERT INTO chunks SELECT ?,chunk_id,note_id,chunk_index,data FROM chunks WHERE revision=? AND note_id=? ORDER BY chunk_index LIMIT ? OFFSET ?",
  ).bind(d.revision, d.parent, noteId, count, offset);
}

function insertChunks(env: Env, revision: string, json: string) {
  return env.DB.prepare(
    "INSERT INTO chunks SELECT ?,json_extract(value,'$.chunk_id'),json_extract(value,'$.note_id'),json_extract(value,'$.chunk_index'),value FROM json_each(?)",
  ).bind(revision, json);
}

async function stageFile(
  env: Env,
  job: string,
  d: Data,
  entry: Entry,
  bytes: Uint8Array,
  digest: string,
  text?: string,
) {
  if (entry.kind === "guidance") {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new CloudError("SOURCE_NOT_UTF8", 409);
    }
  }
  const sql: D1PreparedStatement[] = [];
  if (entry.kind === "note") {
    const pcloud = isPCloud(env);
    const offset = d.pcloudChunkWrite?.offset ?? 0;
    const old =
      d.parent && !d.force
        ? await env.DB.prepare(
            "SELECT data FROM indexed_notes WHERE revision=? AND path=?",
          )
            .bind(d.parent, entry.path)
            .first<{ data: string }>()
        : null;
    const prepared = await core.prepareNoteUpdate(
      { ...entry, revision: digest },
      old ? JSON.parse(old.data) : null,
      async () => {
        if (text !== undefined) return text;
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          throw new CloudError("SOURCE_NOT_UTF8", 409);
        }
      },
      { force: d.force },
    );
    if (pcloud) {
      const { note } = prepared;
      if (prepared.action === "upsert")
        note.profile_attachment_count =
          core.profileAttachmentReferenceCount(note);
      if (offset === 0) sql.push(...pcloudNoteWrites(env, d.revision, note));
      if (prepared.action === "reuse") {
        sql.push(
          await copyPCloudChunkPage(env, d, entry, note.note_id, digest),
        );
        if (!d.pcloudChunkWrite) d.notesSkipped = (d.notesSkipped ?? 0) + 1;
      } else {
        const { chunks } = prepared;
        if (d.pcloudChunkWrite?.copyFromParent || offset > chunks.length)
          throw new CloudError("REVISION_CONFLICT", 409);
        const page = pcloudChunkPage(chunks, offset);
        sql.push(insertChunks(env, d.revision, page.json));
        d.pcloudChunkWrite =
          page.end < chunks.length
            ? {
                path: entry.path,
                digest,
                offset: page.end,
                copyFromParent: false,
              }
            : undefined;
      }
      if (d.pcloudChunkWrite) return sql;
    } else {
      sql.push(
        env.DB.prepare("INSERT INTO notes VALUES(?,?,?,?)").bind(
          d.revision,
          prepared.note.note_id,
          entry.path,
          JSON.stringify(prepared.note),
        ),
      );
      if (prepared.action === "reuse") {
        d.notesSkipped = (d.notesSkipped ?? 0) + 1;
        sql.push(
          env.DB.prepare(
            "INSERT INTO chunks SELECT ?,chunk_id,note_id,chunk_index,data FROM chunks WHERE revision=? AND note_id=?",
          ).bind(d.revision, d.parent, prepared.note.note_id),
        );
      } else {
        const { note, chunks } = prepared;
        if (
          jsonSize(note) > 262144 ||
          chunks.some((c) => jsonSize(c) > 262144) ||
          jsonSize(chunks) > 1048576
        )
          throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
        sql.push(insertChunks(env, d.revision, JSON.stringify(chunks)));
      }
    }
  }
  // Immutable snapshot write. Old fenced workers can only rewrite these exact bytes.
  if (!isPCloud(env))
    await env.SOURCE!.put(
      `${env.VAULT_ID}/${d.revision}/${entry.path}`,
      bytes,
      {
        sha256: digest,
      },
    );
  sql.push(
    env.DB.prepare("INSERT INTO sources VALUES(?,?,?,?,?,?)").bind(
      d.revision,
      entry.path,
      entry.kind,
      bytes.length,
      digest,
      entry.updated,
    ),
    env.DB.prepare(
      "UPDATE ingestion_entries SET processed=1,digest=? WHERE job=? AND path=?",
    ).bind(digest, job, entry.path),
  );
  if (entry.object_version)
    sql.push(
      env.DB.prepare(
        "INSERT OR REPLACE INTO source_observations VALUES(?,?,?,?,?)",
      ).bind(d.revision, entry.path, digest, entry.etag, entry.object_version),
    );
  return sql;
}

async function step(
  env: Env,
  job: Job,
  token: string,
  d: Data,
  retryingSource: boolean,
) {
  if (job.kind === "upload" && d.uploadContract !== 2)
    throw new CloudError("UPLOAD_BASELINE_REQUIRED", 409);
  if (
    job.kind === "scan" &&
    (d.layout !== 2 ||
      d.observations !== 1 ||
      d.manifest.schemaVersion !== core.INDEX_SCHEMA_VERSION)
  )
    throw new CloudError("INGESTION_UPGRADE_REQUIRED", 409);
  if (job.kind === "scan" && d.policy && d.policy !== (await policyDigest(env)))
    throw new CloudError("CONFIGURATION_CHANGED", 409);
  const save = (state: string, sql: D1PreparedStatement[] = []) =>
    fenced(env, job, token, sql, state, d);
  const transition = (
    to: PCloudTransition["to"],
    reason: FallbackReason,
  ): PCloudTransition[] => [
    ...(d.pcloudTransitions ?? []),
    {
      from: d.pcloudSelective ? "selective" : "scan",
      to,
      stage: job.state,
      ...reason,
    },
  ];
  const fallbackToFullScan = async (
    reason: string,
    transitionReason: FallbackReason,
  ) => {
    d.sourceRecovery = reason;
    d.pcloudTransitions = transition("scan", transitionReason);
    const reconciliations = (d.pcloudReconciliations ?? 0) + 1;
    if (reconciliations > 2)
      throw new CloudError("SOURCE_REVISION_MISMATCH", 409);
    await fenced(env, job, token, [], "pcloud_resetting", {
      layout: d.layout,
      observations: d.observations,
      parent: d.parent,
      parentSnapshot: d.parentSnapshot,
      parentEpoch: d.parentEpoch,
      revision: await core.contentRevision(crypto.randomUUID()),
      manifest: { ...emptyManifest(env), pcloudRoot: d.manifest.pcloudRoot },
      policy: d.policy,
      semantic: d.semantic,
      force: d.force,
      requireEmbeddings: d.requireEmbeddings,
      sourceRecovery: reason,
      pcloudTransitions: d.pcloudTransitions,
      pcloudReconciliations: reconciliations,
      pcloudRestartCount: d.pcloudRestartCount,
    });
  };
  const recoverPCloudFile = async (entry: Entry, error: unknown) => {
    if (!isPCloud(env) || !pcloudRevisionChanged(error)) throw error;
    if (d.pcloudChunkWrite) {
      await fallbackToFullScan(
        "SOURCE_PARTIAL_NOTE_CHANGED",
        fallback("PARTIAL_NOTE_CHANGED"),
      );
      return;
    }
    if (d.pcloudSelective) {
      await fallbackToFullScan(
        "SELECTIVE_DIFF_INVALIDATED",
        fallback("SOURCE_CHANGED"),
      );
      return;
    }
    const observed = await pcloudSource(env)
      .observeNote(entry.path)
      .catch((error: unknown) => {
        if (pcloudRevisionChanged(error)) return null;
        throw error;
      });
    const old = entry.etag ? (JSON.parse(entry.etag) as unknown[]) : [];
    const actual = observed ? (JSON.parse(observed.version) as unknown[]) : [];
    if (
      !observed ||
      old.length !== 5 ||
      old[0] !== actual[0] ||
      old[4] !== actual[4]
    ) {
      await fallbackToFullScan(
        "SOURCE_MEMBERSHIP_CHANGED",
        fallback("SOURCE_MEMBERSHIP_CHANGED"),
      );
      return;
    }
    if (observed.version === entry.etag || (d.pcloudFileRepairs ?? 0) >= 3) {
      await fallbackToFullScan(
        "SOURCE_FILE_UNSTABLE",
        fallback("FILE_UNSTABLE"),
      );
      return;
    }
    d.sourceRecovery = "SOURCE_FILE_REOBSERVED";
    d.pcloudFileRepairs = (d.pcloudFileRepairs ?? 0) + 1;
    d.pcloudResign = true;
    delete d.planHash;
    delete d.planCursor;
    await save(job.state, [
      env.DB.prepare(
        "UPDATE ingestion_entries SET size=?,etag=?,object_version=?,updated=?,digest=NULL WHERE job=? AND path=? AND processed=0",
      ).bind(
        observed.size,
        observed.version,
        observed.version,
        observed.updated,
        job.id,
        entry.path,
      ),
    ]);
  };
  const prepareDelta = () =>
    d.pcloudDeltaPaths === undefined
      ? prepareDeltaCommit(env, job.id, d.parent!, d.manifest, !!d.semantic)
      : preparePCloudDeltaCommit(
          env,
          job.id,
          d.parent!,
          d.manifest,
          !!d.semantic,
          d.pcloudDeltaPaths,
          d.pcloudSelective?.changes,
        );
  const captureDiff = async () => {
    const capture = await capturePCloudDiffBaseline(
      env,
      d.policy ?? (await policyDigest(env)),
    );
    d.pcloudDiffBaseline = capture.baseline;
    d.pcloudDiffFailure = capture.failure;
  };
  if (job.state === "pcloud_scan_baseline") {
    await captureDiff();
    await save("scanning");
    return;
  }
  if (job.state === "pcloud_resetting") {
    for (const table of [
      "prepared_deltas",
      "pcloud_scan_nodes",
      "pcloud_link_names",
      "ingestion_entries",
    ]) {
      const remaining = await env.DB.prepare(
        `SELECT 1 FROM ${table} WHERE job=? LIMIT 1`,
      )
        .bind(job.id)
        .first();
      if (!remaining) continue;
      await save("pcloud_resetting", [
        env.DB.prepare(
          `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE job=? LIMIT 500)`,
        ).bind(job.id),
      ]);
      return;
    }
    await save("pcloud_scan_baseline");
    return;
  }
  if (job.state === "pcloud_repair_reset") {
    const remaining = await env.DB.prepare(
      "SELECT rowid FROM pcloud_scan_nodes WHERE job=? AND pass IN ('repair','validating','publishing') LIMIT 256",
    )
      .bind(job.id)
      .all<{ rowid: number }>();
    if (remaining.results.length) {
      await save("pcloud_repair_reset", [
        env.DB.prepare(
          "DELETE FROM pcloud_scan_nodes WHERE rowid IN (SELECT value FROM json_each(?))",
        ).bind(JSON.stringify(remaining.results.map(({ rowid }) => rowid))),
      ]);
    } else {
      await save("pcloud_repair_scan");
    }
    return;
  }
  if (job.state === "pcloud_repair_scan") {
    let folder;
    try {
      folder = await scanPCloudFolder(env, job.id, "repair");
    } catch (error) {
      if (
        !pcloudRevisionChanged(error) ||
        ingestionErrorCode(error) === "SOURCE_EXCLUDED"
      )
        throw error;
      await fallbackToFullScan(
        "SOURCE_VALIDATION_REOBSERVATION_CHANGED",
        fallback("REOBSERVATION_CHANGED"),
      );
      return;
    }
    await save(
      folder ? "pcloud_repair_scan" : "pcloud_repair_apply",
      folder?.statements,
    );
    return;
  }
  if (job.state === "pcloud_repair_apply") {
    const { change, cursor } = await nextStagedPCloudChange(
      env,
      job.id,
      d.revision,
      d.pcloudRepairCursor ?? "",
    );
    if (change) {
      const repair = await prepareStagedPCloudChange(
        env,
        job.id,
        d.revision,
        !!d.semantic,
        change,
      );
      if (repair.done) d.pcloudRepairCursor = cursor;
      d.chunksProcessed = (d.chunksProcessed ?? 0) - repair.chunksRemoved;
      await save("pcloud_repair_apply", repair.statements);
      return;
    }
    if (cursor !== undefined) {
      d.pcloudRepairCursor = cursor;
      await save("pcloud_repair_apply");
      return;
    }
    const counts = await env.DB.prepare(
      "SELECT count(*) AS accepted,coalesce(sum(processed),0) AS processed FROM ingestion_entries WHERE job=?",
    )
      .bind(job.id)
      .first<{ accepted: number; processed: number }>();
    d.filesAccepted = counts!.accepted;
    d.filesProcessed = counts!.processed;
    d.notesSkipped = counts!.processed;
    d.pcloudResign = true;
    delete d.pcloudRepairCursor;
    delete d.planHash;
    delete d.planCursor;
    delete d.chunkCursor;
    delete d.linkCursor;
    delete d.linkCatalogCursor;
    delete d.linkCatalogReady;
    delete d.sizes;
    delete d.vectorCursor;
    delete d.vectorConfirm;
    delete d.embeddingError;
    delete d.removedPaths;
    await save("files");
    return;
  }
  if (job.state === "pcloud_selective") {
    const plan = d.pcloudSelective;
    if (!plan?.changes || !pcloudDiffEnabled(env)) {
      await fallbackToFullScan(
        "SELECTIVE_DIFF_INVALIDATED",
        fallback(plan?.changes ? "DIFF_UNAVAILABLE" : "VERSION_MISMATCH"),
      );
      return;
    }
    const current = plan.changes.flatMap(({ path, current }) =>
      current ? [{ path, ...current }] : [],
    );
    d.pcloudDeltaPaths = plan.changes.map(({ path }) => path);
    d.pcloudDiffBaseline = plan.baseline;
    d.signature =
      selectiveSignaturePrefix(d.policy) +
      (await core.contentRevision(
        JSON.stringify([plan.baseline.scope, plan.baseline.cursor]),
      ));
    d.incremental = true;
    d.updatePath = "incremental";
    d.manifest.embeddingModel = plan.manifest.embeddingModel;
    d.manifest.embeddingDimension = plan.manifest.embeddingDimension;
    d.filesAccepted =
      plan.total +
      plan.changes.filter((change) => change.current && change.addition)
        .length -
      plan.changes.filter((change) => !change.current).length;
    d.filesProcessed = d.filesAccepted - current.length;
    d.notesSkipped = d.filesProcessed;
    await save(
      "delta_files",
      current.map((entry) =>
        env.DB.prepare(
          "INSERT INTO ingestion_entries(job,path,kind,size,etag,updated,object_version) VALUES(?,?,'note',?,?,?,?)",
        ).bind(
          job.id,
          entry.path,
          entry.size,
          entry.version,
          entry.updated,
          entry.version,
        ),
      ),
    );
    return;
  }
  if (d.pcloudSelective && job.state === "validating") {
    const reason = d.pcloudSelective.changes
      ? await validateSelectivePCloudDiff(
          env,
          d.pcloudSelective,
          d.policy!,
          Date.now() + 15000,
          true,
        )
      : fallback("VERSION_MISMATCH");
    if (reason) {
      await fallbackToFullScan("SELECTIVE_DIFF_INVALIDATED", reason);
      return;
    }
    await save("publishing");
    return;
  }
  if (job.state === "applying") {
    const entry = await env.DB.prepare(
      "SELECT * FROM ingestion_entries WHERE job=? AND processed=0 ORDER BY path LIMIT 1",
    )
      .bind(job.id)
      .first<Entry>();
    if (!entry) {
      await save("complete");
      return;
    }
    if (!config(env).allowed(entry.path))
      throw new CloudError("SOURCE_EXCLUDED", 403);
    const key = sourcePrefix(env) + entry.path;
    if ((await checkUploadTarget(env, entry)).write) {
      // Persist an attempt before external I/O. A crash before the receipt must
      // never turn into permission to replay over a later cloud edit.
      await env.DB.batch([
        env.DB.prepare(
          "INSERT OR REPLACE INTO ingestion_guard VALUES(1,COALESCE((SELECT 1 FROM ingestion_jobs WHERE id=? AND lease=? AND checkpoint=? AND lease_until>?),0))",
        ).bind(job.id, token, job.checkpoint, Date.now()),
        env.DB.prepare(
          "INSERT OR REPLACE INTO ingestion_guard VALUES(1,CASE WHEN (SELECT job FROM upload_baselines WHERE path=?) IS ? THEN 1 ELSE 0 END)",
        ).bind(entry.path, entry.baseline_job ?? null),
        env.DB.prepare(
          "UPDATE ingestion_entries SET upload_attempted=1 WHERE job=? AND path=?",
        ).bind(job.id, entry.path),
      ]);
      const staged = entry.digest
        ? await env.SOURCE!.get(
            `${env.VAULT_ID}/staging/${job.id}/${entry.path}`,
          )
        : null;
      if (entry.digest && !staged)
        throw new CloudError("UPLOAD_INCOMPLETE", 409);
      const result = await env.SOURCE!.put(
        key,
        staged?.body ?? new Uint8Array(),
        {
          sha256:
            entry.digest ?? (await core.contentRevision(new Uint8Array())),
          onlyIf: entry.etag
            ? { etagMatches: entry.etag }
            : { etagDoesNotMatch: "*" },
          customMetadata: {
            upload: job.id,
            ...(!entry.digest ? { deleted: "true" } : {}),
          },
        },
      );
      if (!result) throw new CloudError("REVISION_CONFLICT", 409);
    }
    d.filesProcessed = (d.filesProcessed ?? 0) + 1;
    await save("applying", [
      ...acknowledgeUpload(env, entry, job.id),
      env.DB.prepare(
        "UPDATE ingestion_entries SET processed=1 WHERE job=? AND path=?",
      ).bind(job.id, entry.path),
    ]);
    return;
  }
  if (
    isPCloud(env) &&
    !d.pcloudSelective &&
    (job.state === "scanning" ||
      job.state === "validating" ||
      job.state === "publishing")
  ) {
    if (
      job.state === "scanning" &&
      job.checkpoint === 0 &&
      pcloudDiffEnabled(env) &&
      d.pcloudDiffBaseline === undefined
    ) {
      await captureDiff();
      await save("scanning");
      return;
    }
    let folder;
    try {
      folder = await scanPCloudFolder(env, job.id, job.state);
      if (!folder)
        await assertPCloudScanComplete(
          env,
          job.id,
          job.state,
          d.filesAccepted ?? 0,
        );
    } catch (error) {
      if (
        !pcloudRevisionChanged(error) ||
        ingestionErrorCode(error) === "SOURCE_EXCLUDED"
      )
        throw error;
      if (job.state === "scanning" || d.incremental) {
        await fallbackToFullScan(
          job.state === "scanning"
            ? "SOURCE_FOLDER_CHANGED"
            : "SOURCE_VALIDATION_CHANGED",
          fallback("SOURCE_CHANGED"),
        );
      } else if (!d.pcloudFtsLookup) {
        await fallbackToFullScan(
          "SOURCE_VALIDATION_REUSE_UNAVAILABLE",
          fallback("REPAIR_UNAVAILABLE"),
        );
      } else if ((d.pcloudRepairRounds ?? 0) >= 2) {
        await fallbackToFullScan(
          "SOURCE_VALIDATION_REOBSERVATION_LIMIT",
          fallback("REOBSERVATION_LIMIT", (d.pcloudRepairRounds ?? 0) + 1, 2),
        );
      } else {
        d.pcloudRepairRounds = (d.pcloudRepairRounds ?? 0) + 1;
        d.sourceRecovery = "SOURCE_VALIDATION_REOBSERVED";
        await save("pcloud_repair_reset");
      }
      return;
    }
    if (folder) {
      if (job.state === "scanning")
        d.filesAccepted = (d.filesAccepted ?? 0) + folder.noteCount;
      await save(job.state, folder.statements);
      return;
    }
    if (job.state !== "publishing") {
      await save(job.state === "scanning" ? "planning" : "publishing");
      return;
    }
  }
  if (job.state === "pcloud_observing") {
    if (!isPCloud(env)) throw new CloudError("CONFIGURATION_CHANGED", 409);
    // A checkpoint from the previous scanner may already contain body digests.
    await save("planning", [
      env.DB.prepare(
        "UPDATE ingestion_entries SET processed=0,digest=NULL WHERE job=?",
      ).bind(job.id),
    ]);
    return;
  }
  if (job.state === "scanning") {
    const page = await env.SOURCE!.list({
      prefix: sourcePrefix(env),
      limit: 100,
      cursor: d.cursor,
      include: ["customMetadata"],
    });
    const rows: D1PreparedStatement[] = [];
    const allowed = config(env).allowed;
    for (const obj of page.objects) {
      const observed = await admitObservedObject(env, obj, allowed);
      if (!observed) continue;
      rows.push(
        env.DB.prepare(
          "INSERT OR REPLACE INTO ingestion_entries(job,path,kind,size,etag,updated,object_version) VALUES(?,?,?,?,?,?,?)",
        ).bind(
          job.id,
          observed.path,
          observed.kind,
          observed.size,
          observed.etag,
          observed.updated,
          observed.object_version,
        ),
      );
    }
    d.filesAccepted = (d.filesAccepted ?? 0) + rows.length;
    d.cursor = page.truncated ? page.cursor : undefined;
    await save(page.truncated ? "scanning" : "planning", rows);
    return;
  }
  if (job.state === "pcloud_resigning") {
    if (await extendedPCloudSignature(env, d)) {
      if (await pcloudSignaturePage(env, job.id, d)) {
        await save("pcloud_resigning");
        return;
      }
    } else {
      const { results } = await env.DB.prepare(
        "SELECT path,kind,size,etag,object_version,updated FROM ingestion_entries WHERE job=? ORDER BY path LIMIT 500",
      )
        .bind(job.id)
        .all<Entry>();
      d.signature = await sourceSignature(env, results);
    }
    delete d.pcloudResign;
    await save(d.incremental ? "delta_prepare" : "chunks");
    return;
  }
  if (job.state === "planning") {
    if (isPCloud(env) && (await extendedPCloudSignature(env, d))) {
      if (await pcloudSignaturePage(env, job.id, d)) {
        await save("planning");
        return;
      }
      const previous = await env.DB.prepare(
        "SELECT i.signature,s.manifest FROM ingestion_state i LEFT JOIN snapshots s ON s.revision=? WHERE i.id=1",
      )
        .bind(d.parent)
        .first<{ signature: string | null; manifest: string | null }>();
      const parentManifest: core.IndexManifest | null = previous?.manifest
        ? JSON.parse(previous.manifest)
        : null;
      if (parentManifest && requiresReparse(parentManifest)) d.force = true;
      const signatureMatches = d.signature === previous?.signature;
      if (
        !d.force &&
        !d.requireEmbeddings &&
        parentManifest &&
        (signatureMatches ||
          (previous?.signature?.startsWith(
            selectiveSignaturePrefix(d.policy),
          ) &&
            (await pcloudScanMatchesStore(
              env,
              job.id,
              d.parent!,
              d.filesAccepted ?? 0,
            ))))
      ) {
        d.revision = d.parentSnapshot ?? d.parent!;
        d.manifest = parentManifest;
        d.notesSkipped = d.manifest.noteCount;
        await save("complete", [
          // Later scans can then compare complete signatures.
          recordObservation(env, job, d, !signatureMatches),
        ]);
        return;
      }
      let reason = fallback("REBUILD_REQUESTED");
      if (!d.force && !d.requireEmbeddings && d.parent) {
        reason = fallback("PREVIOUS_DELTA_FAILED");
        const failed = await env.DB.prepare(
          "SELECT 1 FROM delta_fallbacks WHERE signature=?",
        )
          .bind(d.signature)
          .first();
        if (!failed) {
          const delta = await planPCloudDelta(
            env,
            job.id,
            d.parent,
            d.filesAccepted ?? 0,
            !!d.semantic,
          );
          if ("reason" in delta) reason = delta.reason;
          else {
            d.incremental = true;
            d.pcloudDeltaPaths = delta.paths;
            d.updatePath = "incremental";
            d.manifest.embeddingModel = delta.manifest.embeddingModel;
            d.manifest.embeddingDimension = delta.manifest.embeddingDimension;
            d.filesProcessed = (d.filesAccepted ?? 0) - delta.paths.length;
            d.notesSkipped = d.filesProcessed;
            await save("delta_files");
            return;
          }
        }
      }
      if (d.parent) d.pcloudTransitions = transition("rebuild", reason);
      d.updatePath = "rebuild-budget";
      await save("files", stagingSnapshot(env, d));
      return;
    }
    const entries = (
      await env.DB.prepare(
        "SELECT path,kind,size,etag,object_version,updated,digest FROM ingestion_entries WHERE job=? ORDER BY path LIMIT 501",
      )
        .bind(job.id)
        .all<Entry>()
    ).results;
    if (entries.length > 500)
      throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
    const parentRow = d.parent
      ? await env.DB.prepare("SELECT manifest FROM snapshots WHERE revision=?")
          .bind(d.parent)
          .first<{ manifest: string }>()
      : null;
    const parentManifest: core.IndexManifest | null = parentRow
      ? JSON.parse(parentRow.manifest)
      : null;
    if (parentManifest && requiresReparse(parentManifest)) d.force = true;

    const previousSources = d.parent
      ? (
          await env.DB.prepare(
            "SELECT path,kind,digest AS revision FROM sources WHERE revision=? LIMIT 501",
          )
            .bind(d.parent)
            .all<core.IndexedSource>()
        ).results
      : [];
    if (previousSources.length > 500)
      throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
    d.removedPaths = core
      .planSourceChanges(
        previousSources,
        entries.map((entry) => ({
          path: entry.path,
          source: {
            path: entry.path,
            kind:
              previousSources.find((p) => p.path === entry.path)?.kind ??
              "note",
            revision: null,
          },
        })),
        { complete: true },
      )
      .filter((change) => change.action === "remove")
      .map((change) => change.path);

    d.signature = await sourceSignature(env, entries);
    const previous = await env.DB.prepare(
      "SELECT signature FROM ingestion_state WHERE id=1",
    ).first<{ signature: string | null }>();
    if (
      !d.force &&
      !d.requireEmbeddings &&
      d.signature === previous?.signature
    ) {
      if (d.parent) {
        d.revision = d.parentSnapshot ?? d.parent;
        if (parentManifest) d.manifest = parentManifest;
        d.notesSkipped = d.manifest.noteCount;
      }
      await save("complete", [recordObservation(env, job, d, false)]);
      return;
    }
    const failedDelta = await env.DB.prepare(
      "SELECT signature FROM delta_fallbacks WHERE signature=?",
    )
      .bind(d.signature)
      .first();
    if (!d.force && !d.requireEmbeddings && d.parent && !failedDelta) {
      const legacyRows = await env.DB.prepare(
        "SELECT 1 FROM indexed_notes WHERE revision=? AND json_type(data,'$.wikilinks_json') IS NOT 'text' LIMIT 1",
      )
        .bind(d.parent)
        .first();
      const model = parentManifest!;
      const generation = d.semantic
        ? await env.DB.prepare(
            "SELECT descriptor,state,vector_layout FROM embedding_generations WHERE revision=?",
          )
            .bind(d.parent)
            .first<{
              descriptor: string;
              state: string;
              vector_layout: number;
            }>()
        : null;
      if (
        !legacyRows &&
        model.schemaVersion === core.INDEX_SCHEMA_VERSION &&
        model.targetChunkSize === core.TARGET_CHUNK_SIZE &&
        model.maxChunkSize === core.MAX_CHUNK_SIZE &&
        ((!d.semantic && model.embeddingModel === null) ||
          (d.semantic &&
            generation?.state === "ready" &&
            generation.vector_layout === SHARED_VECTOR_LAYOUT &&
            generation.descriptor ===
              JSON.stringify(descriptor(env.EMBEDDING_MODEL_REVISION))))
      ) {
        d.incremental = true;
        d.updatePath = "incremental";
        d.manifest.embeddingModel = model.embeddingModel;
        d.manifest.embeddingDimension = model.embeddingDimension;
        const reusable = (
          await env.DB.prepare(
            `SELECT e.kind FROM ingestion_entries e JOIN sources s ON s.revision=? AND s.path=e.path JOIN source_observations o ON o.revision=s.revision AND o.path=s.path WHERE e.job=? AND ${reusableObservation}`,
          )
            .bind(d.parent, job.id)
            .all<{ kind: string }>()
        ).results;
        d.filesProcessed = reusable.length;
        d.notesSkipped = reusable.filter((e) => e.kind === "note").length;
        await save("delta_files", [
          env.DB.prepare(
            `UPDATE ingestion_entries AS e SET processed=1,digest=s.digest FROM sources s JOIN source_observations o ON o.revision=s.revision AND o.path=s.path WHERE s.revision=? AND e.job=? AND e.path=s.path AND ${reusableObservation}`,
          ).bind(d.parent, job.id),
        ]);
        return;
      }
    }
    if (isPCloud(env) && d.parent)
      d.pcloudTransitions = transition(
        "rebuild",
        fallback(
          d.force || d.requireEmbeddings
            ? "REBUILD_REQUESTED"
            : failedDelta
              ? "PREVIOUS_DELTA_FAILED"
              : "INDEX_INCOMPATIBLE",
        ),
      );
    d.updatePath = failedDelta ? "rebuild-recovery" : "rebuild";
    await save("files", stagingSnapshot(env, d));
    return;
  }
  const rebuildForDeltaBudget = async (reason: FallbackReason) => {
    if (d.pcloudSelective) {
      await fallbackToFullScan("SELECTIVE_DIFF_EXCEEDS_DELTA_BUDGET", reason);
      return;
    }
    if (isPCloud(env)) d.pcloudTransitions = transition("rebuild", reason);
    d.incremental = false;
    d.pcloudDeltaPaths = undefined;
    d.updatePath = "rebuild-budget";
    d.filesProcessed = 0;
    d.notesSkipped = 0;
    d.chunksProcessed = 0;
    await save("files", [
      env.DB.prepare(
        "UPDATE ingestion_entries SET processed=0 WHERE job=?",
      ).bind(job.id),
      ...stagingSnapshot(env, d),
    ]);
  };
  if (job.state === "delta_files") {
    const entry = await (
      d.pcloudDeltaPaths === undefined
        ? env.DB.prepare(
            "SELECT * FROM ingestion_entries WHERE job=? AND processed=0 ORDER BY path LIMIT 1",
          ).bind(job.id)
        : env.DB.prepare(
            `SELECT e.* FROM json_each(?) selected JOIN ingestion_entries e ON e.job=? AND e.path=selected.value
          WHERE e.processed=0 ORDER BY e.path LIMIT 1`,
          ).bind(JSON.stringify(d.pcloudDeltaPaths), job.id)
    ).first<Entry>();
    if (!entry) {
      await save(d.pcloudResign ? "pcloud_resigning" : "delta_prepare");
      return;
    }
    let prepared;
    try {
      prepared = await stageDeltaFile(env, job.id, d.parent!, entry);
    } catch (error) {
      await recoverPCloudFile(entry, error);
      return;
    }
    if (prepared.rebuild) {
      await rebuildForDeltaBudget(prepared.reason);
      return;
    }
    d.filesProcessed = (d.filesProcessed ?? 0) + 1;
    if (prepared.reused && entry.kind === "note")
      d.notesSkipped = (d.notesSkipped ?? 0) + 1;
    delete d.pcloudFileRepairs;
    await save("delta_files", prepared.statements);
    return;
  }
  if (job.state === "delta_prepare") {
    const delta = await prepareDelta();
    if (!delta.fits) {
      await rebuildForDeltaBudget(delta.reason);
      return;
    }
    d.chunksProcessed = delta.changedChunks;
    await save("validating");
    return;
  }
  if (job.state === "files") {
    const pcloud = isPCloud(env);
    const { results } = await env.DB.prepare(
      "SELECT * FROM ingestion_entries WHERE job=? AND processed=0 ORDER BY path LIMIT ?",
    )
      .bind(
        job.id,
        pcloud && !d.pcloudSingleFile && !d.pcloudChunkWrite && !retryingSource
          ? core.PCLOUD_READ_BATCH_SIZE
          : 1,
      )
      .all<Entry>();
    const entry = results[0];
    const pending = d.pcloudChunkWrite;
    if (pending && pending.path !== entry?.path)
      throw new CloudError("REVISION_CONFLICT", 409);
    if (!entry) {
      d.filesProcessed ??= 0;
      await save(d.pcloudResign ? "pcloud_resigning" : "chunks");
      return;
    }
    const allowed = config(env).allowed;
    if (!allowed(entry.path)) throw new CloudError("SOURCE_EXCLUDED", 403);
    if (pcloud && !d.force && d.parent) {
      const sql: D1PreparedStatement[] = [];
      let chunks = 0;
      let bytes = 0;
      let notes = 0;
      for (const candidate of results) {
        if (!allowed(candidate.path)) break;
        const previous = await env.DB.prepare(
          `SELECT s.digest,n.note_id,length(CAST(n.data AS BLOB)) AS note_bytes FROM ingestion_entries e
         JOIN sources s ON s.revision=? AND s.path=e.path
         JOIN source_observations o ON o.revision=s.revision AND o.path=s.path
         JOIN indexed_notes n ON n.revision=s.revision AND n.path=s.path
         WHERE e.job=? AND e.path=? AND json_type(n.data,'$.wikilinks_json')='text' AND ${reusableObservation}`,
        )
          .bind(d.parent, job.id, candidate.path)
          .first<{ digest: string; note_id: string; note_bytes: number }>();
        if (!previous) break;
        const size = await env.DB.prepare(
          "SELECT count(*) AS rows,coalesce(sum(length(CAST(data AS BLOB))),0) AS bytes FROM (SELECT data FROM chunks WHERE revision=? AND note_id=? ORDER BY chunk_index LIMIT ?)",
        )
          .bind(d.parent, previous.note_id, PCLOUD_CHUNK_PAGE_ROWS + 1)
          .first<{ rows: number; bytes: number }>();
        const fits =
          chunks + size!.rows <= PCLOUD_CHUNK_PAGE_ROWS &&
          bytes + size!.bytes <= PCLOUD_CHUNK_PAGE_BYTES &&
          notes + previous.note_bytes <= PCLOUD_NOTE_BYTES;
        if (sql.length && !fits) break;
        if (!pending)
          sql.push(
            env.DB.prepare(
              "INSERT INTO notes SELECT ?,note_id,path,data FROM notes WHERE revision=? AND path=?",
            ).bind(d.revision, d.parent, candidate.path),
            env.DB.prepare(
              "INSERT INTO pcloud_large_note_data SELECT ?,note_id,data FROM pcloud_large_note_data WHERE revision=? AND note_id=?",
            ).bind(d.revision, d.parent, previous.note_id),
          );
        sql.push(
          fits && !pending
            ? env.DB.prepare(
                "INSERT INTO chunks SELECT ?,chunk_id,note_id,chunk_index,data FROM chunks WHERE revision=? AND note_id=?",
              ).bind(d.revision, d.parent, previous.note_id)
            : await copyPCloudChunkPage(
                env,
                d,
                candidate,
                previous.note_id,
                previous.digest,
              ),
        );
        if (!d.pcloudChunkWrite) {
          d.filesProcessed = (d.filesProcessed ?? 0) + 1;
          d.notesSkipped = (d.notesSkipped ?? 0) + 1;
          delete d.pcloudFileRepairs;
          sql.push(
            env.DB.prepare(
              "INSERT INTO sources SELECT ?,path,kind,size,digest,updated FROM sources WHERE revision=? AND path=?",
            ).bind(d.revision, d.parent, candidate.path),
            env.DB.prepare(
              "INSERT INTO source_observations SELECT ?,path,digest,etag,object_version FROM source_observations WHERE revision=? AND path=?",
            ).bind(d.revision, d.parent, candidate.path),
            env.DB.prepare(
              "UPDATE ingestion_entries SET processed=1,digest=? WHERE job=? AND path=?",
            ).bind(previous.digest, job.id, candidate.path),
          );
        }
        if (d.pcloudChunkWrite || !fits) break;
        chunks += size!.rows;
        bytes += size!.bytes;
        notes += previous.note_bytes;
      }
      if (sql.length) {
        await save("files", sql);
        return;
      }
    }
    const entries = [entry];
    if (results.length > 1 && (d.force || !d.parent)) {
      const parent = entry.path.slice(0, entry.path.lastIndexOf("/") + 1);
      let bytes = entry.size;
      for (const candidate of results.slice(1)) {
        if (
          candidate.path.slice(0, candidate.path.lastIndexOf("/") + 1) !==
            parent ||
          !allowed(candidate.path) ||
          bytes + candidate.size > core.PCLOUD_MAX_NOTE_BYTES
        )
          break;
        entries.push(candidate);
        bytes += candidate.size;
      }
    }

    const sql: D1PreparedStatement[] = [];
    if (pcloud) {
      let bodies;
      try {
        bodies =
          entries.length === 1
            ? [
                await readPCloudEntry(
                  env,
                  pending ? { ...entry, digest: pending.digest } : entry,
                ),
              ]
            : await readPCloudEntries(env, entries);
      } catch (error) {
        if (entries.length > 1 && pcloudRevisionChanged(error)) {
          d.pcloudSingleFile = true;
          await save("files");
        } else {
          await recoverPCloudFile(entry, error);
        }
        return;
      }
      for (const [i, body] of bodies.entries()) {
        sql.push(
          ...(await stageFile(
            env,
            job.id,
            d,
            entries[i]!,
            body.bytes,
            body.entry.revision,
            body.text,
          )),
        );
        if (d.pcloudChunkWrite) {
          await save("files", sql);
          return;
        }
        d.filesProcessed = (d.filesProcessed ?? 0) + 1;
        delete d.pcloudFileRepairs;
      }
    } else {
      const obj = await env.SOURCE!.get(sourcePrefix(env) + entry.path, {
        onlyIf: { etagMatches: entry.etag! },
      });
      if (
        !obj ||
        !("body" in obj) ||
        obj.size !== entry.size ||
        (entry.object_version && obj.version !== entry.object_version) ||
        obj.customMetadata?.deleted === "true"
      )
        throw new CloudError("REVISION_CONFLICT", 409);
      const bytes = await boundedBytes(
        obj.body,
        await cloudSourceLimit(env.DB, entry.path, entry.kind, entry.size),
      );
      sql.push(
        ...(await stageFile(
          env,
          job.id,
          d,
          entry,
          bytes,
          await core.contentRevision(bytes),
        )),
      );
      d.filesProcessed = (d.filesProcessed ?? 0) + 1;
    }
    await save("files", sql);
    return;
  }
  if (job.state === "chunks") {
    if (isPCloud(env)) d.pcloudFtsLookup ??= d.chunkCursor === undefined;
    const { results: rows } = await env.DB.prepare(
      `SELECT c.chunk_id,json_extract(c.data,'$.lexical_text') AS text
       FROM chunks c WHERE c.revision=? AND c.chunk_id>?
       ${
         d.pcloudRepairRounds
           ? "AND NOT EXISTS (SELECT 1 FROM pcloud_fts_rows f WHERE f.revision=c.revision AND f.chunk_id=c.chunk_id)"
           : ""
       }
       ORDER BY c.chunk_id LIMIT ?`,
    )
      .bind(d.revision, d.chunkCursor ?? "", isPCloud(env) ? 16 : 4)
      .all<{ chunk_id: string; text: string }>();
    if (!rows.length) {
      await save("links");
      return;
    }
    const statements: D1PreparedStatement[] = [];
    let lexicalBytes = 0;
    for (const row of rows) {
      const normalized = core.normalizeTrigramText(row.text);
      const bytes = utf8Bytes(row.text) + utf8Bytes(normalized);
      if (statements.length && lexicalBytes + bytes > 65536) break;
      statements.push(
        ...(d.pcloudFtsLookup
          ? pcloudFtsInsert(env, d.revision, row.chunk_id, row.text, normalized)
          : [
              env.DB.prepare(
                `INSERT INTO fts_${d.revision}(chunk_id,lexical_text) VALUES(?,?)`,
              ).bind(row.chunk_id, row.text),
              env.DB.prepare(
                `INSERT INTO ${core.nativeTrigramTable(d.revision)}(chunk_id,lexical_text) VALUES(?,?)`,
              ).bind(row.chunk_id, normalized),
            ]),
      );
      lexicalBytes += bytes;
      d.chunkCursor = row.chunk_id;
      d.chunksProcessed = (d.chunksProcessed ?? 0) + 1;
    }
    await save("chunks", statements);
    return;
  }
  if (job.state === "links") {
    if (isPCloud(env) && !d.linkCatalogReady) {
      const catalog = await stagePCloudLinkNames(
        env,
        job.id,
        d.revision,
        d.linkCatalogCursor ?? "",
      );
      d.linkCatalogCursor = catalog.cursor;
      d.linkCatalogReady = catalog.cursor === undefined;
      await save("links", catalog.statements);
      return;
    }
    const { results: rows } = await env.DB.prepare(
      "SELECT note_id,data FROM indexed_notes WHERE revision=? AND note_id>? ORDER BY note_id LIMIT ?",
    )
      .bind(d.revision, d.linkCursor ?? "", isPCloud(env) ? 8 : 1)
      .all<{ note_id: string; data: string }>();
    if (!rows.length) {
      await save("counting");
      return;
    }
    if (isPCloud(env)) {
      let bytes = 0;
      const statements: D1PreparedStatement[] = [];
      for (const row of rows) {
        const size = utf8Bytes(row.data);
        if (bytes && bytes + size > PCLOUD_NOTE_BYTES) break;
        const note: core.IndexRow = JSON.parse(row.data);
        const resolved = await resolvePCloudLinks(
          env,
          job.id,
          d.revision,
          note,
        );
        if (
          resolved.wikilinks_json !== note.wikilinks_json ||
          resolved.links_json !== note.links_json
        )
          statements.push(
            ...pcloudNoteWrites(env, d.revision, resolved, row.data),
          );
        bytes += size;
        d.linkCursor = row.note_id;
      }
      await save("links", statements);
      return;
    }
    const row = rows[0]!;
    const note: core.IndexRow = JSON.parse(row.data);
    const all = (
      await env.DB.prepare(
        "SELECT note_id,path,json_extract(data,'$.title') AS title,json_extract(data,'$.aliases_json') AS aliases_json FROM notes WHERE revision=? LIMIT 501",
      )
        .bind(d.revision)
        .all<core.IndexRow>()
    ).results;
    if (all.length > 500) throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
    const n = core.createIndexLinkResolver(all)(note);
    d.linkCursor = row.note_id;
    await save("links", [
      env.DB.prepare(
        "UPDATE notes SET data=? WHERE revision=? AND note_id=?",
      ).bind(JSON.stringify(n), d.revision, row.note_id),
    ]);
    return;
  }
  if (job.state === "counting") {
    const pcloud = isPCloud(env);
    if (pcloud) {
      const sizes = (d.sizes ??= {
        notesCursor: "",
        chunksCursor: "",
        notes: 0,
        chunks: 0,
        bytes: 0,
      });
      if (sizes.notesCursor !== null || sizes.chunksCursor !== null) {
        for (const table of ["notes", "chunks"] as const) {
          const cursor = `${table}Cursor` as const;
          if (sizes[cursor] === null) continue;
          const page = await pcloudSizePage(
            env,
            d.revision,
            table,
            sizes[cursor],
          );
          sizes[cursor] = page.last;
          sizes[table] += page.n;
          sizes.bytes += page.bytes;
        }
        await save("counting");
        return;
      }
      if (sizes.notes !== d.filesAccepted || sizes.notes !== d.filesProcessed)
        throw new CloudError("REVISION_CONFLICT", 409);
    }
    const revoked = await env.DB.prepare(
      "SELECT (SELECT count(*) FROM sources WHERE revision=? AND path IN (SELECT value FROM json_each(?)))+(SELECT count(*) FROM notes WHERE revision=? AND path IN (SELECT value FROM json_each(?))) AS n",
    )
      .bind(
        d.revision,
        JSON.stringify(d.removedPaths ?? []),
        d.revision,
        JSON.stringify(d.removedPaths ?? []),
      )
      .first<{ n: number }>();
    if (revoked!.n) throw new CloudError("REVISION_CONFLICT", 409);

    const counts = pcloud
      ? { ...d.sizes!, entries: d.filesAccepted! }
      : (await env.DB.prepare(
          "SELECT (SELECT count(*) FROM notes WHERE revision=?) AS notes,(SELECT count(*) FROM chunks WHERE revision=?) AS chunks,(SELECT count(*) FROM sources WHERE revision=?) AS entries,(SELECT coalesce(sum(length(CAST(data AS BLOB))),0) FROM notes WHERE revision=?)+(SELECT coalesce(sum(length(CAST(data AS BLOB))),0) FROM chunks WHERE revision=?) AS bytes",
        )
          .bind(d.revision, d.revision, d.revision, d.revision, d.revision)
          .first<{
            notes: number;
            chunks: number;
            entries: number;
            bytes: number;
          }>())!;
    const extended =
      counts.notes > 500 ||
      counts.chunks > 2000 ||
      counts.entries > 500 ||
      counts.bytes > 16777216;
    if (extended && !pcloud) throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
    d.manifest.noteCount = counts.notes;
    d.manifest.chunkCount = counts.chunks;
    if (d.semantic) {
      d.manifest.embeddingModel = MODEL;
      d.manifest.embeddingDimension = DIMENSION;
    }
    const sql = [
      env.DB.prepare(
        "UPDATE snapshots SET manifest=?,note_count=?,chunk_count=?,entry_count=?,indexed_bytes=? WHERE revision=?",
      ).bind(
        JSON.stringify(d.manifest),
        Math.min(counts.notes, 500),
        Math.min(counts.chunks, 2000),
        Math.min(counts.entries, 500),
        Math.min(counts.bytes, 16777216),
        d.revision,
      ),
    ];
    if (extended)
      sql.push(
        env.DB.prepare(
          `INSERT INTO pcloud_snapshot_sizes(revision,note_count,chunk_count,entry_count,indexed_bytes,fts_lookup) VALUES(?,?,?,?,?,?)
           ON CONFLICT(revision) DO UPDATE SET note_count=excluded.note_count,
             chunk_count=excluded.chunk_count,entry_count=excluded.entry_count,
             indexed_bytes=excluded.indexed_bytes,fts_lookup=excluded.fts_lookup`,
        ).bind(
          d.revision,
          counts.notes,
          counts.chunks,
          counts.entries,
          counts.bytes,
          d.pcloudFtsLookup ? 1 : 0,
        ),
      );
    else if (d.pcloudRepairRounds)
      sql.push(
        env.DB.prepare(
          "DELETE FROM pcloud_snapshot_sizes WHERE revision=?",
        ).bind(d.revision),
      );
    if (d.semantic)
      sql.push(
        env.DB.prepare(
          `INSERT INTO embedding_generations(revision,generation,descriptor,state,vector_layout) VALUES(?,?,?,'pending',${SHARED_VECTOR_LAYOUT})
           ON CONFLICT(revision) DO UPDATE SET state='pending'`,
        ).bind(
          d.revision,
          await core.contentRevision(
            JSON.stringify(descriptor(env.EMBEDDING_MODEL_REVISION)),
          ),
          JSON.stringify(descriptor(env.EMBEDDING_MODEL_REVISION)),
        ),
      );
    await save(d.semantic ? "vectors" : "validating", sql);
    return;
  }
  if (job.state === "vectors") {
    try {
      const batch = await buildVectorBatch(env, d.revision, {
        cursor: d.vectorCursor ?? "",
        confirm: d.vectorConfirm,
      });
      if (batch) {
        d.vectorCursor = batch.position.cursor;
        d.vectorConfirm = batch.position.confirm;
        await save("vectors", batch.statements);
        return;
      }
    } catch (error) {
      if (
        d.requireEmbeddings ||
        !(error instanceof core.EmbeddingProviderError) ||
        (isPCloud(env) && error instanceof TemporaryEmbeddingError)
      )
        throw error;
      d.embeddingError = true;
    }
    await save("validating", [
      env.DB.prepare(
        "UPDATE embedding_generations SET state=? WHERE revision=?",
      ).bind(d.embeddingError ? "unavailable" : "ready", d.revision),
    ]);
    return;
  }
  if (job.state === "validating") {
    const page = await env.SOURCE!.list({
      prefix: sourcePrefix(env),
      limit: 100,
      cursor: d.validateCursor,
      include: ["customMetadata"],
    });
    const allowed = config(env).allowed;
    const actual = (
      await Promise.all(
        page.objects.map((o) => admitObservedObject(env, o, allowed)),
      )
    ).filter((e): e is Entry => e !== null);
    const expected = (
      await env.DB.prepare(
        "SELECT * FROM ingestion_entries WHERE job=? AND path IN (SELECT value FROM json_each(?))",
      )
        .bind(job.id, JSON.stringify(actual.map((e) => e.path)))
        .all<Entry>()
    ).results;
    const planned = new Map(expected.map((e) => [e.path, e]));
    const seen = new Set(d.validateSeen ?? []);
    for (const entry of actual) {
      const old = planned.get(entry.path);
      if (
        seen.has(entry.path) ||
        !old ||
        !core.indexRowsEqual(
          [
            old.kind,
            old.size,
            old.etag,
            old.object_version ?? null,
            old.updated,
          ],
          [
            entry.kind,
            entry.size,
            entry.etag,
            entry.object_version ?? null,
            entry.updated,
          ],
        )
      )
        throw new CloudError("REVISION_CONFLICT", 409);
      seen.add(entry.path);
    }
    if (seen.size > 500) throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
    if (page.truncated) {
      d.validateCursor = page.cursor;
      d.validateSeen = [...seen];
      await save("validating");
      return;
    }
    const total = (await env.DB.prepare(
      "SELECT count(*) AS n FROM ingestion_entries WHERE job=?",
    )
      .bind(job.id)
      .first<{ n: number }>())!.n;
    if (seen.size !== total) throw new CloudError("REVISION_CONFLICT", 409);
    d.validateCursor = undefined;
    d.validateSeen = undefined;
    await save("publishing");
    return;
  }
  if (job.state === "publishing") {
    const current = await publication(env);
    if (
      (current?.store ?? null) !== d.parent ||
      (current?.snapshot ?? null) !== d.parentSnapshot ||
      (current?.epoch ?? 0) !== d.parentEpoch
    )
      throw new CloudError("REVISION_CONFLICT", 409);
    const guard = env.DB.prepare(
      "INSERT OR REPLACE INTO ingestion_guard VALUES(1,CASE WHEN coalesce((SELECT epoch FROM publications WHERE store=?),0)=? AND (SELECT revision FROM deployment WHERE id=1) IS ? THEN 1 ELSE 0 END)",
    ).bind(d.parent, d.parentEpoch, d.parent);
    if (d.incremental) {
      if (d.pcloudSelective && !d.pcloudSelective.changes) {
        await fallbackToFullScan(
          "SELECTIVE_DIFF_INVALIDATED",
          fallback("VERSION_MISMATCH"),
        );
        return;
      }
      const delta = await prepareDelta();
      if (!delta.fits && d.pcloudSelective) {
        await fallbackToFullScan(
          "SELECTIVE_DIFF_EXCEEDS_DELTA_BUDGET",
          delta.reason,
        );
        return;
      }
      if (!delta.fits) throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
      const selectiveGuard: D1PreparedStatement[] = [];
      if (d.pcloudSelective) {
        const mutation = await mutationEpoch(env);
        const reason = await validateSelectivePCloudDiff(
          env,
          d.pcloudSelective,
          d.policy!,
          Date.now() + 15000,
          true,
        );
        if (reason) {
          await fallbackToFullScan("SELECTIVE_DIFF_INVALIDATED", reason);
          return;
        }
        selectiveGuard.push(
          env.DB.prepare(
            `INSERT OR REPLACE INTO ingestion_guard VALUES(1,CASE WHEN
           (SELECT epoch FROM r2_mutation_meta WHERE id=1) IS ? AND EXISTS (
             SELECT 1 FROM pcloud_diff_baseline WHERE id=1 AND cursor=? AND scope=? AND captured_at=?
           ) THEN 1 ELSE 0 END)`,
          ).bind(
            mutation,
            d.pcloudSelective.previousCursor,
            d.pcloudSelective.baseline.scope,
            d.pcloudSelective.baseline.captured_at,
          ),
        );
      }
      await save("complete", [
        guard,
        ...selectiveGuard,
        ...delta.statements,
        env.DB.prepare(
          "INSERT INTO publications VALUES(?,?,?) ON CONFLICT(store) DO UPDATE SET snapshot=excluded.snapshot,epoch=excluded.epoch",
        ).bind(d.parent, d.revision, d.parentEpoch! + 1),
        recordObservation(env, job, d, true),
      ]);
      return;
    }
    // CAS is checked inside the same fenced D1 transaction as pointer publication.
    await save("complete", [
      guard,
      env.DB.prepare(
        "INSERT OR REPLACE INTO ingestion_guard VALUES(1,CASE WHEN (SELECT revision FROM deployment WHERE id=1) IS ? THEN 1 ELSE 0 END)",
      ).bind(d.parent),
      env.DB.prepare(
        "INSERT INTO deployment VALUES(1,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision",
      ).bind(d.revision),
      env.DB.prepare("INSERT INTO publications VALUES(?,?,?)").bind(
        d.revision,
        d.revision,
        d.parentEpoch! + 1,
      ),
      recordObservation(env, job, d, true),
    ]);
    return;
  }
  throw new CloudError("INVALID_JOB_STATE", 409);
}
type CronPhase =
  | "mutationMaintenance"
  | "indexCleanup"
  | "detection"
  | "ingestion"
  | "semanticCatchup";
type VerificationSummary = {
  lastVerifiedAt:
    { source: "measured"; time: number } | { source: "unavailable" };
  nextDueAt: { source: "estimated"; time: number } | { source: "unavailable" };
};
type CleanupBudgetSummary = {
  dailyLimit: number;
  utcDay?: string;
  chargedRows:
    { source: "estimated"; rows: number } | { source: "unavailable" };
};

async function verificationSummary(env: Env): Promise<VerificationSummary> {
  const unavailable = { source: "unavailable" } as const;
  try {
    const row = await env.DB.prepare(
      `SELECT full_verified_at,
       (SELECT captured_at FROM pcloud_diff_baseline WHERE id=1) AS captured_at,
       (SELECT retry_at FROM pcloud_diff_retry WHERE id=1) AS retry_at,
       (SELECT reason FROM pcloud_diff_retry WHERE id=1) AS retry_reason
       FROM ingestion_state WHERE id=1`,
    ).first<{
      full_verified_at: number | null;
      captured_at: number | null;
      retry_at: number | null;
      retry_reason: string | null;
    }>();
    const full = row?.full_verified_at;
    const due = row?.captured_at
      ? core.pcloudFullVerificationDue(row.captured_at)
      : null;
    // A temporary retry reads the cursor first and usually needs no scan.
    const next = !pcloudDiffEnabled(env)
      ? null
      : row?.retry_at && due && row.retry_reason === "temporary_failure"
        ? Math.max(row.retry_at, due)
        : (row?.retry_at ?? due);
    return {
      lastVerifiedAt: full ? { source: "measured", time: full } : unavailable,
      nextDueAt: next ? { source: "estimated", time: next } : unavailable,
    };
  } catch {
    return { lastVerifiedAt: unavailable, nextDueAt: unavailable };
  }
}

async function cleanupBudgetSummary(
  db: D1Database,
  limit: number,
): Promise<CleanupBudgetSummary> {
  try {
    const row = await db
      .prepare(
        "SELECT date('now') AS utc_day,IIF(day=date('now'),spent,0) AS spent FROM index_cleanup_budget WHERE id=1",
      )
      .first<{ utc_day: string; spent: number }>();
    return {
      dailyLimit: limit,
      ...(row ? { utcDay: row.utc_day } : {}),
      chargedRows: row
        ? { source: "estimated", rows: row.spent }
        : { source: "unavailable" },
    };
  } catch {
    return { dailyLimit: limit, chargedRows: { source: "unavailable" } };
  }
}

type CronScanProgress = {
  attemptedSteps: number;
  checkpointAdvances: number;
  stage: string;
  stopReason:
    | "limit"
    | "deadline"
    | "complete"
    | "failed"
    | "retry_wait"
    | "error"
    | "no_progress";
};

async function scanTransitions(env: Env, id: string) {
  try {
    const value = await env.DB.prepare(
      "SELECT json_extract(data,'$.pcloudTransitions') AS transitions FROM ingestion_jobs WHERE id=?",
    )
      .bind(id)
      .first<string>("transitions");
    return loggedTransitions(value ? JSON.parse(value) : null);
  } catch {
    return [];
  }
}

export type ReconciliationLog = {
  event: "reconciliation";
  result: "start" | "unchanged" | "changed" | "resumed" | "deferred" | "failed";
  files?: number;
  pages?: number;
  elapsedMs?: number;
  errorCode?: string;
  mutationMaintenance?: MutationMaintenanceSummary;
  indexCleanupFailed?: true;
  sync?: core.SyncObservation;
  writes?: Partial<Record<CronPhase, CronWrites>>;
  verification?: VerificationSummary;
  cleanupBudget?: CleanupBudgetSummary;
  pcloudScan?: CronScanProgress;
  pcloudTransitions?: PCloudTransition[];
  pcloudDeferral?: FallbackReason;
};
const logCodes = new Set([
  "INDEX_INCOMPATIBLE",
  ...indexRowLimitErrors,
  "CONFIG_INVALID",
  "UPLOAD_TOO_LARGE",
  "INDEX_BUDGET_EXCEEDED",
  "REVISION_CONFLICT",
  "INDEX_BUSY",
  "INGESTION_UPGRADE_REQUIRED",
  "EMBEDDING_UNAVAILABLE",
  "SOURCE_REVISION_MISMATCH",
  "SOURCE_UNAVAILABLE",
  "SOURCE_TEMPORARY_UNAVAILABLE",
  "SOURCE_RATE_LIMITED",
  "SOURCE_AUTH_FAILED",
  "SOURCE_NOT_UTF8",
  "EMBEDDING_TEMPORARY_UNAVAILABLE",
  "SOURCE_FOLDER_TOO_LARGE",
  "SOURCE_TOO_LARGE",
  "INDEX_STORAGE_FULL",
]);
function logCode(code: string) {
  return logCodes.has(code) ? code : "INGESTION_FAILED";
}
export async function tick(
  env: Env,
  log: (entry: ReconciliationLog) => void = (entry) => console.log(entry),
) {
  const start = Date.now();
  const meter = cronWriteMeter(env.DB);
  env = { ...env, DB: meter.db };
  const writes: Partial<Record<CronPhase, CronWrites>> = {};
  let phase: CronPhase = "mutationMaintenance";
  const enter = (next: CronPhase) => {
    writes[phase] = meter.collect();
    phase = next;
  };
  if (!ingestionEnabled(env)) {
    const maintenance = await maintainMutations(env, start + 2000);
    if (
      maintenance.failed ||
      maintenance.recoveryInspected ||
      maintenance.cleanupInspected ||
      maintenance.pathsInspected
    )
      log({
        event: "reconciliation",
        result: maintenance.failed ? "failed" : "resumed",
        elapsedMs: Date.now() - start,
        mutationMaintenance: maintenance,
        writes: { mutationMaintenance: meter.collect() },
      });
    return;
  }
  log({ event: "reconciliation", result: "start" });
  let reason: core.SyncReason = "deferred";
  let pcloudScan: CronScanProgress | undefined;
  let scanId: string | undefined;
  try {
    const { cleanupBudget, pcloudCronMaxCheckpoints } = config(env);
    await assertPublishedPCloudIndexRoot(env);
    const deadline = start + 20000;
    const maintenance = await maintainMutations(env, start + 2000);
    enter("indexCleanup");
    let indexCleanupFailed: true | undefined;
    try {
      const budget = await indexCleanupBudget(env.DB, cleanupBudget);
      if (budget && !(await cleanupIncremental(env, budget)))
        await cleanupStep(env, budget);
    } catch {
      indexCleanupFailed = true;
    }
    try {
      // Independent of the D1 budget: old revisions must not keep vectors stored.
      if (config(env).semantic) await deleteUnusedVectors(env);
    } catch {
      indexCleanupFailed = true;
    }
    enter("detection");
    // Resume durable work before a read-only probe; uploads must remain autonomous.
    const state = await detectionFence(env);
    const resumed =
      state?.upload ??
      (state?.job &&
      state.state &&
      !["complete", "failed"].includes(state.state)
        ? state.job
        : null);
    const held = !resumed && isPCloud(env) && !!state && pcloudCronHeld(state);
    const probe = resumed
      ? {
          result: "resumed" as const,
          files: 0,
          pages: 0,
          syncReason: "resume" as const,
        }
      : held
        ? {
            result: "deferred" as const,
            files: 0,
            pages: 0,
            syncReason: "deferred" as const,
          }
        : await probeSources(env, deadline);
    const deferral = "deferral" in probe ? probe.deferral : undefined;
    reason =
      probe.syncReason ??
      (probe.result === "unchanged" ? "no_changes" : "full_verification");
    let failure: string | undefined;
    let waiting = held && state?.error ? logCode(state.error) : undefined;
    let completed = false;
    enter("ingestion");
    if (
      probe.result !== "unchanged" &&
      !(isPCloud(env) && probe.result === "deferred")
    ) {
      const id =
        resumed ??
        (await startScan(
          env,
          false,
          false,
          false,
          probe.result === "changed" ? probe : undefined,
        ));
      const scan =
        isPCloud(env) && !state?.upload ? await getJob(env, id) : null;
      let checkpoint = scan?.checkpoint;
      if (scan?.kind === "scan") {
        scanId = scan.id;
        pcloudScan = {
          attemptedSteps: 0,
          checkpointAdvances: 0,
          stage: scan.state,
          stopReason: "limit",
        };
      }
      const limit = pcloudScan ? pcloudCronMaxCheckpoints : 8;
      for (let n = 0; n < limit; n++) {
        if (Date.now() >= deadline) {
          if (pcloudScan) pcloudScan.stopReason = "deadline";
          break;
        }
        if (pcloudScan) pcloudScan.attemptedSteps++;
        const result = await advance(
          env,
          id,
          pcloudScan ? checkpoint : undefined,
        );
        if (result.state === "failed")
          failure = logCode(result.error?.code ?? "");
        else if (result.retryAt !== null)
          waiting = logCode(result.error?.code ?? "");
        completed = result.state === "complete";
        if (pcloudScan) {
          const progressed = result.checkpoint !== checkpoint;
          if (progressed) pcloudScan.checkpointAdvances++;
          checkpoint = result.checkpoint;
          pcloudScan.stage = result.state;
          const stopReason = completed
            ? "complete"
            : failure
              ? "failed"
              : waiting
                ? "retry_wait"
                : result.error !== null
                  ? "error"
                  : !progressed
                    ? "no_progress"
                    : undefined;
          if (stopReason) {
            pcloudScan.stopReason = stopReason;
            break;
          }
        }
        if (completed || failure || result.error !== null) break;
      }
    }
    enter("semanticCatchup");
    if (Date.now() < deadline)
      await advanceSemantic(env, CRON_CATCH_UP_BATCHES, deadline);
    if (config(env).semantic && Date.now() < deadline) {
      try {
        await auditVectors(env);
      } catch {
        // A later pass checks this range again.
      }
    }
    writes[phase] = meter.collect();
    const verification = isPCloud(env)
      ? await verificationSummary(env)
      : undefined;
    const transitions = scanId ? await scanTransitions(env, scanId) : [];
    const cleanupUsage = await cleanupBudgetSummary(env.DB, cleanupBudget);
    log({
      event: "reconciliation",
      ...(indexCleanupFailed ? { indexCleanupFailed } : {}),
      files: probe.files,
      pages: probe.pages,
      result: failure ? "failed" : waiting ? "deferred" : probe.result,
      elapsedMs: Date.now() - start,
      sync: {
        reason,
        result: failure
          ? "failed"
          : waiting
            ? "deferred"
            : completed
              ? "completed"
              : probe.result === "deferred"
                ? "deferred"
                : probe.result === "unchanged"
                  ? "unchanged"
                  : "in_progress",
      },
      writes,
      ...(verification ? { verification } : {}),
      cleanupBudget: cleanupUsage,
      ...(pcloudScan ? { pcloudScan } : {}),
      ...(transitions.length ? { pcloudTransitions: transitions } : {}),
      ...(deferral ? { pcloudDeferral: deferral } : {}),
      ...(failure || waiting ? { errorCode: failure ?? waiting } : {}),
      ...(maintenance.failed ||
      maintenance.recoveryInspected ||
      maintenance.cleanupInspected ||
      maintenance.pathsInspected
        ? { mutationMaintenance: maintenance }
        : {}),
    });
  } catch (error) {
    const code = logCode(error instanceof CloudError ? error.code : "");
    if (pcloudScan) pcloudScan.stopReason = "error";
    writes[phase] = meter.collect();
    const transitions = scanId ? await scanTransitions(env, scanId) : [];
    log({
      event: "reconciliation",
      result: "failed",
      elapsedMs: Date.now() - start,
      errorCode: code,
      sync: { reason, result: "failed" },
      ...(pcloudScan ? { pcloudScan } : {}),
      ...(transitions.length ? { pcloudTransitions: transitions } : {}),
      writes,
    });
    // The platform may log uncaught exceptions: never rethrow raw binding errors.
    throw new CloudError(code, 503);
  }
}

export async function detectionStatus(env: Env) {
  if (!ingestionEnabled(env)) return null;
  const row = await env.DB.prepare(
    "SELECT s.*,j.state,j.error AS job_error,json_extract(j.data,'$.revision') AS target_revision,json_extract(j.data,'$.sourceRetryAt') AS retry_at FROM ingestion_state s LEFT JOIN ingestion_jobs j ON j.id=s.job WHERE s.id=1",
  ).first<{
    job: string | null;
    state: string | null;
    observed: number | null;
    error: string | null;
    job_error: string | null;
    target_revision: string | null;
    retry_at: number | null;
  }>();
  return {
    state:
      row?.error || row?.state === "failed"
        ? "stale"
        : row?.state && row.state !== "complete"
          ? "updating"
          : row?.observed
            ? "idle"
            : "unknown",
    lastObservedAt: row?.observed ?? null,
    monitoring: "not_persisted",
    activeJobId:
      row?.state && !["complete", "failed"].includes(row.state)
        ? row.job
        : null,
    lastJobId: row?.job ?? null,
    targetRevision:
      row?.state && !["complete", "failed"].includes(row.state)
        ? row.target_revision
        : null,
    error: row?.error ?? row?.job_error ?? null,
    retryAt: row?.retry_at ?? null,
    cleanupPending: await cleanupPending(env),
  };
}

// Use this same predicate at selection and inside the destructive transaction.
const expiredSnapshot = `vault_id=? AND created<?
  AND NOT EXISTS(SELECT 1 FROM deployment WHERE revision=snapshots.revision)
  AND NOT EXISTS(SELECT 1 FROM ingestion_jobs WHERE state NOT IN ('failed','complete')
    AND snapshots.revision IN (json_extract(data,'$.revision'),json_extract(data,'$.parent')))`;
const expiredJob = `created<? AND state IN ('complete','failed','uploading','preparing')
  AND id IS NOT (SELECT job FROM ingestion_state WHERE id=1)
  AND lease_until<=unixepoch()*1000`;

/** One bounded cleanup step; retain snapshots and resumable plans for 24h. */
async function cleanupStep(env: Env, budget: IndexCleanupBudget) {
  const cutoff = Date.now() - 86400000;
  const old = await env.DB.prepare(
    `SELECT revision,manifest FROM snapshots WHERE ${expiredSnapshot} ORDER BY created LIMIT 1`,
  )
    .bind(env.VAULT_ID, cutoff)
    .first<{ revision: string; manifest: string }>();
  if (old) {
    if (!revisionPattern.test(old.revision))
      throw new CloudError("INDEX_INCOMPATIBLE", 409);
    const guard = `EXISTS(SELECT 1 FROM snapshots WHERE revision=? AND ${expiredSnapshot})`;
    const guardArgs = [old.revision, env.VAULT_ID, cutoff];
    const deleteRows = (table: string, max: number, writesPerRow: number) =>
      deleteCleanupPage(
        env.DB,
        budget,
        table,
        "revision=?",
        [old.revision],
        max,
        writesPerRow,
        guard,
        guardArgs,
      );
    // Process grams independently of chunk size or manifest version. A former
    // writer may have left grams behind next to a native trigram index.
    if (await deleteRows("grams", 512, 3)) return;
    const generation = await env.DB.prepare(
      "SELECT descriptor,vector_layout FROM embedding_generations WHERE revision=?",
    )
      .bind(old.revision)
      .first<{ descriptor: string; vector_layout: number }>();
    const shared = generation?.vector_layout === SHARED_VECTOR_LAYOUT;
    if (shared) {
      // One table without secondary indexes, and no row ID for generic cleanup.
      const members = (
        await env.DB.prepare(
          "SELECT input_key,chunk_id FROM vector_members WHERE revision=? LIMIT ?",
        )
          .bind(old.revision, Math.max(1, budget.units(256, 1)))
          .all<{ input_key: string; chunk_id: string }>()
      ).results;
      if (members.length) {
        await budget.run(
          members.length,
          [
            removeVectorMembers(
              env,
              old.revision,
              members.map((m) => [m.input_key, m.chunk_id]),
            ),
          ],
          guard,
          guardArgs,
        );
        return;
      }
    }
    const chunkWrites = isPCloud(env) ? 9 : 6;
    const chunkLimit = budget.units(16, chunkWrites);
    const chunks = (
      await env.DB.prepare(
        "SELECT chunk_id FROM chunks WHERE revision=? ORDER BY chunk_id LIMIT ?",
      )
        .bind(old.revision, Math.max(1, chunkLimit))
        .all<{ chunk_id: string }>()
    ).results;
    if (chunks.length) {
      if (!chunkLimit) return;
      const work = (
        await env.DB.prepare(
          "SELECT vector_id FROM vector_work WHERE revision=? AND chunk_id IN (SELECT value FROM json_each(?))",
        )
          .bind(old.revision, JSON.stringify(chunks.map((c) => c.chunk_id)))
          .all<{ vector_id: string }>()
      ).results;
      if (work.length && !config(env).semantic) return;
      if (work.length) {
        const remaining = await env.VECTORS!.getByIds(
          work.map((w) => w.vector_id),
        );
        if (remaining.length) {
          await env.VECTORS!.deleteByIds(remaining.map((w) => w.id));
          return;
        }
      }
      const ownVectors = generation && !shared;
      if (ownVectors && !config(env).semantic) return;
      if (ownVectors && env.VECTORS) {
        const desc = JSON.parse(generation.descriptor) as {
          modelRevision: string;
        };
        const metadata = new D1MetadataStore(
          env.DB,
          env.VAULT_ID,
          old.revision,
          JSON.parse(old.manifest),
          () => true,
        );
        const vectors = new VectorizeStore(
          env.VECTORS,
          metadata,
          desc.modelRevision,
        );
        const ids = await Promise.all(
          chunks.map((c) => vectors.id(c.chunk_id)),
        );
        const remaining = await env.VECTORS.getByIds(ids);
        if (remaining.length) {
          await vectors.delete(chunks.map((c) => c.chunk_id));
          return;
        }
      }
      await budget.run(
        chunks.length * chunkWrites,
        chunks.flatMap((c) => [
          ...(isPCloud(env)
            ? [
                env.DB.prepare(
                  "DELETE FROM pcloud_fts_rows WHERE revision=? AND chunk_id=?",
                ).bind(old.revision, c.chunk_id),
              ]
            : []),
          env.DB.prepare(
            "DELETE FROM vector_work WHERE revision=? AND chunk_id=?",
          ).bind(old.revision, c.chunk_id),
          env.DB.prepare(
            "DELETE FROM chunks WHERE revision=? AND chunk_id=?",
          ).bind(old.revision, c.chunk_id),
        ]),
        guard,
        guardArgs,
      );
      return;
    }
    const objects = isPCloud(env)
      ? { objects: [] }
      : await env.SOURCE!.list({
          prefix: `${env.VAULT_ID}/${old.revision}/`,
          limit: 100,
        });
    if (objects.objects.length) {
      await env.SOURCE!.delete(objects.objects.map((o) => o.key));
      return;
    }
    for (const table of [
      `fts_${old.revision}`,
      core.nativeTrigramTable(old.revision),
    ]) {
      const exists = await env.DB.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
      )
        .bind(table)
        .first();
      if (!exists) continue;
      const row = await env.DB.prepare(
        `SELECT rowid FROM ${table} LIMIT 1`,
      ).first();
      const lexicalRows = Math.max(1, budget.units(16, 32));
      await budget.run(
        "fts",
        [
          env.DB.prepare(
            row
              ? `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} ORDER BY rowid LIMIT ${lexicalRows})`
              : `DROP TABLE IF EXISTS ${table}`,
          ),
        ],
        guard,
        guardArgs,
      );
      return;
    }
    for (const [table, cost] of [
      ["notes", 6], // Four index/table writes plus a large-note row and its index.
      ["sources", 2],
      ["source_objects", 3],
      ["source_observations", 4], // Row, primary key, file and parent ID indexes.
      ["publications", 2],
      ["ingestion_vectors", 3],
      ["embedding_generations", 2],
    ] as const) {
      if (table === "publications") {
        if (
          await deleteCleanupPage(
            env.DB,
            budget,
            table,
            "store=?",
            [old.revision],
            1,
            cost,
            guard,
            guardArgs,
          )
        )
          return;
      } else if (await deleteRows(table, 64, cost)) return;
    }
    // The snapshot and its optional pCloud size row each have a primary index.
    await budget.run(
      4,
      [
        env.DB.prepare("DELETE FROM snapshots WHERE revision=?").bind(
          old.revision,
        ),
      ],
      guard,
      guardArgs,
    );
    return;
  }
  const abandoned = await env.DB.prepare(
    `SELECT id,kind,data FROM ingestion_jobs WHERE ${expiredJob} ORDER BY created LIMIT 1`,
  )
    .bind(cutoff)
    .first<{ id: string; kind: string; data: string }>();
  if (abandoned) {
    const data = JSON.parse(abandoned.data) as Data & {
      cleanupCursor?: string;
    };
    const guard = `EXISTS(SELECT 1 FROM ingestion_jobs WHERE id=? AND ${expiredJob})`;
    const guardArgs = [abandoned.id, cutoff];
    // A crash after R2 PUT but before the fenced checkpoint can leave no receipt.
    if (
      !isPCloud(env) &&
      abandoned.kind === "scan" &&
      data.parent &&
      revisionPattern.test(data.parent) &&
      data.cleanupCursor !== ""
    ) {
      const limit = budget.units(100, 2) - 1;
      if (limit < 1) return;
      const page = await env.SOURCE!.list({
        prefix: `${env.VAULT_ID}/${data.parent}/.updates/${abandoned.id}/`,
        limit,
        cursor: data.cleanupCursor,
      });
      if (page.objects.length || page.truncated || data.cleanupCursor) {
        await budget.run(
          page.objects.length * 2 + 1,
          [
            env.DB.prepare(
              "INSERT OR IGNORE INTO retired_objects SELECT value,? FROM json_each(?) WHERE NOT EXISTS(SELECT 1 FROM source_objects WHERE object_key=value)",
            ).bind(
              Date.now(),
              JSON.stringify(page.objects.map((object) => object.key)),
            ),
            env.DB.prepare(
              "UPDATE ingestion_jobs SET data=json_set(data,'$.cleanupCursor',?) WHERE id=?",
            ).bind(page.truncated ? page.cursor : "", abandoned.id),
          ],
          guard,
          guardArgs,
        );
        return;
      }
    }
    const prefix = `${env.VAULT_ID}/staging/${abandoned.id}/`;
    const objects = isPCloud(env)
      ? { objects: [] }
      : await env.SOURCE!.list({ prefix, limit: 100 });
    if (objects.objects.length) {
      await env.SOURCE!.delete(objects.objects.map((o) => o.key));
      return;
    }
    for (const [table, cost] of [
      ...(isPCloud(env)
        ? ([
            ["pcloud_scan_nodes", 4],
            ["pcloud_link_names", 2],
          ] as const)
        : []),
      ["prepared_deltas", 2],
      ["ingestion_entries", 4], // Row, primary key, pending and provider ID indexes.
    ] as const) {
      if (
        await deleteCleanupPage(
          env.DB,
          budget,
          table,
          "job=?",
          [abandoned.id],
          128,
          cost,
          guard,
          guardArgs,
        )
      )
        return;
    }
    await budget.run(
      3,
      [
        env.DB.prepare("DELETE FROM ingestion_jobs WHERE id=?").bind(
          abandoned.id,
        ),
      ],
      guard,
      guardArgs,
    );
    return;
  }
  // Keep exact-input cache entries while a target can still reference them.
  const idle = NO_ACTIVE_JOB;
  await deleteCleanupPage(
    env.DB,
    budget,
    "embedding_cache",
    `created<? AND NOT EXISTS(SELECT 1 FROM ingestion_vectors v WHERE v.cache_key=embedding_cache.key)
    AND NOT EXISTS(SELECT 1 FROM vector_work w WHERE w.input_key=embedding_cache.key) AND ${idle}`,
    [cutoff],
    16,
    2,
    idle,
    [],
  );
}

async function cleanupPending(env: Env) {
  const row = await env.DB.prepare(
    `SELECT EXISTS(SELECT 1 FROM snapshots WHERE vault_id=? AND revision NOT IN (SELECT revision FROM deployment)) OR EXISTS(SELECT 1 FROM ingestion_entries e JOIN ingestion_jobs j ON e.job=j.id WHERE j.kind='upload' AND j.state IN ('complete','failed')) OR EXISTS(SELECT 1 FROM embedding_cache c WHERE NOT EXISTS(SELECT 1 FROM ingestion_vectors v WHERE v.cache_key=c.key) AND NOT EXISTS(SELECT 1 FROM vector_work w WHERE w.input_key=c.key)) OR EXISTS(SELECT 1 FROM retired_vectors) OR EXISTS(SELECT 1 FROM shared_vectors WHERE ${QUEUED_VECTOR} AND state IN ('retired','deleting')) OR EXISTS(SELECT 1 FROM retired_objects r WHERE NOT EXISTS(SELECT 1 FROM source_objects o WHERE o.object_key=r.object_key)) AS pending`,
  )
    .bind(env.VAULT_ID)
    .first<{ pending: number }>();
  return !!row?.pending;
}
