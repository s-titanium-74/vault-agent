# pCloud change detection with the diff cursor (#100)

Both runtimes check pCloud's account-wide change cursor before scheduled
reconciliation by default. Set `vault.pcloud.diff_enabled = false` in
user-local configuration or `PCLOUD_DIFF_ENABLED="false"` on Workers to use
full polling. Manual index and reindex always observe the full scope and
establish a new baseline when cursor checks are enabled.

Request `diff` with `last=0`, which returns the current cursor without event
payloads. A matching cursor lets the Worker omit a folder scan when the
previous observation is less than 24 hours old and the publication, scan job,
source policy, credential and mutation epoch still match. The cursor is an
opaque decimal string. Persist only the cursor, capture time and a
vault-scoped digest that includes a credential fingerprint. Expose none of
these fields in job status or logs. A check uses one provider request with a
16 KiB response budget and the remaining Cron time. [pCloud diff API](https://docs.pcloud.com/methods/general/diff.html)

Capture the cursor before the first folder observation in a new scan. Commit
that starting cursor with the successful publication or complete unchanged
observation. A concurrent change after capture then remains observable by
the next idle check. An interrupted or failed scan leaves the previous cursor
and publication in place. Missing, changed, rewound or malformed cursors,
expired observations and unavailable feeds all select the existing folder
reconciliation. If capture fails, a successful folder scan clears its old
cursor. Temporary feed failures use the folder path's existing admission and
backoff rules. A depleted Cron budget defers new work until the next tick.

A cursor advance anywhere in the account can start a folder scan. SQLite
performs a full observation when the cursor advances. On a
compatible extended store, a Cron job can instead admit a bounded
page of owned note edits after independently observing the affected paths.
Only a validated complete folder observation can remove notes. Shared folders,
moves, and ambiguous or unsupported events use full reconciliation.
[Selective reconciliation](pcloud-selective-events.md)
