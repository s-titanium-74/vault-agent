import { createHash, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline/promises";
import {
  loadOAuthAuthority,
  loadOAuthOwner,
  saveOAuthOwner,
} from "@vault-agent/server";
import { Command } from "commander";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { CliContext } from "../context.js";

export async function authenticateOAuthOwner(
  authority: ReturnType<typeof loadOAuthAuthority>,
  clientId: string,
  port: number,
  showLoginUrl: (url: URL) => void,
) {
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const callback = new URL(`http://127.0.0.1:${port}/callback`);
  const authorize = new URL("/authorize", authority.issuer);
  authorize.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback.href,
    response_type: "code",
    scope: "openid email",
    connection: "google-oauth2",
    prompt: "login",
    state,
    nonce,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();

  const result = new EventEmitter<{ callback: [code: string | undefined] }>();
  const server = createServer((request, response) => {
    const url = URL.parse(request.url ?? "", callback);
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Type", "text/plain; charset=utf-8");
    if (
      request.method !== "GET" ||
      request.headers.host !== callback.host ||
      url?.origin !== callback.origin ||
      url.pathname !== callback.pathname
    ) {
      response.writeHead(404).end();
      return;
    }
    if (
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.get("state") !== state
    ) {
      response.writeHead(400).end("Invalid login callback.");
      return;
    }
    const codes = url.searchParams.getAll("code");
    if (url.searchParams.has("error") || codes.length !== 1 || !codes[0]) {
      response.writeHead(400).end("Login did not complete.");
      result.emit("callback", undefined);
      return;
    }
    response.end("Return to the vault-agent terminal to confirm your account.");
    result.emit("callback", codes[0]);
  });
  let code: string;
  try {
    const listening = once(server, "listening");
    server.listen(port, "127.0.0.1");
    await listening.catch(() => {
      throw new Error("Could not start the loopback OAuth callback listener.");
    });
    const callbackResult = once(result, "callback", {
      signal: AbortSignal.timeout(300_000),
    });
    showLoginUrl(authorize);
    const [received] = await callbackResult.catch(() => {
      throw new Error("Timed out waiting for Auth0 login.");
    });
    if (typeof received !== "string") {
      throw new Error("Auth0 login did not complete.");
    }
    code = received;
  } finally {
    server.close();
  }

  try {
    const response = await fetch(new URL("/oauth/token", authority.issuer), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: callback.href,
        code,
        code_verifier: verifier,
      }),
    });
    if (!response.ok) throw new Error();
    const tokens = (await response.json()) as { id_token?: unknown };
    if (typeof tokens.id_token !== "string") throw new Error();
    const { payload } = await jwtVerify(
      tokens.id_token,
      createRemoteJWKSet(authority.jwks),
      {
        algorithms: ["RS256"],
        issuer: authority.issuer,
        audience: clientId,
        requiredClaims: ["exp", "iat", "sub", "nonce"],
      },
    );
    if (
      payload.nonce !== nonce ||
      payload.aud !== clientId ||
      !/^google-oauth2\|[^\s\p{C}]+$/u.test(payload.sub ?? "") ||
      typeof payload.email !== "string" ||
      !payload.email ||
      payload.email_verified !== true
    ) {
      throw new Error();
    }
    return { subject: payload.sub!, email: payload.email };
  } catch {
    throw new Error("Could not verify the Auth0 Google login.");
  }
}

export function registerOAuthCommands(program: Command, context: CliContext) {
  program
    .command("oauth")
    .description("Manage local MCP OAuth setup")
    .command("owner")
    .description("Manage the local MCP OAuth owner")
    .command("setup")
    .description("Register the owner through Auth0 Google login")
    .requiredOption("--client-id <id>", "Auth0 Native application client ID")
    .option("--port <port>", "Loopback callback port", "8769")
    .action(async ({ clientId, port }: { clientId: string; port: string }) => {
      try {
        const callbackPort = Number(port);
        if (!/^\d+$/.test(port) || callbackPort < 1 || callbackPort > 65535) {
          throw new Error("--port must be an integer from 1 to 65535.");
        }
        if (!process.stdin.isTTY || !process.stderr.isTTY) {
          throw new Error("Owner setup requires an interactive terminal.");
        }
        const authority = loadOAuthAuthority();
        const configPath = context.resolveConfigPath();
        if (loadOAuthOwner(authority, configPath)) {
          throw new Error("An MCP OAuth owner is already registered.");
        }
        const owner = await authenticateOAuthOwner(
          authority,
          clientId,
          callbackPort,
          (url) => console.error(`Open this URL in your browser:\n${url.href}`),
        );
        const terminal = createInterface({
          input: process.stdin,
          output: process.stderr,
        });
        try {
          const account = owner.email.replace(/\p{C}/gu, "");
          const answer = await terminal.question(
            `Register ${account} as the MCP OAuth owner? Type yes to confirm: `,
          );
          if (answer !== "yes") {
            console.error("Owner setup canceled.");
            return;
          }
        } finally {
          terminal.close();
        }
        await saveOAuthOwner(authority, owner.subject, configPath);
        console.log("MCP OAuth owner registered.");
      } catch (error) {
        console.error(
          error instanceof Error ? error.message : "Owner setup failed.",
        );
        process.exitCode = 1;
      }
    });
}
