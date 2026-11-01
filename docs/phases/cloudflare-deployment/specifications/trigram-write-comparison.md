# Local trigram write comparison

Status: Historical experiment completed before native format adoption. The
[shared native implementation](../../phase-1-retrieval-foundation/specifications/native-trigram.md)
now uses normalized native trigram in both local SQLite and D1. Counts below
retain their original pre-coarsening baseline and experimental semantics.

Result: Native trigram materially reduces locally reported D1 writes. The
historical 100-note/200-chunk initial build falls from 23,980 to 3,566 writes
(85.1% reduction). Retaining unicode61 FTS alongside native trigram costs 3,768
writes (84.3% reduction). All figures repeat identically across three fresh
instances. No remote D1 operations or account quota were used.

## Method

Compare native D1 `meta.rows_written` inside local Miniflare/workerd only. Do
not create remote resources, call remote D1, or spend the account's daily quota.
Keep parsing/chunking, note/source storage, publication, leases, checkpoints and
input ordering fixed. Count initial creation, one-note update and deletion.

Variants:

- `current`: existing unicode61 FTS plus one ordinary row per distinct
  chunk/trigram, including the composite primary-key index.
- `fts-only`: unicode61 FTS without the ordinary gram rows; a control showing
  the cost of removing substring candidates without replacement.
- `native-only`: replace unicode61 with FTS5's native trigram tokenizer and
  suppress the ordinary gram writes.
- `fts-plus-native`: retain unicode61 and add a separate native trigram FTS
  table, suppressing ordinary gram writes. This preserves both index types but
  does not implement a new combined retrieval/ranking policy.

Use both the historical 100-note bilingual capacity fixture (1,521 bytes per
note, 200 chunks) and a second synthetic corpus with more varied paragraphs.
Both contain real Markdown line breaks. Generate public-safe text and prepare
chunks with the shared portable core. Repeat each fresh database three times.
Include a small focused Japanese search probe, separate from write counters.

The experimental binding wrapper rewrites only FTS creation and ordinary gram
mutations, and duplicates FTS writes for the dual-index variant. Suppressed gram
mutations become zero-row SELECTs with identical bound-parameter counts, so the
production checkpoint/batch structure is retained. The production code still
computes gram arrays: this compares storage writes, not optimized CPU. Use the
native metadata counters as reported by local D1, without manually estimating
hidden FTS work or assuming one INSERT means one write. Categorize counts
by ordinary grams, unicode61 FTS, native trigram FTS and other orchestration.

Record index-operation subtotals and full ingestion totals. Run direct index
integrity/membership checks and note/chunk revocation checks after update and
deletion. Inspect the counter boundary: migrations, direct synthetic R2 writes,
report reads, and separate search probes are outside the ingestion totals.
Return measurements through the local harness response, without D1 telemetry
receipt writes. Keep R2 operation counters, wall time and CPU distinct; CPU and
hosted validation remain unmeasured. Clean every local runtime after each run.

Native FTS substring/phrase matching differs from the current 30%-overlap gram
candidate algorithm. Native MATCH cannot serve one/two-character queries; a
LIKE fallback may scan rows. A lower write count does not establish search
quality, identical ranking, deployed D1 billing, or capacity guarantees.

