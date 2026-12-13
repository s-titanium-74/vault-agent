import type {
  AggregateIndexView,
  IndexCompatibility,
  IndexRow,
} from "./portable/contracts.js";
import { SearchError } from "./errors.js";
import {
  DEFAULT_OVERVIEW_TOP_FOLDERS_LIMIT,
  DEFAULT_OVERVIEW_TOP_TAGS_LIMIT,
  DEFAULT_OVERVIEW_FRONTMATTER_FIELDS_LIMIT,
  DEFAULT_TREE_DEPTH,
  DEFAULT_TREE_LIMIT,
  DEFAULT_TAGS_LIMIT,
  DEFAULT_FACETS_LIMIT,
  FACET_VALUE_ALLOWLIST,
  FacetField,
  FolderNode,
  FrontmatterFieldEntry,
  OverviewResult,
  TagEntry,
  TopLevelFolderEntry,
  TreeResult,
  TagsResult,
  FacetsResult,
  OrientationParams,
  WarningItem,
} from "./schemas.js";
import { FreshnessMachine, type FreshnessState } from "./freshness.js";

const facetValueAllowlistSet = new Set<string>(FACET_VALUE_ALLOWLIST);

export interface OrientationContext {
  store: AggregateIndexView;
  compatibility: IndexCompatibility;
  config: { profiles: { frontmatter_value_allowlist: string[] } };
  freshnessMachine?: FreshnessMachine | null;
}

type OrientationMetadataContext = Omit<OrientationContext, "store"> & {
  store: Pick<AggregateIndexView, "getManifest">;
};

type OrientationAccumulator<T> = {
  add(note: IndexRow): void;
  finish(): OrientationOutput<T>;
};

type RetainOrientationKey = (key: string) => void;

export interface OrientationOutput<T> {
  data: T;
  warnings: WarningItem[];
}

function resolveFreshnessState(
  ctx: OrientationMetadataContext,
): FreshnessState {
  if (ctx.freshnessMachine) {
    return ctx.freshnessMachine.state;
  }
  const staleness = ctx.compatibility;
  if (staleness.incompatible) return "incompatible";
  if (staleness.stale) return "stale";
  return "fresh";
}

function assertUsableIndex(ctx: OrientationMetadataContext) {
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
  return manifest;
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

function normalizeTag(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.startsWith("#") ? value.slice(1) : value;
}

function normalizeFacetValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    return value.length === 0 ? null : value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function parseTagsJson(tagsJson: unknown): string[] {
  if (!tagsJson) return [];
  try {
    const parsed = JSON.parse(tagsJson as string) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeTag)
      .filter((t): t is string => t !== null && t.length > 0);
  } catch {
    return [];
  }
}

