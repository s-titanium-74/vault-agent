import { randomUUID } from "node:crypto";
import { link, mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { ConfigManager } from "@vault-agent/core";
import { z } from "zod";

export interface OAuthAuthority {
  issuer: string;
  jwks: URL;
}

const ownerRecord = z.object({
  issuer: z.string(),
  jwks: z.string(),
  subject: z.string().regex(/^\S+$/),
});

export function loadOAuthAuthority(): OAuthAuthority {
  function httpsUrl(name: string): URL {
    const value = process.env[name];
    const url = value && !/\s/.test(value) ? URL.parse(value) : null;
    if (
      !url ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.href.includes("?") ||
      url.href.includes("#")
    ) {
      throw new Error(`CONFIG_INVALID: Set ${name} to an HTTPS URL.`);
    }
    return url;
  }

  httpsUrl("VAULT_AGENT_MCP_OAUTH_ISSUER");
  return {
    issuer: process.env.VAULT_AGENT_MCP_OAUTH_ISSUER!,
    jwks: httpsUrl("VAULT_AGENT_MCP_OAUTH_JWKS_URL"),
  };
}

function ownerPath(configPath: string | undefined): string {
  return `${new ConfigManager(configPath).getPath()}.mcp-oauth-owner.json`;
}

export function loadOAuthOwner(authority: OAuthAuthority, configPath?: string) {
  let content: string;
  try {
    content = readFileSync(ownerPath(configPath), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("CONFIG_INVALID: Cannot read the local MCP OAuth owner.");
  }
  try {
    const owner = ownerRecord.parse(JSON.parse(content));
    if (
      owner.issuer === authority.issuer &&
      owner.jwks === authority.jwks.href
    ) {
      return owner.subject;
    }
  } catch {
    throw new Error("CONFIG_INVALID: Invalid local MCP OAuth owner.");
  }
  throw new Error(
    "CONFIG_INVALID: Local MCP OAuth owner uses a different authority.",
  );
}

export async function saveOAuthOwner(
  authority: OAuthAuthority,
  subject: string,
  configPath?: string,
) {
  const path = ownerPath(configPath);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const owner = ownerRecord.parse({
    issuer: authority.issuer,
    jwks: authority.jwks.href,
    subject,
  });
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(owner) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    try {
      await link(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("An MCP OAuth owner is already registered.");
    }
    throw new Error("Could not save the local MCP OAuth owner.");
  }
}
