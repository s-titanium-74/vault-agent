# Setup Guide

This guide covers common ways to run `vault-agent` and expose it to an MCP
client.

`vault-agent` handles one vault root per server process. Run separate server
instances for separate vaults.

## Optional Local MCP File Changes

After configuring the vault, enable note/attachment create, update and permanent
delete explicitly in user-local settings:

```bash
vault-agent config set write.enabled true
vault-agent config set write.mode review
```

`vault-agent mcp` then exposes `preview_changes`, `apply_changes` and
`get_change_status` over stdio without HTTP keys. Review mode requires the
preview's ID and binding with the same operations at apply. The MCP client
handles human confirmation. `write.mode direct` permits apply
without a diff or binding. In both modes preview returns a signed operation
ID and apply records it before saving.

For HTTP, enable `mcp.enabled` and configure distinct read/admin keys, including
on localhost. For example, generate independent temporary environment keys:

```bash
export VAULT_AGENT_READ_KEY="$(openssl rand -hex 32)"
export VAULT_AGENT_ADMIN_KEY="$(openssl rand -hex 32)"
export VAULT_AGENT_READWRITE_KEY="$(openssl rand -hex 32)"
vault-agent serve --mcp-enabled
```

Store long-lived keys in a private environment or user-local configuration and
give editing clients only the READWRITE credential. READWRITE permits all
retrieval tools plus the three change tools when writes are enabled. Keep ADMIN
for operators performing indexing, upload or sync. Setting a READWRITE key alone
does not enable writes. User-local TOML supports `readwrite_key` and optional
`previous_readwrite_key` under `[server]`; environment overlap uses
`VAULT_AGENT_PREVIOUS_READWRITE_KEY`. READ clients cannot
list/call the change tools or read their previews/status. Legacy single apiKey
cannot enable HTTP writes; start a new MCP session when switching roles.

Detected version conflicts are rejected immediately before saving. Ordinary
Obsidian editing is supported, but an external edit between the final check and
save/delete may be missed and overwritten. There is no force override, trash,
restore or automatic link repair. Save success and pending index state are
separate; retry lost responses with the same issued ID/request. Defaults are
5 MiB/file, 20 files and 20 MiB final bytes per batch, plus 32 MiB raw MCP JSON.
The index directory must be outside a filesystem source vault. For pCloud,
set `[write] enabled = true` to enable Markdown-only MCP writes. The default
`mode = "review"` requires a preview binding; explicitly setting `mode = "direct"`
allows `preview_changes` with `preview:false`, followed by `apply_changes` with
the issued ID and identical operations, without a diff or binding. Client
execution confirmation still applies. Supply `VAULT_AGENT_PCLOUD_ACCESS_TOKEN` through the process environment
with write access. Use one vault-agent writer and disable other writers
(including pCloud Sync) for that scope. pCloud allows up to 2 MiB per note.

With writes enabled, chunk reads require a version from compact search/related
results or a current note read. MCP uses `get_chunk.expected_version`; REST uses
the `expected_version` query parameter and CLI uses `get chunk --expected-version`.
This prevents cached chunk references from silently returning newer text after
indexing finishes. Write-disabled retrieval keeps its existing behavior.

See [local mutation behavior and settings](phases/mcp-vault-mutations/specifications/local-mcp.md).

## Local Vault With Automatic Indexing

Use this path when the Markdown vault already exists on the same machine as the
agent.

### 1. Install

Install from npm:

```bash
npm install -g @vault-agent/cli
```

For local development from a source checkout:

```bash
npm install
npm run build
```

Then replace `vault-agent` in the commands below with
`npx --no-install vault-agent`.

### 2. Configure One Vault

```bash
vault-agent config set vault.root "/path/to/your/vault"
vault-agent config set mcp.enabled true
```

### 3. Optional: Enable Local Embeddings With Ollama