function parseFrontmatterFieldsJson(
  fieldsJson: unknown,
): Record<string, unknown> {
  if (!fieldsJson) return {};
  try {
    const parsed = JSON.parse(fieldsJson as string) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function parseAliasesJson(aliasesJson: unknown): string[] {
  if (!aliasesJson) return [];
  try {
    const parsed = JSON.parse(aliasesJson as string) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

interface FieldCounts {
  fieldCounts: Map<string, number>;
  valueCounts?: Map<string, Map<string, number>>;
  retain?: RetainOrientationKey;
}

function countFrontmatterFields(
  note: Record<string, unknown>,
  counts: FieldCounts,
): void {
  if (!note.has_frontmatter) return;

  const extraFields = parseFrontmatterFieldsJson(note.frontmatter_fields_json);
  for (const [name, rawValue] of Object.entries(extraFields)) {
    incrementFieldCount(name, rawValue, counts);
  }

  if (note.frontmatter_title !== null && note.frontmatter_title !== undefined) {
    incrementFieldCount("title", note.frontmatter_title, counts);
  }

  const aliases = parseAliasesJson(note.aliases_json);
  if (aliases.length > 0) {
    incrementFieldCount("aliases", aliases, counts);
  }

  const tags = parseTagsJson(note.tags_json);
  if (tags.length > 0) {
    incrementFieldCount("tags", tags, counts);
  }

  if (note.date_value) {
    incrementFieldCount("date", note.date_value, counts);
  }
  if (note.created_value) {
    incrementFieldCount("created", note.created_value, counts);
  }
  if (note.updated_value) {
    incrementFieldCount("updated", note.updated_value, counts);
  }
}

function incrementFieldCount(
  name: string,
  rawValue: unknown,
  counts: FieldCounts,
): void {
  incrementCount(counts.fieldCounts, name, counts.retain);

  if (!counts.valueCounts || !facetValueAllowlistSet.has(name)) return;

  let values: unknown[];
  if (Array.isArray(rawValue)) {
    values = rawValue;
  } else {
    values = [rawValue];
  }

  const seenValues = new Set<string>();
  for (const v of values) {
    const normalized = normalizeFacetValue(v);
    if (normalized === null) continue;
    if (seenValues.has(normalized)) continue;
    seenValues.add(normalized);

    const fieldMap = counts.valueCounts.get(name) ?? new Map<string, number>();
    incrementCount(fieldMap, normalized, counts.retain);
    counts.valueCounts.set(name, fieldMap);
  }
}

function sortByCountThenName<T extends { noteCount: number }>(
  items: T[],
  nameKey: keyof T,
): T[] {
  return items.sort((a, b) => {
    if (b.noteCount !== a.noteCount) {
      return b.noteCount - a.noteCount;
    }
    const aName = String(a[nameKey] ?? "");
    const bName = String(b[nameKey] ?? "");
    return aName.localeCompare(bName);
  });
}

function incrementCount(
  counts: Map<string, number>,
  name: string,
  retain?: RetainOrientationKey,
) {
  const count = counts.get(name);
  if (count === undefined) retain?.(name);
  counts.set(name, (count ?? 0) + 1);
}

function countTags(
  note: IndexRow,
  tagCounts: Map<string, number>,
  retain?: RetainOrientationKey,
) {
  for (const tag of new Set(parseTagsJson(note.tags_json))) {
    incrementCount(tagCounts, tag, retain);
  }
}

function sortedEntries<K extends "path" | "tag" | "name" | "value">(
  counts: Map<string, number>,
  key: K,
) {
  return sortByCountThenName(
    Array.from(
      counts,
      ([name, noteCount]) =>
        ({
          [key]: name,
          noteCount,
        }) as { noteCount: number } & Record<K, string>,
    ),
    key,
  );
}

function collect<T>(
  ctx: OrientationContext,
  accumulator: OrientationAccumulator<T>,
) {
  for (const row of ctx.store.getAllNotes()) accumulator.add(row);
  return accumulator.finish();
}

export function getOverview(ctx: OrientationContext) {
  const result = collect(ctx, overviewAccumulator(ctx, {}));
  result.data.chunkCount ??= ctx.store.getAllChunkIds().length;
  return result;
}

function overviewAccumulator(
  ctx: OrientationMetadataContext,
  _params: OrientationParams,
  retain?: RetainOrientationKey,
): OrientationAccumulator<OverviewResult> {
  const manifest = assertUsableIndex(ctx);
  const folderCounts = new Map<string, number>();
  const tagCounts = new Map<string, number>();
  const fieldCounts = new Map<string, number>();
  let noteCount = 0;

  return {
    add(note) {
      noteCount++;
      const path = note.path as string;
      const firstSlash = path.indexOf("/");
      if (firstSlash > 0) {
        incrementCount(folderCounts, path.slice(0, firstSlash), retain);
      }
      countTags(note, tagCounts, retain);
      countFrontmatterFields(note, { fieldCounts, retain });
    },
    finish() {
      const topLevelFolders: TopLevelFolderEntry[] = sortedEntries(
        folderCounts,
        "path",
      ).slice(0, DEFAULT_OVERVIEW_TOP_FOLDERS_LIMIT);
      const topTags: TagEntry[] = sortedEntries(tagCounts, "tag").slice(
        0,
        DEFAULT_OVERVIEW_TOP_TAGS_LIMIT,
      );
      const frontmatterFields: FrontmatterFieldEntry[] = sortedEntries(
        fieldCounts,
        "name",
      ).slice(0, DEFAULT_OVERVIEW_FRONTMATTER_FIELDS_LIMIT);

      const warnings: WarningItem[] = [];
      if (topLevelFolders.length < folderCounts.size) {
        warnings.push({
          code: "TOP_LEVEL_FOLDERS_TRUNCATED",
          message: `Top-level folders list was truncated to ${DEFAULT_OVERVIEW_TOP_FOLDERS_LIMIT} entries.`,
        });
      }
      if (topTags.length < tagCounts.size) {
        warnings.push({
          code: "TOP_TAGS_TRUNCATED",
          message: `Top tags list was truncated to ${DEFAULT_OVERVIEW_TOP_TAGS_LIMIT} entries.`,
        });
      }
      if (frontmatterFields.length < fieldCounts.size) {
        warnings.push({
          code: "FRONTMATTER_FIELDS_TRUNCATED",
          message: `Frontmatter fields list was truncated to ${DEFAULT_OVERVIEW_FRONTMATTER_FIELDS_LIMIT} entries.`,
        });
      }

      const freshness = resolveFreshnessState(ctx);
      const fw = freshnessWarning(freshness);
      if (fw) warnings.push(fw);

      return {
        data: {
          noteCount,
          chunkCount: manifest.chunkCount,
          topLevelFolders,
          topTags,
          frontmatterFields,
          indexFreshness: freshness,
        },
        warnings,
      };
    },
  };
}

interface FolderSummary {
  path: string;
  recursiveCount: number;
  directCount: number;
  children: Map<string, FolderSummary>;
}

function folderSummary(path: string): FolderSummary {
  return { path, recursiveCount: 0, directCount: 0, children: new Map() };
}

export function getTree(ctx: OrientationContext, params: OrientationParams) {
  return collect(ctx, treeAccumulator(ctx, params));
}

function treeAccumulator(
  ctx: OrientationMetadataContext,
  params: OrientationParams,
  retain?: RetainOrientationKey,
): OrientationAccumulator<TreeResult> {
  assertUsableIndex(ctx);
  const depth = params.depth ?? DEFAULT_TREE_DEPTH;
  const limit = params.limit ?? DEFAULT_TREE_LIMIT;
  const directOnly = params.directOnly ?? false;
  const root = folderSummary("");

  function buildNode(folder: FolderSummary): FolderNode {
    return {
      path: folder.path,
      noteCount: directOnly ? folder.directCount : folder.recursiveCount,
      childFolders: folder.children.size,
      children: [],
    };
  }

  return {
    add(note) {
      const path = note.path as string;
      let parent = root;
      let slash = path.indexOf("/");
      parent.recursiveCount++;
      // The last level is counted for childFolders on the visible depth boundary.
      for (let level = 1; slash > 0 && level <= depth; level++) {
        const prefix = path.slice(0, slash);
        let folder = parent.children.get(prefix);
        if (!folder) {
          retain?.(prefix);
          folder = folderSummary(prefix);
          parent.children.set(prefix, folder);
        }
        parent = folder;
        parent.recursiveCount++;
        slash = path.indexOf("/", slash + 1);
      }
      if (slash < 0) parent.directCount++;
    },
    finish() {
      const warnings: WarningItem[] = [];
      const tree = buildNode(root);
      const queue = [{ summary: root, node: tree, depth: 1 }];
      let nodesCount = 1;
      let truncated = false;

      for (const { summary, node, depth: nodeDepth } of queue) {
        if (nodeDepth >= depth) continue;
        const childPaths = [...summary.children.keys()].sort();
        for (const path of childPaths) {
          if (nodesCount >= limit) {
            truncated = true;
            break;
          }
          const child = summary.children.get(path)!;
          const childNode = buildNode(child);
          node.children.push(childNode);
          nodesCount++;
          queue.push({ summary: child, node: childNode, depth: nodeDepth + 1 });
        }
      }

      if (truncated) {
        warnings.push({
          code: "TREE_LIMIT_EXCEEDED",
          message: `Tree output was truncated to ${limit} nodes.`,
        });
      }

      const freshness = resolveFreshnessState(ctx);
      const fw = freshnessWarning(freshness);
      if (fw) warnings.push(fw);
      return { data: { tree, indexFreshness: freshness }, warnings };
    },
  };
}

export function getTags(ctx: OrientationContext, params: OrientationParams) {
  return collect(ctx, tagsAccumulator(ctx, params));
}

function tagsAccumulator(
  ctx: OrientationMetadataContext,
  params: OrientationParams,
  retain?: RetainOrientationKey,
): OrientationAccumulator<TagsResult> {
  assertUsableIndex(ctx);
  const limit = params.limit ?? DEFAULT_TAGS_LIMIT;
  const tagCounts = new Map<string, number>();
  return {
    add(note) {
      countTags(note, tagCounts, retain);
    },
    finish() {
      const tags = sortedEntries(tagCounts, "tag").slice(0, limit);
      const freshness = resolveFreshnessState(ctx);
      const fw = freshnessWarning(freshness);
      return {
        data: { tags, indexFreshness: freshness },
        warnings: fw ? [fw] : [],
      };
    },
  };
}

export function getFacets(ctx: OrientationContext, params: OrientationParams) {
  return collect(ctx, facetsAccumulator(ctx, params));
}

function facetsAccumulator(
  ctx: OrientationMetadataContext,
  params: OrientationParams,
  retain?: RetainOrientationKey,
): OrientationAccumulator<FacetsResult> {
  assertUsableIndex(ctx);
  const limit = params.limit ?? DEFAULT_FACETS_LIMIT;
  const fieldCounts = new Map<string, number>();
  const valueCounts = new Map<string, Map<string, number>>();
  return {
    add(note) {
      countFrontmatterFields(note, { fieldCounts, valueCounts, retain });
    },
    finish() {
      const fields: FacetField[] = sortedEntries(fieldCounts, "name")
        .slice(0, limit)
        .map((field) => {
          const values = valueCounts.get(field.name);
          return values
            ? { ...field, values: sortedEntries(values, "value") }
            : field;
        });
      const freshness = resolveFreshnessState(ctx);
      const fw = freshnessWarning(freshness);
      return {
        data: { fields, indexFreshness: freshness },
        warnings: fw ? [fw] : [],
      };
    },
  };
}

export const orientationAccumulators = {
  vault_overview: overviewAccumulator,
  vault_tree: treeAccumulator,
  vault_tags: tagsAccumulator,
  vault_facets: facetsAccumulator,
};
