import { expect, it, vi } from "vitest";
import { classifyPCloudDiff } from "../src/portable/pcloud-events.js";
import {
  planPCloudDiffEvents,
  type PCloudDiffEvent,
} from "../src/portable/pcloud.js";
import { pcloudDiffBatchReady } from "../src/portable/pcloud-diff.js";

const path = "Notes/Apple.md";
const parentId = "5";
const name = "Apple.md";
const fileId = "10";
const otherId = "11";
const updated = "2026-11-02T00:00:00Z";
const published = new Map([
  [fileId, { path, version: '["10","28",42,"synthetic","5"]' }],
]);
const parents = new Map([[parentId, "Notes"]]);
const allowed = (name: string) => name.startsWith("Notes/");
const plan = (events: PCloudDiffEvent[]) =>
  planPCloudDiffEvents(
    events,
    published,
    parents,
    new Set(["90", "91"]),
    "1",
    allowed,
  );

const edit = {
  action: "modify" as const,
  fileId,
  parentId,
  name,
  size: 4,
  updated,
  version: "new",
};
const outside = { ...edit, fileId: "12", parentId: "0" };
const deletion = { action: "delete" as const, fileId, name, parentId };
const creation = { ...edit, action: "create" as const, fileId: otherId };

it("groups ordered edits by ID and retains in-vault evidence in a mixed page", () => {
  const later = { ...edit, version: "latest" };
  expect(plan([outside, edit, later])).toMatchObject([
    { path, current: later },
  ]);
  expect(plan([outside])).toEqual([]);
  expect(plan([{ ...outside, parentId: "unknown" }])).toBeNull();
  expect(plan([{ ...edit, parentId: "0" }])).toBeNull();
  expect(plan([edit, { ...edit, name: "Moved.md" }])).toBeNull();
  expect(plan([outside, { ...outside, parentId }])).toBeNull();
});

it("requires the old identity for removals and an explicit ordered delete-create for replacements", () => {
  expect(plan([deletion])).toEqual([{ path, parentId, removedId: fileId }]);
  expect(plan([deletion, creation])).toMatchObject([
    {
      path,
      parentId,
      removedId: fileId,
      current: creation,
    },
  ]);
  expect(plan([creation, deletion])).toBeNull();
  expect(plan([{ ...deletion, fileId: otherId }])).toBeNull();
  expect(plan([deletion, { ...edit, action: "create" }])).toBeNull();
});

it("uses the first observed time for the bounded batching window", () => {
  const started = Date.parse(updated);
  expect(pcloudDiffBatchReady(started, started + 119_999)).toBe(false);
  expect(pcloudDiffBatchReady(started, started + 120_000)).toBe(true);
  expect(pcloudDiffBatchReady(started, started + 600_000)).toBe(true);
});

it("skips only events proven outside, regardless of their type or size (#138)", () => {
  const far = { ...outside, parentId: "90" };
  const large = {
    action: "unsupported" as const,
    fileId: "13",
    parentId: "90",
    size: 5 * 1024 * 1024 * 1024,
  };
  const folder = (folderId: string, parentId: string) => ({
    action: "folder" as const,
    folderId,
    parentId,
  });
  expect(plan([far, large, folder("90", "0"), folder("91", "90")])).toEqual([]);
  // A move or rename between outside folders.
  expect(plan([far, { ...far, parentId: "91", name: "Other.md" }])).toEqual([]);
  expect(plan([large, edit, folder("90", "0")])).toMatchObject([{ path }]);

  // Vault folders, their parents and unknown folders are never skipped.
  for (const event of [
    folder("1", "0"),
    folder(parentId, "90"),
    folder("90", parentId),
    folder("90", "1"),
    folder("92", "0"),
  ])
    expect(plan([event])).toBeNull();
  // Files that cross the boundary in either direction.
  expect(plan([{ ...edit, parentId: "90" }])).toBeNull();
  expect(plan([far, { ...far, parentId }])).toBeNull();
  expect(plan([creation, { ...creation, parentId: "90" }])).toBeNull();
  // Replacing an indexed file, or an unusable file at an included path.
  expect(plan([{ ...large, replacedId: fileId }])).toBeNull();
  expect(plan([{ ...large, parentId, name, size: undefined }])).toBeNull();
  expect(plan([{ ...large, parentId: "1", name: "Excluded.bin" }])).toEqual([]);
  expect(() => plan([{ ...large, parentId, name }])).toThrowError(
    expect.objectContaining({ reason: "unsupported", observed: large.size }),
  );
  // With the account root as the vault, nothing is outside.
  expect(
    planPCloudDiffEvents(
      [far],
      published,
      parents,
      new Set(["90"]),
      "0",
      allowed,
    ),
  ).toBeNull();
});

it("reads the folder tree only when the index cannot place an event (#138)", async () => {
  const tree = new Map([
    ["1", ""],
    [parentId, "Notes"],
    ["6", "Notes/Empty"],
  ]);
  const readFolderTree = vi.fn(async () => tree);
  const classify = (events: PCloudDiffEvent[]) =>
    classifyPCloudDiff(
      { readFolderTree },
      events,
      published,
      {
        find: async (ids) =>
          new Map([...parents].filter(([id]) => ids.includes(id))),
        all: async () => parents,
      },
      "1",
      allowed,
      new AbortController().signal,
    );
  expect(await classify([edit, outside])).toMatchObject([{ path }]);
  expect(readFolderTree).not.toHaveBeenCalled();
  expect(await classify([{ ...creation, parentId: "6" }])).toMatchObject([
    { path: "Notes/Empty/Apple.md" },
  ]);
  expect(await classify([{ ...creation, parentId: "90" }])).toEqual([]);
  const moved = { action: "folder" as const, folderId: "90", parentId: "0" };
  expect(await classify([moved])).toEqual([]);
  expect(await classify([{ ...moved, folderId: "6" }])).toBeNull();
  // A folder with indexed notes left the vault. Its event names no old parent.
  tree.delete(parentId);
  expect(
    await classify([{ ...moved, folderId: parentId, parentId: "90" }]),
  ).toBeNull();
  tree.set(parentId, "Renamed");
  expect(await classify([moved])).toBeNull();
});
