import {
  planPCloudDiffEvents,
  type PCloudDiffEvent,
  type PCloudSource,
} from "./pcloud.js";

/** Folder evidence from the published index, keyed by provider folder ID. */
export interface PCloudIndexedFolders {
  /** Paths of those requested folders that directly hold an indexed note. */
  find(ids: readonly string[]): Promise<Map<string, string>>;
  /** Paths of every folder that directly holds an indexed note. */
  all(): Promise<Map<string, string>>;
}

/**
 * Place each event relative to the vault, then plan the eligible note changes.
 * A folder ID is outside only when a complete current folder tree lacks it.
 * The caller must confirm afterwards that the account head did not rewind.
 */
export async function classifyPCloudDiff(
  source: Pick<PCloudSource, "readFolderTree">,
  events: readonly PCloudDiffEvent[],
  published: ReadonlyMap<string, { path: string; version: string }>,
  indexed: PCloudIndexedFolders,
  rootId: string,
  allowed: (path: string) => boolean,
  signal: AbortSignal,
) {
  const ids = new Set<string>();
  let foldersChanged = false;
  for (const event of events) {
    ids.add(event.parentId);
    if (event.action !== "folder") continue;
    foldersChanged = true;
    ids.add(event.folderId);
  }
  ids.delete(rootId);
  if (rootId !== "0") ids.delete("0");
  // A folder event can invalidate the published location of any folder.
  const parents = foldersChanged
    ? new Map<string, string>()
    : await indexed.find([...ids]);
  const outside = new Set<string>();
  if (foldersChanged || [...ids].some((id) => !parents.has(id))) {
    const tree = await source.readFolderTree(signal);
    // Events name only the new parent, so detect indexed notes that left.
    if (foldersChanged)
      for (const [id, path] of await indexed.all())
        if (tree.get(id) !== path) return null;
    for (const id of ids) {
      const path = tree.get(id);
      if (path === undefined) outside.add(id);
      else parents.set(id, path);
    }
  }
  return planPCloudDiffEvents(
    events,
    published,
    parents,
    outside,
    rootId,
    allowed,
  );
}
