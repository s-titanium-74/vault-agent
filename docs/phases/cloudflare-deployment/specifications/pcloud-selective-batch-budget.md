# Selective pCloud batch budget (#125)

Workers admit up to eight distinct changed Markdown paths from a complete
diff page after repeated events for the same file identity have been
collapsed. A ninth changed path selects complete reconciliation. The same
path count applies to deltas prepared after a complete scan.

The existing limits of 32 old and 32 new chunks, 512 KiB of prepared rows
and lexical input, and 80 SQL statements (including the publication reserve)
continue to restrict the in-place transaction. The file ceiling is only an
admission limit. Edits with semantic bookkeeping can reach the SQL budget
sooner than lexical-only edits. Larger batches that exceed any budget use the
existing rebuild path. The limits keep the provider revalidation and the D1
transaction bounded.

The selective publication retains all existing scope, link, identity, cursor,
freshness, and publication fences. Failed or ambiguous validation and exhausted
budgets force complete reconciliation without changing the active publication
or advancing the original cursor.

## Local measurement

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
