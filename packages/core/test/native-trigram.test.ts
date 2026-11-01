import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { IndexStore, getIndexPath } from "../src/index-store.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { indexVault } from "../src/indexer.js";
import {
  nativeTrigramCreateSql,
  nativeTrigramInsert,
  nativeTrigramSearch,
  normalizeTrigramText,
  textToTrigrams,
} from "../src/portable/trigram.js";

let dir: string, store: IndexStore | undefined;
afterEach(async () => {
  store?.close();
  store = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});
async function indexed() {
  dir = await mkdtemp(path.join(os.tmpdir(), "native-trigram-"));
  const config = structuredClone(DEFAULT_CONFIG);
  config.vault.root = path.join(dir, "vault");
  config.index.dir = path.join(dir, "index");
  await mkdir(config.vault.root);
  await writeFile(
    path.join(config.vault.root, "Orchard.md"),
    "# Orchard\n東京都立図書館で果樹園の冬の剪定を記録する。 abcdefghijk abc different xyz. 𐐀𐐁𐐂𐐃. a-b.\n",
  );
  await writeFile(
    path.join(config.vault.root, "Other.md"),
    "# Other\nabcdefghijkl xyz.\n",
  );
  await indexVault(config);
  store = await IndexStore.open(getIndexPath(config));
  return config;
}

it("uses native OR candidates with the same coverage threshold, including non-contiguous partial matches", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE chunks(chunk_id TEXT,note_id TEXT)");
    db.exec(nativeTrigramCreateSql("trigram_chunks"));
    for (const [id, text] of [
      ["exact", "abcdefghijk"],
      ["partial", "abcd xxx xyz"],
      ["weak", "abc"],
      ["spaces", "a-b"],
      ["unicode", "𐐀𐐁𐐂𐐃"],
    ]) {
      db.prepare("INSERT INTO chunks VALUES(?,?)").run(id, id);
      const insert = nativeTrigramInsert("trigram_chunks", id!, text!);
      db.prepare(insert.sql).run(...insert.values);
    }
    const search = (query: string, ids?: string[]) => {
      const plan = nativeTrigramSearch("trigram_chunks", query, 50, {
        allowedNoteIds: ids,
      });
      return plan
        ? (db.prepare(plan.sql).all(...plan.values) as {
            chunk_id: string;
            coverage: number;
          }[])
        : [];
    };
    const result = search("abcdef xyz");
    expect(result.map((r) => r.chunk_id)).toEqual(["exact", "partial"]);
    expect(result[0]!.coverage).toBe(4 / 6);
    expect(result[1]!.coverage).toBe(3 / 6);
    expect(search("a-b").map((r) => r.chunk_id)).toEqual(["spaces"]);
    expect(search("𐐀𐐁𐐂").map((r) => r.chunk_id)).toEqual(["unicode"]);
    expect(search("abcdef xyz", ["partial"])).toHaveLength(1);
    expect(search("abcdef", [])).toEqual([]);
    expect(search("a")).toEqual([]);
    expect(search("図書")).toEqual([]);
    expect(() => search('abc" OR NOT (xyz)*')).not.toThrow();
    expect(() =>
      nativeTrigramSearch("tri_bad; DROP TABLE chunks", "abc", 1),
    ).toThrow();
    expect(textToTrigrams("𐐀𐐁𐐂")).toEqual([normalizeTrigramText("𐐀𐐁𐐂")]);
  } finally {
    db.close();
  }
});

it("matches the legacy ordinary-gram SQL oracle across BMP text, punctuation, ties and filters before limit", () => {
  const db = new Database(":memory:");
  // Frozen schema-3 normalization/UTF-16 behavior, intentionally independent of
  // the new helper. Supplementary-plane correction is tested separately above.
  const legacyGrams = (text: string) => {
    const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, " "),
      grams = new Set<string>();
    for (let n = 0; n <= normalized.length - 3; n++) {
      const gram = normalized.slice(n, n + 3);
      if (gram.trim().length === 3) grams.add(gram);
    }
    return [...grams];
  };
  try {
    db.exec(
      "CREATE TABLE chunks(chunk_id TEXT,note_id TEXT); CREATE TABLE legacy(chunk_id TEXT,gram TEXT,PRIMARY KEY(chunk_id,gram))",
    );
    db.exec(nativeTrigramCreateSql("trigram_chunks"));
    const samples = [
      "東京都立図書館と果樹園",
      "abc-def xyz",
      "ABC different XYZ",
      "Café résumé",
      "서울 도서관 가나다",
      "one\ntwo\nthree",
      "i İ I",
      "a-b-c",
      "winter pruning orchard",
    ];
    for (let n = 0; n < 36; n++) {
      const id = String(n).padStart(3, "0"),
        text =
          samples[n % samples.length] +
          " " +
          samples[(n * 7 + 2) % samples.length];
      db.prepare("INSERT INTO chunks VALUES(?,?)").run(id, id);
      for (const gram of legacyGrams(text))
        db.prepare("INSERT INTO legacy VALUES(?,?)").run(id, gram);
      const insert = nativeTrigramInsert("trigram_chunks", id, text);
      db.prepare(insert.sql).run(...insert.values);
    }
    for (const query of [
      ...samples,
      "都立図書館",
      "果樹",
      "abc xyz",
      "a-b",
      "OR NOT",
      'abc";--',
      "CAFÉ",
      "\n",
      "i",
      "図書",
    ]) {
      for (const ids of [undefined, ["035", "031", "017"]]) {
        const grams = legacyGrams(query),
          limit = 2;
        const expected = grams.length
          ? db
              .prepare(
                "SELECT chunk_id,count(*) AS matched_grams,? AS total_query_grams,cast(count(*) AS REAL)/? AS coverage FROM legacy WHERE gram IN (SELECT value FROM json_each(?)) AND (? IS NULL OR chunk_id IN (SELECT value FROM json_each(?))) GROUP BY chunk_id HAVING coverage>=0.3 ORDER BY coverage DESC,chunk_id LIMIT ?",
              )
              .all(
                grams.length,
                grams.length,
                JSON.stringify(grams),
                ids ? JSON.stringify(ids) : null,
                JSON.stringify(ids ?? []),
                limit,
              )
          : [];
        const plan = nativeTrigramSearch("trigram_chunks", query, limit, {
          allowedNoteIds: ids,
        });
        expect(
          plan ? db.prepare(plan.sql).all(...plan.values) : [],
          query,
        ).toEqual(expected);
      }
    }
  } finally {
    db.close();
  }
});