References: [SQLite FTS5 trigram](https://www.sqlite.org/fts5.html#the_trigram_tokenizer),
[D1 indexes](https://developers.cloudflare.com/d1/best-practices/use-indexes/).

## Write results

Each cell is `meta.rows_written` for the full production admission/tick/status
phase. Three repetitions produce the same write totals. Measurements use
baseline `db7aff02930cfbeb70b4504fa96a242c483decda`, after #48 and before #43;
the experiment changes only index persistence through the local test binding.
The initial 23,980 includes four job-admission writes; the earlier #43 report's
23,976 covered production ticks without those admission writes.

Historical fixture: 100 notes, 200 chunks, 152,100 note bytes, one attachment,
10,207 distinct ordinary chunk/gram rows.

| Operation         | Current FTS + ordinary grams | FTS only (control) | Native trigram only | FTS + native trigram |
| ----------------- | ---------------------------: | -----------------: | ------------------: | -------------------: |
| Initial build     |                       23,980 |              3,566 |               3,566 |                3,768 |
| One-note update   |                          502 |                366 |                 366 |                  368 |
| One-note deletion |                          458 |                344 |                 344 |                  346 |

The native-only update reduction is 27.1%; deletion is 24.9%. The dual-index
update reduction is 26.7%; deletion is 24.5%. The result is not an 85% reduction
for every operation.

More varied synthetic fixture: 100 notes, 100 chunks, 166,770 note bytes, one
attachment, 33,557 distinct ordinary chunk/gram rows. It has different text and
chunking; compare variants within this fixture, not raw totals across fixtures.

| Operation         | Current FTS + ordinary grams | FTS only (control) | Native trigram only | FTS + native trigram |
| ----------------- | ---------------------------: | -----------------: | ------------------: | -------------------: |
| Initial build     |                       69,880 |              2,766 |               2,766 |                2,868 |
| One-note update   |                        1,385 |                366 |                 366 |                  368 |
| One-note deletion |                          686 |                342 |                 342 |                  343 |

Native-only initial writes drop 96.0%, dual-index initial writes drop 95.9%.
This fixture shows that distinct vocabulary, not just note/chunk count, drives
the ordinary gram table's write amplification. Neither corpus is a sample from
a private vault or a general workload distribution.

## Where the savings come from

The historical initial build separates as follows:

| Native write category                                      | Current | Native only | FTS + native |
| ---------------------------------------------------------- | ------: | ----------: | -----------: |
| Ordinary grams and their primary-key index                 |  20,414 |           0 |            0 |
| unicode61 FTS                                              |     202 |           0 |          202 |
| Native trigram FTS                                         |       0 |         202 |          202 |
| Notes/chunks/source metadata, jobs and other orchestration |   3,364 |       3,364 |        3,364 |
| Total                                                      |  23,980 |       3,566 |        3,768 |

The 10,207 ordinary rows generate exactly 20,414 reported writes in this
sample. The native FTS table reports 202 writes including creation and 200
chunk insertions. That is measured local metadata, not a claim about every
FTS workload or deployed billing. Keeping both FTS tokenizers adds 202 writes
to this initial build, much less than retaining the ordinary gram table.

All non-index write totals remain identical across variants in each fixture
and phase; the runner asserts this. The historical one-note update still
spends 364 non-index writes and deletion spends 342, so source/job/checkpoint
costs remain a separate optimization opportunity.

Read costs do not increase against current in either fixture. For the
historical fixture, initial rows read are 30,937 current / 20,730 native-only /
20,731 dual-index. Deletion reads fall from 44,050–44,055 to 3,294–3,299
native-only or 3,693–3,698 dual-index. These include the particular driver/status
reads and are not per-search benchmarks. No CPU measurement is available;
local wall time must not be used as a hosted latency/CPU guarantee.

## Correctness and limits

Every run verifies FTS rows exactly match current chunk lexical text, native
FTS integrity-check succeeds, the actual stored tokenizer schema is correct,
and the production native index matches Japanese substrings inside sentences.
Updated note bytes are exact, the new marker is
searchable and disappears after deletion, and deleted note/chunk IDs return 404. The test separately verifies native MATCH finds `都立図書館` in
`東京都立図書館`, while two-character MATCH `図書` finds nothing. LIKE finds
all three synthetic examples but does not establish indexed short-query access.

These checks establish storage/update/delete integrity for this experiment.
They do not implement a production native-trigram adapter, validate equivalent
ranking, solve one/two-character queries, or reproduce the current 30%-coverage
candidate semantics. Adoption still needs those explicit product decisions.

The default native table retains full FTS detail and content; no contentless,
`detail=none`, or compression workaround is needed for these measured savings.
Hosted D1 counter parity for the new tokenizer remains unverified. The current
historical initial/update write counts match the earlier hosted baseline's
23,980/502, but this is only a baseline cross-check, not remote validation of
the candidate. Account quota and initial-build budgets still need consideration.

## Reproduction and artifacts

From `packages/cloudflare`, run:

For these historical four variants use commit `f01ff7f` or earlier. The current
driver measures the actual production native format without SQL rewriting.

```sh
node --import tsx scripts/benchmark-trigram.ts <report.json>
node ../../node_modules/typescript/bin/tsc -p tsconfig.trigram-benchmark.json
```

The default performs 4 variants × 2 corpora × 3 repetitions, 72 measured
operation phases. Optional arguments select repetition count and one corpus.
No Wrangler login, provider token, network D1 binding or remote resource is used.
All 24 local runtime instances are disposed after measurement.

[Raw counters, ranges and source provenance](../measurements/2026-11-01-trigram-local.json).
Strict benchmark typecheck and repository formatting pass. The report records
source hashes and the compiled Worker bundle hash. A typing-only annotation in
the reused counter helper allows the benchmark's strict typecheck; rebuilding
also verified that annotation did not change the runtime Worker bundle.

The follow-up [ingestion work-budget proposal](ingestion-work-budget-proposal.md)
attributes the remaining writes and proposes less durable preparation for small
updates plus coarser large-build checkpoints. It does not change production behavior.
