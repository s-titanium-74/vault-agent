# Bounded pCloud index construction checkpoints (#124)

Initial and replacement pCloud snapshots retain the same publication fences,
source observations, link resolution rules and staged repair. A forced rebuild
continues to regenerate index rows from source. During a non-forced staged
replacement, consecutive reusable entries may share a file checkpoint without
fetching their bodies. A batch contains at most four notes, 128 copied chunks
and 512 KiB of serialized chunk data, with up to 1 MiB of note data. A note
that exceeds a batch bound continues through the existing single-note paged
copy path. The next unprocessed path and any partial chunk offset remain
recoverable from the durable job.

Lexical staging processes up to 16 pCloud chunks with the existing 64 KiB
combined lexical and normalized text budget. Link-name staging retains its
eight-note limit and caps the combined serialized lookup keys; link resolution
processes up to eight notes and 1 MiB of serialized note data together, allowing
an individual admitted note to advance. Catalog and resolution cursors advance
only with their associated D1 transactions. Unchanged link fields still avoid
note writes. R2 checkpoint limits remain unchanged.

All stages commit behind the existing lease guard. A source change during a
replacement is caught by the existing validation and publication confirmation
passes, and changed membership is handled through staged repair or full
reconciliation as before. The preceding published index remains readable until
the replacement passes both confirmation passes.

## Synthetic measurement

The Miniflare regression uses 24 linked notes across four folders, lexical
search and a disabled diff cursor. It publishes an initial index, then expands
one note to 180 sections to exceed the atomic delta budget. Both snapshots
contain 24 notes, and the initial and replacement snapshots contain 24 and
204 chunks respectively. In each operation,
a lost checkpoint response is replayed and an expired lease is resumed. During
replacement, the previous published store remains active, and all 23 unchanged
note and chunk rows retain their content and link fields. Only the edited note
is downloaded during replacement. The changed original is retrieved and lexical
search finds the new content after publication.

The following single local runs compare the preceding revision and the
combined implementation with the same eight-checkpoint Cron cap. D1 rows
are summed from binding metadata for Cron requests only, including background
maintenance, and exclude synthetic test assertions and administrative calls.

| Operation and metric                  | Before | After |
| ------------------------------------- | -----: | ----: |
| Initial checkpoints                   |     58 |    33 |
| Initial Cron executions               |      8 |     5 |
| Initial D1 rows read                  |  2,691 | 2,179 |
| Initial D1 rows written               |    953 |   853 |
| Initial original downloads            |     24 |    24 |
| Staged replacement checkpoints        |    126 |    50 |
| Staged replacement Cron executions    |     16 |     7 |
| Staged replacement D1 rows read       |  6,330 | 4,605 |
| Staged replacement D1 rows written    |  2,715 | 2,411 |
| Staged replacement original downloads |      3 |     3 |

The regression requires positive D1 measurements and no increase in rows
written, and requires fewer checkpoints and Cron executions than the measured
baseline for both operations. These local measurements do not measure hosted
latency or Worker CPU.
Run the test with `VAULT_AGENT_BUILD_BATCH_METRICS=1` to reproduce the
measurement. The existing large-note and compact-scan tests independently
cover an edit during partial chunk preparation, changes during validation,
and unchanged publication availability until reconciliation completes.
