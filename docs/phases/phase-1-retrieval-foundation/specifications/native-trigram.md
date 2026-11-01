# Shared native trigram index

Status: implemented and locally validated; no hosted deployment or billing validation.

Local SQLite and Cloudflare D1 use the same supplemental FTS5 trigram format,
alongside the existing unicode61 word index. Replace ordinary gram-to-chunk
rows with one normalized text row per chunk. Portable core owns normalization,
safe quoted MATCH construction, native SQL creation/mutation/search and the
coverage threshold. Adapters bind/execute SQL and retain runtime publication,
authorization, transactions and migration responsibilities.

Preserve partial matching: query distinct three-character grams with OR to obtain
candidates, then count the grams present in normalized indexed text. Require
coverage >= 0.3 and sort by descending coverage, then stable chunk ID, before
limiting. Apply scope/filter eligibility before limiting. This is not a switch
to exact phrase-only substring matching or BM25 ranking for the supplemental
index. Existing shared lexical/semantic fusion remains unchanged.

Normalize both input and query with JavaScript lowercase and replacement of
non-letter/non-number Unicode code points by spaces. Keep internal-space grams
as before. Count Unicode code points rather than splitting surrogate pairs;
supplementary-plane letters are explicitly corrected by this format change.
Use FTS5 `trigram case_sensitive 1` on already normalized text, avoiding a second,
different case/diacritic transformation. Full FTS detail/content remain enabled.
Quote every gram; user text cannot inject FTS operators or SQL identifiers.

Queries with fewer than three code points have no supplemental candidates.
Retain existing unicode61 and title/path/alias/tag fallback, including one-letter
queries. Do not add a full-body LIKE scan or silently drop short tokens. Native
trigram OR candidates still need coverage scoring; measure reads and CPU apart
from write savings, and make no hosted Free-capacity claim.

Index schema 4 denotes this layout. Local writable opening migrates schema-3
chunk lexical text inside one SQLite transaction, builds the native table and
removes ordinary trigrams only after success; notes, chunk IDs, source bytes,
embedding data and consent are preserved. Read-only legacy access can use its
legacy table until writable migration/reindex. Do not run old/new local writers
against one database or roll back binaries without rebuilding compatibly.

D1 migration 0007 revokes old active scan leases and rejects old lexical writer
contracts, retaining uploads and published legacy stores. Legacy stores remain
readable through their ordinary grams. The next reconciliation builds a separate
schema-4 store, and atomically publishes after existing validation/readiness;
ordinary incremental mutation is only allowed on compatible native stores.
Retain old gram rows until their store is safely reclaimed. New stores, update
publication and synthetic seed use native tables only. Scoped retention removes
each store's native table with its other index data. Quiesce old writers/readers
for migration and deploy; no remote migration/deployment is part of local work.

Validate identical local/D1 candidates, coverage and deterministic result order;
Japanese/Latin/punctuation/mixed and short queries; Unicode supplementary letters;
filters before limit; update/delete/rename, rollback and stale-ID revocation;
legacy migration/readability, fencing and GC; and native D1 write counters from
synthetic fixtures. Keep historical comparison reports intact.

Reference: [SQLite FTS5 trigram tokenizer](https://www.sqlite.org/fts5.html#the_trigram_tokenizer).

## Local validation (2026-11-01)

The production pipeline (no SQL rewriting) ran both prior synthetic corpora three
times: six fresh workerd databases, 18 admission/update/deletion phases. One
additional three-phase historical run attributes native writes and D1 requests.
All runtime instances were disposed and no remote resources were created.

Historical fixture: 100 notes, 200 chunks, 152,100 note bytes and one SVG.
Each native write total is identical across all three repetitions:

| Operation         | Before this format (coarse runner, ordinary grams) | Shared native format |
| ----------------- | -------------------------------------------------: | -------------------: |
| Initial build     |                                             22,499 |                2,287 |
| One-note update   |                                                163 |                   29 |
| One-note deletion |                                                138 |                   26 |

The second corpus (100 notes/100 chunks, more varied vocabulary) writes
1,767/29/23 rows for initial/update/deletion. Both corpora retain zero ordinary
gram rows in the active store. The historical native/word index portion is
404/4/4 writes; full ingestion totals include source metadata and job control.
Peak measured historical D1 requests per invocation remain 25/18/18. These are
local native D1 counters, not provider billing promises. CPU/peak memory remain
unmeasured; elapsed wall time is not CPU time.

The SQLite migration test checks unchanged note/chunk rows and embedding cache,
legacy read-only candidates, native integrity and idempotent reopening. A corrupt
persisted input rolls migration back, leaving legacy data/schema usable for
repair. The D1 upgrade test retains legacy search while building separately,
rejects old scan writers, preserves uploads and switches atomically to native.
Existing retention, lease, read race, rollback and semantic tests remain green.

A frozen schema-3 ordinary-gram SQL oracle compares candidates/coverage for BMP
text, mixed punctuation, case, ties and pre-limit filters. Shared adapter tests
compare exact candidate rows and public lexical result IDs/order after add,
same-size edit, rename and deletion, including Japanese, Latin, short tokens,
quoted input and supplementary-plane letters. The new Unicode code-point
behavior is tested explicitly rather than claiming old surrogate fragments
were correct. No full-body short-query scan is introduced.

Root regression tests: 666 passed. Distribution/portable-package/MCP tests: 8
passed. Cloudflare tests: 95 passed. Production/benchmark typechecks, root
typecheck, build and lint pass. All fixtures are synthetic.

Artifacts: [production counters and before/after ranges](../../cloudflare-deployment/measurements/2026-11-01-native-index-local.json),
[purpose-level counters](../../cloudflare-deployment/measurements/2026-11-01-native-index-attribution.json).

From `packages/cloudflare`:

```sh
node --import tsx scripts/benchmark-trigram.ts <all.json> 3
node --import tsx scripts/benchmark-trigram.ts <purposes.json> 1 historical --write-breakdown
node node_modules/vitest/vitest.mjs run --config vitest.config.ts --maxWorkers=2
```

The current benchmark measures only the real production format. Earlier
four-variant experiments remain reproducible from commit `f01ff7f` and their
immutable reports; they are not silently reinterpreted as production evidence.
