import {
  PCloudSource,
  contentRevision,
  type PCloudOptions,
  type PCloudObservation,
  type SourceReadOptions,
  type VaultSource,
  SourceError,
} from "@vault-agent/core/portable";
import type { Env } from "./config.js";
import { PublishedSourceCatalog } from "./source-catalog.js";
import { CloudError } from "./errors.js";

export const isPCloud = (env: Env) => env.SOURCE_PROVIDER === "pcloud";
export function pcloudSource(env: Env, writesEnabled = false) {
  if (!env.PCLOUD_FOLDER_ID) throw new CloudError("CONFIG_INVALID", 503);
  return new PCloudSource({ ...pcloudConnection(env), writesEnabled });
}

export function checkPCloudConnection(env: Env, signal?: AbortSignal) {
  return new PCloudSource(pcloudConnection(env)).checkConnection(signal);
}

function pcloudConnection(env: Env): PCloudOptions {
  if (!isPCloud(env) || !env.PCLOUD_REGION || !env.PCLOUD_ACCESS_TOKEN)
    throw new CloudError("CONFIG_INVALID", 503);
  return {
    vaultId: env.VAULT_ID,
    region: env.PCLOUD_REGION,
    folderId: env.PCLOUD_FOLDER_ID,
    folderPath: env.PCLOUD_FOLDER_PATH,
    accessToken: env.PCLOUD_ACCESS_TOKEN,
    includes: JSON.parse(env.INCLUDE_PATHS),
    excludes: JSON.parse(env.EXCLUDE_PATHS),
  };
}

export function pcloudRootIdentity(env: Env) {
  return isPCloud(env)
    ? contentRevision(
        JSON.stringify([
          "pcloud-source-v1",
          env.PCLOUD_REGION,
          env.PCLOUD_FOLDER_ID,
        ]),
      )
    : null;
}

export async function assertPCloudIndexRoot(
  env: Env,
  manifest: { pcloudRoot?: string },
) {
  const expected = await pcloudRootIdentity(env);
  if (
    manifest.pcloudRoot === undefined
      ? isPCloud(env) && env.PCLOUD_FOLDER_PATH !== undefined
      : manifest.pcloudRoot !== expected
  )
    throw new CloudError("INDEX_INCOMPATIBLE", 409);
}

export async function assertPublishedPCloudIndexRoot(env: Env) {
  const current = await env.DB.prepare(
    "SELECT s.manifest FROM snapshots s JOIN deployment d ON d.revision=s.revision WHERE d.id=1",
  ).first<{ manifest: string }>();
  if (current) await assertPCloudIndexRoot(env, JSON.parse(current.manifest));
}
type PCloudEntry = {
  path: string;
  size: number;
  updated: string;
  etag: string | null;
  digest?: string | null;
};
function expectedObservation(entry: PCloudEntry): PCloudObservation {
  if (!entry.etag) throw new CloudError("REVISION_CONFLICT", 409);
  return {
    path: entry.path,
    kind: "note",
    size: entry.size,
    updated: entry.updated,
    version: entry.etag,
  };
}
function checkDigest(entry: PCloudEntry, revision: string) {
  if (entry.digest && revision !== entry.digest)
    throw new SourceError("SOURCE_REVISION_MISMATCH");
}
export async function readPCloudEntry(env: Env, entry: PCloudEntry) {
  const result = await pcloudSource(env).readObserved(
    expectedObservation(entry),
    undefined,
    true,
  );
  checkDigest(entry, result.entry.revision);
  return result;
}
export async function readPCloudEntries(
  env: Env,
  entries: readonly PCloudEntry[],
) {
  const results = await pcloudSource(env).readObservedNotes(
    entries.map(expectedObservation),
  );
  for (const [i, result] of results.entries())
    checkDigest(entries[i]!, result.entry.revision);
  return results;
}
/** Snapshot membership comes from D1; only an explicit body read contacts pCloud. */
export class PCloudSnapshotSource
  extends PublishedSourceCatalog
  implements VaultSource
{
  constructor(
    private readonly env: Env,
    store: string,
    allowed: (path: string) => boolean,
  ) {
    super(env.DB, env.VAULT_ID, store, allowed);
  }
  async readBytes(path: string, options: SourceReadOptions) {
    const entry = await this.stat(path, options.signal);
    if (!entry) throw new SourceError("SOURCE_NOT_FOUND");
    if (entry.revision !== options.expectedRevision)
      throw new SourceError("SOURCE_REVISION_MISMATCH");
    return pcloudSource(this.env).readBytes(path, options);
  }
  async readText(path: string, options: SourceReadOptions) {
    const entry = await this.stat(path, options.signal);
    if (!entry) throw new SourceError("SOURCE_NOT_FOUND");
    if (entry.revision !== options.expectedRevision)
      throw new SourceError("SOURCE_REVISION_MISMATCH");
    return pcloudSource(this.env).readText(path, options);
  }
}
