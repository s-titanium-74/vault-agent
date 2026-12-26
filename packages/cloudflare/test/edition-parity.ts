import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import * as core from "@vault-agent/core/portable";
import { DEFAULT_CONFIG } from "../../core/src/config.js";
import { getIndexPath, IndexStore } from "../../core/src/index-store.js";
import { indexVault } from "../../core/src/indexer.js";
import { localRetrievalContext } from "../../core/src/local/sqlite.js";
import { fixture, VAULT_ID } from "../scripts/fixture.js";
import { D1MetadataStore } from "../src/d1.js";

/** The same synthetic notes in a local index and in D1, with a D1 row meter. */
export async function openEditions(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-editions-"));
  const config = structuredClone(DEFAULT_CONFIG);
  config.vault.root = path.join(root, "vault");
  config.index.dir = path.join(root, "index");
  const seed = await fixture(files);
  for (const { key, content } of seed.objects) {
    const file = path.join(
      config.vault.root,
      key.split("/").slice(2).join("/"),
    );
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  await indexVault(config);
  const store = await IndexStore.open(getIndexPath(config));

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch: () => new Response() }",
      compatibilityDate: "2026-10-28",
      d1Databases: { DB: "editions" },
    }),
  );
  const db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const name of [
    "0001_retrieval.sql",
    "0009_search_fallback_notes.sql",
    "0016_pcloud_large_notes.sql",
  ])
    for (const sql of (await fs.readFile(`migrations/${name}`, "utf8"))
      .replace(/--[^\n]*/g, "")
      // This fixture may hold more rows than a small bounded deployment.
      .replace(/ CHECK\((note|chunk|entry)_count <= \d+\)/g, "")
      .split(";")
      .filter((s) => s.trim()))
      await db.prepare(sql).run();
  for (let i = 0; i < seed.statements.length; i += 200)
    await db.batch(
      seed.statements.slice(i, i + 200).map((sql) => db.prepare(sql)),
    );

  const meter = { rowsRead: 0, statements: 0 };
  const cloud = new D1MetadataStore(
    db,
    VAULT_ID,
    seed.revision,
    seed.manifest,
    () => true,
  );
  cloud.rows = async (sql, values = []) => {
    const result = await db
      .prepare(sql)
      .bind(...values)
      .all<core.IndexRow>();
    meter.rowsRead += result.meta.rows_read;
    meter.statements++;
    return result.results;
  };
  const local = localRetrievalContext(store, config);
  return {
    seed,
    store,
    config,
    meter,
    local,
    cloud: {
      ...local,
      metadata: cloud,
      vectors: { ...local.vectors, vaultId: VAULT_ID },
    } as core.RetrievalContext,
    async close() {
      store.close();
      await mf.dispose();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
