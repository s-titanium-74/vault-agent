# Incremental updates for extended pCloud indexes (#100)

After a complete scoped folder scan, a small update to an extended pCloud
index can publish into the active D1 store. The scan and both confirmation
passes use the same source evidence as a full build. The writer checks the
parent snapshot and epoch, then commits note and chunk rows, source
observations, FTS, trigrams and vector work in the same fenced D1 transaction
as the new publication and job status. Readers retain the previous publication
until the transaction commits.

Consider at most eight changed files ([batch budget](pcloud-selective-batch-budget.md)). The [selective event
path](pcloud-selective-events.md) can also admit verified additions,
replacements and deletions under the same publication budgets. For deltas
planned from a complete scan, every changed file must be an existing note. The observed source count must match the active count. A missing original
or an added path triggers a staged rebuild. Preserve the existing resolved
links when the note's path, title, aliases and original link inputs agree with
its previous row. Other notes' inbound links then retain the same targets.
Changes to that evidence trigger a staged rebuild, as do strict semantic
requests, incompatible index or embedding generations, and explicit rebuilds.

Load old and replacement rows for changed notes only. Cap each delta at 32 old
and 32 replacement chunks, 80 D1 statements, and 512 KiB of prepared row and
lexical input bytes. Full builds record the FTS row ID of each chunk so a
targeted mutation can locate its word and trigram rows directly. A legacy extended
store with no complete FTS row map goes through a staged rebuild when a new
publication is needed. D1 stores the updated real counts and capped legacy
summaries together. The path uses D1's transactional batch behavior.
[D1 batch API](https://developers.cloudflare.com/d1/worker-api/d1-database/)

Retain ready semantic vectors for unchanged chunks. Invalidate replaced
vectors at lexical publication and enqueue changed vectors using the existing
semantic catch-up path and embedding cache. The preceding generation stays
available during a separately staged rebuild. Source bytes remain in pCloud.
