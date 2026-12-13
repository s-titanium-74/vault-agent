import type {
  AggregateIndexView,
  IndexCompatibility,
  IndexRow,
} from "./portable/contracts.js";
import { SearchError } from "./errors.js";
import { FreshnessMachine, type FreshnessState } from "./freshness.js";
import { normalizePathFilter } from "./search-filters.js";
import {
  BacklinksResult,
  BrokenLinksResult,
  DEFAULT_LINK_RESULT_LIMIT,
  DEFAULT_LINK_SUMMARY_LIMIT,
  LinkEdge,
  LinkNoteResult,
  LinkSummaryResult,
  LinkedNoteSummary,
  MAX_LINK_RESULT_LIMIT,
  MAX_LINK_SUMMARY_LIMIT,
  OrphanNotesResult,
  WarningItem,
} from "./schemas.js";
import type { WikilinkInfo } from "./types.js";

export interface LinkGraphContext {
  store: AggregateIndexView;
  compatibility: IndexCompatibility;
  config: { profiles: { frontmatter_value_allowlist: string[] } };
  freshnessMachine?: FreshnessMachine | null;
}

export interface LinkGraphParams {
  limit?: number;
  pathPrefix?: string;
}

export interface LinkGraphOutput<T> {
  data: T;
  warnings: WarningItem[];
}

export type LinkGraphMetadataContext = Omit<LinkGraphContext, "store"> & {
  store: Pick<AggregateIndexView, "getManifest">;
};

type LinkGraphResults = {
  vault_links: LinkNoteResult;
  vault_backlinks: BacklinksResult;
  vault_broken_links: BrokenLinksResult;
  vault_orphans: OrphanNotesResult;
  vault_link_summary: LinkSummaryResult;
};

type LinkGraphOperation = keyof LinkGraphResults;

export type LinkGraphRequest = {
  [Operation in LinkGraphOperation]: {
    operation: Operation;
  } & (Operation extends "vault_links" | "vault_backlinks"
    ? { noteId: string }
    : { params: LinkGraphParams });
}[LinkGraphOperation];

type LinkGraphAccumulator<Result> = {
  addNote(row: IndexRow): void;
  addLinks(row: IndexRow): void;
  finish(): LinkGraphOutput<Result>;
};

type LinkGraphBudget = {
  visitLink?: () => void;
  retainEdge?: (edge: LinkEdge, replaced?: LinkEdge) => void;
};

function resolveFreshnessState(ctx: LinkGraphMetadataContext): FreshnessState {
  if (ctx.freshnessMachine) {
    return ctx.freshnessMachine.state;
  }
  const staleness = ctx.compatibility;
  if (staleness.incompatible) return "incompatible";
  if (staleness.stale) return "stale";
  return "fresh";
}

function assertUsableIndex(ctx: LinkGraphMetadataContext): void {
  const manifest = ctx.store.getManifest();
  if (!manifest) {
    throw new SearchError(
      "INDEX_NOT_FOUND",
      "No usable index found. Run `vault-agent index` or `vault-agent reindex`.",
    );
  }

  const staleness = ctx.compatibility;
  if (staleness.incompatible) {
    throw new SearchError(
      "INDEX_INCOMPATIBLE",
      `Index is incompatible and must be rebuilt. ${staleness.details}`,
    );
  }
}

function freshnessWarning(state: FreshnessState): WarningItem | null {
  switch (state) {
    case "stale":
      return {
        code: "INDEX_STALE",
        message: "Index may be outdated. Run `vault-agent index` to refresh.",
      };
    case "pending":
      return {
        code: "INDEX_PENDING",
        message: "Index update is pending.",
      };
    case "updating":
      return {
        code: "INDEX_UPDATING",
        message: "Index update is in progress.",
      };
    case "unknown":
      return {
        code: "INDEX_UNKNOWN",
        message: "Index freshness is unknown.",
      };
    case "fresh":
    case "incompatible":
      return null;
  }
}

export function getNoteLinks(ctx: LinkGraphContext, noteId: string) {
  return collect(
    ctx,
    createLinkGraphAccumulator<"vault_links">(ctx, {
      operation: "vault_links",
      noteId,
    }),
  );
}

export function getBacklinks(ctx: LinkGraphContext, noteId: string) {
  return collect(
    ctx,
    createLinkGraphAccumulator<"vault_backlinks">(ctx, {
      operation: "vault_backlinks",
      noteId,
    }),
  );
}

export function getBrokenLinks(
  ctx: LinkGraphContext,
  params: LinkGraphParams = {},
) {
  return collect(
    ctx,
    createLinkGraphAccumulator<"vault_broken_links">(ctx, {
      operation: "vault_broken_links",
      params,
    }),
  );
}

export function getOrphanNotes(
  ctx: LinkGraphContext,
  params: LinkGraphParams = {},
) {
  return collect(
    ctx,
    createLinkGraphAccumulator<"vault_orphans">(ctx, {
      operation: "vault_orphans",
      params,
    }),
  );
}

