import { expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { DEFAULT_CONFIG } from "../src/config.js";
import { getIndexPath, IndexStore } from "../src/index-store.js";
import { textToTrigrams } from "../src/index-store-fts.js";
import { indexVault } from "../src/indexer.js";

it("preserves legacy coverage and removes obsolete trigram entries during updates", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vault-native-trigram-"));
  const config = structuredClone(DEFAULT_CONFIG);
  config.vault.root = path.join(root, "vault");
  config.index.dir = path.join(root, "index");
  let store: IndexStore | undefined;
  try {
    await mkdir(config.vault.root);
    await writeFile(
      path.join(config.vault.root, "One.md"),
      "# One\n\n市立図書館で本を借りる。𐐀𐐁𐐂。\n",
    );
    await writeFile(
      path.join(config.vault.root, "Two.md"),
      "# Two\n\n東京図書館で展示を見る。\n",
    );
    await indexVault(config);
    const indexPath = getIndexPath(config);
    const db = new Database(indexPath);
    try {
      db.exec(
        "DROP TABLE trigram_chunks; CREATE TABLE trigrams(chunk_id TEXT,gram TEXT); UPDATE manifest SET schema_version=3",
      );
      const insert = db.prepare("INSERT INTO trigrams VALUES(?,?)");
      for (const { chunk_id, lexical_text } of db
        .prepare("SELECT chunk_id,lexical_text FROM chunks")
        .all() as { chunk_id: string; lexical_text: string }[])
        for (const gram of textToTrigrams(lexical_text))
          insert.run(chunk_id, gram);
    } finally {
      db.close();
    }
    store = await IndexStore.openReadOnly(indexPath);
    expect(store.checkStaleness(config).incompatible).toBe(false);
    const legacy = store.searchTrigrams("東京図書館", 5);
    expect(legacy.map((row) => row.coverage)).toEqual([1, 1 / 3]);
    store.close();
    store = undefined;

    store = await IndexStore.open(indexPath);
    expect(store.getManifest()?.schemaVersion).toBe(4);
    expect(store.searchTrigrams("東京図書館", 5)).toEqual(legacy);
    expect(store.searchTrigrams("𐐀𐐁𐐂", 5)).toHaveLength(1);
    const partialId = String(legacy[1]!.chunk_id);
    const noteId = String(store.getChunkById(partialId)?.note_id);
    expect(store.searchTrigrams("東京図書館", 5, [noteId])).toEqual([
      legacy[1],
    ]);
    store.deleteNote(noteId);
    expect(store.searchTrigrams("東京図書館", 5)).toEqual([legacy[0]]);
    expect(store.searchTrigrams("𐐀𐐁𐐂", 5)).toHaveLength(0);
  } finally {
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
});
