# Incremental updates for extended pCloud indexes (#100, #129, #130, #133, #135)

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
its previous row. If only the link inputs differ, resolve that note's links
again as described below. In both cases other notes' inbound links retain the
same targets. A changed title or alias triggers a staged rebuild, as do strict
semantic requests, incompatible index or embedding generations, and explicit
rebuilds.

## Unchanged complete scans

A complete scan whose source signature equals the stored one finishes without
a publication. A selective publication has no complete observation to sign, so
it stores its source policy instead (#135). When the next complete scan has the
same policy, compare it with the active index: the source count and every
path, kind, size, modified time and version must match. If they do, keep the
current publication, store the complete signature, and renew the verification
time and diff baseline as for any unchanged scan. A different policy, any
source difference, strict semantic work or an explicit rebuild follows the
normal update path. Selective publications from earlier versions did not
store their policy, so the first unchanged scan after one can still rebuild.

## Links in added and edited notes

Resolve the Wiki and Markdown links of a verified added note, or of an existing
note whose links changed (#133), against the final
membership: the active notes, minus removals, plus every note added in the
same batch. Use the same path-first, unique-name rule as a rebuild. An
ambiguous or missing target stays unresolved, as it would after a rebuild.
Publish the resolved links with the note, so backlinks and unresolved-link
reports use the same publication.

An addition or removal must not change any link in a note whose links are not
resolved again in the same batch. If one could, including an unresolved link that would now resolve or a unique name
that would become ambiguous, select a complete observation. Limit the lookup
to 256 distinct names, 256 distinct paths and 512 matching notes per batch,
counting added and edited notes together.
Select a complete observation beyond those limits.

## Budgets

Load old and replacement rows for changed notes only. The
[batch budget](pcloud-selective-batch-budget.md) separately bounds the rows
loaded for comparison and the rows actually changed. Full builds record the FTS row ID of each chunk so a
targeted mutation can locate its word and trigram rows directly. A legacy extended
store with no complete FTS row map goes through a staged rebuild when a new
publication is needed. D1 stores the updated real counts and capped legacy
summaries together. The path uses D1's transactional batch behavior.
[D1 batch API](https://developers.cloudflare.com/d1/worker-api/d1-database/)

Retain ready semantic vectors for unchanged chunks. Invalidate replaced
vectors at lexical publication and enqueue changed vectors using the existing
semantic catch-up path and embedding cache. The preceding generation stays
available during a separately staged rebuild. Source bytes remain in pCloud.
[Transition codes](pcloud-delta-fallbacks.md) identify each decision to leave
this path.
