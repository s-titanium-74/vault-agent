# Native trigram candidate index

Tracking [#110](https://github.com/s-titanium-74/vault-agent/issues/110).

Keep the FTS5 `unicode61` word index. Store one normalized lexical-text row per
chunk in a supplemental FTS5 index with the `trigram` tokenizer. Local SQLite
uses the chunk's row ID. Extended pCloud stores share the existing FTS row-ID
map between the word and trigram indexes for targeted mutations.

Run the distinct normalized query trigrams as an OR query. Rank candidates by
the fraction of query trigrams present in the indexed text, with a minimum of
30% and chunk ID as the stable tie-breaker. Apply existing visibility and filter
rules. Recognize Unicode code points when splitting text, including letters
outside the Basic Multilingual Plane. Terms of one or two characters use the
[short term scan](retrieval.md#short-term-scan).

A query uses at most 2,000 distinct trigrams. A `search` query has at most 1,000
characters and never reaches this limit. `related` can reach it, because it
uses up to 4,000 characters of the source text. It then takes evenly spaced
trigrams in the order of their first occurrence, so they represent the whole
text. Coverage and its 30% minimum apply to the selected trigrams. Both editions
use this rule.

Count the matching trigrams with an expression, not with a list that is joined
to each chunk. D1 bills every list row for every matching chunk. Run each ranked
query once and check filters afterwards, because reading it page by page repeats
the complete match. The
[cost documentation](../../cloudflare-deployment/specifications/cost-and-limits.md#rows-read-by-search-and-related)
states the resulting budget.

Local writable opens migrate legacy grams transactionally from the stored
lexical text. Read-only opens can still query a legacy index. Cloudflare keeps
the published legacy store searchable while a new store builds. Fence existing
scans at migration, preserve uploads and their staged input, and retain the
legacy rows until their store is collected. Native snapshots maintain both
lexical tables in each fenced publication batch, including pCloud deltas.

## Local D1 comparison against `9645259`

Run `node --import tsx scripts/benchmark-local.ts REPORT_JSON` from
`packages/cloudflare` on each revision. The 100-note, 200-chunk synthetic R2
fixture uses the production handlers in local workerd. The search phase
alternates `apple` and `果樹園` for 20 requests.

| Phase             | Baseline rows written | Native rows written |
| ----------------- | --------------------: | ------------------: |
| Initial build     |                33,789 |               3,370 |
| One-note update   |                   675 |                 473 |
| Forced rebuild    |                33,590 |               3,365 |
| One-note deletion |                   484 |                 450 |

The search phase reported 236,880 → 40,060 D1 rows read and 1,344 → 1,224 ms
wall time across the 20 requests. These are single local runs. They do not
measure Worker CPU, worst-case query performance, or hosted billing.