export function getLinkSummary(
  ctx: LinkGraphContext,
  params: LinkGraphParams = {},
) {
  return collect(
    ctx,
    createLinkGraphAccumulator<"vault_link_summary">(ctx, {
      operation: "vault_link_summary",
      params,
    }),
  );
}

function collect<T>(
  ctx: LinkGraphContext,
  accumulator: LinkGraphAccumulator<T>,
) {
  const rows = ctx.store.getAllNotes();
  for (const row of rows) accumulator.addNote(row);
  for (const row of rows) accumulator.addLinks(row);
  return accumulator.finish();
}

export function createLinkGraphAccumulator<
  Operation extends LinkGraphOperation,
>(
  ctx: LinkGraphMetadataContext,
  request: Extract<LinkGraphRequest, { operation: Operation }>,
  budget?: LinkGraphBudget,
): LinkGraphAccumulator<LinkGraphResults[Operation]>;
export function createLinkGraphAccumulator(
  ctx: LinkGraphMetadataContext,
  request: LinkGraphRequest,
  budget?: LinkGraphBudget,
): LinkGraphAccumulator<LinkGraphResults[LinkGraphOperation]> {
  assertUsableIndex(ctx);
  const operation = request.operation;
  const noteId = "noteId" in request ? request.noteId : null;
  const limit = clampLimit(
    "params" in request ? request.params.limit : undefined,
    operation === "vault_link_summary"
      ? DEFAULT_LINK_SUMMARY_LIMIT
      : DEFAULT_LINK_RESULT_LIMIT,
    operation === "vault_link_summary"
      ? MAX_LINK_SUMMARY_LIMIT
      : MAX_LINK_RESULT_LIMIT,
  );
  const pathPrefix =
    operation === "vault_link_summary"
      ? normalizePathPrefix(request.params.pathPrefix)
      : null;
  const notes = new Map<string, LinkedNoteSummary>();
  const outlinks: LinkEdge[] = [];
  const backlinks: LinkEdge[] = [];
  const broken: LinkEdge[] = [];
  let resolvedCount = 0;
  let unresolvedCount = 0;

  return {
    addNote(row) {
      const id = String(row.note_id);
      notes.set(id, {
        noteId: id,
        path: String(row.path),
        title: (row.title as string) ?? null,
        inboundCount: 0,
        outboundCount: 0,
      });
    },
    addLinks(row) {
      const source = notes.get(String(row.note_id));
      if (!source) return;
      for (const link of parseLinks(row.links_json)) {
        budget?.visitLink?.();
        const target = link.resolved ? notes.get(link.resolved) : undefined;
        if (operation === "vault_links" || operation === "vault_backlinks") {
          if (operation === "vault_links" && source.noteId === noteId) {
            const edge = linkEdge(source, target, link);
            budget?.retainEdge?.(edge);
            outlinks.push(edge);
          }
          if (target?.noteId === noteId) {
            const edge = linkEdge(source, target, link);
            budget?.retainEdge?.(edge);
            backlinks.push(edge);
          }
        } else if (operation === "vault_broken_links") {
          if (!target) {
            unresolvedCount++;
            const edge = linkEdge(source, target, link);
            retainLeading(
              broken,
              edge,
              limit,
              compareEdges,
              budget?.retainEdge,
            );
          }
        } else {
          if (target) {
            source.outboundCount++;
            target.inboundCount++;
          }
          if (!pathPrefix || isUnderPathPrefix(source.path, pathPrefix)) {
            if (target) resolvedCount++;
            else unresolvedCount++;
          }
        }
      }
    },
    finish() {
      const freshness = resolveFreshnessState(ctx);
      const warnings = warningsForFreshness(freshness);
      if (operation === "vault_links" || operation === "vault_backlinks") {
        const note = notes.get(request.noteId);
        if (!note) throw new SearchError("NOTE_NOT_FOUND", "Note not found.");
        return {
          data: {
            noteId: note.noteId,
            path: note.path,
            title: note.title,
            ...(operation === "vault_links"
              ? { outlinks: outlinks.sort(compareEdges) }
              : {}),
            backlinks: backlinks.sort(compareEdges),
            indexFreshness: freshness,
          },
          warnings,
        };
      }
      if (operation === "vault_broken_links") {
        return {
          data: {
            links: broken,
            limit,
            total: unresolvedCount,
            indexFreshness: freshness,
          },
          warnings: [
            ...truncationWarning(
              "BROKEN_LINKS_TRUNCATED",
              unresolvedCount,
              limit,
            ),
            ...warnings,
          ],
        };
      }

      const results: LinkedNoteSummary[] = [];
      let noteCount = 0;
      let orphanCount = 0;
      let linkedCount = 0;
      for (const note of notes.values()) {
        if (pathPrefix && !isUnderPathPrefix(note.path, pathPrefix)) continue;
        noteCount++;
        const orphan = note.inboundCount === 0 && note.outboundCount === 0;
        if (orphan) orphanCount++;
        if (operation === "vault_orphans" && orphan) {
          retainLeading(results, note, limit, compareLinkedNotes);
        } else if (operation === "vault_link_summary" && !orphan) {
          linkedCount++;
          retainLeading(results, note, limit, compareSummaryRank);
        }
      }
      if (operation === "vault_orphans") {
        return {
          data: {
            notes: results,
            limit,
            total: orphanCount,
            indexFreshness: freshness,
          },
          warnings: [
            ...truncationWarning("ORPHAN_NOTES_TRUNCATED", orphanCount, limit),
            ...warnings,
          ],
        };
      }
      return {
        data: {
          noteCount,
          resolvedLinkCount: resolvedCount,
          unresolvedLinkCount: unresolvedCount,
          orphanNoteCount: orphanCount,
          topLinkedNotes: results,
          limit,
          pathPrefix,
          indexFreshness: freshness,
        },
        warnings: [
          ...truncationWarning(
            "TOP_LINKED_NOTES_TRUNCATED",
            linkedCount,
            limit,
          ),
          ...warnings,
        ],
      };
    },
  };
}

