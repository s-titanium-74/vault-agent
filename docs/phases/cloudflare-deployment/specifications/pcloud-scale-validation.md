# pCloud scale validation

## Local trial

From the repository root, run the optional Miniflare test with an explicit
target. Start with 12 chunks for a smoke run, then use 10,000 for the
preliminary measurement.

```sh
VAULT_AGENT_PCLOUD_SCALE_CHUNKS=10000 npm --prefix packages/cloudflare run test -- test/pcloud-scale.test.ts --disableConsoleIntercept
```

The fixture uses separate short Markdown sections and checks the count in
the active D1 revision. The initial strict semantic build resumes from a
durable checkpoint after restarting Miniflare. The same test measures lexical,
semantic, and hybrid retrieval, applies an edit, rename, and delete, then
forces a full rebuild. It prints aggregate wall time, chunks per minute,
D1 storage high-water sampling, D1 rows read and written, synthetic pCloud calls,
and embedding and Vectorize work per phase. The retrieval summary includes
p95 from 20 samples for each mode. The D1 measurements exclude writes used by
the synthetic vector and embedding bindings. Vector similarity, hosted CPU,
latency, billing, and provider quotas require a hosted run.

## Hosted trial

1. Generate a public-safe fixture into a new local directory.

   ```sh
   npm --prefix packages/cloudflare exec -- tsx packages/cloudflare/scripts/pcloud-scale-fixture.ts /tmp/vault-agent-scale-50000 50000
   ```

2. Upload the generated `Notes/` subtree to a disposable pCloud folder.
   Configure a separate Worker, D1 database, and Vectorize index to scope the
   source to that folder. Use the [Cloudflare setup guide](../../../cloudflare-setup-guide.md)
   to configure authenticated management and enable semantic indexing. Keep
   credentials and endpoint configuration local.
3. Start a strict semantic rebuild with `POST /reindex` and
   `{"requireEmbeddings":true}`. Advance using the current checkpoint and
   the server's retry timing. Pause the client during the build, restart it,
   and recover the existing job using `GET /jobs/{jobId}`. Confirm that the
   completed active revision contains precisely 50,000 chunks.
4. Send 20 identical requests per mode to `POST /search` with query
   `"orchard"`, modes `embedding` and `hybrid`, and `limit: 3`.
   Record p95 and result availability. Repeat with a path filter and check
   that results remain within its scope. Use distinct synthetic text for
   edits to check when semantic results reflect the new source.
5. Edit, rename, and delete separate files. Record semantic visibility lag
   and check that old note IDs from the rename and deletion cannot be
   retrieved. Force a replacement build and verify the prior revision
   remains readable while the new generation is incomplete.
6. Run a separate trial with 50,001 chunks to exercise the validation target
   boundary. Observe recovery from an interrupted client and bounded Worker
   requests. Test a genuine storage limit only on a disposable deployment
   with an operator-approved quota and validate the previous publication.
7. Export aggregate measurements for each phase from Cloudflare analytics
   and the client. Capture time to first publication, chunks per minute,
   semantic visibility lag, search p95, peak D1 size during replacement,
   D1 rows read and written, Worker CPU, and Workers AI and Vectorize usage.
   Keep workspace and provider identifiers, tokens, and raw logs out of
   the results. Use the dedicated resource metrics to avoid counts from
   unrelated account activity.

## Local 10,000-chunk result

The preliminary Miniflare run passed with 100 synthetic notes and 10,000
indexed chunks. It resumed the initial build across a runtime restart.
After the edit, rename, and delete, the active index had 9,900 chunks and
the renamed and deleted note IDs were revoked. Forced rebuild verified that
the previous publication remained readable during replacement.

| Operation                                        | Wall time | Active chunks per minute | D1 rows read | D1 rows written | Peak sampled local D1 bytes | AI inputs | Vector upserts |
| ------------------------------------------------ | --------: | -----------------------: | -----------: | --------------: | --------------------------: | --------: | -------------: |
| Initial build with restart                       |   386.9 s |                    1,551 |      290,339 |         183,929 |                 156,147,712 |    10,000 |         10,000 |
| Edit, rename, delete through semantic visibility |   246.6 s |                    2,408 |      402,945 |         152,698 |                 268,996,608 |         2 |          9,900 |
| Forced rebuild                                   |   244.7 s |                    2,428 |      519,262 |         152,396 |                 381,882,368 |         1 |          9,900 |

| Search mode | Client p95 (20 requests) | D1 rows read (20 requests) |
| ----------- | -----------------------: | -------------------------: |
| Lexical     |                  84.1 ms |                  3,208,120 |
| Embedding   |                  96.6 ms |                  2,608,620 |
| Hybrid      |                 166.0 ms |                  5,408,760 |

The Vectorize query counts and dimensions from this run are omitted because
the measurement excluded typed arrays. The simulated vector store contributes
to local D1 file size. Storage measurements include retained generations, and
throughput for the edit uses the resulting active corpus size. Hosted CPU,
provider usage, and the 50,000-chunk target remain to be measured.
