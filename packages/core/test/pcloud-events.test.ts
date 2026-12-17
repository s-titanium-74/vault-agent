import { expect, it } from "vitest";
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
  planPCloudDiffEvents(events, published, parents, "1", allowed);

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
