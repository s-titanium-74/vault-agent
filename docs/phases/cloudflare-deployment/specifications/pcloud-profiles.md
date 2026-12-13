# Bounded profile reads for Cloudflare pCloud (#100)

The existing metadata and Markdown style profile endpoints scan the published
pCloud index in bounded D1 pages. The Worker admits rows through the same path
and mutation visibility rules as other indexed reads. Core applies the existing
filters, frontmatter allowlist, ranking, truncation and freshness semantics.
Stable and representative examples retain only their note ID, relative path,
title and internal ranking score. Response envelopes and capabilities stay the
same for HTTP and MCP. Local and R2 callers continue using the shared profile
implementation.

Metadata profiles project only the necessary index fields. Style profiles also
fetch heading paths for notes that pass the requested filters. New notes carry
a compact attachment count computed at index time with the existing counting
rule. For earlier rows without that count, the Worker reads the indexed text of
matched notes in bounded pages to preserve legacy attachment counts. A full
reindex populates the derived count. No source body fetch or schema migration is
needed. Responses and logs omit both note bodies and chunk bodies.

Requests cap database reads, elapsed time, intermediate heading pages, retained
aggregation keys and response size. A budget error returns no partial counts or
example selection. Worker and D1 platform limits can stop a request earlier,
particularly on the Free plan. Existing revision checks still reject results
if published state changes during the read. These are profile request budgets
and do not limit index admission. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
