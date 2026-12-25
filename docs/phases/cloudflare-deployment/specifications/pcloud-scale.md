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

For discovery, validation and publication confirmation, the Worker requests
`listfolder` with `recursive=1` at an explicit include root (the vault root
for `.`). Ancestors use direct listings so unrelated subtrees stay private.
This works with diff disabled. Each pass fetches fresh metadata and commits
the subtree, including per-folder confirmation counts, in one fenced checkpoint.
The recursive attempt is bounded to 4 MiB, 10,000 entries and 1,280 child folders
plus admitted notes combined to limit D1 work. On overflow or a missing path
for a pinned path selector, the Worker discards the attempt and lists direct
children, queuing descendants for resumable scans.
Malformed or incomplete trees cannot authorize publication. Repair keeps
direct listings. Unchanged scans finish at planning. When publishing, both
confirmation passes must independently match the planned versions and count before
publication. The Worker batches each folder's version checks in D1.
Duplicate IDs and paths fail closed. Discovery skips subtrees
outside the configured include prefixes. No incomplete response can authorize
deletion. The provider documents no pagination parameter for `listfolder`.
Each response is limited to 4 MiB. An oversized direct listing blocks the scan with
`SOURCE_FOLDER_TOO_LARGE`; reduce the folder's direct children before retrying.
The preceding publication stays available. Temporary transport failures and
rate limits preserve the job and trigger capped backoff. The local adapter
and live guidance and attachment reads continue to use their existing paths.
[pCloud listfolder API](https://docs.pcloud.com/methods/folder/listfolder.html)

### Compact folder checkpoints (#118)

Discovery uses the existing `ingestion_entries` record as the sole per-note
work record. The adapter checks prior paths sharing a provider file ID through
an index on that record. Core rejects duplicate file IDs within the current
folder. The folder queue and manifest rows still commit together behind the
job lease. An incomplete traversal cannot remove published notes.

Each validation or publication checkpoint compares its complete folder
observation against the existing manifest. Core compares each note's path,
kind, provider version, size and timestamp. The adapter commits only the
verified note count with the completed folder, using the existing work table.
The final count must match the manifest after the queue drains. Each path can
be counted only in its own parent folder, and the queue preserves unique
folder paths and provider folder IDs. Previous checkpoints that wrote
individual confirmation rows remain readable during rollout. There is still
a new provider observation for each confirmation pass.

The staged repair pass retains its complete changed-membership evidence
because repair needs individual paths and versions. Both confirmation passes
still run after repair. The new format changes only the representation of
discovery and completed confirmation observations. It leaves folder checkpoint
size, providers, publication fences and cleanup ownership in place.

Apply migration `0023_pcloud_ingestion_file_id.sql` before deploying this
Worker. It adds an index to the existing D1 work table. No additional storage
service is required.

#### Synthetic comparison

Four Miniflare runs used the same 24-note vault, four note subfolders, lexical
mode and a complete scan with cursor polling disabled. Each run published an
initial index, repeated the scan, edited one note, and moved and deleted a
note after validation began. Every run retained the previous publication
during repair and converged on the same final paths. Retrying an already
committed checkpoint incurred one read and zero writes in all four runs.

Measurements use D1 `rows_read` and `rows_written` from the binding metadata.
Each cell shows **reads / writes / elapsed ms**. Elapsed time is summed from
local Worker requests within the phase and varies between runs. These are
single local runs and do not measure hosted latency or migration cost.

| Scenario and phase                         |    Previous scanner |         Counts only |    Entry reuse only |            Combined |
| ------------------------------------------ | ------------------: | ------------------: | ------------------: | ------------------: |
| Initial · scan                             |     162 / 224 / 224 |     138 / 224 / 219 |     138 / 152 / 285 |     138 / 152 / 241 |
| Initial · planning and preparation         |   743 / 707 / 1,422 |   743 / 707 / 1,361 |   743 / 707 / 1,396 |   743 / 707 / 1,303 |
| Initial · validation                       |     186 / 128 / 189 |      168 / 56 / 186 |     192 / 128 / 175 |      168 / 56 / 151 |
| Initial · publication                      |     194 / 134 / 184 |      176 / 62 / 182 |     200 / 134 / 187 |      176 / 62 / 144 |
| Unchanged · scan                           |     162 / 224 / 166 |     138 / 224 / 173 |     138 / 152 / 189 |     138 / 152 / 162 |
| Unchanged · planning and preparation       |         58 / 5 / 26 |         58 / 5 / 37 |         58 / 5 / 30 |         58 / 5 / 27 |
| One edit · scan                            |     164 / 224 / 156 |     138 / 224 / 172 |     138 / 152 / 177 |     139 / 152 / 157 |
| One edit · planning and preparation        |      416 / 42 / 123 |      414 / 42 / 141 |      414 / 42 / 144 |      416 / 42 / 119 |
| One edit · validation                      |     188 / 128 / 175 |      168 / 56 / 178 |     192 / 128 / 169 |      170 / 56 / 168 |
| One edit · publication                     |     373 / 145 / 178 |      353 / 73 / 202 |     377 / 145 / 190 |      355 / 73 / 186 |
| Move and delete · scan                     |     164 / 224 / 151 |     139 / 224 / 192 |     138 / 152 / 185 |     138 / 152 / 141 |
| Move and delete · planning and preparation | 1,268 / 873 / 1,982 | 1,259 / 873 / 2,081 | 1,264 / 873 / 3,243 | 1,264 / 873 / 1,616 |
| Move and delete · validation               |     300 / 224 / 349 |     291 / 107 / 340 |     304 / 224 / 931 |     289 / 107 / 274 |
| Move and delete · repair checkpoints       |   1,272 / 207 / 397 |   1,192 / 191 / 434 |   1,264 / 207 / 494 |   1,184 / 191 / 311 |
| Move and delete · publication              |     192 / 131 / 195 |      175 / 62 / 197 |     197 / 131 / 725 |      174 / 62 / 163 |
| Unchanged · cleanup                        |       346 / 55 / 28 |       348 / 55 / 26 |      252 / 31 / 287 |       252 / 31 / 20 |

Entry reuse removed 72 writes from unchanged discovery, including the prior
work-table index updates. Folder counts removed 72 writes from each
confirmation of a 24-note inventory. Combining both changes saved work
during unchanged and changed scans. Unchanged scans complete at planning and
therefore have no confirmation or publication checkpoints. Cleanup measured
retirement of the same completed unchanged job. Each repair listed 30 folders
and fetched one original body from the point of the injected move and deletion
through publication.

The comparison isolates scanner changes. In a separate run with the daily
cleanup budget, parent lookup index and synchronization telemetry enabled,
unchanged discovery used 139 reads and 152 writes in 145 ms. Planning added
61 reads and five writes in 24 ms. Retirement of that job took three ticks,
554 reads and 40 writes in 88 ms, including budget accounting. The repair
still used 30 folder listings and one body download. Run the
`pcloud-scan-compact.test.ts` Worker test with `VAULT_AGENT_SCAN_METRICS=1`
to repeat the integrated measurement.

Each folder remains one fenced checkpoint. The confirmation count combines
its note proofs into one committed field. Batching several provider folder
listings into one fenced checkpoint would increase the amount of work retried
after failure and was outside the measured variants. Each individual folder
already has its own 4 MiB response budget.

### Change detection

Scheduled pCloud scans check the account cursor by default. A complete folder
observation establishes the baseline. A bounded page of verified note changes can use selective reconciliation on an
extended store. The Worker falls back to complete observation if it cannot
verify membership, source versions, link evidence or event coverage.
[pCloud change detection](pcloud-diff.md)

## Index construction

Keep the active publication while a replacement builds. Initial builds and
forced rebuilds can read up to four consecutive Markdown notes in the same
parent folder per file checkpoint, with at most 2 MiB of source bytes total.
Each batch resolves the parent from the configured root twice using fresh,
complete listings, once before and once after the downloads. Both observations
must match each requested path and its planned provider version (file ID,
parent ID, hash, size and modification time). Share only that checkpoint's
folder listings. The discovery scan provides expected versions, and retries
and later checkpoints take fresh observations. Reject incomplete listings.
On a batch revision conflict, retry in single-file mode so the existing
file repair or full reconciliation can identify the affected entry.
A temporary failure leaves the entire current file checkpoint pending and
keeps all prior commits. A retry reads one file at a time until it advances
the pending checkpoint, so a slow batch can make progress within the deadline.
Both full validation passes still gate publication.
If a complete scan and both confirmation passes find zero admitted notes,
publish an empty snapshot.

Reuse the verified SHA-256 and validated UTF-8 Markdown returned by the
pCloud adapter when preparing index rows. The source byte limit, NUL and
malformed UTF-8 rejection, and expected digest check still apply.
For pCloud, a serialized note row may use up to 1 MiB and an individual
serialized chunk up to 256 KiB. Migration 0016 stores larger note JSON in a
companion table so existing rows and their foreign keys need no rewrite.
Apply migration 0016 before deploying the Worker. A store containing large
note rows requires a Worker that reads the companion table.
Chunk inserts bind at most 512 KiB of UTF-8 JSON and 128 chunks per note per
checkpoint. Each transaction commits the chunk rows and the next offset
together. A resumed download must match the original provider observation
and content digest before the Worker prepares and writes the next page. A
change during a partial write restarts reconciliation with a fresh staging
revision and leaves the active index searchable. The file is counted as
processed only on its final checkpoint. Unchanged chunk rows from the
published index are copied in pages of at most 128 rows.

The atomic delta keeps its existing publication budget. Changed notes that
would exceed the delta's serialized input or row budget go through a staged
rebuild. Both publication validation passes apply to these builds. A job
reports `INDEX_NOTE_ROW_TOO_LARGE` or `INDEX_CHUNK_ROW_TOO_LARGE` if the
corresponding individual limit is exceeded, without logging the path or
body. After reducing the input that exceeds the individual limit, start a
new indexing job. A transient interruption resumes from the last committed
offset within the existing retry policy.
[D1 platform limits](https://developers.cloudflare.com/d1/platform/limits/)

Write lexical rows for up to 16 pCloud chunks per checkpoint, with the existing
64 KiB text budget. Full semantic
builds prepare up to four inputs at a time within
the existing per-input and batch byte limits. Persist newly generated cache
values and vector receipts in separate checkpoints. Advance the vector cursor
only after each vector in the batch is visible through search. Preserve
optional semantic failure and strict publication behavior. Resume an in-flight
build from its existing chunk and vector cursors and receipts.
Full pCloud builds stage a D1 lookup of stems, titles and aliases in bounded
pages, and resolve links for up to eight notes per checkpoint. See the
[bounded construction checkpoints](pcloud-build-batches.md) for the batching
limits and synthetic comparison. Link resolution reads only each note's exact Markdown target paths and
the first two distinct candidate IDs per linked name, which is sufficient to
detect ambiguity. Core retains path normalization and resolution precedence.
Every note remains a link target candidate. When resolution leaves the
stored link fields unchanged, commit only the link cursor. Legacy rows that
need their original link inputs restored are still updated.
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
notes in place when their paths, titles and aliases stay stable. Changed links
in those notes are resolved within fixed lookup limits.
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

A job that exhausts these reconciliations fails with
`SOURCE_REVISION_MISMATCH`. The source kept changing, so Cron starts a new job
by itself after 5 minutes, then 30 minutes, 2 hours, and every 6 hours while
consecutive scheduled jobs keep failing this way. The intervals bound D1
writes when a source never settles. The count and deadline are saved with the
failed job, and a completed job ends the sequence. An older failed job without
a deadline is due at once. A manual index or reindex starts immediately. Ticks
before the deadline make no source request and log `deferred` with the job's
`errorCode`. Other permanent source and index limit failures still require an
administrator to start a new job, and their ticks log the same field.

Job status exposes the current stage, progress, error, `retryAt` (Unix epoch
milliseconds, or null) and `sourceRecovery` (the last repair or reconciliation
reason, or null). Deployment detection also exposes the retry deadline. A job
with a retry deadline is waiting to resume. The CLI uses the server's
`retryAfterMs` to pace advance requests. A failed job records its reason and
progress. Search continues to serve the previous published index during a
rebuild. Initial builds expose no partial index.

### Remaining work

The [selective event path](pcloud-selective-events.md) can verify small
additions, replacements and deletions. Subtree changes and ambiguous moves
still need full observations. Membership changes discovered by a full scan
and changes that can affect links in other notes still require staged rebuilds.

Use small synthetic fixtures to verify build, search, updates, moves, deletion,
rebuild and restart behavior, including transient errors, execution budgets
and storage exhaustion. The [local 10,000-chunk trial](pcloud-scale-validation.md)
passed. The hosted 50,000-chunk benchmark remains pending.

### Synthetic ingestion measurements (#104–#106)

The Worker test used one folder two levels below the root, four sibling notes
and one outgoing link to a note with no outgoing links. The baseline was
`5d85464`. Both runs used local Miniflare and the same synthetic pCloud
responses. Times are elapsed milliseconds for one run per operation. The
total includes time between checkpoint requests in the test harness.

| Stage                    | `listfolder` before → after | `getfilelink` / downloads before → after | Initial build ms | Forced rebuild ms |
| ------------------------ | --------------------------: | ---------------------------------------: | ---------------: | ----------------: |
| Discovery                |                       3 → 3 |                            0 / 0 → 0 / 0 |        108 → 105 |           90 → 92 |
| Planning                 |                       0 → 0 |                            0 / 0 → 0 / 0 |          27 → 25 |           32 → 31 |
| Files                    |                      24 → 6 |                            4 / 4 → 4 / 4 |         168 → 67 |          161 → 73 |
| Chunks                   |                       0 → 0 |                            0 / 0 → 0 / 0 |          42 → 43 |           42 → 39 |
| Links                    |                       0 → 0 |                            0 / 0 → 0 / 0 |        144 → 138 |         124 → 139 |
| Counting                 |                       0 → 0 |                            0 / 0 → 0 / 0 |          64 → 61 |           47 → 63 |
| Validation               |                       3 → 3 |                            0 / 0 → 0 / 0 |         94 → 103 |           80 → 82 |
| Publication confirmation |                       3 → 3 |                            0 / 0 → 0 / 0 |         98 → 100 |           78 → 83 |
| Total                    |                     33 → 15 |                            4 / 4 → 4 / 4 |        864 → 764 |         775 → 727 |

Each operation reduced UTF-8 decodes and SHA-256 calls on the original body
bytes from eight to four apiece. The link stage reduced `notes` updates from
four to one. The serialized notes, chunks and lexical search results matched
across both variants and both operations, including body, content hash and
resolved links. The test reports aggregate counts and timing when
`VAULT_AGENT_MEASURE_PCLOUD=1`. These timings describe the local fixture.

### Synthetic large-note measurements (#108)

The local Miniflare test used a 645,841-byte Markdown file and a small link
target. The large note produced a 639,160-byte prepared note row before link
resolution and 441 chunks with 2,124,420 bytes of serialized chunk JSON. The
test verified the complete Markdown and the indexed source digest, every chunk
row, the resolved link, and lexical search after publication. The full note
request used the existing `allowLarge=true` option.

| Operation                       | D1 rows written | Rows in file stage | File requests | File-stage wall time | Slowest file request |
| ------------------------------- | --------------: | -----------------: | ------------: | -------------------: | -------------------: |
| Initial build with resume       |          60,316 |              1,374 |             8 |               322 ms |                65 ms |
| Forced rebuild                  |          60,316 |              1,374 |             7 |               235 ms |                44 ms |
| Incremental update with re-edit |          60,736 |              1,714 |             9 |               342 ms |                61 ms |

The row counts sum local D1 `meta.rows_written` for Worker requests, including
index writes and checkpoint metadata. The initial run includes a replayed
request and recovery from an expired lease. The update run includes abandoned
staged rows after an edit during the first attempt at replacement. The times
are local wall-clock measurements around Worker requests, including simulated
pCloud and D1 I/O. Hosted latency and Worker CPU time remain unmeasured. To
repeat the measurement, run the following from the repository root.

```sh
VAULT_AGENT_MEASURE_PCLOUD=1 npm run test --prefix packages/cloudflare -- test/pcloud-large-note.test.ts --reporter=default --silent=false
```

### Reproducible scale validation

The optional [scale harness and hosted runbook](pcloud-scale-validation.md)
cover actual chunk counts, publication, restart, search latency, source edits,
and rebuild. The local harness simulates service behavior and records
local timing and operation counts. The hosted run measures Cloudflare CPU,
storage, and service usage.
