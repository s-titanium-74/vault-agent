# Deploy your own Cloudflare edition

Status: Wrangler and operator-driven Deploy-button setup have been validated
with synthetic HTTP/MCP, upload/update/delete and autonomous R2 checks.
Account creation, R2
activation and required billing/authentication setup are manual prerequisites;
their complete automation is not required. Use synthetic content first;
successful tests are not a Free/Paid capacity guarantee. See
[measurement evidence](phases/cloudflare-deployment/specifications/cost-and-limits.md).

## Prerequisites and data scope

Use your own Cloudflare account, Node.js 22 or newer, npm, Git and Wrangler
(the separately locked cloud package supplies it). Enable R2 billing in the
Cloudflare dashboard if required. Review Workers, R2 and D1 plan/usage quotas;
optional semantic retrieval also requires Workers AI and Vectorize access.
The scripts do not activate subscriptions or upgrade your account. Free HTTP
CPU limits can reject indexing even when storage fits the included allowance.
A Paid configuration is available but must be selected after billing review.

This edition sends selected Markdown and allowlisted attachments to private
R2, stores parsed content/metadata, FTS/trigram indexes and job state in D1,
and runs automatic cloud-side reconciliation once a minute. It is one vault per
deployment. The lexical baseline has no AI binding or semantic consent.
Enabling semantic mode separately sends note chunks and requested queries to
Workers AI and stores vectors/identifiers in Vectorize. Attachments are stored
for explicit retrieval; no OCR is performed. Normal local installation and
local search require none of these services.

## Deploy to Cloudflare template

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/s-titanium-74/vault-agent)