Lexical search works without embeddings. To enable local embedding search with
[Ollama](https://ollama.com/) (see also
[ollama/ollama](https://github.com/ollama/ollama)), make sure Ollama is running
locally, then pull an embedding model and point `vault-agent` at Ollama's
OpenAI-compatible endpoint before starting the server:

```bash
ollama pull nomic-embed-text
vault-agent config set embedding.enabled true
vault-agent config set embedding.endpoint "http://127.0.0.1:11434/v1/embeddings"
vault-agent config set embedding.model "nomic-embed-text"
```

When embeddings are configured before first startup, bootstrap indexing includes
vectors. `nomic-embed-text` is an example embedding model; if you enable or
change embeddings after an index already exists, run `vault-agent reindex`.

### 4. Serve

```bash
vault-agent serve
```

The server binds to `127.0.0.1:8787` by default. On first startup, it creates a
local index automatically if no usable index exists. File watching is enabled by
default, so later Markdown file changes are indexed incrementally while the
server is running.

Check readiness from another terminal:

```bash
vault-agent status
```

### 5. Connect An Agent

For MCP clients that support Streamable HTTP, connect to:

```text
http://127.0.0.1:8787/mcp
```

Localhost access follows the same local access behavior as the rest of the
server and does not require an API key by default.

Example MCP client shape:

```json
{
  "mcpServers": {
    "vault-agent": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

For MCP clients that only support stdio, use:

```json
{
  "mcpServers": {
    "vault-agent": {
      "command": "vault-agent",
      "args": ["mcp"]
    }
  }
}
```

Stdio MCP does not start the server. It uses the configured vault root and an
existing usable local index, so start `vault-agent serve` once first or run
`vault-agent index` before relying on stdio.

## Remote MCP With OAuth

Use this path when an agent connects to your Node `vault-agent serve` over HTTPS
and supports OAuth for Streamable HTTP MCP. Use a build that includes MCP
OAuth. To build from this repository, follow the
[source checkout instructions](#1-install). For a same-machine client, the
[local setup](#local-vault-with-automatic-indexing) works without an
authorization server.

The setup on the `vault-agent` side is shared across agents. The agent
determines its callback URL, client registration method and how you enter its
OAuth credentials. This setup binds the server to **one OAuth client ID**.
Choose the agent you want to connect before registering it. Auth0 with Gemini
Web is the combination exercised in the [connection verification](https://github.com/s-titanium-74/vault-agent/issues/97).
For another agent, check that it supports a pre-registered OAuth client and
can request tokens for the MCP resource. [MCP client registration](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#client-registration-approaches)
describes the available methods.

### 1. Choose The Public MCP URL

Keep the Node server on `127.0.0.1:8787` and choose a fixed public HTTPS URL,
such as `https://mcp.example.com/mcp`. Configure your HTTPS proxy or tunnel
to forward exactly `/mcp` and `/.well-known/oauth-protected-resource/mcp` to
the local server. Return `404` for all other paths on that hostname, including
`/health`, `/status` and `/sync/webhook`. Preserve `HEAD` requests and
`WWW-Authenticate` response headers, and disable caching on the forwarded paths.
For Cloudflare Tunnel, see the
[path routing configuration](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/configuration-file/).

### 2. Configure The Authorization Server

The authorization server handles browser login and issues RS256 JWT access
tokens. Configure it to support authorization code with PKCE S256, publish
discovery metadata and JWKS over HTTPS, and issue tokens with the exact public
MCP URL as their audience (`aud`). The token must include the owner's
`sub`, the agent's OAuth client ID as `azp` or `client_id`, and a `scope`
that includes `vault:read`. Grant `vault:write` only when you want the agent to
edit the vault. Enable refresh tokens if the agent uses them.

For Auth0:

1. Create a custom API with the public MCP URL as its **Identifier**, select
   RS256, and define the scopes. If the agent requests the API by sending the
   OAuth `resource` parameter, configure Auth0 to use that parameter as the
   API Identifier. See [Auth0's MCP resource guidance](https://support.auth0.com/center/s/article/mcp-audience-error-with-auth0).
2. Register an application for the agent and add its exact callback URL to
   **Allowed Callback URLs**. Enable your login connection for that
   application. For Gemini Web, get the callback URL from the custom app
   setup screen and enter the registered client ID and client secret in
   Gemini. Keep the client secret in the agent's private settings.
   [Gemini developer mode](https://developers.google.com/connected-apps/mcp/dev-mode/usage)
3. Under the API's **Application Access Policy**, set **User-Delegated
   Access** to **Per-app authorization**. In **Application Access**, authorize
   the agent's application and grant its scopes explicitly.
   [Auth0 application access settings](https://auth0.com/docs/get-started/applications/application-access-to-apis-client-grants)
4. Sign in as the vault owner through the configured connection. In the Auth0
   dashboard, open that user's record and copy its **User ID** for the next
   step. A Google login can use the
   [Google Social Connection](https://developer.auth0.com/resources/labs/authentication/google-social-connection-to-login).
   This path uses the agent's application and the user record you already have.

An Auth0 Post-Login Action is optional. Use it if you also want Auth0 to
refuse token issuance to other accounts for this application. Every MCP request
passes the owner check in `vault-agent`, so a valid token issued to another
user receives `403` and grants no vault access.

### 3. Start The Server

After [configuring a local vault](#2-configure-one-vault), put the OAuth settings
in the server's private environment. Replace the example values with the
issuer and `jwks_uri` from the authorization server's metadata, the owner ID
from the dashboard and the OAuth client ID registered for the agent.

```bash
export VAULT_AGENT_MCP_OAUTH_ENABLED=true
export VAULT_AGENT_MCP_OAUTH_RESOURCE='https://mcp.example.com/mcp'
export VAULT_AGENT_MCP_OAUTH_ISSUER='https://auth.example.com/'
export VAULT_AGENT_MCP_OAUTH_JWKS_URL='https://auth.example.com/.well-known/jwks.json'
export VAULT_AGENT_MCP_OAUTH_SUBJECT='example-owner-id'
export VAULT_AGENT_MCP_OAUTH_CLIENT_ID='example-agent-client-id'
vault-agent serve --mcp-enabled
```

Writes also require `write.enabled` and distinct local read/admin keys.
The agent receives write access through its OAuth scope. See
[local write settings](#optional-local-mcp-file-changes) for review mode and
key configuration.

### 4. Check The Connection

```bash
curl -I https://mcp.example.com/mcp
curl -fsS https://mcp.example.com/.well-known/oauth-protected-resource/mcp
curl -I https://mcp.example.com/status
```

Expect `401` with a `WWW-Authenticate` header pointing to the metadata, a
metadata response with the configured resource and issuer, and `404` for
`/status`. In the agent, add the public MCP URL, sign in as the owner and try
a search against a synthetic vault. Try a second account to confirm that it
cannot use the vault. If login succeeds but MCP reports `403`, check the owner
ID and registered client ID first. For `403 insufficient_scope`, check the
scopes granted to the application and any API role assignments.

## pCloud Vault With Local Indexing

Install the CLI using the [local install steps](#1-install). Start with a
dedicated pCloud folder containing a synthetic Markdown note under `Notes/`.
Obtain a [pCloud OAuth access token](https://docs.pcloud.com/methods/oauth_2.0/authorize.html)
and look up the folder's numeric `folderid` using
[pCloud listfolder](https://docs.pcloud.com/methods/folder/listfolder.html).

Add this section to your user-local `config.toml`:

```toml
[vault.pcloud]
region = "eu"
folder_id = "123456"
includes = ["Notes"]
poll_seconds = 300
```

Use `us` or `eu` to match your pCloud account region. Replace the example ID
and set `includes` to the Markdown paths you want indexed, relative to that
folder. The include list limits indexing scope. The OAuth token may have
broader permissions.

Supply the token through your secret manager or a hidden Bash prompt:

```bash
read -rs -p 'pCloud access token: ' VAULT_AGENT_PCLOUD_ACCESS_TOKEN
export VAULT_AGENT_PCLOUD_ACCESS_TOKEN
vault-agent serve
```

From another terminal, run `vault-agent status` to check source freshness, then
`vault-agent search "<term from the sample note>"` and
`vault-agent get note "<note-id>"` to verify retrieval. The server polls pCloud
for changes and stores the derived index locally in SQLite. To expose it to an
agent, follow [Connect An Agent](#5-connect-an-agent). For Workers deployment,
see [the Cloudflare pCloud setup](cloudflare-setup-guide.md#optional-pcloud-source).

## Git Repository In Docker

Use this path when the vault should be cloned from Git into a Docker volume and
served from a container.

### 1. Pull Or Build The Image

Pull the published image:

```bash
docker pull namka0703/vault-agent:0.2.7
```

Or build it locally from a source checkout:

```bash
docker build -t vault-agent:0.2.7 .
```

The examples below use `namka0703/vault-agent:0.2.7`. If you build locally,
replace it with `vault-agent:0.2.7`.

### 2. Create Persistent Volumes

```bash
docker volume create vault-agent-vault
docker volume create vault-agent-index
```

### 3. Prepare SSH Authentication

For private repositories, create a repository-scoped read-only deploy key and
store it outside the repository. Pass it to Docker at runtime:

```bash
export VAULT_AGENT_GIT_SSH_PRIVATE_KEY="$(cat ~/.ssh/vault-agent-deploy-key)"
export VAULT_AGENT_GIT_SSH_KNOWN_HOSTS="$(ssh-keyscan github.com)"
```

`VAULT_AGENT_GIT_SSH_PRIVATE_KEY` is written to a temporary key file inside the
container before Git runs. `VAULT_AGENT_GIT_SSH_KNOWN_HOSTS` pins the SSH host
key used by Git. If `VAULT_AGENT_GIT_SSH_KNOWN_HOSTS` is omitted, the container
uses OpenSSH `accept-new` behavior.

Environment variables passed to Docker can be visible to the local Docker daemon
and operators of that host. Use a read-only deploy key with access only to the
vault repository, rotate it if exposed, and never commit it to repository files.

### 4. Clone And Index

```bash
docker run --rm \
  -v vault-agent-vault:/data/vault \
  -v vault-agent-index:/data/index \
  -e VAULT_AGENT_INDEX_DIR=/data/index \
  -e VAULT_AGENT_GIT_SSH_PRIVATE_KEY \
  -e VAULT_AGENT_GIT_SSH_KNOWN_HOSTS \
  namka0703/vault-agent:0.2.7 \
  sync clone "git@github.com:owner/private-vault.git" \
    --target /data/vault \
    --enable-sync \
    --index
```

Use an SSH Git URL without embedded credentials. `--enable-sync` turns on
scheduled pull so the server can keep the checkout fresh while it is running.

Keep `/data/vault` as the target path for both `sync clone` and `serve`. The
index is tied to the vault identity, so changing the in-container vault path can
make the server rebuild the index.

### 5. Serve With MCP Enabled

```bash
docker run --rm \
  -p 127.0.0.1:8787:8787 \
  -v vault-agent-vault:/data/vault \
  -v vault-agent-index:/data/index \
  -e VAULT_AGENT_VAULT_ROOT=/data/vault \
  -e VAULT_AGENT_INDEX_DIR=/data/index \
  -e VAULT_AGENT_MCP_ENABLED=true \
  -e VAULT_AGENT_API_KEY=change-this-development-key-32bytes \
  -e VAULT_AGENT_GIT_SSH_PRIVATE_KEY \
  -e VAULT_AGENT_GIT_SSH_KNOWN_HOSTS \
  namka0703/vault-agent:0.2.7 \
  serve --host 0.0.0.0
```

The server must bind to `0.0.0.0` inside the container so Docker can publish the
port. Non-localhost server binds require an API key, even when Docker publishes
the port only to host localhost.

Pass the SSH key environment variables to `serve` as well as `sync clone`;
scheduled pull runs inside the server process and needs the same Git access.

### 6. Connect An Agent

For Streamable HTTP MCP, use:

```json
{
  "mcpServers": {
    "vault-agent": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": {
        "Authorization": "Bearer change-this-development-key-32bytes"
      }
    }
  }
}
```

Use a real secret value for anything outside local development. Do not commit
API keys or private Git URLs to repository files.

## Useful Commands

Orient yourself before searching:

```bash
vault-agent overview
vault-agent tree --depth 2 --limit 50
vault-agent tags --limit 50
vault-agent facets --limit 50
```

Search:

```bash
vault-agent search "retrieval privacy"
```

Retrieve an explicit note or chunk from a search result:

```bash
vault-agent get note "<note-id>"
vault-agent get chunk "<note-id>" "<chunk-index>"
```

Rebuild the index:

```bash
vault-agent reindex
```

Show server, index, watcher, and sync state:

```bash
vault-agent status
```

## Configuration Notes

Common environment variables are listed in [.env.example](../.env.example).

The default server endpoint is:

```text
http://127.0.0.1:8787
```

The server binds to `127.0.0.1` by default. Non-localhost access must be
explicitly configured and requires API key protection.

Normal config output does not print secret values. Use
`vault-agent config reveal-api-key` only when you intentionally need to copy the
API key for remote client setup.

File watching is enabled by default:

```bash
vault-agent config set watch.enabled true
```

Disable watching when you want fully manual indexing:

```bash
vault-agent config set watch.enabled false
```

Git sync is disabled by default and must be configured explicitly. Repository
paths, remote names, branches, API keys, and webhook secrets belong in
user-local config or environment variables, not in repository files.

## Docker With A Mounted Vault

Pull the published image:

```bash
docker pull namka0703/vault-agent:0.2.7
```

Or build it locally from a source checkout:

```bash
docker build -t vault-agent:0.2.7 .
```

Run against a mounted vault:

```bash
docker run --rm \
  -p 8787:8787 \
  -v "$PWD/examples/synthetic-vault:/data/vault:ro" \
  -v vault-agent-index:/data/index \
  -e VAULT_AGENT_VAULT_ROOT=/data/vault \
  -e VAULT_AGENT_API_KEY=change-this-development-key-32bytes \
  namka0703/vault-agent:0.2.7 serve --host 0.0.0.0
```

On first startup, `serve` creates the index automatically if no usable index
exists. Keep the index volume to preserve the local index across container
restarts. Because the server binds to `0.0.0.0` inside the container, configure
an API key and send `Authorization: Bearer <key>` from clients.

For Streamable HTTP MCP in Docker, keep localhost-only publishing when possible
or configure an API key before exposing the server on a private network:

```bash
docker run --rm \
  -p 127.0.0.1:8787:8787 \
  -v "$PWD/examples/synthetic-vault:/data/vault:ro" \
  -v vault-agent-index:/data/index \
  -e VAULT_AGENT_VAULT_ROOT=/data/vault \
  -e VAULT_AGENT_API_KEY=change-this-development-key-32bytes \
  -e VAULT_AGENT_MCP_ENABLED=true \
  namka0703/vault-agent:0.2.7 serve --host 0.0.0.0
```

## Embedding Setup

Embedding search is disabled by default. Lexical search works without an
embedding provider.

The current embedding implementation supports local OpenAI-compatible embedding
endpoints only. The endpoint host must be `127.0.0.1`, `localhost`, or `::1` by
default. Docker and private-network endpoints require the explicit opt-in shown
below. External SaaS embedding providers and provider authentication are out of
scope.

One common local setup is [Ollama](https://ollama.com/) with
`nomic-embed-text`, an example embedding model:

```bash
ollama pull nomic-embed-text
ollama serve
```

Configure `vault-agent` to use the local endpoint:

```bash
vault-agent config set embedding.enabled true
vault-agent config set embedding.endpoint "http://127.0.0.1:11434/v1/embeddings"
vault-agent config set embedding.model "nomic-embed-text"
```

### Docker Or Compose Ollama

When `vault-agent` runs in Docker and Ollama runs on the host, opt in to a
private-network endpoint and use Docker's host name:

```bash
docker run --rm \
  -v "$PWD/examples/synthetic-vault:/data/vault:ro" \
  -v vault-agent-index:/data/index \
  -e VAULT_AGENT_VAULT_ROOT=/data/vault \
  -e VAULT_AGENT_INDEX_DIR=/data/index \
  -e VAULT_AGENT_EMBEDDING_ENABLED=true \
  -e VAULT_AGENT_EMBEDDING_ALLOW_PRIVATE_NETWORK_ENDPOINT=true \
  -e VAULT_AGENT_EMBEDDING_ENDPOINT=http://host.docker.internal:11434/v1/embeddings \
  -e VAULT_AGENT_EMBEDDING_MODEL=nomic-embed-text \
  --add-host host.docker.internal:host-gateway \
  namka0703/vault-agent:0.2.7 reindex --require-embeddings
```

On Docker Desktop, `host.docker.internal` is provided automatically; the
`--add-host` option supplies it on Docker Engine installations that support the
`host-gateway` mapping.

In Docker Compose, put both services on the same private Compose network and
use the Ollama service name instead:

```yaml
services:
  ollama:
    image: ollama/ollama
  vault-agent:
    image: namka0703/vault-agent:0.2.7
    environment:
      VAULT_AGENT_VAULT_ROOT: /data/vault
      VAULT_AGENT_EMBEDDING_ENABLED: "true"
      VAULT_AGENT_EMBEDDING_ALLOW_PRIVATE_NETWORK_ENDPOINT: "true"
      VAULT_AGENT_EMBEDDING_ENDPOINT: http://ollama:11434/v1/embeddings
      VAULT_AGENT_EMBEDDING_MODEL: nomic-embed-text
```

The opt-in accepts Docker service names and private IP ranges, but not public
DNS names or public IP addresses. Keep Ollama on a private Docker network; note
content is sent to the configured endpoint for embedding.

Then rebuild the index with embeddings:

```bash
vault-agent reindex --require-embeddings
```

`--require-embeddings` makes indexing fail if embedding generation fails.
Without it, indexing may still succeed with a lexical index and an embedding
warning when `embedding.require` is false.

To make embedding generation mandatory for future index requests through
configuration:

```bash
vault-agent config set embedding.require true
```

If you change the embedding model or the provider returns a different vector
dimension, run `reindex` so stored vectors match the current configuration.

## Embedding Usage

When embeddings are indexed and available, search defaults to hybrid mode.
Hybrid mode combines lexical and embedding results.

Explicit search modes:

```bash
vault-agent search --mode lexical "privacy local index"
vault-agent search --mode hybrid "notes about semantic retrieval"
vault-agent search --mode embedding "conceptually similar notes"
```

Related lookup also supports embedding and hybrid modes:

```bash
vault-agent related --mode embedding "<note-or-chunk-id>"
vault-agent related --mode hybrid "<note-or-chunk-id>"
```

Mode behavior:

- `lexical` uses only the local lexical index.
- `hybrid` uses embeddings when available and falls back to lexical with an
  `EMBEDDING_UNAVAILABLE` warning when embeddings are configured but
  unavailable.
- `embedding` requires embeddings. If embeddings are unavailable, the command
  fails with `EMBEDDING_UNAVAILABLE`.

Use `--json` when another agent or script needs stable machine-readable output:

```bash
vault-agent search --mode hybrid --limit 5 --json "retrieval architecture"
```

## Privacy And Safety

- Do not commit private vault content.
- Do not commit real `.env` files, credentials, tokens, API keys, local indexes,
  caches, databases, logs, or machine-specific paths.
- API and CLI output should prefer vault-relative paths and stable note or
  chunk IDs.
- Search and related responses should stay compact and must not silently return
  full note bodies.
- External embedding providers are not defaults. Any provider that sends vault
  content outside the machine must be explicitly configured.

## Troubleshooting

- If MCP tools say the index is missing, run `vault-agent index` or start
  `vault-agent serve` and let bootstrap indexing complete.
- If Docker search results are unexpectedly empty after clone, confirm clone and
  serve both use `/data/vault` inside the container.
- If a Docker MCP request returns `401`, confirm the client sends
  `Authorization: Bearer <api-key>`.
- If `sync clone` rejects a URL, remove embedded credentials and use normal Git,
  SSH, or Docker credential mechanisms.

## Optional pCloud source

pCloud supports metadata-only guidance discovery and attachment lookup through
HTTP and MCP. Explicit downloads return attachment bytes and a version for
MCP replacement or deletion when writes are enabled. Guidance and attachments
stay in pCloud.

See [pCloud source contract](phases/cloudflare-deployment/specifications/pcloud-source.md) for source scope, explicit setup,
SQLite/D1 data retention, polling and revision failures. pCloud mode uses no
R2 original, staging or snapshot copy. Filesystem/R2 defaults remain unchanged.