it("migrates a legacy index atomically without changing notes, chunks or cached embeddings", async () => {
  const config = await indexed(),
    db = store!.getDb();
  const beforeNotes = db.prepare("SELECT * FROM notes ORDER BY note_id").all();
  const beforeChunks = db
    .prepare("SELECT * FROM chunks ORDER BY chunk_id")
    .all() as { chunk_id: string; lexical_text: string }[];
  db.exec(
    "DROP TABLE trigram_chunks; CREATE TABLE trigrams(chunk_id TEXT,gram TEXT)",
  );
  for (const c of beforeChunks)
    for (const gram of textToTrigrams(c.lexical_text))
      db.prepare("INSERT INTO trigrams VALUES(?,?)").run(c.chunk_id, gram);
  db.prepare("UPDATE manifest SET schema_version=3").run();
  db.prepare(
    "INSERT INTO embedding_cache VALUES('synthetic-cache','[0.5]',1)",
  ).run();
  store!.close();
  store = await IndexStore.openReadOnly(getIndexPath(config));
  const before = store.searchTrigrams("都立図書館", 10);
  expect(before).toHaveLength(1);
  store.close();
  store = await IndexStore.open(getIndexPath(config));
  expect(store.searchTrigrams("都立図書館", 10)).toEqual(before);
  expect(store.getManifest()!.schemaVersion).toBe(4);
  expect(
    store.getDb().prepare("SELECT * FROM notes ORDER BY note_id").all(),
  ).toEqual(beforeNotes);
  expect(
    store.getDb().prepare("SELECT * FROM chunks ORDER BY chunk_id").all(),
  ).toEqual(beforeChunks);
  expect(store.getEmbeddingCache("synthetic-cache")).toEqual(
    new Float32Array([0.5]),
  );
  expect(
    store
      .getDb()
      .prepare("SELECT 1 FROM sqlite_master WHERE name='trigrams'")
      .get(),
  ).toBeUndefined();
  store
    .getDb()
    .prepare(
      "INSERT INTO trigram_chunks(trigram_chunks) VALUES('integrity-check')",
    )
    .run();
  store.close();
  store = await IndexStore.open(getIndexPath(config));
  expect(store.searchTrigrams("都立図書館", 10)).toEqual(before);
});

it("rolls migration back if persisted lexical input is corrupt", async () => {
  const config = await indexed(),
    db = store!.getDb();
  db.exec(
    "DROP TABLE trigram_chunks; CREATE TABLE trigrams(chunk_id TEXT,gram TEXT)",
  );
  db.prepare("INSERT INTO trigrams VALUES('synthetic','abc')").run();
  db.prepare("UPDATE manifest SET schema_version=3").run();
  db.prepare("UPDATE chunks SET lexical_text=?").run(
    Buffer.from("synthetic corrupt input"),
  );
  store!.close();
  store = undefined;
  await expect(IndexStore.open(getIndexPath(config))).rejects.toThrow();
  const raw = new Database(getIndexPath(config));
  try {
    expect(raw.prepare("SELECT schema_version FROM manifest").get()).toEqual({
      schema_version: 3,
    });
    expect(raw.prepare("SELECT * FROM trigrams").all()).toEqual([
      { chunk_id: "synthetic", gram: "abc" },
    ]);
    expect(
      raw
        .prepare("SELECT 1 FROM sqlite_master WHERE name='trigram_chunks'")
        .get(),
    ).toBeUndefined();
  } finally {
    raw.close();
  }
});