Use the **entire repository**, without `/tree/main/packages/cloudflare` in the
URL. The shared core is outside the cloud package. Cloudflare's [documented
monorepo limitation](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
makes a subdirectory-only clone insufficient. This button targets main; new
changes become available after merge. The [operator walkthrough](phases/cloudflare-deployment/specifications/remote-deploy-button-2026-10-31.md)
validated setup after manual account prerequisites and explicit command/secret
configuration; this is not a fully automated account-activation or one-click claim.

Review the generated application before deploying:

1. Keep root directory `/`. Use build command
   `npm ci --prefix packages/cloudflare` and deploy command
   `npm run deploy:cloudflare`. Override the local workspace `npm run build`
   command if the dashboard preselects it. Root dependency installation is
   still required; Workers Builds normally installs root dependencies itself.
2. Select new, dedicated DB and SOURCE resources. Keep SOURCE private, disable
   public R2 domains/CORS, and leave D1 read replication disabled. The template
   requests D1/R2 provisioning; validate the assigned IDs in the cloned config.
3. Replace `VAULT_ID` with a new lowercase UUID v4 generated using
   `node -p 'crypto.randomUUID()'`. Keep it stable for the lifetime of the vault.
   Review `INCLUDE_PATHS`, `EXCLUDE_PATHS`, `ALLOWED_ORIGINS` and profile policy.
4. Supply **different** READ_TOKEN and ADMIN_TOKEN secrets, each generated with
   `openssl rand -hex 32`, in the dashboard secret prompts. Blank entries in
   `.dev.vars.example` declare secret names; they are not usable credentials.
   Never paste secrets into a build command, URL, Git file or ordinary variable.
5. The deployment script applies all D1 migrations by binding name **before**
   publishing the production Worker. Missing provisioning or migration failure
   stops deployment. The template includes rate limiting and one-minute Cron;
   no R2 event notification, queue, Workflow or consumer is needed.
6. Disable preview URLs and non-production branch deployments in Workers Builds;
   ensure previews never bind production data. Logs are disabled in the template.
   Verify the schedule and perform the synthetic checks below.

A button-created clone is a deployment fork. Keep its resource bindings and
vault UUID when upgrading. Automatic provisioning is distinct from the explicit
resource creation below. The baseline button intentionally omits AI/Vectorize;
use the explicit semantic steps after lexical setup succeeds.

Additional fields in the setup screen:

- **Preview command** runs for non-production builds. Leave its default and
  disable preview/non-production branch builds for this baseline trial; do not
  substitute the production deploy command into this field.
- **API token** in Workers Builds is a Cloudflare deployment credential, separate
  from READ_TOKEN and ADMIN_TOKEN. The dashboard can create one automatically.
  It must authorize Worker deployment and the selected storage operations,
  including D1 migrations. If migrations report a permissions error, review
  D1 edit access on this build token; do not paste a vault read/admin token here.
  See [Workers Builds configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/).
- **VAULT_ID** identifies this deployment's vault; it is not an API credential.
  READ_TOKEN permits retrieval and ADMIN_TOKEN also permits upload/indexing.
  Generate them independently and enter them as runtime secrets, not build-only
  variables. No source vault files are uploaded just by deploying the template.

## Wrangler fallback

For a pCloud vault, follow [Optional pCloud source](#optional-pcloud-source).

Clone the full repository, then run from its root:

```sh
npm ci
npm ci --prefix packages/cloudflare
packages/cloudflare/node_modules/.bin/wrangler login
packages/cloudflare/node_modules/.bin/wrangler whoami
packages/cloudflare/node_modules/.bin/wrangler d1 create my-vault-trial
packages/cloudflare/node_modules/.bin/wrangler r2 bucket create my-vault-trial
```

Choose a globally available bucket name. Record the D1 UUID privately. Use the
same chosen name for the dedicated Worker, database and bucket. Generate the
ignored operator configuration (replace the sample UUID argument):

```sh
npm run configure --prefix packages/cloudflare -- my-vault-trial D1_UUID lexical free
```

This writes `.cloudflare/wrangler.jsonc`, including a new vault UUID. It refuses
to overwrite an existing configuration and performs no resource creation or
upload. The `free` argument omits the custom CPU setting; it does not promise
Free compatibility. To use an already-approved Paid plan, pass `paid` instead;
that sets a 1,000 ms CPU ceiling per invocation. The script does not buy a plan.
Review scope and origins in the generated file, then set secrets interactively:

```sh
packages/cloudflare/node_modules/.bin/wrangler secret put READ_TOKEN --config .cloudflare/wrangler.jsonc
packages/cloudflare/node_modules/.bin/wrangler secret put ADMIN_TOKEN --config .cloudflare/wrangler.jsonc
npm run build --prefix packages/cloudflare -- --config ../../.cloudflare/wrangler.jsonc
npm run deploy --prefix packages/cloudflare -- --config ../../.cloudflare/wrangler.jsonc
```

Generate each secret independently in your private terminal. Wrangler may create
an initial Worker when adding the first secret. No vault data is present then;
the final deployment installs the production code. Confirm both secrets exist
using `wrangler secret list --config .cloudflare/wrangler.jsonc` (names only).
Get the HTTPS `workers.dev` endpoint from deployment output. There is no need to
expose the local server or enable R2 public access. `/health` is public liveness;
all other routes must reject requests without bearer authentication.

## Optional MCP writes (acceptance work remains)

Cloud mutation tools are disabled by default (`WRITE_ENABLED=false`). Before
enabling them, review the [R2 guarantee boundary and remaining acceptance
work](phases/mcp-vault-mutations/specifications/workers-mcp.md). The final
generation check plus ETag condition cannot detect a same-byte generation
change after that check or cancel an already-dispatched storage request.
The R2 boundary has been accepted for #54. The hosted lexical smoke test passed.

For a dedicated synthetic trial, stop old writers, apply all D1 migrations
through `0008_r2_mutation_maintenance.sql`, then deploy compatible code. In the
ignored operator configuration, set `WRITE_ENABLED` to the string `"true"` and
retain `INGESTION_ENABLED="true"` with its one-minute Cron. Writes require an
R2 source or an explicitly scoped pCloud folder. With pCloud, set
`WRITE_ENABLED="true"`, `WRITE_MODE="review"`, and `INGESTION_ENABLED="true"`,
and provide a write-capable `PCLOUD_ACCESS_TOKEN` as a Worker secret. Run a
single writer for that folder and disable other writers, including pCloud Sync.
MCP supports Markdown notes up to 2 MiB in this mode. The Worker uses D1 for
operation status and indexing. For either source, keep `WRITE_MODE="review"`
unless direct application is an intentional choice. Explicit `WRITE_MODE="direct"`
uses `preview_changes` with `preview:false` to obtain a signed ID, then
`apply_changes` with that ID and identical operations, without a diff or binding.
In either mode apply records the operation in D1 before saving.
Client execution confirmation and pCloud's non-atomic version check/write and
exclusive-writer requirement still apply. The default limits are 5 MiB/file,
20 MiB/batch, 20 operations and seven days of operation history; optional
`WRITE_*` settings are listed in the linked contract.

ADMIN and READWRITE credentials can use `preview_changes`, `apply_changes`
and `get_change_status` when writes are enabled. Obtain current
versions with explicit `get_note`/`get_attachment`, preview the exact request,
then apply its returned operation ID and preview binding. With writes enabled,
`get_chunk` also requires `expected_version` from its search/related reference.
Saving and index publication are separate: check `index_state` rather than
assuming the saved content is already searchable. Disabling writes later does
not restore stale deleted or replaced content from an older index.

## Synthetic upload, search and explicit retrieval

Generate a new sample directory; an existing destination is rejected:

```sh
npm run sample --prefix packages/cloudflare -- ../../.cloudflare/sample-vault 2
```

Use the built CLI (`npm run build` builds only local packages) or install the
published CLI separately. In a private shell, set `VAULT_AGENT_SERVER_ENDPOINT`
to the deployment HTTPS origin and `VAULT_AGENT_VAULT_ROOT` to the generated
sample directory. Set `VAULT_AGENT_API_KEY` to the admin secret using your secret
manager or a hidden prompt. Obtain VAULT_UUID from the private generated config.
For example in bash, a hidden prompt avoids putting a secret in shell history:

```sh
read -rs -p 'Admin token: ' VAULT_AGENT_API_KEY
export VAULT_AGENT_API_KEY
node packages/cli/dist/main.js upload --vault-id VAULT_UUID --include Notes images --exclude '**/secret.md' --dry-run
node packages/cli/dist/main.js upload --resume PLAN_UUID
node packages/cli/dist/main.js search apple --mode lexical --json
node packages/cli/dist/main.js get note NOTE_ID --json
```

Use the dry run's actual plan ID and a search result's actual note ID. The dry
run sends no content and shows selected paths/bytes, destination and processing
scope. Check that `Notes/secret.md` is excluded. Use the same exclusions on the
client and server. Narrow candidates with search and retrieve only needed IDs.
Use the read token for ongoing retrieval; the admin token is required for upload.
Change a sample note, rerun the dry run and upload, then remove a sample note
and upload with `--delete-removed`. Verify search updates and old IDs return 404
once the deletion snapshot publishes. A stale pinned HTTP get must return 409.

For HTTP, use bearer headers over HTTPS, `POST /search` with JSON
`{"query":"apple","mode":"lexical","limit":5}`, then
`GET /notes/NOTE_ID?snapshot=SNAPSHOT` using the response revision. An unauthenticated
request must fail; a read token must get 403 on admin upload/index routes.
Never put tokens in query parameters. Store client settings only in user-local
config/environment, outside Git.

## Native MCP client

Configure a client that supports Streamable HTTP, URL `https://YOUR_WORKER/mcp`
and an `Authorization: Bearer READ_TOKEN` header supplied privately. The server
supports stateless POST transport protocol `2025-03-26`, initialize, list tools
and tool calls. Initialize/list/search/get with the actual client before
onboarding. It has no OAuth login, SSE subscription or durable session.
If the client sends an Origin, allow that exact HTTPS origin explicitly in the
Worker policy. The local `vault-agent mcp` stdio bridge opens a local vault; it
does **not** forward requests to a cloud endpoint. See [MCP and HTTP contracts](phases/cloudflare-deployment/specifications/api-clients.md).

## Direct R2 changes with no uploader running

Only `<VAULT_UUID>/source/<vault-relative-path>` is externally editable. Use
the dashboard or authenticated Wrangler `r2 object put BUCKET/KEY --remote --file FILE`
and `r2 object delete BUCKET/KEY --remote`. Do not edit immutable snapshot or
staging objects. Include/exclude rules still apply.

Stop all local upload processes. In the private bucket:

1. Create `Notes/Direct.md`, then overwrite its body with a new synthetic marker.
2. Replace `images/chart.svg` and verify explicit attachment metadata/download.
3. Rename the note by creating `Notes/Renamed.md` and deleting `Notes/Direct.md`.
4. Delete the renamed note and confirm both its old note and chunk IDs fail.
5. Add `Notes/secret.md` and an unrelated prefix object; neither may appear.

For every change record write time, `/status` observation time, active revision
and publication time. Poll only reads; do not call index/advance/upload during
this check. Confirm actual Cron executions in the dashboard. Target detection
and publication delays are specified in [scoped ingestion](phases/cloudflare-deployment/specifications/scoped-ingestion.md);
they are conditional targets, not a synchronization guarantee. The current
last immutable snapshot remains retrievable during detection/building, including
content pending deletion. Published deletion revokes it. Stale/failed status is
visible through `/status`; do not interpret health as index freshness.

With [read-only idle reconciliation](phases/cloudflare-deployment/specifications/idle-reconciliation.md),
unchanged checks leave no D1 observation history. Detection `idle` means the
last durable reconciliation completed; it does not prove the scheduler is
currently running. `lastObservedAt` can remain old during healthy polling.
`monitoring: "not_persisted"`, index freshness `unknown`, and retrieval warning
`INDEX_FRESHNESS_UNKNOWN` make this limitation explicit. Recorded failures and
active work still appear as `stale` and `updating`.

To observe current checks, open and connect the Worker's real-time log viewer
in the dashboard, or, from `packages/cloudflare`, run:

```sh
npx wrangler tail <worker-name> --config <private-config.jsonc> --format json
```

Look for `event: "reconciliation"`, `result: "start"` followed by `unchanged`,
`changed`, `resumed`, `deferred`, or `failed`. Inspect `sync.reason` and `sync.result` to distinguish
a change awaiting confirmation, a provider retry, and a resumed job. The
`writes` breakdown reports D1 rows by phase. The `verification` and
`cleanupBudget` fields include the provenance of timing and usage values.
[Reading the synchronization logs](phases/cloudflare-deployment/specifications/idle-reconciliation.md)
explains the fields and their limitations. Empty cache deletion is skipped, but eligible retention
and optional semantic catch-up can still write during an unchanged tick.

For pCloud, `pcloudTransitions` explains why a selective update became a
complete scan or an index rebuild. Read it from first to last. In this example,
too much text changed for an in-place update; the later scan found the same
limit and chose a rebuild:

```json
{
  "pcloudScan": { "stage": "files", "stopReason": "limit" },
  "pcloudTransitions": [
    {
      "from": "selective",
      "to": "scan",
      "stage": "delta_prepare",
      "code": "STATEMENT_LIMIT",
      "observed": 317,
      "limit": 256
    },
    {
      "from": "scan",
      "to": "rebuild",
      "stage": "delta_prepare",
      "code": "STATEMENT_LIMIT",
      "observed": 317,
      "limit": 256
    }
  ]
}
```

| Log                                                      | Interpretation                                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `stopReason` is `limit` or `deadline`, no new transition | The job is paused and continues in the next Cron run                                 |
| First code is `BASELINE_EXPIRED`                         | The regular 24-hour verification is running                                          |
| First code ends in `_LIMIT`                              | Compare `observed` and `limit`; fewer or smaller edits per batch can avoid a rebuild |
| First code is `LINK_INPUT_CHANGED`                       | An edited note has a new title or alias, which can change links in other notes       |
| First code is `LINK_TARGET_AFFECTED`                     | An added or removed note can change links in other notes                             |
| First code is `SOURCE_CHANGED`                           | Files changed during confirmation; the published index stays available               |

See [all transition codes](phases/cloudflare-deployment/specifications/pcloud-delta-fallbacks.md).
The entries contain no note names, paths or text.

Set `vars.INDEX_CLEANUP_DAILY_WRITE_BUDGET` in the private Wrangler configuration
to change the index cleanup allowance from its default of 10,000 D1 rows
written per UTC day. A value of `"0"` pauses index cleanup. When the allowance
runs low, cleanup waits for the next UTC day and source synchronization
continues. Check the D1 dashboard for account usage.

Opening a real-time viewer does not require persisted Workers Logs. Keep the
template's `observability.enabled: false`; do not enable persisted history just
to check console output. Real-time viewing can be sampled and is not a reliable
long-term heartbeat or notification service. See the
[official real-time log guide](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/).

For recovery, inspect the status error and job checkpoint; correct invalid
source/scope or provider availability, then request a fresh `/index` with
`{"newScan":true}` using admin authentication. Cron continues committed jobs
without clients. A full `/reindex` rebuild uses retained source and consumes
additional writes/storage. Do not delete D1 job rows to force progress.

## Optional semantic retrieval

For a new semantic trial, create a dedicated Vectorize V2 index before enabling
consent. Use the chosen deployment name as INDEX_NAME:

```sh
packages/cloudflare/node_modules/.bin/wrangler vectorize create INDEX_NAME --dimensions 1024 --metric cosine
packages/cloudflare/node_modules/.bin/wrangler vectorize create-metadata-index INDEX_NAME --property-name chunkId --type string
```

For a fresh configuration, select `semantic` instead of `lexical` when running
the configuration generator. For an existing deployment, preserve its vault
UUID/resources and add `ai: {"binding":"AI"}` and
`vectorize: [{"binding":"VECTORS","index_name":"INDEX_NAME"}]`, then explicitly
set `EXTERNAL_EMBEDDING_CONSENT` to `"true"`. The model is
`@cf/baai/bge-m3`, 1024 dimensions, cosine, revision `operator-v1`. Confirm actual
model availability and review [semantic limits](phases/cloudflare-deployment/specifications/semantic-retrieval.md).
Deploy with migrations, then request `/reindex` with
`{"requireEmbeddings":true,"newScan":true}` or upload with `--require-embeddings`.
Wait for a ready generation before testing embedding search. Later rebuilds
reuse the vectors of unchanged text. The scheduled job deletes unused vectors
outside the index cleanup allowance.

## Upgrade, migration and rotation

Keep a private inventory of Worker, Cron, bucket, D1 UUID, optional Vectorize
index, stable vault UUID, credential names and deployment revision. Back up
source and use D1 Time Travel/export as appropriate to your account's retention
policy. Exports contain vault-derived data and belong outside Git.

Review release migration notes, update source/dependencies, dry-build, apply all
pending migrations and deploy using the **existing** local configuration. SQL
migrations are applied by the deploy script before the Worker changes. Do not
rerun configuration generation to upgrade. Disable automatic Builds deployment
while coordinating an incompatible migration. Code rollback does not undo SQL
or embedding descriptor changes; retain a known compatible version and source
backup. Model/input-format changes require an explicit full embedding rebuild.

Migration 0017 fences in-progress scans while retaining accepted uploads and
the last published index. Quiesce old scan writers before applying it. The next
reconciliation builds the new trigram index in a separate snapshot and leaves
the previous snapshot searchable until publication. A Worker predating this
migration cannot read trigram candidates from a new-format snapshot.

Migration 0025 introduces [shared vectors](phases/cloudflare-deployment/specifications/shared-vectors.md).
It fails unfinished scans that use semantic search. If semantic search is
enabled, run one full `/reindex` after the upgrade. The previous index stays
searchable during this build. Vectorize then stores the old and new vectors
together until the old revision is cleaned up, at least 24 hours later. Check
that the stored-dimension allowance covers about twice the current amount.
Deployments without semantic search need no action.

For an editing agent, optionally add a distinct `READWRITE_TOKEN` Worker secret
using `wrangler secret put READWRITE_TOKEN --config .cloudflare/wrangler.jsonc`.
Use an independently generated 64-character lowercase hex secret. Give this
credential to the agent as its HTTP/MCP Bearer token and retain `ADMIN_TOKEN` for
operators. READWRITE includes all retrieval and, when `WRITE_ENABLED=true`,
`preview_changes`, `apply_changes` and `get_change_status`. It cannot invoke
index/reindex, uploads, sync or job advancement. Existing source scope,
review mode and provider restrictions still apply. No key enables writes by
itself. `PREVIOUS_READWRITE_TOKEN` provides optional rotation overlap and
requires a current READWRITE token; all roles must use distinct secrets.

Rotate without mixing privileges: install `PREVIOUS_READ_TOKEN` with the old
read value and `PREVIOUS_ADMIN_TOKEN` with the old admin value, set new distinct
current secrets, update clients, test new tokens, then delete the previous
secrets. When READWRITE is configured, rotate its current/previous secrets the
same way and verify both read and mutation access is revoked. Use `wrangler secret put/delete NAME --config .cloudflare/wrangler.jsonc`;
allow secret deployment changes to propagate and verify revoked tokens fail on
HTTP and MCP. The hosted trial observed an old credential still accepted
immediately after secret deletion, then confirmed both old credentials rejected
on a later check. There are no application sessions retaining revoked access;
provider deployment propagation is a separate delay. Separately rotate/revoke Cloudflare API tokens, R2 S3 credentials
and Workers Builds integration credentials if you created them. Cron uses native
bindings and requires no separate external credential.

## Remove compute and all retained data

For a dedicated trial, use your recorded resource inventory. Disable Builds
triggers and Cron first; wait for already admitted jobs to stop. Delete the
Worker with `wrangler delete --config .cloudflare/wrangler.jsonc`; verify the
schedule and secrets are gone. Worker removal alone leaves vault-derived data.

Empty the **dedicated** bucket in the dashboard (including mutable source,
staging, obsolete snapshots and any unfinished multipart uploads), then delete
it using `wrangler r2 bucket delete BUCKET`. Delete the dedicated D1 database
using `wrangler d1 delete DATABASE_NAME`; this removes content, FTS/grams, jobs,
cache and telemetry tables. Delete optional Vectorize using
`wrangler vectorize delete INDEX_NAME`; old vectors may remain stored until
index deletion even when retrieval has been revoked. Verify resource absence
with provider reads/listing and ensure no public bucket domain remains.

Remove private local upload plans/config, exports, sample vault and local
Wrangler state; revoke trial-only provider credentials and remove the cloned
Builds project/repository connection if no longer needed. Deleting a shared
bucket/database/index can affect other data, so this walkthrough always uses
new dedicated resources. Provider backup/Time Travel retention is separate from
live-resource deletion; no immediate backup-erasure promise is made.

## Optional pCloud source

pCloud supports metadata-only guidance discovery and attachment lookup through
HTTP and MCP. Explicit downloads return attachment bytes and a version for
MCP replacement or deletion when writes are enabled. Guidance and attachments
stay in pCloud.

Use a dedicated pCloud folder and a synthetic Markdown note for the first
deployment. Obtain a [pCloud OAuth access token](https://docs.pcloud.com/methods/oauth_2.0/authorize.html)
in the region where the folder is stored. This setup keeps originals in pCloud and stores the derived index in D1.
It requires no R2 bucket or R2 binding.

From the repository root, install dependencies, authenticate Wrangler and
create a dedicated D1 database:

```sh
npm ci
npm ci --prefix packages/cloudflare
packages/cloudflare/node_modules/.bin/wrangler login
packages/cloudflare/node_modules/.bin/wrangler d1 create my-pcloud-vault
```

Replace `D1_UUID` with the database UUID and `/Example Vault` with the absolute
pCloud path. An existing numeric folder ID is also accepted. Choose `us` or
`eu` to match the pCloud account region.

```sh
npm run configure --prefix packages/cloudflare -- my-pcloud-vault D1_UUID lexical free pcloud eu "/Example Vault"
```

Review `vars.INCLUDE_PATHS` in the generated `.cloudflare/wrangler.jsonc`.
It defaults to the JSON array `["Notes"]` encoded as a string. Set it to the
desired paths relative to the pCloud folder. The include list limits indexing
scope. The OAuth token may have broader permissions.

Before upgrading, apply all outstanding D1 migrations through `0025` in
filename order. Migrations `0022` and `0023` build indexes on source observations and work records.
Allow time for this step on large deployments. The cleanup reservation covers
the extra index writes when deleting observations and pending entries. For an existing
ID-only publication without a root identity, keep the ID-only configuration
or start a fresh deployment before enabling path selection.

The Worker checks the account's change cursor by default and periodically runs
a complete folder scan. Set `vars.PCLOUD_DIFF_ENABLED` to the string `"false"`
to always reconcile the full folder. A compatible extended index groups changes
for 120 seconds after the first detection. Set `vars.PCLOUD_DIFF_BATCH_SECONDS`
to an integer string from `"0"` to `"120"`. With `"0"` the first scheduled
check that detects a change can start processing it. Repeated saves across
checks can then cause multiple publications. With a nonzero window, saves to
the same file can be combined into a single update without extending the
window. The next eligible check can publish up to eight changed Markdown
paths together if all [transaction limits](phases/cloudflare-deployment/specifications/pcloud-selective-batch-budget.md)
are met.

During the wait, search uses the last published index. When writes are
enabled, `get_note` can read the current body of an existing note and report
`index_state: pending`. `get_chunk` also uses the last published index, so it
can return the previous text after an external edit. An edit based on that text
is rejected; read the note with `get_note` and try again. After publication, the
old chunk version returns `REVISION_CHANGED`. Repeat the search to get the new
one. A note changed through vault-agent returns `REVISION_CHANGED` until the
index catches up.

Scheduled pCloud scans default to 16 checkpoints per invocation. Adjust
`vars.PCLOUD_CRON_MAX_CHECKPOINTS` with an integer string from `"8"` to
`"32"`. The Worker stops starting new steps after 20 seconds. An in-progress
step may still finish. Invalid timing values fail with `CONFIG_INVALID`.

The Worker skips changes proven outside the vault
and checks the entire vault if membership or link resolution is uncertain.
After a full scan with a permission error from the diff feed, scheduled polling
waits six hours. Transient failures use increasing retry intervals. Manual
sync remains available.
[pCloud change detection](phases/cloudflare-deployment/specifications/pcloud-diff.md)

Set the pCloud credential and two independent vault access tokens as
[Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/).
Then build and deploy with the generated configuration:

```sh
packages/cloudflare/node_modules/.bin/wrangler secret put PCLOUD_ACCESS_TOKEN --config .cloudflare/wrangler.jsonc
packages/cloudflare/node_modules/.bin/wrangler secret put READ_TOKEN --config .cloudflare/wrangler.jsonc
packages/cloudflare/node_modules/.bin/wrangler secret put ADMIN_TOKEN --config .cloudflare/wrangler.jsonc
npm run build --prefix packages/cloudflare -- --config ../../.cloudflare/wrangler.jsonc
npm run deploy --prefix packages/cloudflare -- --config ../../.cloudflare/wrangler.jsonc
```

If you selected a folder by path, send an admin-authenticated
`GET /pcloud/check` to the deployed HTTPS origin. Review the returned folder ID,
includes and excludes. Set `vars.PCLOUD_FOLDER_ID` to the returned ID as a
string in the generated config, keep `vars.PCLOUD_FOLDER_PATH`, and run the
deploy command again. Source operations remain disabled until the ID is pinned.

Put the sample note in an included pCloud path and wait for scheduled
reconciliation. Set `VAULT_AGENT_SERVER_ENDPOINT` to the deployed HTTPS origin
and supply `READ_TOKEN` as `VAULT_AGENT_API_KEY` in your private shell. Run
`vault-agent status`, then search for a term from the sample note and retrieve
the returned note ID with `vault-agent get note "<note-id>"`.

For polling, data retention and revision behavior, see the
[pCloud source contract](phases/cloudflare-deployment/specifications/pcloud-source.md).
