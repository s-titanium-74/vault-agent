# Selective pCloud batch budget (#125, #129, #133)

Workers admit up to eight distinct changed Markdown paths from the complete
diff events after repeated events for the same file identity have been
collapsed. A ninth changed path selects complete reconciliation. The same
path count applies to deltas prepared after a complete scan.

The file ceiling is an admission limit. Separate budgets then bound the data
loaded for comparison and the work published (#129):

| Budget                                       |   Limit |
| -------------------------------------------- | ------: |
| Old chunks compared                          |     128 |
| New chunks compared                          |     128 |
| Old or new chunk rows compared, each         |   2 MiB |
| Chunks added, updated and deleted            |     128 |
| Changed note, chunk, source and lexical data | 512 KiB |
| SQL statements, including a reserve of ten   |     256 |

Unchanged chunks count toward comparison only and are not rewritten. The SQL
budget includes note, chunk, source, word, trigram and vector bookkeeping,
snapshot totals, and the publication and cursor writes. A chunk whose search
text changes uses five lexical statements, or nine when its vector is also
replaced. A chunk whose offsets alone move uses one. Small pCloud indexes that
use the shared delta writer have the same statement limit. R2 retains 80.
D1 counts a transactional batch as one query toward its per-invocation query
limit. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)

Larger batches that exceed any budget use the existing rebuild path. The
limits keep the provider revalidation and the D1 transaction bounded.
[Transition logs](pcloud-delta-fallbacks.md) identify the exceeded budget.

The selective publication retains all existing scope, link, identity, cursor,
freshness, and publication fences. Failed or ambiguous validation and exhausted
budgets force complete reconciliation without changing the active publication
or advancing the original cursor.

## Eight-file measurement

A Miniflare D1 fixture updated eight one-chunk synthetic Markdown notes with
lexical indexing. Preparing the eight changed notes and chunks produced
7,984 bytes of staged row JSON. The delta transaction itself used 66 SQL
statements and D1 reported 90 rows written, including the snapshot summaries
and lexical writes. Publication guards and job bookkeeping have their existing
statement reserve. Nine such paths were rejected before preparing a delta.
This local measurement supports the eight-path initial ceiling within the
existing SQL and byte budgets. Semantic bookkeeping and larger notes are
evaluated against the same per-transaction limits. Provider confirmation
runs in groups of at most four concurrent file checks under the existing
deadline. The local measurements do not estimate production D1 billing.

## Changed-work measurement (#129, #130)

`pcloud-delta-publication.test.ts` ran the scheduled Worker against Miniflare
D1 and a synthetic pCloud API. The same 29 notes and 161 chunks were edited
with the version before this change and with these limits. The long note has
61 chunks and each medium note has 25. The new two-note case links to existing
notes and to each other. The aggregation window was zero and semantic indexing
was disabled. Publication writes exclude later removal of old indexes and
jobs, which is listed separately.

| Edit                               | Version |     Path | Cron ticks | Publication rows written | Later cleanup rows | Rows read | SQL statements | Local time (ms) |
| ---------------------------------- | ------- | -------: | ---------: | -----------------------: | -----------------: | --------: | -------------: | --------------: |
| Append one section to a long note  | Before  |  Rebuild |          4 |                    2,161 |                957 |     4,435 |          1,303 |           1,341 |
|                                    | After   | In place |          1 |                       55 |              103\* |     2,549 |            119 |             292 |
| Edit one section in three notes    | Before  |  Rebuild |          4 |                    2,204 |                965 |     4,565 |          1,351 |           1,229 |
|                                    | After   | In place |          1 |                       97 |                 12 |     3,389 |            160 |             327 |
| Move the offsets of a long note    | Before  |  Rebuild |          4 |                    2,153 |                967 |     4,420 |          1,300 |           1,151 |
|                                    | After   | In place |          1 |                      177 |                 16 |     2,626 |            184 |             252 |
| Replace 45 sections of a long note | Before  |  Rebuild |          4 |                    2,153 |                961 |     4,435 |          1,300 |           1,203 |
|                                    | After   | In place |          1 |                      317 |                 12 |     2,770 |            340 |             270 |
| Add two linked notes               | Before  |  Rebuild |          4 |                    2,150 |                957 |     4,564 |          1,328 |           1,229 |
|                                    | After   | In place |          1 |                       87 |              103\* |     2,343 |            144 |             250 |

\* Includes job data left by the fixture's preceding full build.

SQL statements and rows read cover the complete ticks, including detection.
The comparison limit of 128 admits both the long note and the 75 chunks of the
three-note edit, while 32 rejected them. The offset case updates 61 chunks
with few statements, so the changed-chunk limit matches the comparison limit
and the statement limit controls expensive work. The 45-section edit is close
to 256 statements and still writes about 15% of the rebuild's rows. The former
80-statement limit admits about 13 lexical chunk replacements. Local timings
are single samples and do not predict remote latency or billing. Hosted D1 was
not measured.

## Link edit measurement (#133)

The same fixture, extended with one note, compared link edits in existing
notes with the version before #133. One case adds a link to one note. The
other adds, changes and removes links in three notes. "Scan" plans the delta
from a complete observation after the baseline expires.

| Edit                          | Observation | Version |     Path | Cron ticks | Publication rows written | Later cleanup rows | Rows read | SQL statements |
| ----------------------------- | ----------- | ------- | -------: | ---------: | -----------------------: | -----------------: | --------: | -------------: |
| Add one link                  | Selective   | Before  |  Rebuild |          4 |                    2,183 |                966 |     4,737 |          1,329 |
|                               |             | After   | In place |          1 |                       53 |                105 |     2,284 |            124 |
|                               | Scan        | Before  |  Rebuild |          4 |                    2,146 |              1,255 |     5,099 |          1,277 |
|                               |             | After   | In place |          1 |                      228 |                540 |     2,325 |            193 |
| Edit the links of three notes | Selective   | Before  |  Rebuild |          5 |                    2,232 |                970 |     5,162 |          1,400 |
|                               |             | After   | In place |          1 |                       97 |                 12 |     3,159 |            164 |
|                               | Scan        | Before  |  Rebuild |          4 |                    2,169 |              1,079 |     4,768 |          1,309 |
|                               |             | After   | In place |          2 |                      264 |                 50 |     3,147 |            236 |

Cleanup rows include job data and old indexes left by preceding fixture builds.
Hosted D1 was not measured.
