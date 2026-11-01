# Ingestion work budgets and coarser persistence

Status: Design adopted by the implementation follow-up; baseline evidence below
is retained for comparison. Hosted rollout remains unverified.

Implementation follow-up: [coarse ingestion persistence](coarse-ingestion.md)
adopts bounded volatile updates and coarse rebuild batches for local validation.
The measurements below remain the pre-implementation baseline.

User preference: prefer lower recurring D1 writes, accepting re-execution of
uncommitted derived work after an interruption. Losing prepared parsing/index
work is acceptable. Preserve accepted upload intent, source bytes, published
snapshots and deletion/exclusion authorization.

Review the existing fixed eight-step/20-second scheduler, per-step lease/fence/
checkpoint writes, complete scan staging and unchanged-entry progress marks.
First attribute the existing non-index writes using local workerd only. Do not
use remote D1 resources or the account's daily quota for this investigation.

The recommended proposal has two paths: ordinary bounded updates prepare in memory
and commit once; large initial/rebuild jobs persist coarser batches. Keep one
authoritative atomic publication guarded by store/snapshot/epoch and fencing.
Work that exceeds an invocation must remain restartable without publishing a
partial live index. Upload source application and asynchronous semantic work
need separate treatment; do not discard their durable intent merely to reduce
lexical checkpoints.

## Findings from native local counters

The [trigram comparison](trigram-write-comparison.md) grouped 364 writes as
non-index work. That group is not all checkpoint cost and not a fixed cost
independent of vault size. A purpose-labeled native D1 measurement now separates
the work. It uses the same 100-note/200-chunk plus attachment fixture and full
production admission/tick/status flow. One attributed run per index variant
cross-checks the preceding three-repeat totals. It is not a measurement of the
proposed runner.

[Raw purpose-level counters and source provenance](../measurements/2026-11-01-ingestion-write-breakdown.json).

| Write purpose                                            | Initial build, FTS + native | One-note body update, FTS + native | One-note deletion, FTS + native |
| -------------------------------------------------------- | --------------------------: | ---------------------------------: | ------------------------------: |
| Full observed list inserted into `ingestion_entries`     |                         202 |                                202 |                             200 |
| Entries marked unchanged                                 |                           0 |                                100 |                             100 |
| File marked processed                                    |                         101 |                                  1 |                               0 |
| Lease acquisition                                        |                         411 |                                  9 |                               6 |
| Lease/publication guards                                 |                         413 |                                 10 |                               7 |
| Checkpoint/state updates                                 |                         822 |                                 18 |                              12 |
| Search indexes                                           |                         404 |                                  4 |                               4 |
| Other metadata/preparation/admission/reclamation records |                       1,415 |                                 24 |                              17 |
| Total                                                    |                       3,768 |                                368 |                             346 |

The body update writes 302 rows for full-list staging and unchanged marks:
82.1% of its 368 writes. Lease/guard/checkpoint writes are 37 rows (10.1%).
There are also two prepared-delta writes and one processed mark; prepared data
can be discarded/recomputed for the small path. Changed source-reference and
revocation metadata still have to be committed.

For initial creation, 1,646 lease/guard/checkpoint writes are 43.7% of the total;
the nine-checkpoint small update and 411-checkpoint initial build need different
optimization priorities. Simply increasing the Cron's eight-step loop bound
does not remove any of those per-step saves. Batching the same SQL without
eliminating duplicated control writes also does not reduce row-write usage.

## Recommended execution paths

### A. Bounded ordinary update: keep preparation volatile

Use for ordinary updates/removals that fit the calibrated preparation, I/O and
publication budgets. The first release can limit this path to lexical
publication with optional semantic follow-up; explicit mandatory embeddings
remain on the existing durable readiness path until separately designed.

1. Perform #43's read-only detection before job/lease admission. A completed
   unchanged probe remains zero writes. Missing parent, forced rebuild or
   incompatible data select the large-build path explicitly.
2. Retain one durable request/job identity and parent store/snapshot/epoch,
   processing policy and writer contract. The request can still be polled and
   acknowledged even though fine-grained progress is volatile.
3. Acquire one lease for this invocation, not for each conceptual substep.
   Read a complete bounded R2 manifest and the needed published observations and
   index data. Keep the manifest in memory: no `ingestion_entries` rows and no
   processed marks for unchanged sources. The published observations already
   provide the reuse evidence.
4. Prepare changed notes/chunks through shared core. Keep the typed prepared
   delta and SQL plan in memory; do not serialize `prepared_deltas` just to read
   it back before publication. Read the target catalog once within its budget
   and reuse that captured data. Do not call the current full preparation twice.
5. Stage changed bytes in immutable, digest-qualified R2 locators, for example
   `<vault>/<store>/.updates/<job>/<digest>/<path>`. Reusing only
   `<job>/<path>` across fresh attempts with different source samples would let
   a delayed attempt overwrite newly published bytes. Same-key replays must
   imply the same verified content. Keep the owning job/prefix so bounded,
   reference-aware GC can discover unreceipted orphans after a crash without
   per-object preparation receipts.
