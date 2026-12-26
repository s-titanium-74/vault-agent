# pCloud original source (#51, #67, #81)

## Initial scope

Explicit opt-in selects one normal pCloud folder per local configuration or
Worker deployment. The adapter defaults to read-only. An administrator can
explicitly enable Markdown writes through MCP in review mode (default) or
explicitly opt into direct mode (#72). Crypto folders and shortcuts are
unsupported. Only Markdown notes enter the index. Existing filesystem
and R2 sources remain defaults. Switching source requires a separate index or
fresh deployment; never reuse an existing deployment across source identities.

The same Web API adapter runs in Node and Workers. It observes folder membership
and provider versions, downloads bounded bytes, and supplies verified SHA-256
revisions to the existing shared parsing, chunking, link, embedding and delta
functions. SQLite/D1 keep indexed bodies and chunks. pCloud originals are never
copied to R2, including staging or published snapshots. pCloud mode requires no
R2 binding or bucket. D1 checkpoint rows hold prepared derived index data.

## Configuration and processing

Local opt-in uses a user-local [vault.pcloud] table: region (us/eu), folder_id
(decimal string), access_token (secret), includes (explicit nonempty relative
paths; ["."] explicitly selects the whole folder), and poll_seconds (at least
60, default 300). vault.root is unused in this mode. vault.exclude still applies.
Worker opt-in uses SOURCE_PROVIDER=pcloud, PCLOUD_REGION, PCLOUD_FOLDER_ID and
PCLOUD_ACCESS_TOKEN (Worker secret); INCLUDE_PATHS and EXCLUDE_PATHS still apply.
Use a fresh D1 deployment and generate a pCloud config without R2 provisioning.
INGESTION_ENABLED controls scheduled reconciliation; authenticated /index and
/reindex start jobs, existing advance/status calls resume them. Upload is
unsupported in pCloud mode. Locally index/reindex and server startup ingest;
periodic server polling runs only with watch.enabled, and manual /index remains
available. When writes are enabled, the local mutation runtime also reconciles
committed changes independently of polling. Stopping the process or disabling ingestion pauses updates. A retry
starts from a new complete observation or resumes a cloud checkpoint.

pCloud authentication permissions may cover more than the chosen folder.
Application scope is enforced separately and does not reduce token authority.
Prefer a dedicated account/shared synthetic folder and revoke tokens when done.
No automatic OAuth/browser flow or account-region discovery is performed.
Tokens must never enter repository config, logs or public output. pCloud sees
API metadata/read requests; enumerating the selected root transfers its folder
metadata, including excluded filenames, transiently to the selected runtime;
only admitted Markdown note bodies are downloaded for indexing; local SQLite retains derived text locally; Workers
send selected originals transiently to Cloudflare and store derived text in D1.
Embedding remains a separate opt-in with the existing provider disclosure.

## Folder selection by path (#116)

Use an exact, absolute pCloud API path such as `/Example Vault` to select an
existing folder. Path selectors require a single leading slash and reject the
account root, dot segments, empty segments, control characters and backslashes.
The existing numeric folder ID selector remains available, including an
explicit ID of zero for deployments that intentionally use the account root.

Connection checks are read-only. They use the regional pCloud `listfolder` API,
with the configured path or ID, and require complete metadata for the selected
folder. A path result must identify the exact path and a non-root folder. If
an ID is configured with the path, the returned ID must match. Failure never
falls back to the account root, another folder, or a second selector. The
result exposes the region, folder ID and configured include/exclude rules to
the operator without returning the directory listing, file bodies, or token.
Includes and excludes are evaluated relative to the selected vault root using
the same policy as indexing, retrieval, and mutations. Preflight does not
assert that all included paths exist or that writes are authorized.

Run `vault-agent pcloud check` against the local configuration, or make an
admin-authenticated `GET /pcloud/check` request to a Worker. The deployment
configuration generator accepts an absolute pCloud folder path in place of
the folder ID for preflight. Add the confirmed ID to the generated user-local
configuration before enabling source operations. Path-only
`folder_path` (local) or `PCLOUD_FOLDER_PATH` (Worker) permits this check.
Confirm its output and pin the reported ID as `folder_id` or
`PCLOUD_FOLDER_ID` before indexing or using the source. Source operations
verify that the pinned folder still occupies the configured path. A deleted,
renamed or moved folder stops these operations until configuration is
reviewed, even if another folder now occupies the old path. A path-only
configuration can never start a sync.

Keep a separate local index and a fresh Worker deployment for a different
root. A Worker publication records the regional folder ID as a digest and
blocks reuse if the root changes. Include and exclude changes continue to use
existing retrieval and reconciliation policy. Existing Worker indexes without that
binding remain available with legacy ID-only configuration. Use a fresh
deployment when adding path selection to such an index. Changing a configured
path invalidates diff cursors and in-progress Worker scans even when the
pinned folder ID stays the same. Search can still read the last publication
for the same pinned root and scope during a provider outage.

Full Access and folder-restricted credentials use the same application scope.
Checking by ID remains available for credentials that cannot resolve the
configured path within their provider namespace. Use user-local configuration
and environment credentials locally, and a Worker secret for the pCloud token.

## Consistency and failure semantics

Provider hash is an opaque 64-bit change marker, never SHA-256. Preserve its
JSON decimal digits without lossy Number conversion. File ID, hash, size and
modified metadata identify observations. Verify parent folder membership on
path resolution and verify metadata before/after downloads. Reject unsafe path
segments, encrypted entries, malformed/partial listings, duplicate paths/IDs,
invalid UTF-8, excessive sizes, timeouts and cancellation with fixed errors.
Never interpret failed listing as an empty vault. Do not follow note links.

Observe membership again after preparation and before publication. Workers
advance these observations by folder as specified in [pCloud scale](pcloud-scale.md). A source
change aborts publication and retains the prior complete index. D1 fencing and
publication CAS remain in force. Remote APIs cannot provide a transaction with
SQLite/D1: a change after the final observation is detected on the next poll
or explicit note read. Search and chunk retrieval use the committed index;
note retrieval reads only the requested path and verifies its indexed digest.
No search request enumerates pCloud. A missing/changed/unavailable original
returns a sanitized failure; latest content never substitutes for an indexed
revision. Indexed chunks may remain readable while the source is unavailable.

The initial adapter supports only matching current revisions. Further official
research found that the [global parameters](https://docs.pcloud.com/methods/intro/global_parameters.html)
explicitly allow `revisionid` on file methods and name `getfilelink` as an
example. Combined with `listrevisions`, this documents a non-mutating historic
read mechanism even though the method-specific parameter list omits it. This
implementation deliberately does not advertise historic reads: mapping an
indexed digest to a retained revision, provider retention, deletion/permission
behavior and cross-region operation have not been verified on a real account.
A future adapter extension can resolve revisionid internally and verify returned
bytes against the requested SHA-256; it must never call `revertrevision`.
History expiry, delete/move/rename or lost permission can make an indexed note
unavailable. The current release reports mismatch/unavailability and requires
reconciliation; it never substitutes latest content or introduces R2 copies.

API requests explicitly reset connection authentication (`logout=1`) and supply
the configured OAuth token, reset metadata filtering, and select RFC2822 dates.
This avoids inheriting connection-level authentication/formatting state. The
`nofiles` presence flag is never sent: even a zero value may request a folders-only
listing. No application token is forwarded to content download servers.

Scope budgets fail closed before a truncated vault can publish. The local
note-count ceiling is 10,000. Workers support extended pCloud snapshots through
the [staged build path](pcloud-scale.md#indexes-beyond-the-original-admission-budgets).
A recursive listing remains limited to 10,000 entries and a 4 MiB response.
Workers try bounded recursive listings at include roots during full scans,
then fall back to direct listings on overflow. The response budget still
applies to each direct listing.
The per-note limit is 2 MiB. Large delta fallback follows existing Worker
rebuild rules.
Ordinary reconciliation trusts the complete provider observation (file ID,
hash, size, timestamp and parent) to detect changes. Only new or changed notes
need a body download during incremental reconciliation. A changed body with
identical provider metadata is detected by an explicit revision-checked read
or full reindex. SHA-256 still identifies the downloaded bytes. SQLite records
the provider version alongside the index transaction. Existing SQLite indexes
without those observations download the scoped corpus once to establish them.
Workers reuse the observations already stored in D1.

On local SQLite, index publication also reconciles the version and content
hash of settled pCloud mutation paths with the verified, published revision.
This uses the same mutation fence as index publication. Deleted, pending and
unresolved paths keep their existing visibility guards. If the index commits
before the mutation journal update is durable, reads still require a matching
hash. The next successful scan retries reconciliation, including for revisions
whose stored observation still matches the provider metadata.

## Evidence

Contract and runtime tests use synthetic data and mocked pCloud HTTP responses.
These do not prove real-account permissions, provider consistency, account
history retention or deployed Worker behavior. Real pCloud and hosted smoke
results must be recorded separately; no private account is accessed implicitly.

Official references checked 2026-11-02:

- https://docs.pcloud.com/methods/folder/listfolder.html
- https://docs.pcloud.com/structures/metadata.html
- https://docs.pcloud.com/methods/streaming/getfilelink.html
- https://docs.pcloud.com/methods/revisions/listrevisions.html
- https://docs.pcloud.com/methods/intro/global_parameters.html
- https://docs.pcloud.com/methods/oauth_2.0/authorize.html
- https://docs.pcloud.com/protocols/http_json_protocol/

## MCP writes (#67)

Use the existing READWRITE/ADMIN (or trusted local stdio) preview and apply workflow for scoped Markdown
create, replace, patch and delete in the Node and Workers runtimes. Enable
pCloud writes explicitly and use one vault-agent writer per configured root.
The shared pCloud adapter resolves paths from the configured folder ID and
checks the current exact-byte SHA-256 against the requested expected version. A known
mismatch before the provider request rejects the write. Creation uses
`createfolderifnotexists` for missing parents and `uploadfile` with `nopartial`.
A failed create can leave empty parent folders. Deletion uses the verified file
ID. Rename and guidance creation/deletion remain outside the MCP mutation scope.
Existing visible Markdown guidance supports patch/replace using the version
from explicit guidance retrieval, with the same write policy and race boundary.

Writes remain disabled by default. When enabled, `write.mode=review` (Node)
or `WRITE_MODE=review` (Workers) remains the default and requires a diff preview
and its binding. Explicit `direct` mode uses `preview_changes` with
`preview:false` to obtain a signed operation ID without a diff or preview binding,
then `apply_changes` with that ID and the exact same operations. It adds no
single-call mutation API and does not bypass MCP client execution confirmation.
Authorization, issued IDs, request binding, replay protection, scope/size limits,
expected versions, asynchronous indexing and stale-chunk rejection still apply.

The documented pCloud upload and delete APIs have no expected-revision
parameter. The hash check and provider write are separate requests. External
writes, including pCloud Sync and edits from the pCloud web UI, can intervene
between them. Read-back verification confirms the resulting state and cannot
prove that an intervening update was preserved. Deployment with this model
requires exclusive write ownership of the configured scope.
Direct mode changes only the preview requirement, not this concurrency boundary.

Chunk reads make no pCloud request, with writes enabled or disabled. See
[chunk reads and the source](../../mcp-vault-mutations/specifications/mutations.md#chunk-reads-and-the-source).

After a confirmed write, use source reconciliation to update SQLite or D1.
An ambiguous provider outcome enters reconciliation. The runtime checks
current state after a delay and compares it with the intended result, without
replaying the write. Use the same operation ID to inspect the outcome. Keep tokens in the existing environment or Worker
secret, sanitize provider failures, and keep originals in pCloud.

Synthetic tests cover scope, stale revisions, read-back verification,
ambiguous outcomes and index convergence. The [upload API](https://docs.pcloud.com/methods/file/uploadfile.html),
[folder API](https://docs.pcloud.com/methods/folder/createfolderifnotexists.html) and
[delete API](https://docs.pcloud.com/methods/file/deletefile.html) describe the
provider operations used here.

## Guidance and attachments (#81)

Both runtimes expose `GET /agent-guidance`, `GET /agent-guidance/<path>` and
`GET /attachments/<path>` through HTTP, with the corresponding
`vault_guidance_list`, `vault_guidance_get` and `get_attachment` MCP tools.
These reads use live pCloud originals, independently of note indexing. Status
advertises guidance, attachment reads and whether attachment mutations are
enabled. MCP lists mutation tools only for authorized callers when writes are
enabled. Source-dependent HTTP operations such as uploading to R2 return
`CAPABILITY_UNSUPPORTED` in pCloud mode.

Guidance discovery uses the same canonical names as the other sources and
returns metadata only. It uses a complete bounded pCloud listing with up to
500 guidance candidates. Explicit reads accept only admitted guidance paths
and bounded UTF-8 text, up to 200 KiB by default and 2 MiB with `allowLarge`.
Attachment metadata uses the resolved provider metadata without downloading
bytes. Supported extensions are PDF, PNG, JPEG, GIF, WebP, SVG and AVIF.
Explicit attachment downloads have a 10 MiB default limit and a 20 MiB hard
limit, with the existing MCP transport limits also applying.

The shared adapter enforces source include paths, exclusions, canonical
relative paths and provider metadata checks for both runtimes. Neither
guidance nor attachment bytes are indexed or replicated to R2. An explicit
attachment download returns the exact-byte version for replacement or deletion
in MCP (the `X-Vault-Source-Version` header over HTTP). The existing MCP
`upload_attachment` (create or replace) and `delete_file` operations use
the configured write mode, READWRITE/ADMIN or trusted local stdio, write size
and batch limits, and the same exclusive-writer and recovery rules as notes.
Attachment and guidance changes have no index publication step. Explicit
guidance retrieval returns an exact-byte `version` accepted as `expected_version`
for patch/replace of existing visible Markdown guidance. Guidance creation and
deletion return `SOURCE_WRITE_UNSUPPORTED`; hidden and non-Markdown paths remain
excluded by the existing write policy. See the [safe update workflow](../../phase-3.3-agent-guidance/requirements.md#safe-markdown-guidance-updates-84).

## Setup examples

Local user config (outside the repository):

```toml
[vault.pcloud]
region = "eu"
folder_id = "123456"
includes = ["Notes"]
poll_seconds = 300
```

Set VAULT_AGENT_PCLOUD_ACCESS_TOKEN in the process environment (prefer a secret
manager). It overrides access_token without persisting the environment secret
when other settings are saved. Existing `vault-agent index`, `reindex`, `serve`,
`search` and `get` commands apply. `config get --json`, including parent objects,
redacts the token. Local `/status` adds a `source` object with polling policy,
interval, last successful update and freshness; filesystem watch is disabled.

Cloud config generation (resource creation remains an explicit operator step):

```sh
npm run configure --prefix packages/cloudflare -- synthetic-vault REPLACE_D1_UUID lexical paid pcloud eu 123456
```

Create only D1 (and optional Vectorize for semantic mode), review the generated
`.cloudflare/wrangler.jsonc` scope, and set PCLOUD_ACCESS_TOKEN together with
READ_TOKEN and ADMIN_TOKEN as Worker secrets using that configuration. Apply
migrations and deploy using the existing deploy script. Do not create an R2
bucket. Source credentials are not vault bearer tokens. Removing this deployment
removes neither the pCloud originals nor provider backups; revoke its pCloud
token and delete D1/Vectorize and Worker resources separately.

Worker Cron advances up to 16 pCloud scan checkpoints per invocation by
default with a configurable bounded cap. See [scheduled timing](pcloud-cron-timing.md). Each scan lists
metadata and reads changed originals. Local source data and staged derived
rows remain private.

### Prepublication changes during staged builds (#112)

When either final folder pass detects a change during an initial or full
staged build, keep the unpublished D1 store and its original job. Reobserve
the scoped folders in bounded checkpoints. This metadata pass is authoritative
even when the diff cursor is unavailable or its events cannot identify an
affected path. The job reports `SOURCE_VALIDATION_REOBSERVED`.

Compare paths, pCloud file identity and observed version with the staged
manifest. Keep source, note, chunk and lexical rows for unchanged entries.
A move removes the old path and adds the new path because note and chunk
IDs are path-based. In bounded, fenced checkpoints, remove affected rows
and update the manifest before ingesting changed and added originals. Retain
the existing link catalog for unchanged notes, update it for changed
membership and resolve links against the complete target. Reuse visible
vectors for untouched chunks and wait for replacement vectors as required by
the existing semantic policy.

Recompute the source signature and counts, then run both confirmation
passes again before the atomic publication switch. Continue serving the
previous publication throughout. If a coherent reobservation is invalidated,
the staged store lacks an FTS row map, or two repair rounds have already
run, use the existing bounded full-rebuild recovery and expose the reason in
`sourceRecovery`. Source admission and transient retry limits still apply.
The local SQLite adapter continues to use its own transaction and source
revalidation. Markdown preparation and link resolution remain shared.

Apply D1 migration `0018_pcloud_staged_repair.sql` before deploying the Worker
with staged repair support.

The synthetic Miniflare comparison starts with the same two notes, including a
645,841-byte note with 441 chunks. It edits the smaller note once, after chunk
indexing, and counts work from the edit through publication. For the baseline,
the test selects the existing full-restart recovery path.

| Recovery      | D1 rows written | Files fetched again | Body requests |
| ------------- | --------------: | ------------------: | ------------: |
| Full restart  |           4,243 |                   2 |             7 |
| Staged repair |             227 |                   1 |             1 |

D1 row counts come from local binding `meta.rows_written`. The full restart
fetches the large note across multiple chunk-write checkpoints. These numbers
measure synthetic recovery work in Miniflare.
