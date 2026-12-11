import type { AccessRole } from "@vault-agent/core/access";
import type { Config } from "@vault-agent/core";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { loadOAuthAuthority, loadOAuthOwner } from "./oauth-owner.js";

const READ_SCOPE = "vault:read";
const WRITE_SCOPE = "vault:write";

export interface McpOAuthConfig {
  resource: URL;
  issuer: string;
  jwks: URL;
  subject: string;
  clientId: string;
}

export function loadMcpOAuthConfig(
  config: Config,
  configPath?: string,
): McpOAuthConfig | undefined {
  const prefix = "VAULT_AGENT_MCP_OAUTH_";
  const enabled = process.env[`${prefix}ENABLED`];
  if (enabled === undefined || enabled === "false") return;
  if (enabled !== "true") {
    throw new Error(`CONFIG_INVALID: ${prefix}ENABLED must be true or false.`);
  }
  if (
    !config.mcp.enabled ||
    !["127.0.0.1", "::1"].includes(config.server.host)
  ) {
    throw new Error(
      "CONFIG_INVALID: MCP OAuth requires enabled MCP and a loopback bind.",
    );
  }

  function required(name: string): string {
    const value = process.env[`${prefix}${name}`];
    if (!value || /\s/.test(value)) {
      throw new Error(`CONFIG_INVALID: Set ${prefix}${name}.`);
    }
    return value;
  }

  function httpsUrl(name: string): URL {
    const value = required(name);
    const url = URL.parse(value);
    if (
      !url ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.href.includes("?") ||
      url.href.includes("#")
    ) {
      throw new Error(`CONFIG_INVALID: ${prefix}${name} must be an HTTPS URL.`);
    }
    return url;
  }

  const resource = httpsUrl("RESOURCE");
  if (
    !/^\/[a-zA-Z0-9._~-]+(?:\/[a-zA-Z0-9._~-]+)*$/.test(resource.pathname) ||
    resource.pathname !== config.mcp.http.endpoint ||
    resource.href !== required("RESOURCE")
  ) {
    throw new Error(
      "CONFIG_INVALID: MCP OAuth resource must be a canonical URL for the MCP endpoint.",
    );
  }
  const authority = loadOAuthAuthority();
  const subject =
    process.env[`${prefix}SUBJECT`] === undefined
      ? loadOAuthOwner(authority, configPath)
      : required("SUBJECT");
  if (!subject) {
    throw new Error(
      `CONFIG_INVALID: Register an MCP OAuth owner or set ${prefix}SUBJECT.`,
    );
  }
  return {
    resource,
    ...authority,
    subject,
    clientId: required("CLIENT_ID"),
  };
}

type Authorization =
  | { role: AccessRole }
  | { status: 401 | 403; error?: "invalid_token" | "insufficient_scope" };

export function createMcpOAuth(config: McpOAuthConfig, writesEnabled: boolean) {
  const remoteKeys = createRemoteJWKSet(config.jwks);
  const scopes = writesEnabled ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE];
  const metadataPath = `/.well-known/oauth-protected-resource${config.resource.pathname}`;
  const metadataUrl = new URL(metadataPath, config.resource);
  const challenge = `Bearer resource_metadata="${metadataUrl.href}"`;

  return {
    clientId: config.clientId,
    metadataPath,
    metadata: {
      resource: config.resource.href,
      authorization_servers: [config.issuer],
      scopes_supported: [READ_SCOPE],
      bearer_methods_supported: ["header"],
    },
    challenge(error?: "invalid_token" | "insufficient_scope") {
      return `${challenge}, scope="${scopes.join(" ")}"${error ? `, error="${error}"` : ""}`;
    },
    async authorize(header: string | undefined): Promise<Authorization> {
      if (!header) return { status: 401 };
      const token =
        /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(
          header,
        )?.[1];
      if (!token) return { status: 401, error: "invalid_token" };

      try {
        const { payload } = await jwtVerify(token, remoteKeys, {
          algorithms: ["RS256"],
          issuer: config.issuer,
          audience: config.resource.href,
          requiredClaims: ["exp", "sub"],
        });
        const clients = [payload.azp, payload.client_id].filter(
          (claim) => claim !== undefined,
        );
        if (
          payload.sub !== config.subject ||
          !clients.length ||
          clients.some((claim) => claim !== config.clientId)
        ) {
          return { status: 403 };
        }
        const granted =
          typeof payload.scope === "string" ? payload.scope.split(" ") : [];
        if (!granted.includes(READ_SCOPE))
          return { status: 403, error: "insufficient_scope" };
        return {
          role:
            writesEnabled && granted.includes(WRITE_SCOPE)
              ? "readwrite"
              : "read",
        };
      } catch {
        return { status: 401, error: "invalid_token" };
      }
    },
  };
}
