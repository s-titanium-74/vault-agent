import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "@vault-agent/core";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { afterEach, expect, test, vi } from "vitest";
import { authenticateOAuthOwner } from "../src/commands/oauth.js";
import { loadMcpOAuthConfig } from "../../server/src/mcp/oauth.js";
import { saveOAuthOwner } from "../../server/src/mcp/oauth-owner.js";

const authority = {
  issuer: "https://auth.example.com/",
  jwks: new URL("https://auth.example.com/.well-known/jwks.json"),
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test.each([true, false])(
  "validates OAuth callback and ID token (valid nonce: %s)",
  async (validNonce) => {
    const socket = createServer().listen(0, "127.0.0.1");
    await once(socket, "listening");
    const address = socket.address();
    if (typeof address !== "object" || !address)
      throw new Error("Missing port");
    socket.close();
    await once(socket, "close");
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const realFetch = globalThis.fetch;
    const loginUrl = Promise.withResolvers<URL>();
    vi.stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
      if (String(input) === authority.jwks.href) {
        return Response.json({ keys: [{ ...jwk, kid: "synthetic" }] });
      }
      expect(String(input)).toBe("https://auth.example.com/oauth/token");
      const form = init?.body as URLSearchParams;
      const { searchParams } = await loginUrl.promise;
      expect(form.get("code")).toBe("synthetic-code");
      expect(
        createHash("sha256")
          .update(form.get("code_verifier")!)
          .digest("base64url"),
      ).toBe(searchParams.get("code_challenge"));
      const token = await new SignJWT({
        nonce: validNonce ? searchParams.get("nonce") : "different-nonce",
        email: "owner@example.com",
        email_verified: true,
      })
        .setProtectedHeader({ alg: "RS256", kid: "synthetic" })
        .setIssuer(authority.issuer)
        .setAudience("native-client")
        .setSubject("google-oauth2|synthetic-owner")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      return Response.json({ id_token: token });
    });
    const attempt = authenticateOAuthOwner(
      authority,
      "native-client",
      address.port,
      loginUrl.resolve,
    );
    const outcome = validNonce
      ? expect(attempt).resolves.toEqual({
          subject: "google-oauth2|synthetic-owner",
          email: "owner@example.com",
        })
      : expect(attempt).rejects.toThrow(
          "Could not verify the Auth0 Google login.",
        );
    const { searchParams } = await loginUrl.promise;
    const callback = new URL(searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", "synthetic-code");
    callback.searchParams.set("state", "incorrect-state");
    expect((await realFetch(callback)).status).toBe(400);
    callback.searchParams.set("state", searchParams.get("state")!);
    expect((await realFetch(callback)).status).toBe(200);
    await outcome;
  },
);

test("serve uses the owner registered against its config and OAuth authority", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vault-oauth-owner-"));
  const configPath = join(directory, "vault.toml");
  const subject = "google-oauth2|synthetic-owner";
  try {
    vi.stubEnv("VAULT_AGENT_MCP_OAUTH_ENABLED", "true");
    vi.stubEnv("VAULT_AGENT_MCP_OAUTH_RESOURCE", "https://mcp.example.com/mcp");
    vi.stubEnv("VAULT_AGENT_MCP_OAUTH_ISSUER", authority.issuer);
    vi.stubEnv("VAULT_AGENT_MCP_OAUTH_JWKS_URL", authority.jwks.href);
    vi.stubEnv("VAULT_AGENT_MCP_OAUTH_CLIENT_ID", "gemini-client");
    vi.stubEnv("VAULT_AGENT_MCP_OAUTH_SUBJECT", undefined);
    const config = structuredClone(DEFAULT_CONFIG);
    config.mcp.enabled = true;
    expect(() => loadMcpOAuthConfig(config, configPath)).toThrow("Register");
    await saveOAuthOwner(authority, subject, configPath);
    expect(
      (await stat(configPath + ".mcp-oauth-owner.json")).mode & 0o777,
    ).toBe(0o600);
    await expect(
      saveOAuthOwner(authority, "different-owner", configPath),
    ).rejects.toThrow("already registered");
    expect(loadMcpOAuthConfig(config, configPath)?.subject).toBe(subject);
    vi.stubEnv("VAULT_AGENT_MCP_OAUTH_ISSUER", "https://other.example.com/");
    expect(() => loadMcpOAuthConfig(config, configPath)).toThrow(
      "different authority",
    );
    vi.stubEnv("VAULT_AGENT_MCP_OAUTH_SUBJECT", "manual-owner");
    expect(loadMcpOAuthConfig(config, configPath)?.subject).toBe(
      "manual-owner",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
