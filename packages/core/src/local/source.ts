import path from "node:path";
import type { Config } from "../config.js";
import { ConfigError } from "../errors.js";
import { vaultIdentity } from "../identifiers.js";
import { PCloudSource } from "../portable/pcloud.js";

export function configuredVaultIdentity(config: Config): string {
  const p = config.vault.pcloud;
  if (p && !p.folder_id)
    throw new ConfigError(
      "CONFIG_INVALID",
      "Pin the pCloud folder ID from vault-agent pcloud check.",
    );
  return vaultIdentity(
    p
      ? `pcloud:${p.region}:${p.folder_id}:${JSON.stringify([p.includes, config.vault.exclude])}`
      : path.resolve(config.vault.root),
  );
}
export function pcloudSource(
  config: Config,
  writesEnabled = false,
): PCloudSource {
  return new PCloudSource({
    ...pcloudConnection(config),
    vaultId: configuredVaultIdentity(config),
    writesEnabled,
  });
}

export function checkPCloudConnection(config: Config) {
  return new PCloudSource(pcloudConnection(config)).checkConnection();
}

function pcloudConnection(config: Config) {
  const p = config.vault.pcloud;
  if (!p)
    throw new ConfigError("CONFIG_INVALID", "pCloud source is not configured.");
  return {
    vaultId: "",
    maxNotes: 10_000,
    region: p.region,
    folderId: p.folder_id,
    folderPath: p.folder_path,
    accessToken: p.access_token,
    includes: p.includes,
    excludes: config.vault.exclude,
  };
}
