import { afterAll, beforeAll, expect, it } from "vitest";
import * as core from "@vault-agent/core/portable";
import { openEditions } from "./edition-parity.js";

// Synthetic text that shares most trigrams between chunks, close to a worst case.
let seed = 7;
const random = () =>
  (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]!;
const han = (count: number, start: number) =>
  Array.from({ length: count }, (_, i) => String.fromCodePoint(start + i));
const common = han(60, 0x4e00);
const sentence = (letters: string[], length: number) =>
  Array.from({ length }, () => pick(letters)).join("");
const phrases = Array.from({ length: 30 }, () => sentence(common, 12));
const text = (count: number) =>
  Array.from({ length: count }, () => pick(phrases)).join("。");

const SECTIONS = 12;
const files: Record<string, string> = {};
for (let n = 0; n < 250; n++)
  files[`Notes/${n}.md`] =
    `---\ntags: [${n % 50 ? "common" : "rare"}]\n---\n# Note ${n}\n` +
    Array.from(
      { length: SECTIONS },
      (_, i) => `\n## Part ${i}\n\n${text(15)}\n`,
    ).join("");
// Two notes on one subject, with more distinct trigrams than one query uses.
const subject = Array.from({ length: 330 }, () =>
  sentence(han(3000, 0x5200), 12),
);
files["Subject/One.md"] = `# One\n\n${subject.join("。")}\n`;
files["Subject/Two.md"] = `# Two\n\n${subject.slice(100, 200).join("。")}\n`;

let editions: Awaited<ReturnType<typeof openEditions>>;
let chunks: number;
beforeAll(async () => {
  editions = await openEditions(files);
  chunks = editions.seed.chunks.length;
}, 90000);
afterAll(async () => editions?.close());

/** The documented budget: rows read by one lexical request. */
const budget = () => 10 * chunks + 10 * editions.seed.notes.length + 1000;
async function measured<T>(run: () => Promise<T>) {
  const { meter } = editions;
  meter.rowsRead = meter.statements = 0;
  const result = await run();
  return { result, ...meter };
}
const ids = (result: { results: core.SearchResultItem[] }) =>
  result.results.map((item) => [item.id, item.score]);

it("bounds the rows read by a long search, with any limit and filter", async () => {
  expect(chunks).toBeGreaterThan(3000);
  // The words match every chunk in the word index too.
  const query = `Note Part ${text(80)}`.slice(0, 1000);
  expect(query).toHaveLength(1000);
  for (const limit of [10, 50])
    for (const filters of [undefined, { tags: ["rare"] }]) {
      const search = (context: core.RetrievalContext) =>
        core.search(context, query, "lexical", limit, filters);
      const { result, rowsRead } = await measured(() => search(editions.cloud));
      expect(result.results.length).toBeGreaterThanOrEqual(10);
      expect(ids(result)).toEqual(ids(await search(editions.local)));
      expect(rowsRead).toBeLessThan(budget());
    }
}, 60000);

it("bounds the rows read by related for long notes", async () => {
  for (const path of ["Notes/7.md", "Subject/One.md"]) {
    const id = await core.noteIdFromPath(path);
    const related = (context: core.RetrievalContext) =>
      core.getRelated(context, "note", id, "lexical", 10);
    const { result, rowsRead } = await measured(() => related(editions.cloud));
    expect(ids(result)).toEqual(ids(await related(editions.local)));
    expect(rowsRead).toBeLessThan(budget());
    if (path.startsWith("Subject"))
      expect(result.results[0]!.path).toBe("Subject/Two.md");
  }
}, 60000);

it("ranks by the share of all query trigrams up to the limit", async () => {
  const lexicalText = editions.seed.chunks.map((chunk) => [
    String(chunk.chunk_id),
    core.normalizeTrigramText(String(chunk.lexical_text)),
  ]);
  const grams = (query: string) => {
    const letters = Array.from(core.normalizeTrigramText(query));
    return [
      ...new Set(
        letters.flatMap((letter, i) =>
          letter !== " " && (letters[i + 2] ?? " ") !== " "
            ? [letters.slice(i, i + 3).join("")]
            : [],
        ),
      ),
    ];
  };
  const chunkText = String(
    editions.seed.chunks.find((chunk) => chunk.path === "Notes/7.md")!.content,
  );
  for (const query of ["Note 7", phrases[3]!, chunkText, text(300)]) {
    const wanted = grams(query);
    expect(wanted.length).toBeLessThanOrEqual(core.MAX_QUERY_TRIGRAMS);
    const expected = lexicalText
      .map(([id, content]) => ({
        id: id!,
        coverage:
          wanted.filter((gram) => content!.includes(gram)).length /
          wanted.length,
      }))
      .filter((row) => row.coverage >= 0.3)
      .sort((a, b) => b.coverage - a.coverage || (a.id < b.id ? -1 : 1))
      .slice(0, 30);
    for (const { metadata } of [editions.local, editions.cloud])
      expect(
        (await metadata.searchTrigrams(query, 30)).map((row) => ({
          id: row.chunk_id,
          coverage: row.coverage,
        })),
      ).toEqual(expected);
  }
}, 60000);

it("spreads the trigrams of a longer text over the whole text", () => {
  const letters = han(4000, 0x4e00).join("");
  const query = core.nativeTrigramQuery(letters)!;
  expect(query.count).toBe(core.MAX_QUERY_TRIGRAMS);
  const used = query.match.split(" OR ").map((gram) => gram.slice(1, -1));
  expect(new Set(used).size).toBe(core.MAX_QUERY_TRIGRAMS);
  expect(letters.indexOf(used[0]!)).toBe(0);
  expect(letters.indexOf(used.at(-1)!)).toBeGreaterThan(3990);
});
