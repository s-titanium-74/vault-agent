# Coarse ingestion persistence

Status: implemented and locally validated. This adopts the two-path
[proposal](ingestion-work-budget-proposal.md); remote capacity remains unverified.

The subsequent [shared native index](../../phase-1-retrieval-foundation/specifications/native-trigram.md)
supersedes ordinary-gram persistence and gram-count budgets described below.
Current native publication bounds serialized lexical bytes instead. The local
results in this document remain the preceding `f01ff7f` comparison.

Ordinary compatible updates prepare a bounded complete manifest, published
catalog and delta in invocation memory. Admit at most eight changed observations
including removals, and 128 KiB of changed source bytes; retain the existing 500-entry, 2,000-chunk,
16-MiB catalog and 80-statement/512-KiB/8,000-gram publication limits. Limit each
manifest pass to eight 100-object pages and use a 10-second preparation deadline.
Exceeding these admission limits selects durable preparation before live writes.
Missing observations, forced rebuilds, incompatible schemas/models and mandatory
embeddings keep the durable path. Optional semantic work retains durable inputs.

No full-list work rows, unchanged processed flags or prepared-delta receipts are
written on the ordinary path. Use the shared portable preparation/link rules.
Changed immutable R2 objects include the content digest in their job-owned key;
an old attempt cannot overwrite different bytes from a later attempt. Discover
unreceipted objects through the existing owned-prefix, reference-aware GC.
Re-list and validate complete membership/observations before one fenced D1
transaction publishes data, parent store/snapshot/epoch and job completion.
An interrupted invocation loses its preparation and repeats it after lease expiry.
After three interrupted attempts, atomically fail that job and disable volatile
preparation for the same physical store/policy. The next job uses durable work;
a rebuild or policy change permits a new volatile trial. This prevents repeated
whole-update volatile replay under an unsuitable budget. Per-batch attempts
still bound durable work; pathological hosted CPU feasibility remains unresolved.

Large jobs commit derived rows and a cursor together. File preparation batches
at most two entries and 32 KiB of observed bytes (one larger entry still uses the
existing per-file admission). File cursors replace redundant processed flags.
Lexical/link batches contain at most 16 rows with bounded text/serialized bytes;
lexical batches also cap generated grams. These are conservative application
caps, not CPU feasibility claims. A phase commits before its dependents read it.
Cron may execute up to four batches under one invocation lease, checking fencing
at every commit and releasing the lease on return. HTTP advance remains one batch.
Status counts represent committed batches, not each parsed file in memory.

Accepted uploads and conditional source application remain durable and unchanged.
Mandatory embeddings retain visibility-gated publication. Runtime quota errors
must not trigger synchronous retry/error-write loops. Old published data remains
readable; there is no partial live publication or fine-grained progress heartbeat.

Migration 0006 revokes old active scan leases and rejects new scans from the old
runner contract. Preserve upload intents, source bytes and published stores.
Apply with old readers/writers quiescent; no mixed-version rollout or binary-only
rollback. Unpublished scan preparation may be discarded.

Local tests validate native D1 writes, read/I/O amplification, atomic rollback, source
and publication races, lease loss, interruption/replay, source deletion, upload
recovery, semantic behavior and migration fencing. Keep lexical semantics and
production ordinary trigrams unchanged. Native-trigram comparisons remain test
variants; CPU/peak-memory and hosted-plan feasibility require separate evidence.

## Local results (2026-11-01)

The same driver and two synthetic corpora as the preceding trigram comparison
ran four index variants three times each: 24 isolated local runtimes and 72
operation phases. A further four-runtime, 12-phase attribution pass reconciled
purpose totals and measured actual D1 requests per invocation. All runtimes were
disposed; no remote binding, resource or account quota was used. Reports include
runtime versions, production/helper/migration hashes and bundle provenance.

For the historical 100-note/200-chunk plus SVG fixture, native D1 rows written
were identical across all three repetitions:

| Index configuration                            | Initial build before → after | One-note body update before → after | One-note deletion before → after |
| ---------------------------------------------- | ---------------------------: | ----------------------------------: | -------------------------------: |
| Existing production unicode61 + ordinary grams |              23,980 → 22,499 |                           502 → 163 |                        458 → 138 |
| Test-only unicode61 + native trigram           |                3,768 → 2,287 |                            368 → 29 |                         346 → 26 |

The ordinary production update drops 67.5% of writes; deletion drops 69.9%.
Whole-list staging, unchanged flags and prepared-delta receipts are absent on
the bounded path. Index writes themselves remain unchanged: the historical
production initial index still accounts for 20,616 writes. This change therefore
does not solve ordinary-gram amplification, and does not adopt a new tokenizer.
The test-only dual-index configuration meets the proposal's ≤64 ordinary-update
and ≤2,400 initial-build targets. Those are fixture results, not vault capacity.

Logical checkpoints drop from 411 to 81 for initial creation, and 9/6 to one
for the body update/deletion. Actual historical D1 requests per invocation peak
at 25 during building and 18 during either update, including driver-triggered
Cron maintenance; SQL statements within a batch are not separate D1 requests.
This establishes only the measured synthetic lexical workload's request counts,
not all semantic/maintenance workloads or CPU feasibility.

Reads also decline: historical production update 13,432 → 11,143 rows and
deletion 44,050–44,055 → 41,809; the dual-index update is 3,344 → 1,050 and deletion
3,698 → 1,452. Update/deletion R2 GET/PUT/LIST counts remain unchanged. Large
fallback candidates can pay for a bounded speculative manifest/catalog before
durable preparation; missing observations select durable work before that LIST.
Re-execution after interruption intentionally repeats reads/parsing/R2 staging.

Cloudflare's 94 local tests and the root suite's 662 tests pass. New coverage
includes volatile and full-build interruption, digest-key replay with changed
source bytes, D1 quota without error-write retries, full membership revalidation,
lease/ABA epoch loss, duplicate advances, lost commit response, oversized source
admission, one Cron lease across batches and migration fencing. Existing tests
retain publication rollback, stale-ID revocation, cross-note/link parity,
optional/mandatory embeddings, retention and unchanged reconciliation coverage.
Production and benchmark strict typechecks, root typecheck and lint pass.

Artifacts: [repeated native counters and before/after comparison](../measurements/2026-11-01-coarse-local.json),
[purpose attribution and invocation request maxima](../measurements/2026-11-01-coarse-attribution.json).

Reproduce from `packages/cloudflare`:

```sh
node --import tsx scripts/benchmark-trigram.ts <all.json> 3
node --import tsx scripts/benchmark-trigram.ts <attribution.json> 1 historical --write-breakdown
node ../../node_modules/typescript/bin/tsc -p tsconfig.trigram-benchmark.json
node node_modules/vitest/vitest.mjs run --config vitest.config.ts --maxWorkers=2
```

Wall durations are recorded separately; CPU and peak memory remain null. Local
workerd success is not evidence that this fits a hosted Free CPU budget. No
deployment, remote D1 test, plan change or hosted capacity claim is included.
