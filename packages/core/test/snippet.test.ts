import { describe, expect, it } from "vitest";
import { MAX_SNIPPET_LENGTH } from "../src/schemas.js";
import { createSnippet } from "../src/snippet.js";

const before = "前置きの文章です。".repeat(40);
const after = "後書きの文章です。".repeat(40);
const text = (snippet: string) => snippet.replace(/^\.{3}|\.{3}$/g, "");

describe("createSnippet", () => {
  it("returns short content completely and nothing for empty content", () => {
    expect(createSnippet("  短い本文。\n", "別の語")).toBe("短い本文。");
    expect(createSnippet("あ".repeat(MAX_SNIPPET_LENGTH))).toHaveLength(
      MAX_SNIPPET_LENGTH,
    );
    expect(createSnippet(" \n ")).toBe("");
  });
  it("shows a match in the middle and marks omitted text", () => {
    const snippet = createSnippet(
      `${before}昨日の会議で決めた。${after}`,
      "会議",
    );
    expect(snippet).toContain("昨日の会議で決めた。");
    expect(snippet).toMatch(/^\.{3}[^]*\.{3}$/);
    expect(text(snippet)).toHaveLength(MAX_SNIPPET_LENGTH);
  });
  it("shows a match at the end without a trailing mark", () => {
    const snippet = createSnippet(`${before}最後は会議`, "会議");
    expect(snippet.endsWith("最後は会議")).toBe(true);
    expect(text(snippet)).toHaveLength(MAX_SNIPPET_LENGTH);
  });
  it("prefers the place with the most query terms", () => {
    const snippet = createSnippet(
      `会議の一覧。${before}予算の会議。${after}`,
      "会議 予算",
    );
    expect(snippet).toContain("予算の会議。");
  });
  it("uses the normalization of the search", () => {
    const content = `${"İ".repeat(50)}${before}The Quarterly-Report is ready. ${after}`;
    expect(createSnippet(content, "quarterly report")).toContain(
      "The Quarterly-Report is ready.",
    );
  });
  it("matches a short Latin term as a word only", () => {
    const content = `maintain ${before}このAIは便利。${after}`;
    expect(createSnippet(content, "ai")).toContain("このAIは便利。");
  });
  it("finds a partial match by trigrams", () => {
    const content = `${before}市立図書館で借りた。${after}`;
    expect(createSnippet(content, "東京図書館")).toContain("市立図書館");
  });
  it("uses the beginning without a match or a query", () => {
    const content = before + after;
    for (const query of [undefined, "無関係", "!?", "zebra"])
      expect(createSnippet(content, query)).toBe(
        content.slice(0, MAX_SNIPPET_LENGTH) + "...",
      );
  });
  it("does not split surrogate pairs", () => {
    for (const pad of ["", "a"]) {
      const content = `${pad}${"𠮷".repeat(300)}会議${"𠮷".repeat(300)}`;
      for (const query of ["会議", ""]) {
        const snippet = createSnippet(content, query);
        expect(snippet).not.toMatch(/\p{Surrogate}/u);
        expect(text(snippet).length).toBeLessThanOrEqual(MAX_SNIPPET_LENGTH);
      }
    }
  });
});
