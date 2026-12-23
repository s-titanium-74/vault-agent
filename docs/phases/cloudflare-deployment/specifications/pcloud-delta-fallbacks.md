# pCloud update path transitions (#131)

A scheduled pCloud update can leave the selective path twice: first for a
complete folder observation, then for a staged rebuild. `sourceRecovery` and
`updatePath` retain their existing values, but each holds only the latest
state. The job additionally records an ordered list of transitions, starting
with the first decision. A later decision is appended and never replaces an
earlier one.

The terminal `reconciliation` log of every tick that worked on the pCloud scan
includes the list as `pcloudTransitions` when it is not empty. A job that
continues over several ticks repeats its earlier transitions. Each item has:

| Field      | Meaning                                                                                                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `from`     | `selective` or `scan`: the observation that supplied the update                                                              |
| `to`       | `scan` (complete observation) or `rebuild` (staged index)                                                                    |
| `stage`    | `detection` before a job exists, otherwise the job state that made the decision                                              |
| `code`     | One of the fixed codes below                                                                                                 |
| `observed` | Count or byte size known at the decision, for numeric limits. A read that stops one past its limit reports that lower bound. |
| `limit`    | The limit compared with `observed`                                                                                           |

A `scan` to `scan` item is a restarted observation.

## Codes

| Code                        | Decision                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `FILE_LIMIT`                | Too many changed files                                                                                                          |
| `COMPARE_CHUNK_LIMIT`       | Too many old or new chunks to compare                                                                                           |
| `COMPARE_BYTE_LIMIT`        | Too many bytes of old or new chunk rows to compare                                                                              |
| `CHANGED_CHUNK_LIMIT`       | Too many chunks to add, update or delete                                                                                        |
| `BYTE_LIMIT`                | Prepared row and lexical input exceeds the publication limit                                                                    |
| `STATEMENT_LIMIT`           | Too many SQL statements, including the publication reserve                                                                      |
| `ROW_SIZE_LIMIT`            | A changed note or its chunks cannot use inline delta rows                                                                       |
| `INDEX_SIZE_LIMIT`          | The aggregate index exceeds the small-index limits                                                                              |
| `LINK_INPUT_CHANGED`        | A changed note has a different title or aliases                                                                                 |
| `LINK_TARGET_AFFECTED`      | A membership change can affect another note's links                                                                             |
| `LINK_LOOKUP_LIMIT`         | Link targets or candidates exceed the lookup limit                                                                              |
| `MEMBERSHIP_CHANGED`        | The complete scan has an added, removed or non-note source                                                                      |
| `SCOPE_CHANGED`             | Source policy, credential, mutation epoch or allowed path changed                                                               |
| `VERSION_MISMATCH`          | Source, note, publication or cursor evidence disagrees                                                                          |
| `INDEX_INCOMPATIBLE`        | The active index or its row map cannot accept a delta                                                                           |
| `BASELINE_UNAVAILABLE`      | No usable cursor baseline exists                                                                                                |
| `BASELINE_EXPIRED`          | The regular 24-hour complete verification is due                                                                                |
| `DIFF_UNAVAILABLE`          | Change detection was disabled, or no usable new head was supplied                                                               |
| `DIFF_TIMEOUT`              | A cursor or change page read timed out                                                                                          |
| `DIFF_RATE_LIMITED`         | The provider limited a cursor or change page read                                                                               |
| `DIFF_PROVIDER_ERROR`       | Another temporary provider or connection error                                                                                  |
| `DIFF_PERMISSION_DENIED`    | The provider denied access to the change feed or the account                                                                    |
| `DIFF_RETRY`                | A scheduled retry is due after an earlier cursor failure                                                                        |
| `DIFF_INVALID`              | A cursor or change page is unreadable, incomplete or inconsistent                                                               |
| `DIFF_EVENT_LIMIT`          | The changes since the baseline need more than the allowed event pages                                                           |
| `DIFF_RESPONSE_LIMIT`       | A change page exceeds its response size limit                                                                                   |
| `DIFF_FOLDER_LIMIT`         | The vault folder tree is too large to classify outside changes                                                                  |
| `EVENTS_UNSUPPORTED`        | Events that are not proven outside the vault, including folder events and oversized files, cannot be mapped to eligible changes |
| `SOURCE_CHANGED`            | Source evidence changed during a scan or confirmation                                                                           |
| `DEADLINE`                  | Selective confirmation could not finish before its deadline                                                                     |
| `PREVIOUS_JOB_INCOMPLETE`   | The preceding synchronization did not complete                                                                                  |
| `PREVIOUS_DELTA_FAILED`     | Publishing a delta for the same observation failed earlier                                                                      |
| `REBUILD_REQUESTED`         | An explicit rebuild, strict semantic work or a format upgrade applies                                                           |
| `PARTIAL_NOTE_CHANGED`      | A partly stored large note changed                                                                                              |
| `FILE_UNSTABLE`             | A file did not stabilize within its repair limit                                                                                |
| `SOURCE_MEMBERSHIP_CHANGED` | A file's identity or folder changed while it was being read                                                                     |
| `REOBSERVATION_CHANGED`     | The source changed again while a complete scan was being repaired                                                               |
| `REOBSERVATION_LIMIT`       | A complete scan exceeded its repair rounds                                                                                      |
| `REPAIR_UNAVAILABLE`        | The staged index has no row map for a targeted repair                                                                           |

The cursor codes describe the read made by the detection step (#139). The job
log does not repeat the original cause when a later retry is due. A pinned
folder path is confirmed with the cursor, so a temporary failure there uses the
same codes and a path that no longer matches uses `SOURCE_CHANGED`. The first two
temporary failures start no scan and create no transition
([temporary failures](pcloud-diff.md#temporary-failures-137)). The `reconciliation` log of
that tick reports their code as `pcloudDeferral` instead. Older jobs
may still contain `DIFF_UNAVAILABLE` for any of these cases.

`BASELINE_EXPIRED` is scheduled verification, not a failure. `DEADLINE` applies
only when a selective decision was abandoned. A job paused by the checkpoint
cap or the invocation deadline reports `pcloudScan.stopReason` as `limit` or
`deadline`, adds no transition, and resumes in the next tick. The first index
build has no transition because there is no publication to update.

## Data and write limits

Transitions are saved in the job data by the checkpoint that already changes
the path, or by the job admission write. They add no D1 statement or row
write. An unchanged check creates neither a job nor a transition. Logs admit
only the fields, fixed codes and nonnegative safe integers defined here. Never
include note names, paths, bodies, link targets, file IDs, cursors,
credentials or provider responses. The job status API is unchanged.