function linkEdge(
  source: LinkedNoteSummary,
  target: LinkedNoteSummary | undefined,
  link: WikilinkInfo,
): LinkEdge {
  return {
    sourceNoteId: source.noteId,
    sourcePath: source.path,
    sourceTitle: source.title,
    targetNoteId: target?.noteId ?? null,
    targetPath: target?.path ?? null,
    targetTitle: target?.title ?? null,
    rawTarget: link.target,
    targetHeading: link.heading,
    display: link.display,
    kind: link.kind === "markdown" ? "markdown" : "wiki",
    resolved: Boolean(target),
  };
}

function retainLeading<T>(
  results: T[],
  value: T,
  limit: number,
  compare: (a: T, b: T) => number,
  retain?: (value: T, replaced?: T) => void,
) {
  if (results.length === limit && compare(value, results[limit - 1]!) >= 0)
    return;
  let lo = 0;
  let hi = results.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(value, results[mid]!) < 0) hi = mid;
    else lo = mid + 1;
  }
  retain?.(value, results.length === limit ? results[limit - 1] : undefined);
  results.splice(lo, 0, value);
  if (results.length > limit) results.pop();
}

function parseLinks(linksJson: unknown): WikilinkInfo[] {
  if (!linksJson) return [];
  try {
    const parsed = JSON.parse(linksJson as string) as unknown;
    if (!Array.isArray(parsed)) return [];
    const links: WikilinkInfo[] = parsed
      .filter((item): item is Partial<WikilinkInfo> => {
        return typeof item === "object" && item !== null;
      })
      .map((item) => {
        const kind: WikilinkInfo["kind"] =
          item.kind === "markdown" ? "markdown" : "wiki";
        return {
          target: typeof item.target === "string" ? item.target : "",
          heading: typeof item.heading === "string" ? item.heading : null,
          display: typeof item.display === "string" ? item.display : null,
          resolved: typeof item.resolved === "string" ? item.resolved : null,
          kind,
        };
      })
      .filter((item) => item.target.length > 0);
    return links;
  } catch {
    return [];
  }
}

function clampLimit(
  limit: number | undefined,
  fallback: number,
  max: number,
): number {
  if (limit === undefined) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(limit)));
}

function warningsForFreshness(state: FreshnessState): WarningItem[] {
  const warning = freshnessWarning(state);
  return warning ? [warning] : [];
}

function truncationWarning(
  code: string,
  total: number,
  limit: number,
): WarningItem[] {
  if (total <= limit) return [];
  return [
    {
      code,
      message: `Result was truncated to ${limit} entries.`,
      details: { total, limit },
    },
  ];
}

function compareEdges(a: LinkEdge, b: LinkEdge): number {
  const source = a.sourcePath.localeCompare(b.sourcePath);
  if (source !== 0) return source;
  return a.rawTarget.localeCompare(b.rawTarget);
}

function compareLinkedNotes(
  a: LinkedNoteSummary,
  b: LinkedNoteSummary,
): number {
  return a.path.localeCompare(b.path);
}

function compareSummaryRank(a: LinkedNoteSummary, b: LinkedNoteSummary) {
  const difference =
    b.inboundCount + b.outboundCount - a.inboundCount - a.outboundCount;
  return difference || compareLinkedNotes(a, b);
}

function normalizePathPrefix(value: string | undefined): string | null {
  if (!value) return null;
  return normalizePathFilter(value);
}

function isUnderPathPrefix(notePath: string, prefix: string): boolean {
  return notePath === prefix || notePath.startsWith(`${prefix}/`);
}
