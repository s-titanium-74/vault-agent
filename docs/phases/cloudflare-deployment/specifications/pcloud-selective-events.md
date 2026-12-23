# Selective pCloud reconciliation (#100, #119, #138, #143)

A Cron probe can use a complete account diff page when the last full observation
is fresh and matches the current vault, policy, credential and mutation epoch.
Explicit index commands and SQLite use a complete folder observation for
in-scope changes. Workers use the existing in-place publication budget when
the active pCloud index has a complete FTS row lookup.

## Complete pages and batching

Request the events after the stored cursor in pages, up to the sampled head.
Require strictly increasing event IDs. IDs may have gaps, because pCloud leaves
out events that cancel each other, such as creating and deleting a folder. The
event at the head may be left out too, so do not require it (#143).

The list is complete through the sampled head when either condition holds:

- A listed event has an ID at or above the head.
- A page has fewer events than requested, possibly none, and its response
  `diffid` is at or above the head.

After a full page that does not reach the head, request the next page from the
last listed event, not from the response `diffid`. Reject a short page whose
`diffid` is below the head, any page whose `diffid` is below its last event,
and responses marked as truncated.

Events after the head are left for the next check, and the stored cursor never
moves past the sampled head. An empty list advances the cursor in the same way
as a page of exclusively skipped events. The feed covers the whole account, so
reading it has its own bounds, applied before any event is classified (#138):

| Bound                                 |      Limit |
| ------------------------------------- | ---------: |
| Events per page                       |        200 |
| Pages per check                       |          5 |
| Response bytes per page               |    512 KiB |
| Time for all pages, within the budget | 15 seconds |
| Folders in the vault folder tree      |     10,000 |
| Response bytes of the folder tree     |      4 MiB |

A partial or inconsistent page, a rewind, or an exceeded bound requires
complete reconciliation. Outside events count only toward these reading
bounds. The affected files inside the vault remain subject to the
[size and count budgets](pcloud-selective-batch-budget.md), including a maximum
of eight distinct affected Markdown paths.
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

Place every event relative to the vault before applying any requirement meant
for notes. The published index identifies known files and the folders that
directly hold indexed notes. When a page names any other folder, or contains
a folder event, request one recursive listing of the configured root without
files. That tree contains every vault folder, including empty and excluded
ones. A folder ID that it lacks is outside the vault, as is the account root of
a configured non-root vault. When the vault is the account root, no event is
outside. [pCloud event types](https://docs.pcloud.com/structures/event.html)

Skip these events, regardless of file size, type, sharing or encryption:

- A file event whose parent is outside, when neither the file nor a file that
  it replaced is indexed. The file may move between outside folders.
- A folder event whose folder and parent are both outside.
- A file event at a vault path that the source policy excludes.

A folder event names only the new parent. If a page contains one, every folder
that holds an indexed note must still be in the tree at its indexed path.
Otherwise a vault folder left or moved, and a complete observation is required.
A vault folder without indexed notes that moves out completely cannot be told
apart from an outside folder. It is skipped, because it has no effect on the
index.

Everything else inside the vault keeps the previous requirements. Accept owned,
unshared file events with valid names. Match known files to their published
parent and path for every event. A mismatched identity, a move across paths or
into or out of the vault, an event on a vault folder, a share event, an
oversized or unsupported file at an included path, or an unsupported
combination selects a complete observation. Known indexed identities can never
be skipped using outside evidence.

The folder tree is read after the sampled head. A folder that moved in between
has an event after that head, so the next check evaluates it. For the same
reason, a page of exclusively skipped events may advance the cursor to the
sampled head when the final confirmation finds a newer head. A rewound head
requires a complete observation. The original full observation time and the
current publication are preserved. A page that also contains note changes is
published only while the head is unchanged.

With a pinned folder path, the tree and both head reads verify the path. Moving
or renaming the vault folder or one of its parents therefore cannot advance the
cursor. A vault selected only by ID keeps its relative paths in that case.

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
needed to validate admitted work. Do not record out-of-scope file or folder IDs, names, paths,
event bodies, credentials or provider responses in logs or job status.
