# pCloud scheduled synchronization latency (#126, #127)

Workers with compatible selective reconciliation use a fixed aggregation
window measured from the first detected change of the current baseline.
`PCLOUD_DIFF_BATCH_SECONDS` is an optional decimal integer in the range
0–120, defaulting to 120 (the previous window). Zero admits immediately without pending-window writes.
Invalid values fail configuration validation with `CONFIG_INVALID`. The
pending opening time is durable and subsequent edits do not extend it.
Manual scans, active jobs, and required full verification retain their
existing admission rules. An unchanged account head does not create pending
work. On a once-per-minute schedule a 60-second window permits admission
at the next sufficiently late tick, compared with two minutes for 120.

Scheduled pCloud scan jobs may advance up to `PCLOUD_CRON_MAX_CHECKPOINTS`
checkpoints per invocation (decimal integer 8–32, default 16). Setting 8
reproduces the previous cap. Invalid values fail configuration validation
with `CONFIG_INVALID`. Both options are Worker pCloud settings; R2 retains
its previous behavior. A scheduled invocation starts no ingestion step at
or after its existing 20-second deadline, including time for maintenance
and detection. An in-flight step is allowed to finish. The next Cron can
resume the durable job. Failure, retry wait, completion, an error, or no
checkpoint progress stop the pCloud scan loop. Manual advancement remains
single-step, and scheduled uploads retain the existing eight-step cap.

The reconciliation log includes only the count of attempted steps, observed
checkpoint advances, last job stage, and stop reason for a pCloud scan.
It does not log note identities, paths, data or provider responses. Existing
maintenance, detection, and semantic-catchup logging continues.

## Synthetic measurements

The local Miniflare integration test drives actual scheduled code with ten
synthetic one-chunk notes. It marks the small initial index as compatible
with selective publication using the real persisted row counts and FTS lookup.
Edits retain the title and link inputs. Each subsequent publication is verified
as incremental, and its latest body is checked in the current index. The
simulated clock advances by one minute per invocation; the request and D1
counts are measured from the synthetic API and D1 result metadata respectively.
The number of ticks includes the detection tick.

| Save pattern                  | Aggregation (s) | Cron ticks to publication | pCloud requests | D1 rows written |
| ----------------------------- | --------------: | ------------------------: | --------------: | --------------: |
| One save                      |               0 |                         1 |              22 |              53 |
| One save                      |              60 |                         2 |              23 |              54 |
| One save                      |             120 |                         3 |              24 |              54 |
| Two saves on successive ticks |               0 |                         2 |              44 |             106 |
| Two saves on successive ticks |              60 |                         2 |              23 |              54 |
| Two saves on successive ticks |             120 |                         3 |              24 |              54 |

The nonzero windows consolidate the two saves into one publication. Zero
can publish both edits separately. On a real one-minute schedule the
difference in publication tick counts for a single save implies an estimated
60 or 120 seconds saved with the shorter options when each tick runs on time.
Actual remote wall-clock duration, provider latency, and billed D1 writes
depend on deployment conditions.

The same ten-note initial scan with identical batching and different
checkpoint caps produced the following local measurements.

| Checkpoint cap | Cron ticks | Checkpoints | pCloud requests | D1 rows written |
| -------------: | ---------: | ----------: | --------------: | --------------: |
|              8 |          5 |          33 |              87 |             524 |
|             16 |          3 |          33 |              87 |             524 |

The two fewer ticks correspond to an estimated two minutes saved on a
once-per-minute schedule; the experiment does not measure Worker CPU time.