6. Revalidate complete source membership, version/ETag/size/time, current policy
   and parent identity under the existing sampled-manifest rules. Prepare every
   SQL statement before starting the transaction; no external I/O inside it.
7. In one D1 `batch`, enforce an aborting lease/parent guard; apply the delta,
   source/observation references, link changes, optional vector invalidation and
   durable work; advance publication and mark the job complete together. A lost
   response is resolved from durable completion, not a second publication.

A process interruption discards the entire invocation's uncommitted manifest
and derived preparation. The next invocation starts preparation again under a
new token, reads current source state and reuses only verified published data.
This deliberately trades repeated reads/parsing/R2 work on failure for fewer
D1 writes on success. No worker-local cache is authoritative.

If a bounded candidate fails admission, choose the durable path before live
mutation. An exhausted wall budget during preparation may discard and defer
work; do not spill progress on every internal function boundary. Repeatedly
selecting a path that cannot complete is not acceptable: identify oversized or
incompatible work before parsing where possible, and select durable preparation
or an explicit budget error. Do not retry or full-rebuild the whole vault in a
tight loop.

This is not just a larger loop around `advance()`: existing substeps read back
rows written by prior checkpoints. Refactor preparation to accept an explicit
in-memory manifest/catalog/delta rather than pretending uncommitted SQL has
already become visible. Keep portable parsing/change/link rules shared with
local; the cloud adapter owns leases, R2 observations and SQL batching.

### B. Initial/rebuild/oversized work: durable data, coarse progress

Keep a separately staged physical store and one final active-pointer switch.
Never apply a large live delta in several independently visible transactions.

- Process an admitted batch of files or chunks, then commit its derived rows
  and its cursor/counters together with one guard. Take one lease per invocation;
  every batch commit still verifies that token and expected checkpoint.
- Reuse staged `sources`/observations and batch cursors as completion evidence
  where safe, avoiding a second per-file processed flag for the same fact.
  Missing/mismatched evidence causes replay; size/mtime alone cannot authorize
  reuse. Complete membership validation remains required before publication.
- Share work within cheap homogeneous phases. Phase boundaries may require a
  commit before downstream reads; do not force all phases into a single batch
  or invent read-after-write visibility for buffered statements.
- Start a parser batch conservatively; increase file count only after CPU and
  memory profiling. Benchmark FTS batches of 1/8/32/64 chunks and manifest/link
  work separately. Those are experiment points, not new defaults or platform
  limits. Use byte and SQL-plan budgets alongside count caps.
- A crash loses only the last uncommitted batch. Replaying deterministic staged
  writes must not duplicate rows or publish stale data. Changed source/policy
  can invalidate and abandon the target store; that loss of derived work is
  accepted. Collection remains scoped to owned, unreferenced objects/stores.

### Work that retains durable intent

Do not discard upload manifests, scoped deletions or staged uploaded bytes: an
accepted upload may no longer have a connected client. Initially preserve the
existing source-application protocol and its conditional writes; coarsening R2
source-application receipts needs its own idempotency/race tests.

Keep asynchronous semantic generation/work identities and content versions.
Vector receipts are not query readiness. Optional semantic lag remains explicit;
`requireEmbeddings` must not silently publish a lexical-only snapshot.

## Work budgets and plan feasibility

Use a work governor to choose the largest _validated_ batch that fits all
dimensions. Check before starting another expensive unit, with time reserved
for validation and commit. The unit caps are phase-specific; the budget is
not just eight arbitrary substeps or elapsed wall time.

| Dimension | Selection criterion                                                                                                                                                                                                      |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CPU       | Profile representative and large synthetic inputs per invocation type; maintain headroom below that plan's CPU limit. Wall time is not CPU time. There is no assumption of an in-handler remaining-CPU meter.            |
| Memory    | Bound source buffers, prepared data, manifest/catalog and SQL serialization together; account for concurrent requests sharing an isolate. Do not hold the entire raw vault in memory.                                    |
| D1        | Bound statement bytes, each query's parameters, prepared-plan bytes, rows read/written and number of D1 requests. A `batch()` counts as one request for the per-invocation query limit but still bills all changed rows. |
| R2        | Bound pages/operations and observed bytes; final-page membership must be complete. Huge excluded prefixes need an explicit bounded continuation/error path.                                                              |
| Replay    | A failed small update repeats its preparation; a large job repeats at most the last admitted batch. Avoid repeated whole-build retries on budget failures.                                                               |

Verified 2026-11-01: current Workers docs list Free HTTP **and Cron CPU as
10 ms**, memory 128 MB; Cron wall time is 15 minutes. D1 docs list 50 D1 queries
per Free invocation, 100 bound parameters and 100 KB SQL per statement; a D1
batch counts as one query against that invocation limit. These are platform
ceilings, not recommended batch sizes. Keep existing smaller application caps
unless measurement justifies changes. The existing 80-statement/512-KiB delta
admission is also not proof of Free CPU feasibility.

