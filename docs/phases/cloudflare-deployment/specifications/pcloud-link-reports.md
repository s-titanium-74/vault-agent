# Bounded link reports for Cloudflare pCloud

Note links, backlinks, broken links, orphan notes, and link summaries run
against the published pCloud index. The Worker reads two keyset-paged D1
projections. The first provides visible note IDs, paths and titles. The
second provides each visible source's indexed link JSON. It reads both
projections from the same pinned D1 session and validates the publication
and mutation epoch before returning. Excluded paths and suppressed mutations
are omitted as both sources and targets. A link to one of those targets is
unresolved in the visible graph.

Portable core uses the same link normalization, ordering, counts and warning
schemas for local and cloud requests. Global queries retain exact counts and
only the requested leading results. A summary scoped to a folder counts its
outgoing links and ranks its notes using links from the entire visible graph.
Direct note reports preserve all matching outlinks and backlinks within the
response budget. All responses contain indexed link metadata.

The Worker caps D1 work at 768 queries and 15 seconds, the visible note
catalog at 50,000 notes and 8 MiB of identifying text, the scan at 250,000
links, and the returned payload at 1 MiB. It caps link rows at 32 per query
and catalog rows at 96 per query. Hitting a budget returns
`INDEX_BUDGET_EXCEEDED` without partial counts or edges. D1 plan limits can
stop a scan earlier. The graph requires no migration and uses the existing
note link metadata. [Cloudflare D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
