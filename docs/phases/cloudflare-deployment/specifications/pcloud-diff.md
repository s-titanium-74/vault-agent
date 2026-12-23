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

## Temporary failures (#137)

A temporary cursor failure means "not checked yet". While a fresh baseline for
the same scope exists, the first two consecutive failures only record the next
attempt, after 1 and 5 minutes, and keep the baseline. The next eligible check
reads the cursor again. An unchanged cursor finishes without a scan, and an
advanced cursor uses the normal diff path. The third consecutive failure starts
a complete scan, so a persistent outage leads to a scan at the third eligible
check, at least 6 minutes after the first failure. Later failures scan again
after 15, 30, 60 and then every 60 minutes. A longer provider Retry-After
replaces an interval, up to 24 hours. It never postpones the 24-hour complete
verification of the baseline, which is therefore the latest possible scan. A
check that uses up its own time budget is deferred without counting as a
failure and has the same upper bound.

Permission failures, a pinned folder that no longer matches, and a missing or
expired baseline are not deferred. Manual index and reindex always scan.

A completed scan whose cursor capture failed keeps the earlier baseline. That
cursor precedes the scan, so an unchanged cursor still proves that nothing
changed since, and an advanced cursor may only repeat changes that the scan
already contains. SQLite discards the baseline when a scan leaves embeddings
incomplete, because a later complete scan must finish them.

Each eligible failed check writes one retry row, and the first successful check
deletes it. Checks between eligible times write nothing and make no provider
request. An outage therefore adds at most three single-row writes outside the
scan jobs. The scheduled log reports a deferred failure as `pcloudDeferral`
with a fixed [transition code](pcloud-delta-fallbacks.md).

## Failed captures and permissions

When no usable baseline exists, allow the first full folder observation. A
successful fallback sets the next eligible scheduled check relative to scan
completion and records it in the same transaction as publication or the
unchanged observation. An idle probe that already received a failure reuses
that result when starting the fallback scan. pCloud result
`2096` and other authentication failures use a six-hour interval. Transient
failures, including malformed responses and rate limits, use the intervals
above, starting with 5 minutes when the scan itself could not capture a cursor.
At expiry without a usable baseline, or after a permission failure, the
scheduled job samples the head again and performs a full scoped observation.
Between checks the scheduler skips
both the provider request and the folder scan without writing retry state.
The original cursor is retained but cannot admit selective updates until a
retry has read the cursor successfully. A successful capture and full observation replace that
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

When a complete page contains only changes proven outside the vault, both
runtimes can advance the validated cursor without scanning folders or changing
the full-observation timestamp. SQLite uses full observations for in-scope
changes. Compatible Workers stores can group proven note changes into a
bounded selective publication. Ambiguous pages and unsupported operations
use full reconciliation. [Selective reconciliation](pcloud-selective-events.md)
