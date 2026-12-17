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
opaque decimal string. The baseline stores the cursor, capture time and a
vault-scoped digest that includes a credential fingerprint. Expose none of
these fields in job status or logs. A check uses one provider request with a
16 KiB response budget and the remaining Cron time. [pCloud diff API](https://docs.pcloud.com/methods/general/diff.html)

Capture the cursor before the first folder observation in a new scan. Commit
that starting cursor with the successful publication or complete unchanged
observation. A concurrent change after capture then remains observable by
the next idle check. An interrupted or failed scan leaves the previous cursor
and publication in place. Missing, changed, rewound or expired cursors
select the existing folder reconciliation. A depleted Cron budget defers new
work until the next tick.

When the feed is unavailable, allow the first full folder observation. A
successful fallback sets the next eligible scheduled check relative to scan
completion and records it in the same transaction as publication or the
unchanged observation. An idle probe that already received a failure reuses
that result when starting the fallback scan. pCloud result
`2096` and other authentication failures use a six-hour interval. Transient
failures, including malformed responses and rate limits, use intervals of 5,
10, 20, 40, then 60 minutes. A provider Retry-After can extend a transient
interval up to 24 hours. At expiry, the scheduled job samples the head again
and performs a full scoped observation. Between checks the scheduler skips
both the provider request and the folder scan without writing retry state.
The original cursor is retained but cannot admit selective updates while a
retry is pending. A successful capture and full observation replace that
cursor and clear the pending retry. The normal 24-hour full verification
interval still applies with a usable cursor.

Retry state is bound to the same scope digest as the baseline and survives
restarts. A changed credential, policy or mutation epoch makes the old
deadline inapplicable. Permission changes with the same credential are
detected at the next eligible check, or sooner through manual sync. Manual
index and reindex bypass the deadline, and active jobs continue from their
checkpoints. Explicitly disabling diff uses full polling and clears the
baseline and retry on a completed scan. The source needs no additional
permissions. The portable core owns outcome classification and timing.
SQLite and Workers D1 own atomic persistence. Neither runtime exposes the
retry record or raw provider response in job status or logs.

A cursor advance anywhere in the account can start a folder scan. SQLite
performs a full observation when the cursor advances. On a
compatible extended store, a Cron job can instead admit a bounded
page of owned note edits after independently observing the affected paths.
Only a validated complete folder observation can remove notes. Shared folders,
moves, and ambiguous or unsupported events use full reconciliation.
[Selective reconciliation](pcloud-selective-events.md)