This is a material unresolved gate: fewer D1 writes do not prove that a larger
in-memory batch fits 10 ms. Earlier successful over-budget samples may have
used the platform's occasional CPU flexibility; they are not an operating
guarantee. Profile locally first. Perform a small hosted CPU validation only
with explicit available quota/budget later; no plan change or remote trial is
included in this review. If even the smallest required preparation does not
fit, reduce the CPU work/change the preparation architecture or state the plan
constraint honestly; do not increase batching and call it Free-compatible.

References: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/),
[atomic D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).

## Failure and API behavior

- Keep job ID/checkpoint replay protection. One advance now advances one
  admitted work batch, potentially several files/chunks, rather than exactly
  one old microstep. Status exposes committed batch progress; volatile
  preparation may show no count advance until completion. No D1 heartbeat or
  per-file progress write is added for a progress bar.
- Keep atomic completion/publication so a committed update survives a lost
  reply. A failed guard or incomplete source validation never exposes staged
  or mixed live rows. Deleted IDs remain inaccessible after publication.
- Daily quota exhaustion is not fixed by retries/checkpoints. Stop synchronous
  retry loops on an identified quota error; keep the last durable job and old
  snapshot for later recovery. The failed D1 call may also prevent recording a
  new error/backoff row. Do not depend on such a write succeeding. Rate-limit
  errors and CPU/schema incompatibility need distinct sanitized outcomes.
- For large batches keep a bounded actual-failure retry count; do not spend
  attempt writes on every item/heartbeat. Persist errors only on state change
  when D1 is available, and preserve #43's transient, content-free console logs.
- Fence runner upgrades. Quiesce/revoke old scan writers and version the new
  execution contract; it is acceptable to discard unpublished scan preparation.
  Preserve committed uploads and their source application intent. Do not let
  an old binary accept a new work-batch cursor as its old per-item checkpoint.

## Delivery and acceptance proposal

1. **Attribution (this review):** record native purpose-level writes for current
   and candidate indexes, matching earlier totals with no remote D1 use.
2. **Bounded update path:** refactor shared prepared-delta input, keep a complete
   bounded manifest in memory, remove per-file scan/reuse/prepare receipts from
   the ordinary path, and commit atomically once. Integrate after #43 detection.
3. **Coarse large-build batches:** replace per-item saves with batched derived
   rows plus one cursor/guard; profile the work governor separately by phase.
   Native trigram adoption/search-quality work is a separate prerequisite or
   parallel decision; batching does not silently alter lexical semantics.
4. **Fault/scale validation:** 1/10/many changed notes; small and near-budget
   inputs; crash before/after R2 PUT, before/after SQL commit, lost reply,
   duplicate Cron/advance, expired lease, ABA publication, direct edits, deletion,
   exclusions, same-byte rewrites, large-prefix continuation, quota errors,
   migration and reference-safe GC. Validate replay amplification as well as
   successful-run writes. No real private vault fixture.

Provisional _engineering targets_, not measured results or capacity guarantees:

- Completed unchanged probe with no maintenance: zero D1 writes, as #43.
- The exact historical body-update/deletion fixture with FTS + native trigram:
  **at most 64 writes** per successful ordinary job, including admission,
  fences, completion, source refs, indexes and GC bookkeeping. Rename/title/link
  fan-out and larger changes must be reported separately, not forced into this
  target by dropping work.
- Historical initial 100-note/200-chunk fixture with dual indexes:
  **at most 2,400 writes**, down from 3,768, while no partially built index is
  served. A lower stretch target follows actual parser/batch profiling.
- Exceeding a work budget preserves safety and reports the chosen path/error;
  repeated failures must not cause unbounded reconstruction or retry writes.
- No rise in ordinary read cost that simply trades the write problem for a
  read-quota problem. Measure R2 operations, CPU and end-to-end delay separately.

The initial target follows the observed 1,646 control writes available for
coarsening; the small-update target requires removal of the 302 whole-manifest
staging writes, not just less frequent checkpoints. None of the new target
numbers is claimed achieved by this proposal.

## Reproduction

From `packages/cloudflare`:

```sh
node --import tsx scripts/benchmark-trigram.ts <report.json> 1 historical --write-breakdown
node ../../node_modules/typescript/bin/tsc -p tsconfig.trigram-benchmark.json
```

The additional local wrapper labels only fixed SQL purposes and returns counts;
it emits no source text, paths, SQL values, raw exception/provider responses or
credentials. Purpose totals are independently reconciled with the prior
comparison counters on every local request. Report reads, migrations and
synthetic R2 mutations remain outside the measured operation totals. CPU and
peak memory remain unmeasured. No production checkpoint algorithm is changed.
