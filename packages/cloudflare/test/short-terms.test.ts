import { afterAll, beforeAll, expect, it } from "vitest";
import * as core from "@vault-agent/core/portable";
import { openEditions } from "./edition-parity.js";

const filler = Object.fromEntries(
  Array.from({ length: 300 }, (_, i) => [
    `Filler/${i}.md`,
    `# 記録${i}\n\n庭の手入れを続けた。\n`,
  ]),
);
let editions: Awaited<ReturnType<typeof openEditions>>;
beforeAll(async () => {
  editions = await openEditions({
    ...filler,
    "W/Start.md": "# 一\n\n会議で決めたこと。\n",
    "W/Middle.md": "# 二\n\n昨日の会議で決めたこと。\n",
    "W/End.md": "---\ntags: [keep]\n---\n# 三\n\n明日は会議\n",
    "W/Heading.md": "# 四\n\n## 定例会議\n\n欠席者を確認した。\n",
    "W/Both.md": "# 五\n\n来月の予算は昨日の会議で決めた。\n",
    "W/Budget.md": "# 六\n\n来月の予算を確認した。\n",
    "W/Latin.md": "# 七\n\nこのAIは便利です。\n",
    "W/Word.md": "# 八\n\nWe maintain the garden.\n",
    "W/Long.md": `# 十\n\n${"苗を植えた。".repeat(60)}裏の温室に移した。${"水をやった。".repeat(60)}\n`,
    "W/One.md": "# 九\n\n古い桜を見た。\n",
  });
}, 60000);
afterAll(async () => editions?.close());

async function paths(
  query: string,
  options: { limit?: number; filters?: core.SearchFiltersInput } = {},
) {
  const [local, cloud] = await Promise.all(
    [editions.local, editions.cloud].map((context) =>
      core.search(
        context,
        query,
        "lexical",
        options.limit ?? 10,
        options.filters,
      ),
    ),
  );
  expect(cloud!.results.map((r) => [r.id, r.score, r.snippet])).toEqual(
    local!.results.map((r) => [r.id, r.score, r.snippet]),
  );
  return local!.results.map((r) => r.path);
}

it("finds a two-character word anywhere in a sentence, headings first", async () => {
  const found = await paths("会議");
  expect(found[0]).toBe("W/Heading.md");
  expect(new Set(found)).toEqual(
    new Set([
      "W/Heading.md",
      "W/Start.md",
      "W/Middle.md",
      "W/End.md",
      "W/Both.md",
    ]),
  );
});
it("requires every term, in any order", async () => {
  expect(await paths("会議 予算")).toEqual(["W/Both.md"]);
  expect(await paths("予算、会議")).toEqual(["W/Both.md"]);
});
it("finds one Japanese character and bounds short words of other scripts", async () => {
  expect(await paths("桜")).toEqual(["W/One.md"]);
  expect(await paths("AI")).toEqual(["W/Latin.md"]);
});
it("returns the same snippets, focused on a match in a long chunk", async () => {
  const [local, cloud] = await Promise.all(
    [editions.local, editions.cloud].map((context) =>
      core.search(context, "温室", "lexical", 10),
    ),
  );
  expect(local!.results).toHaveLength(1);
  expect(local!.results[0]!.snippet).toContain("裏の温室に移した。");
  expect(cloud!.results[0]!.snippet).toBe(local!.results[0]!.snippet);
});
it("applies filters before the result limit", async () => {
  expect(
    await paths("会議", { limit: 1, filters: { tags: ["keep"] } }),
  ).toEqual(["W/End.md"]);
  expect(
    await paths("庭", { limit: 1, filters: { pathPrefix: ["W"] } }),
  ).toEqual([]);
});
it("reads each chunk once for a scan and nothing more for longer terms", async () => {
  const { cloud, meter, seed } = editions;
  const chunks = seed.chunks.length;
  const read = async (query: string) => {
    meter.rowsRead = 0;
    await cloud.metadata.searchShortTerms(query, 30);
    return meter.rowsRead;
  };
  expect(await read("果樹園の季節")).toBe(0);
  const rare = await read("桜");
  expect(rare).toBeGreaterThanOrEqual(chunks);
  expect(rare).toBeLessThan(chunks + 10);
  // Every filler chunk matches: one scan, one chunk lookup and one sort each.
  expect(await read("庭")).toBeLessThan(chunks * 4);
});
it("reports a skipped scan for an index above the limit", async () => {
  const { cloud, meter } = editions;
  const manifest = {
    ...(await cloud.metadata.getManifest())!,
    chunkCount: core.SHORT_TERM_SCAN_MAX_CHUNKS + 1,
  };
  const metadata = Object.create(cloud.metadata, {
    getManifest: { value: async () => manifest },
  });
  meter.rowsRead = 0;
  const result = await core.search({ ...cloud, metadata }, "桜", "lexical", 10);
  expect(result.warnings.map((w) => w.code)).toEqual([
    "SHORT_TERM_SCAN_SKIPPED",
  ]);
  expect(meter.rowsRead).toBeLessThan(100);
});
it.each([
  ["会議メモ", null],
  ["architecture notes", null],
  ["C", null],
  ["会議", [{ text: "会議", bounded: false }]],
  [
    "Garden の AI",
    [
      { text: "の", bounded: false },
      { text: "ai", bounded: true },
      { text: "garden", bounded: false },
    ],
  ],
])("selects scan terms for %s", (query, expected) => {
  expect(core.shortTermScan(query)).toEqual(expected);
});
