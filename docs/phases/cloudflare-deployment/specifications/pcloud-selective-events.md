# Selective pCloud reconciliation (#100)

A Cron probe with cursor checks enabled can use the diff feed for small edits to existing
Markdown notes in an extended pCloud index with a complete FTS row lookup. The
previous full observation must still be fresh and must match the current vault,
policy, credential and mutation epoch. Explicit index commands and stores
without compatible incremental publication use a complete observation.

Request one bounded page of events after the stored cursor. It must advance to
the head sampled by the probe, contain ordered event IDs, and end at that head.
The provider can coalesce events, so event IDs can have gaps. A page that fills
the limit, rewinds, has an uncertain shape, or fails to account for the sampled
head falls back to a complete observation. [Diff API](https://docs.pcloud.com/methods/general/diff.html)

Admit at most four modified file IDs and require every event to be a
`modifyfile` for an owned, unshared file. Match the file ID to exactly one
published note and require the file name and parent ID to stay the same.
Reject atomic replacement markers and any unrecognized, membership-changing,
folder, or share event. Intermediate event names and parent IDs must also match
the published observation. [Event types](https://docs.pcloud.com/structures/event.html)
[Provider metadata fields](https://docs.pcloud.com/structures/metadata.html)

Durably stage only the latest observed version of each changed note. Re-read
its metadata by traversing its path from the configured root and require the
file and each traversed folder to remain owned and unshared. Confirmation also
checks that the account head, source policy and mutation epoch still agree.
An inconclusive observation or an incompatible content delta leads to full
reconciliation. Selective processing does not delete sources or change index
membership.

Publish the new cursor and lexical delta in the same fenced D1 transaction.
Retain the original full observation's timestamp when advancing its cursor
through selective jobs, so continuous edits cannot postpone the periodic
full scan. A failed or interrupted selective attempt leaves the previous
publication and cursor in place. Files and folder locators in event payloads
stay transient, apart from the admitted path and version needed by the job.
