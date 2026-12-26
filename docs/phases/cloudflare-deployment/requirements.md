# Cloudflare Deployment Requirements

Status: Ready for Review

Tracking: [#29](https://github.com/s-titanium-74/vault-agent/issues/29).
Specification scope: [#30](https://github.com/s-titanium-74/vault-agent/issues/30).
This phase is a separate deployment track alongside the local feature phases.
No cloud implementation or deployment is included in #30.

## Product And Privacy Boundary

- Preserve local-first defaults, localhost binding, local-only lexical search,
  and ordinary installation without cloud dependencies or accounts.
- Offer a separately installed edition in the user's Cloudflare account with
  one vault per deployment. No multi-tenant service, billing product, note
  editing, answer generation, or automatic context expansion.
- Require explicit external-storage setup and scoped manual upload. Include
  allowed Markdown and attachments together in the selected scope. Require
  separate opt-in for Workers AI processing of chunk inputs and search queries.
- Authenticate every data, metadata, status, indexing, ingestion, and MCP
  surface. Keep source buckets private and diagnostics sanitized.

Details: [security and configuration](specifications/security-configuration.md).

## Portable Architecture

Define asynchronous read-only source, metadata/lexical, vector, and embedding
contracts. Keep parsing, chunking, filter semantics, ranking, IDs, and compact
schemas in core. Keep Node filesystem, SQLite/native extensions, configuration
loaders, watchers, Git, and Cloudflare bindings behind runtime adapters.

Use portable vault identity independent of absolute filesystem roots. Preserve
existing path-based note IDs and note/index-based chunk IDs; state their edit
and rename limits explicitly. Keep source and index storage independent.

Details: [architecture and contracts](specifications/architecture-contracts.md).
Semantic adapter details: [opt-in semantic retrieval](specifications/semantic-retrieval.md).
Extraction details: [portable core](specifications/portable-core.md).

## API And Client Scope

Inventory and specify all existing HTTP, CLI, and MCP retrieval surfaces,
including attachments, structured filters, orientation, links, guidance,
profiles, status, indexing, watch, and sync. Initial cloud delivery includes
Workers `/mcp` as well as HTTP retrieval; do not assume local stdio uses HTTP.
Unsupported operations fail explicitly; no silent capability gaps.

Details: [API and clients](specifications/api-clients.md).

## Ingestion And Consistency

Use a dedicated `vault-agent upload` workflow without changing `sync`.
Dry run sends no vault data. Bound jobs across requests, persist checkpoints,
and support idempotent retry. Define publication, stale reads, replacement,
deletion, recovery, model migrations, and exclusions across independent stores.

Details: [ingestion and consistency](specifications/ingestion-consistency.md).

Changed-source optimization #48 follows
[incremental publication](specifications/incremental-publication.md): shared-core
delta preparation, one authoritative SQL transaction, and explicitly reported
optional cloud vector lag. D1 body storage remains in scope; AI Search is excluded.
The implementation is covered by local synthetic tests and a
[matched hosted lexical comparison](specifications/remote-incremental-update-2026-11-01.md).
Operator rollout, hosted semantic catch-up and actual Cron/CLI timing remain separate.

## Validation And Delivery Gates

Idle reconciliation #43 follows [read-only detection](specifications/idle-reconciliation.md):
completed unchanged checks write no D1 rows; bounded-scan fallback, resumable
work and retention are separate costs. Runtime logs provide transient detection
outcomes; status must not infer Cron health from persisted observation age.

R2 + D1 + Workers AI + Vectorize is the selected initial composition subject
to the bounded compatibility tasks recorded in the validation specification.
Official documentation establishes feasibility, not application compatibility.
No production content may be onboarded before authentication, exclusions,
revision isolation, and synthetic end-to-end tests pass.

Details: [validation and rollout](specifications/validation-rollout.md).

Acceptance for #30:

- Data flows, API/capability scope, trust boundaries, and rollout gates are
  specified and linked from the product plan.
- Local defaults and no-external-provider operation remain explicit.
- Storage decisions and unresolved compatibility tasks have owners, pass
  criteria, and a defined failure action.
- Later issues have externally visible behavior to implement; failed
  validation requires a specification revision before changing that behavior.
- User scope decisions include initial Workers MCP and scoped Markdown plus
  attachments, with semantic processing separately enabled.

Implementation milestone #32: [Workers retrieval](specifications/workers-retrieval.md).

Implementation milestone #34: [scoped autonomous ingestion](specifications/scoped-ingestion.md).

Implementation milestone #35: [self-deployment and measurement](specifications/self-deployment.md).

## pCloud source extension

See [pCloud source contract](specifications/pcloud-source.md) for default read-only scope, explicit setup,
SQLite/D1 data retention, polling and revision failures. pCloud mode uses no
R2 original, staging or snapshot copy. Filesystem/R2 defaults remain unchanged.
Opt-in Markdown MCP writes support review (default) and explicit direct mode
in Node and Workers (#72), retaining the exclusive-writer concurrency boundary.

### pCloud synchronization performance on Workers

Measure the time from an external save to a searchable revision separately
from the time to construct a complete index. A scheduled check may arrive up
to one Cron interval after a save, with additional variation from scheduling
and provider latency. An aggregation window starts when the Worker first
observes the change. A zero window should allow that same check to start
work. Publication can require additional invocations.
Keep the default window at 120 seconds. With writes enabled, an existing
note can return its latest source text through `get_note` while the indexed
version is pending. Search and chunk reads use the published index. Reject a
chunk reference with `REVISION_CHANGED` if its version is not the indexed one.

| Scenario                             | Acceptance evidence                                                                                                                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unchanged head                       | A fresh, compatible baseline avoids a folder scan and adds no ingestion writes. Report cleanup separately.                                                                                              |
| One edit and repeated saves          | Compare immediate processing with a fixed aggregation window. Count checks, provider requests and D1 rows written through publication. Search must return the final revision.                           |
| Several small edits                  | Demonstrate selective publication above four paths and safe fallback when identity, link resolution or transaction limits prevent it.                                                                   |
| Initial index and staged replacement | Compare checkpoints, scheduled invocations and D1 rows written on identical synthetic inputs. Include both short and long notes. Verify restart behavior and continued access to the prior publication. |

Vary the number of items per checkpoint and the number of checkpoints per
invocation independently. For identical inputs, reduce elapsed work without
increasing total D1 rows written during initial construction or replacement.
Record note and chunk counts with measurements.
A change in either can alter the cost of a rebuild. Keep the existing
publication checks, source scope and retry behavior throughout.

See [build batches](specifications/pcloud-build-batches.md) (#124),
[selective publication limits](specifications/pcloud-selective-batch-budget.md)
(#125) and [Cron timing](specifications/pcloud-cron-timing.md) (#126, #127).

Decide in-place publication by the rows that actually change, with a separate
bound on comparison (#129). A verified new note may contain internal links
when its targets and its effect on other notes can be determined within fixed
limits (#130). The same applies to changed links in an existing note whose
path, title and aliases are unchanged (#133). Results must equal a full rebuild, and D1 rows written through
publication must not increase for the same input. Record why work moved from a
selective update to a complete observation or rebuild, using fixed codes and
counts without source content or additional D1 writes (#131). See
[changed-work budgets](specifications/pcloud-selective-batch-budget.md) and
[update path transitions](specifications/pcloud-delta-fallbacks.md).
