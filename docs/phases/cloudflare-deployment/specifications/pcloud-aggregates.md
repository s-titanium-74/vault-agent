# Bounded orientation reads for Cloudflare pCloud

The overview, tree, tags and facets endpoints read projected metadata from the
published snapshot in path order. The projection includes vault-relative paths
and only the indexed frontmatter fields needed for orientation. Tree requests
read paths alone. Requests use the same D1 session, published index revision,
scope predicate and mutation suppression as other indexed reads. Overview note
counts reflect visible notes and the chunk count comes from the published
manifest.

Portable core consumes the metadata incrementally and preserves the existing
normalization, sorting, warning and response contracts. Tree accumulation keeps
folder summaries down to one level below the requested response depth so child
counts remain complete at the depth boundary.

The Worker reads at most 64 notes per D1 query and reserves at most 512 queries
for the orientation scan. It also applies a request deadline and caps retained
aggregation keys at 50,000 entries and 8 MiB of UTF-8 key text. The orientation
payload is limited to 1 MiB, including facet values. If any budget is exhausted,
the request returns `INDEX_BUDGET_EXCEEDED` with no partial counts. These are
request budgets. They do not affect snapshot admission or indexed search.

This path uses existing published notes and does not require a migration.
The graph reports and profiles continue to use their existing aggregate
budgets. D1 result, query and account limits still apply. On Workers Free,
the D1 limit of 50 queries per invocation can stop a scan before it reaches
the application budget. The existing Worker error envelope sanitizes platform
errors and omits partial counts. [Cloudflare D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
