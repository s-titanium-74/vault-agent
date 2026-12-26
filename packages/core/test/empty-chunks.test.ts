import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { EmbeddingProvider } from "../src/embedding.js";
import { getIndexPath, IndexStore } from "../src/index-store.js";
import { indexVault } from "../src/indexer.js";
import { getRelated } from "../src/related.js";
import { noteIdFromPath } from "../src/identifiers.js";
import { search } from "../src/search.js";

const template = (day: number) =>
  `# 日報${day}\n\n## 予定\n\n## 結果\n\n### 詳細\n\n${day}日目は苗を植えた。\n\n## 反省\n`;
let root: string;
let config: Config;
let embedded: string[];

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-empty-chunks-"));
  config = structuredClone(DEFAULT_CONFIG);
  config.vault.root = path.join(root, "vault");
  config.index.dir = path.join(root, "index");
  config.embedding = {
    ...config.embedding,
    enabled: true,
    endpoint: "http://127.0.0.1:9/v1/embeddings",
    model: "synthetic-model",
  };
  fs.mkdirSync(config.vault.root);
  for (let day = 1; day <= 4; day++)
    fs.writeFileSync(
      path.join(config.vault.root, `Day${day}.md`),
      template(day),
    );
  fs.writeFileSync(
    path.join(config.vault.root, "Link.md"),
    "See [[Day1]] and [[Blank]].\n",
  );
  fs.writeFileSync(
    path.join(config.vault.root, "Blank.md"),
    "# 未記入\n\n## 空欄\n",
  );
  embedded = [];
  // The shorter an input, the nearer it is to every query.
  vi.spyOn(EmbeddingProvider.prototype, "embed").mockImplementation(
    async (texts) => {
      embedded.push(...texts);
      return {
        embeddings: texts.map((text) =>
          Float32Array.from([1, text.length / 1000]),
        ),
        model: "synthetic-model",
        dimension: 2,
      };
    },
  );
  await indexVault(config);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function withStore<T>(run: (store: IndexStore) => Promise<T>) {
  const store = await IndexStore.open(getIndexPath(config));
  try {
    return await run(store);
  } finally {
    store.close();
  }
}
const contents = (store: IndexStore, ids: string[]) =>
  ids.map((id) => String(store.getChunkById(id)?.content));

it("embeds only chunks with text and still becomes ready", async () => {
  expect(embedded).toHaveLength(5);
  await withStore(async (store) => {
    expect(store.getAllChunkIds().length).toBeGreaterThan(20);
    expect(store.isEmbeddingReady()).toBe(true);
  });
});

it("never returns a chunk without text", async () => {
  await withStore(async (store) => {
    for (const mode of ["embedding", "hybrid", "lexical"] as const)
      for (const query of ["予定", "日報", "無関係"]) {
        const { results } = await search(
          store,
          query,
          mode,
          10,
          config,
          new EmbeddingProvider(config),
        );
        const chunks = results.filter((r) => r.type === "chunk");
        expect(
          contents(
            store,
            chunks.map((r) => r.id),
          ),
        ).not.toContain("");
        if (mode === "embedding") expect(chunks).toHaveLength(5);
      }
  });
});

it("leads a heading without text to a subsection or the note", async () => {
  await withStore(async (store) => {
    const subsection = await search(
      store,
      "結果",
      "lexical",
      10,
      config,
      new EmbeddingProvider(config),
    );
    expect(subsection.results.map((r) => [r.type, r.heading])).toEqual(
      Array(4).fill(["chunk", "詳細"]),
    );
    const note = await search(
      store,
      "空欄",
      "lexical",
      10,
      config,
      new EmbeddingProvider(config),
    );
    expect(note.results.map((r) => [r.type, r.path, r.snippet])).toEqual([
      ["note", "Blank.md", ""],
    ]);
    expect(note.results[0]!.score).toBeGreaterThan(0);
  });
});

it("fills the limit when several headings lead to one result", async () => {
  await withStore(async (store) => {
    // Every chunk of a daily note matches its title.
    const { results } = await search(
      store,
      "日報",
      "lexical",
      4,
      config,
      new EmbeddingProvider(config),
    );
    expect(new Set(results.map((r) => r.noteId)).size).toBe(4);
  });
});

it("leads links to text and never back to the input", async () => {
  await withStore(async (store) => {
    const link = noteIdFromPath("Link.md");
    const linked = await getRelated(store, "note", link, "lexical", 10, config);
    expect(
      linked.results.map((r) => [r.path, r.type, r.heading]).sort(),
    ).toEqual([
      ["Blank.md", "note", null],
      ["Day1.md", "chunk", "詳細"],
    ]);
    const day = noteIdFromPath("Day1.md");
    const input = `${day}:3`;
    const related = await getRelated(
      store,
      "chunk",
      input,
      "lexical",
      10,
      config,
    );
    expect(related.results.map((r) => r.id)).not.toContain(input);
    expect(related.results.map((r) => r.id)).not.toContain(day);
  });
});

it("removes vectors that an earlier version stored", async () => {
  const file = getIndexPath(config);
  await withStore(async (store) => {
    const empty = store
      .getAllChunkIds()
      .filter((id) => store.getChunkById(id)!.content === "");
    store.storeEmbeddings(
      empty,
      empty.map(() => Float32Array.from([1, 0])),
      empty.map(() => ""),
    );
    const { results } = await search(
      store,
      "予定",
      "embedding",
      10,
      config,
      new EmbeddingProvider(config),
    );
    expect(
      contents(
        store,
        results.map((r) => r.id),
      ),
    ).not.toContain("");
  });
  const db = new Database(file);
  // An interrupted earlier version also left a pending chunk without text.
  db.prepare(
    "UPDATE chunks SET embedding_key=NULL WHERE rowid=(SELECT min(rowid) FROM chunks WHERE content='')",
  ).run();
  db.close();
  embedded = [];
  await indexVault(config);
  expect(embedded).toEqual([]);
  await withStore(async (store) => {
    expect(store.isEmbeddingReady()).toBe(true);
    const vectors = store.searchEmbeddingVectors(Float32Array.from([1, 0]), 50);
    expect(vectors).toHaveLength(5);
  });
});
