# pCloud semantic search at 50,000 chunks (#100)

The validation target is 50,000 actual chunks, with a preliminary run at
10,000. Chunk count alone must eventually allow work to continue beyond the
target. The scope is one pCloud vault per deployment. Originals stay in pCloud.
Existing consent, access, exclusions, and lexical and semantic publication
rules apply throughout the rollout.

## Candidate-based search

The first implementation step applies to Cloudflare retrieval for both sources.
FTS and trigram queries rank candidates in D1. The Worker reads candidates in
bounded pages and applies the shared structured filters and current source
policy before counting each candidate toward the lexical limit. It keeps
reading until the limit is filled or the ranked stream ends. Fallback note
matching queries only empty and oversized notes, in path order. Migration 0009
adds a partial D1 index for those notes, including in existing snapshots.
Broad queries and selective filters can still require multiple pages and
substantial D1 work.

Semantic search resolves candidate chunk IDs against D1 in one query per
Vectorize response. Current note and chunk visibility, generation, vector ID,
content hash, and the source digest remain authoritative. The final request
revision check is unchanged. Filtered semantic searches request up to 100
ranked candidates, including at small result limits. Filters can still return
fewer results when matches fall outside that provider window. A filtered
semantic request can call the opted-in provider even if no note matches its
filters. Lexical-only requests make no embedding calls. Local retrieval keeps
its existing filter preflight.

## Source checkpoints

The Worker uses non-recursive `listfolder` by provider folder ID. One fenced
checkpoint commits the complete direct-child observation, pending child
folders and the parent's completion together. Discovery, validation and final
publication confirmation each have their own durable traversal. The two
confirmation passes must each match the planned versions and count before
publication. The Worker batches each folder's version checks in D1.
Duplicate IDs and paths fail closed. Discovery skips subtrees
outside the configured include prefixes. No incomplete response can authorize
deletion. The provider documents no pagination parameter for `listfolder`.
One response is limited to 4 MiB. An oversized response blocks the scan with
`SOURCE_FOLDER_TOO_LARGE`; reduce the folder's direct children before retrying.
The preceding publication stays available. Temporary transport failures and
rate limits preserve the job and trigger capped backoff. The local adapter
and live guidance and attachment reads continue to use their existing paths.
[pCloud listfolder API](https://docs.pcloud.com/methods/folder/listfolder.html)

### Change detection

Scheduled pCloud scans check the account cursor by default. A complete folder
observation establishes the baseline. A
bounded page of existing-note edits can use selective reconciliation on an
extended store. The Worker falls back to complete observation if it cannot
verify membership, source versions, link evidence or event coverage.
[pCloud change detection](pcloud-diff.md)

## Index construction

Keep the active publication while a replacement builds. Parse one Markdown
file per checkpoint, then write lexical rows for up to four chunks per
checkpoint. Full semantic builds prepare up to four inputs at a time within
the existing per-input and batch byte limits. Persist newly generated cache
values and vector receipts in separate checkpoints. Advance the vector cursor
only after each vector in the batch is visible through search. Preserve
optional semantic failure and strict publication behavior. Resume an in-flight
build from its existing chunk and vector cursors and receipts.
Full pCloud builds stage a D1 lookup of stems, titles and aliases in bounded
pages. Link resolution reads only each note's exact Markdown target paths and
the first two distinct candidate IDs per linked name, which is sufficient to
detect ambiguity. Core retains path normalization and resolution precedence.
In a pCloud full build, temporary Workers AI or Vectorize errors defer the
checkpoint. Permanent provider failures still follow the requested semantic
mode. Recognized D1 capacity errors report `INDEX_STORAGE_FULL` and retain the
active revision. Job status describes when to retry without exposing provider
error text. [D1 error documentation](https://developers.cloudflare.com/d1/observability/debug-d1/)

### Indexes beyond the original admission budgets

Migration 0012 adds an extended size record for a pCloud snapshot that exceeds
500 entries, 2,000 chunks, or 16 MiB of indexed JSON. The original bounded D1
columns retain capped summaries for existing schemas. The manifest and the new
record hold the actual counts. Large scans compute their source signature over
ordered pages and build into a separate store. They reuse unchanged note and
chunk rows and cached embedding inputs. Ordinary updates can still use the
atomic in-place delta when both indexes fit its existing budget. A delta that
outgrows that budget switches to a separately staged build.
Extended stores with an FTS row lookup can publish bounded edits to existing
notes in place when link names and original link inputs stay stable.
[Incremental publication for extended pCloud indexes](pcloud-incremental.md)

Published search and explicitly addressed reads can use extended pCloud
snapshots. Overview, tree, tag and facet requests page through published
metadata and apply separate query and response budgets.
[Bounded pCloud orientation reads](pcloud-aggregates.md)
Link reports and profile requests also page published index metadata, with
request budgets independent of index admission.
[Link reports](pcloud-link-reports.md) · [Profiles](pcloud-profiles.md)
Single-file limits and D1 capacity errors apply at any vault size. R2 upload
and indexing admission stay on their existing budgets.

### Recovery during ingestion

Cron and manual advance resume the same pCloud job and checkpoint after a
transport failure, HTTP 408/5xx, a retryable pCloud API error, or a rate limit.
Persist the retry deadline and use exponential backoff (2–128 seconds),
honoring a longer provider Retry-After.
After seven scheduled retries for the same checkpoint, the next source
failure stops automatic retries. An administrator can start a new job after
the source recovers. Already committed file checkpoints stay intact.

When an unprocessed note changes, re-observe its metadata. If the path, file
ID and parent folder ID still match and the version advanced, update only that
entry and recompute the source signature before validation. Allow up to three
such repairs per file checkpoint. A missing, moved, replaced or unstable note,
or an invalidated selective diff plan requires a full reconciliation. A
validation mismatch also requires reconciliation because staged rows may
already reference entries that moved or changed. Restart with a fresh staging
revision under the same job ID,
retire the abandoned staging revision through normal cleanup, and allow up to
two full reconciliations before requiring a new job. Both validation passes
must succeed before the active revision changes.

Job status exposes the current stage, progress, error, `retryAt` (Unix epoch
milliseconds, or null) and `sourceRecovery` (the last repair or reconciliation
reason, or null). Deployment detection also exposes the retry deadline. A job
with a retry deadline is waiting to resume. The CLI uses the server's
`retryAfterMs` to pace advance requests. A failed job records its reason and
progress. Search continues to serve the previous published index during a
rebuild. Initial builds expose no partial index.

### Remaining work

Updates that change membership or link resolution evidence still use staged
rebuilds. Targeted reconciliation for additions, deletions and subtree changes
requires more evidence from the provider feed.

Use small synthetic fixtures to verify build, search, updates, moves, deletion,
rebuild and restart behavior, including transient errors, execution budgets
and storage exhaustion. The large synthetic and hosted benchmarks are deferred.
