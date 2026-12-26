import { afterAll, beforeAll, expect, it } from "vitest";
import * as core from "@vault-agent/core/portable";
import { openEditions } from "./edition-parity.js";

let editions: Awaited<ReturnType<typeof openEditions>>;
beforeAll(async () => {
  editions = await openEditions({
    "D/1.md": "# 日報\n\n## 予定\n\n## 結果\n\n### 詳細\n\n苗を植えた。\n",
    "D/2.md": "# 日報\n\n## 予定\n\n## 結果\n",
    "D/3.md": "# 反省会\n\n予定を見直した。\n",
  });
}, 60000);
afterAll(async () => editions?.close());

it.each([
  ["予定", ["D/2.md note", "D/1.md note", "D/3.md chunk"]],
  ["結果", ["D/1.md chunk", "D/2.md note"]],
])("leads %s to text in both editions", async (query, expected) => {
  const [local, cloud] = await Promise.all(
    [editions.local, editions.cloud].map((context) =>
      core.search(context, query, "lexical", 10),
    ),
  );
  expect(cloud).toEqual(local);
  expect(local!.results.map((r) => `${r.path} ${r.type}`).sort()).toEqual(
    [...expected].sort(),
  );
});
