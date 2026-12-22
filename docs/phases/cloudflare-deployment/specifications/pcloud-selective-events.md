# Selective pCloud reconciliation (#100, #119)

A Cron probe can use a complete account diff page when the last full observation
is fresh and matches the current vault, policy, credential and mutation epoch.
Explicit index commands and SQLite use a complete folder observation for
in-scope changes. Workers use the existing in-place publication budget when
the active pCloud index has a complete FTS row lookup.

## Complete pages and batching

Request one bounded page after the stored cursor. Require strictly increasing
event IDs, a returned cursor equal to the sampled head, and a final event at
that head. Event IDs may have gaps. A full page, partial response, unexpected
event or rewind requires complete reconciliation. The page and affected files
remain subject to the [size and count budgets](pcloud-selective-batch-budget.md),
including a maximum of eight distinct affected Markdown paths.
[pCloud diff API](https://docs.pcloud.com/methods/general/diff.html)

For a compatible Workers store, the first detected advance starts a
fixed window tied to the current baseline. The default is 120 seconds.
[Scheduled timing](pcloud-cron-timing.md) allows a value from 0 to 120
seconds. Later edits do not reset the window. A restart preserves the opening time. At expiry, classify the page
through the newly sampled head and collapse repeated edits by file ID. A
manual sync, active job, or due 24-hour verification proceeds independently
of that window. SQLite uses the same event classification for changes it can
prove are outside the vault.

## Classifying events

Accept owned, unshared file events with valid identifiers, names and parent
IDs. Match known files to their published parent and path for every event.
A mismatched identity, movement across paths or parents, unknown parent,
folder or share event, or unsupported combination selects a complete
observation. [pCloud event types](https://docs.pcloud.com/structures/event.html)

An unknown file directly under the account root is outside a configured
non-root vault. A file in a parent whose current location is independently
known can also be excluded when the source policy rules out its full path.
For previously unseen parent IDs, one complete listing of the configured root
can verify its direct children, including empty directories. No listing of
folders beyond the vault root is needed. An unknown file ID alone supplies no scope evidence. Account-root proof
requires every event for that ID to remain there. Known indexed identities
can never be skipped using outside evidence. A page of exclusively outside
events may advance only the cursor, with the original full observation time
and current publication preserved.

Only plain Markdown note changes are eligible for selective publication.
Verify an addition against an independently observed parent and existing
membership. Confirm replacement only when the page contains an explicit
deletion and subsequent creation at the same path and parent, the prior file
ID is absent, and the current identity and version match the new file.
Ambiguous rename replacement markers require complete observation. Verify deletion by matching the event to
the exact published note, traversing from the configured root to the same
owned, unshared parent, and obtaining a complete listing in which both the
name and original file ID are absent. A same-name object of any kind,
reappearance of the ID, or unconfirmed parent requires complete observation.
[pCloud folder listing](https://docs.pcloud.com/methods/folder/listfolder.html)

## Publication

Before publishing, repeat in-scope file or absence checks and verify the
sampled account head, source policy, mutation epoch and baseline. Recheck
the active store and publication epoch in the fenced write. Publish source,
note, chunk, lexical and semantic bookkeeping together with the cursor.
Membership adjustments use the bounded delta only when they cannot affect the
links of notes that keep their existing resolutions. If a removed or added path or name
could affect another note, the complete observation resolves links against
final membership. The links of an added note, or of a note
whose links changed, are
[resolved within lookup limits](pcloud-incremental.md#links-in-added-and-edited-notes).

Cursor-only updates are conditional on the same baseline, scope and active
publication. Neither cursor-only updates nor selective publication extend
the 24-hour full-verification deadline. Interrupted or failed publication
leaves the previous cursor and index intact. Event payloads are transient.
Persist only baseline metadata and the scoped paths, identities and versions
needed to validate admitted work. Do not record out-of-scope file IDs, paths,
event bodies, credentials or provider responses in logs or job status.
