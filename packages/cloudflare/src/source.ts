import {
  PCloudSource,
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
  if (
    !isPCloud(env) ||
    !env.PCLOUD_REGION ||
    !env.PCLOUD_FOLDER_ID ||
    !env.PCLOUD_ACCESS_TOKEN
  )
    throw new CloudError("CONFIG_INVALID", 503);
  return new PCloudSource({
    vaultId: env.VAULT_ID,
    writesEnabled,
    region: env.PCLOUD_REGION,
    folderId: env.PCLOUD_FOLDER_ID,
    accessToken: env.PCLOUD_ACCESS_TOKEN,
    includes: JSON.parse(env.INCLUDE_PATHS),
    excludes: JSON.parse(env.EXCLUDE_PATHS),
  });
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
