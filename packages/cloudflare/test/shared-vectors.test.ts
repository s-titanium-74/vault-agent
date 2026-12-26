import { afterEach, beforeEach, expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readdir, readFile } from "node:fs/promises";
import * as core from "@vault-agent/core/portable";
import { fixture, VAULT_ID } from "../scripts/fixture.js";
import type { Env } from "../src/config.js";
import { D1MetadataStore } from "../src/d1.js";
import { prepareDeltaChunkWrites } from "../src/incremental.js";
import { descriptor, DIMENSION, MODEL } from "../src/provider.js";
import {
  auditVectors,
  buildVectorBatch,
  catchUpVectors,
  deleteUnusedVectors,
  queueSharedVectors,
  vectorInputKey,
  type VectorBuildPosition,
} from "../src/shared-vectors.js";
import { VectorizeStore } from "../src/vectorize.js";

type Seed = Awaited<ReturnType<typeof fixture>>;
const MODEL_REVISION = "operator-v1";
const unit = () =>
  Float32Array.from({ length: DIMENSION }, (_, i) => +(i === 0));
let mf: Miniflare;
let db: D1Database;
let env: Env;
let stored: Map<string, VectorizeVector>;
let embedded: string[];
let uploads: string[];
let deletions: string[];
let lookupLimit: number;
let rejected: string | null;

beforeEach(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response() } }",
      d1Databases: { DB: "shared-vectors" },
    }),
  );
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const name of (await readdir("migrations"))
    .filter((file) => file.endsWith(".sql"))
    .sort())
    for (const sql of (await readFile(`migrations/${name}`, "utf8"))
      .replace(/--[^\n]*/g, "")
      .split(";")
      .filter((s) => s.trim()))
      await db.prepare(sql).run();
  stored = new Map();
  embedded = [];
  uploads = [];
  deletions = [];
  lookupLimit = 0;
  rejected = null;
  env = {
    DB: db,
    VAULT_ID,
    EMBEDDING_MODEL_REVISION: MODEL_REVISION,
    AI: {
      run: async (_model: string, { text }: { text: string[] }) => {
        if (rejected !== null && text.some((t) => t.includes(rejected!)))
          throw new Error("synthetic failure");
        embedded.push(...text);
        return { data: text.map(() => Array.from(unit())) };
      },
    },
    VECTORS: {
      describe: async () => ({ dimensions: DIMENSION }),
      upsert: async (records: VectorizeVector[]) => {
        for (const record of records) {
          uploads.push(record.id);
          stored.set(record.id, record);
        }
        return { mutationId: "synthetic-upsert" };
      },
      getByIds: async (ids: string[]) => {
        lookupLimit = Math.max(lookupLimit, ids.length);
        return ids.flatMap((id) => stored.get(id) ?? []);
      },
      deleteByIds: async (ids: string[]) => {
        for (const id of ids) {
          deletions.push(id);
          stored.delete(id);
        }
        return { mutationId: "synthetic-delete" };
      },
      query: async (_values: number[], options: VectorizeQueryOptions) => ({
        matches: [...stored.values()]
          .filter(
            (record) =>
              record.namespace === options.namespace &&
              (!options.filter ||
                record.metadata!.chunkId === options.filter.chunkId),
          )
          .slice(0, options.topK)
          .map(({ id }) => ({ id, score: 0.9 })),
      }),
    },
  } as unknown as Env;
});
afterEach(() => mf.dispose());

/** Stage one revision whose chunks have the given embedding inputs. */
async function stage(inputs: string[], marker: string) {
  const seed: Seed = await fixture(
    Object.fromEntries(
      inputs.map((_, i) => [`Guide/${marker}-${i}.md`, `# Note ${i}\nText.\n`]),
    ),
  );
  const [active] = (
    await db.prepare("SELECT revision FROM deployment").all<{
      revision: string;
    }>()
  ).results;
  for (const sql of seed.statements) await db.prepare(sql).run();
  await db.prepare("DELETE FROM deployment").run();
  if (active)
    await db
      .prepare("INSERT INTO deployment VALUES(1,?)")
      .bind(active.revision)
      .run();
  // The fixture always contains further notes; keep only the requested ones.
  const chunks = seed.chunks.filter((c) =>
    String(c.path).startsWith(`Guide/${marker}-`),
  );
  await db
    .prepare(
      "DELETE FROM chunks WHERE revision=? AND chunk_id NOT IN (SELECT value FROM json_each(?))",
    )
    .bind(seed.revision, JSON.stringify(chunks.map((c) => c.chunk_id)))
    .run();
  expect(chunks).toHaveLength(inputs.length);
  for (const chunk of chunks) {
    const index = Number(/-(\d+)\.md$/.exec(String(chunk.path))![1]);
    await db
      .prepare(
        "UPDATE chunks SET data=json_set(data,'$.embedding_input_text',?) WHERE revision=? AND chunk_id=?",
      )
      .bind(inputs[index], seed.revision, chunk.chunk_id)
      .run();
  }
  const model = JSON.stringify(descriptor(MODEL_REVISION));
  await db
    .prepare(
      "INSERT INTO embedding_generations(revision,generation,descriptor,state,vector_layout) VALUES(?,?,?,'pending',2)",
    )
    .bind(seed.revision, await core.contentRevision(model), model)
    .run();
  seed.manifest.embeddingModel = MODEL;
  seed.manifest.embeddingDimension = DIMENSION;
  return { ...seed, chunks };
}
async function build(revision: string) {
  let position: VectorBuildPosition = { cursor: "" };
  for (let n = 0; n < 400; n++) {
    const batch = await buildVectorBatch(env, revision, position);
    if (!batch) return;
    position = batch.position;
    if (batch.statements.length) await db.batch(batch.statements);
  }
  throw new Error("The build did not finish.");
}
async function publish(revision: string) {
  await db.batch([
    db
      .prepare(
        "UPDATE embedding_generations SET state='ready' WHERE revision=?",
      )
      .bind(revision),
    db.prepare("INSERT OR REPLACE INTO deployment VALUES(1,?)").bind(revision),
    db
      .prepare("INSERT OR REPLACE INTO publications VALUES(?,?,0)")
      .bind(revision, revision),
  ]);
}
async function release(inputs: string[], marker: string) {
  const seed = await stage(inputs, marker);
  await build(seed.revision);
  await publish(seed.revision);
  return seed;
}
const makeDue = () =>
  db
    .prepare(
      "UPDATE shared_vectors SET due=0 WHERE state IN ('retired','deleting')",
    )
    .run();
async function deleteAll() {
  for (let n = 0; n < 4; n++) {
    await deleteUnusedVectors(env);
    await makeDue();
  }
}
const states = async () =>
  (
    await db
      .prepare(
        "SELECT state,count(*) AS n FROM shared_vectors GROUP BY state ORDER BY state",
      )
      .all<{ state: string; n: number }>()
  ).results.map(({ state, n }) => `${state}:${n}`);
const setInput = async (revision: string, chunkId: string, text: string) => {
  const key = await vectorInputKey(MODEL_REVISION, text);
  await db.batch([
    db
      .prepare(
        "UPDATE chunks SET data=json_set(data,'$.embedding_input_text',?) WHERE revision=? AND chunk_id=?",
      )
      .bind(text, revision, chunkId),
    db
      .prepare("DELETE FROM vector_members WHERE revision=? AND chunk_id=?")
      .bind(revision, chunkId),
    db
      .prepare("INSERT INTO vector_members VALUES(?,?,?)")
      .bind(revision, key, chunkId),
    ...queueSharedVectors(env, [key]),
    db.prepare("UPDATE publications SET epoch=epoch+1"),
  ]);
};
const search = (seed: Seed) =>
  new VectorizeStore(
    env.VECTORS,
    new D1MetadataStore(
      db,
      VAULT_ID,
      seed.revision,
      seed.manifest,
      core.sourcePolicy(["."]),
      true,
    ),
    MODEL_REVISION,
  ).query(unit(), 10);

it("uploads only inputs without a vector and shares one between equal inputs", async () => {
  const inputs = Array.from({ length: 24 }, (_, i) => `input ${i}`);
  const first = await release([...inputs, "input 0"], "first");
  expect(uploads).toHaveLength(24);
  expect(new Set(embedded).size).toBe(24);
  expect(embedded).toHaveLength(24);
  expect(await states()).toEqual(["ready:24"]);

  uploads = [];
  embedded = [];
  await release([...inputs, "input 0"], "unchanged");
  expect(uploads).toEqual([]);
  expect(embedded).toEqual([]);

  await release([...inputs.slice(1), "changed", "changed"], "changed");
  expect(embedded).toEqual(["changed"]);
  expect(uploads).toHaveLength(1);
  // Pages stay within the lookup size that Vectorize accepts.
  expect(lookupLimit).toBeLessThanOrEqual(20);
  // A replaced revision is never a result of the active one.
  const active = await db
    .prepare("SELECT revision FROM deployment")
    .first<string>("revision");
  expect(active).not.toBe(first.revision);
});

it("returns every chunk that shares a vector, only from the requested revision", async () => {
  const active = await release(["same", "same", "other"], "active");
  const staged = await stage(["same", "unpublished"], "staged");
  await build(staged.revision);
  expect(stored.size).toBe(3);
  const results = await search(active);
  expect(results.map(({ chunk_id }) => chunk_id).sort()).toEqual(
    active.chunks.map(({ chunk_id }) => chunk_id).sort(),
  );
});

it("deletes unused vectors in bounded steps and pauses during a job", async () => {
  await release(["kept", "removed"], "first");
  const next = await release(["kept"], "next");
  await db
    .prepare(
      "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created) VALUES('job','job','scan','scanning',?,0)",
    )
    .bind(
      JSON.stringify({
        layout: 2,
        observations: 1,
        manifest: { schemaVersion: 99 },
      }),
    )
    .run();
  await deleteUnusedVectors(env);
  expect(await states()).toEqual(["ready:2"]);
  await db.prepare("UPDATE ingestion_jobs SET state='complete'").run();
  await deleteUnusedVectors(env);
  expect(await states()).toEqual(["ready:1", "retired:1"]);
  // An upload that is already in progress has time to finish.
  await deleteUnusedVectors(env);
  expect(deletions).toEqual([]);
  await makeDue();
  await deleteUnusedVectors(env);
  expect(deletions).toHaveLength(1);
  expect(await states()).toEqual(["deleting:1", "ready:1"]);
  // A vector that is stored again before the check is deleted again.
  const id = deletions[0]!;
  stored.set(id, { id, values: [] });
  await makeDue();
  await deleteUnusedVectors(env);
  expect(stored.has(id)).toBe(false);
  await deleteUnusedVectors(env);
  expect(await states()).toEqual(["ready:1"]);
  // The expired revision still has its D1 rows.
  expect(
    await db.prepare("SELECT count(*) AS n FROM snapshots").first("n"),
  ).toBe(2);
  expect(await search(next)).toHaveLength(1);
});

it("keeps vectors while the active generation is unavailable", async () => {
  await release(["kept", "removed"], "first");
  await release(["kept"], "next");
  await db
    .prepare("UPDATE embedding_generations SET state='unavailable'")
    .run();
  await deleteAll();
  expect(stored.size).toBe(2);
});

it("gives a restored text a new vector that the old deletion cannot remove", async () => {
  const seed = await release(["original", "other"], "active");
  const chunk = String(
    seed.chunks.find((c) => String(c.path).endsWith("-0.md"))!.chunk_id,
  );
  const [old] = [...stored.keys()].filter((id) => id === uploads[0]);
  const originalId = await db
    .prepare(
      "SELECT vector_id FROM vector_members m JOIN shared_vectors v ON substr(v.vector_id,1,40)=m.input_key WHERE chunk_id=?",
    )
    .bind(chunk)
    .first<string>("vector_id");
  expect(old).toBeDefined();
  // Restored before the sweep: the same vector stays in use.
  await setInput(seed.revision, chunk, "replacement");
  await setInput(seed.revision, chunk, "original");
  await deleteAll();
  expect(stored.has(originalId!)).toBe(true);
  // Restored after the vector was retired.
  await setInput(seed.revision, chunk, "replacement");
  await deleteUnusedVectors(env);
  await setInput(seed.revision, chunk, "original");
  await catchUpVectors(env, seed.revision);
  await deleteAll();
  expect(stored.has(originalId!)).toBe(false);
  expect(await search(seed)).toHaveLength(2);
  expect(stored.size).toBe(2);
});

it("detects missing vectors without a rebuild and creates them again", async () => {
  const inputs = Array.from({ length: 5 }, (_, i) => `input ${i}`);
  const seed = await release(inputs, "active");
  const missing = uploads[2]!;
  stored.delete(missing);
  uploads = [];
  // Every range is checked once in 1,024 scheduled runs.
  const range = Math.floor(parseInt(missing.slice(0, 3), 16) / 4);
  await auditVectors(env, ((range + 1) % 1024) * 60000);
  expect(await states()).toEqual(["ready:5"]);
  await auditVectors(env, range * 60000);
  expect(await states()).toEqual(["pending:1", "ready:4"]);
  await catchUpVectors(env, seed.revision);
  expect(uploads).toEqual([missing]);
  expect(await states()).toEqual(["ready:5"]);
});

it("submits an upload again when it is lost", async () => {
  const seed = await stage(["lost"], "active");
  const first = (await buildVectorBatch(env, seed.revision, { cursor: "" }))!;
  await db.batch(first.statements);
  stored.clear();
  const waiting = (await buildVectorBatch(env, seed.revision, first.position))!;
  expect(waiting.statements).toEqual([]);
  await db.prepare("UPDATE shared_vectors SET due=1").run();
  await build(seed.revision);
  expect(uploads).toHaveLength(2);
  expect(uploads[0]).toBe(uploads[1]);
});

it("does not let one invalid input block the catch-up of others", async () => {
  const seed = await release(["a", "b", "c"], "active");
  rejected = "invalid";
  for (const [i, chunk] of seed.chunks.entries())
    await setInput(
      seed.revision,
      String(chunk.chunk_id),
      i === 0 ? "invalid" : `new ${i}`,
    );
  for (let n = 0; n < 6; n++) {
    await catchUpVectors(env, seed.revision);
    await db
      .prepare("UPDATE shared_vectors SET due=due-60000 WHERE due>0")
      .run();
  }
  expect(
    (
      await db
        .prepare("SELECT error FROM shared_vectors WHERE state='pending'")
        .all()
    ).results,
  ).toEqual([{ error: "EMBEDDING_UNAVAILABLE" }]);
});

it("repeats catch-up batches up to a limit and a deadline", async () => {
  const seed = await release(
    Array.from({ length: 14 }, (_, i) => `old ${i}`),
    "active",
  );
  for (const [i, chunk] of seed.chunks.entries())
    await setInput(seed.revision, String(chunk.chunk_id), `new ${i}`);
  uploads = [];
  await catchUpVectors(env, seed.revision, 8, Date.now());
  expect(uploads).toHaveLength(0);
  await catchUpVectors(env, seed.revision);
  expect(uploads).toHaveLength(4);
  await catchUpVectors(env, seed.revision, 2);
  expect(uploads).toHaveLength(12);
  await catchUpVectors(env, seed.revision, 8);
  expect(uploads).toHaveLength(14);
  expect(new Set(uploads).size).toBe(14);
  expect(await states()).toEqual(["ready:28"]);
});

it("stops uploading at the first failure and still confirms other vectors", async () => {
  const seed = await release(
    Array.from({ length: 6 }, (_, i) => `old ${i}`),
    "active",
  );
  const ids = seed.chunks.map(({ chunk_id }) => String(chunk_id));
  await setInput(seed.revision, ids[0]!, "submitted");
  await db
    .prepare(
      "UPDATE shared_vectors SET state='submitted' WHERE state='pending'",
    )
    .run();
  const id = await db
    .prepare("SELECT vector_id FROM shared_vectors WHERE state='submitted'")
    .first<string>("vector_id");
  stored.set(id!, {
    ...stored.get(uploads[0]!)!,
    id: id!,
    metadata: { chunkId: id! },
  });
  rejected = "invalid";
  for (const [i, chunk] of ids.slice(1).entries())
    await setInput(seed.revision, chunk, `invalid ${i}`);
  uploads = [];
  await catchUpVectors(env, seed.revision, 8);
  expect(uploads).toEqual([]);
  expect(await states()).toEqual(["pending:5", "ready:7"]);
  expect(
    await db
      .prepare(
        "SELECT count(*) AS n FROM shared_vectors WHERE error IS NOT NULL",
      )
      .first("n"),
  ).toBe(4);
});

it("keeps revision-based vectors searchable until a build replaces them", async () => {
  const legacy = await stage(["same", "same"], "legacy");
  await db.prepare("UPDATE embedding_generations SET vector_layout=1").run();
  const metadata = new D1MetadataStore(
    db,
    VAULT_ID,
    legacy.revision,
    legacy.manifest,
    core.sourcePolicy(["."]),
  );
  await new VectorizeStore(env.VECTORS, metadata, MODEL_REVISION).upsert(
    legacy.chunks.map((chunk) => ({
      chunkId: String(chunk.chunk_id),
      contentHash: String(chunk.content_hash),
      values: unit(),
    })),
  );
  await publish(legacy.revision);
  expect(await search(legacy)).toHaveLength(2);
  // A failed transition must not delete vectors for the next attempt.
  const next = await stage(["same", "same"], "next");
  await build(next.revision);
  await deleteAll();
  expect(stored.size).toBe(3);
  expect(await search(legacy)).toHaveLength(2);
  await publish(next.revision);
  expect(await search(next)).toHaveLength(2);
});

it("uses indexes for the queries that run every minute", async () => {
  const plan = async (sql: string) =>
    (
      await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>()
    ).results
      .map(({ detail }) => detail)
      .join("\n");
  expect(
    await plan(
      "SELECT vector_id FROM shared_vectors WHERE state NOT IN ('ready','uploaded') AND state='retired' AND due<=1 ORDER BY due LIMIT 1",
    ),
  ).toContain("shared_vectors_queue");
});

it("keeps the D1 rows of a build proportional to its chunks", async () => {
  const count = 120;
  const seed = await stage(
    Array.from({ length: count }, (_, i) => `input ${i}`),
    "first",
  );
  let read = 0;
  let written = 0;
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, key) {
        if (key === "bind")
          return (...args: unknown[]) => wrap(target.bind(...args));
        if (key === "all")
          return async () => {
            const result = await target.all();
            read += result.meta.rows_read;
            return result;
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const run = async (revision: string) => {
    read = written = 0;
    const metered = {
      ...env,
      DB: { prepare: (sql: string) => wrap(db.prepare(sql)) } as D1Database,
    };
    let position: VectorBuildPosition = { cursor: "" };
    for (;;) {
      const batch = await buildVectorBatch(metered, revision, position);
      if (!batch) return;
      position = batch.position;
      for (const statement of batch.statements)
        written += (await statement.run()).meta.rows_written;
    }
  };
  await run(seed.revision);
  expect(await states()).toEqual([`ready:${count}`]);
  // The member, the vector and its confirmation.
  expect(written).toBeLessThanOrEqual(count * 3);
  expect(read).toBeLessThan(count * 25);
  const next = await stage(
    Array.from({ length: count }, (_, i) => `input ${i}`),
    "next",
  );
  await run(next.revision);
  expect(written).toBeLessThanOrEqual(count);
});

it("lets the active index use a vector that a failed build uploaded", async () => {
  const seed = await release(["a", "b"], "active");
  const failed = await stage(["shared later"], "failed");
  const step = (await buildVectorBatch(env, failed.revision, { cursor: "" }))!;
  await db.batch(step.statements);
  expect(await states()).toEqual(["ready:2", "uploaded:1"]);
  uploads = [];
  await setInput(
    seed.revision,
    String(seed.chunks[0]!.chunk_id),
    "shared later",
  );
  await catchUpVectors(env, seed.revision);
  expect(uploads).toEqual([]);
  expect(await states()).toEqual(["ready:3"]);
});

it("creates no vector for a chunk without text and removes earlier ones", async () => {
  // Two pages, so that a page can end with chunks without text.
  const inputs = Array.from({ length: 30 }, (_, i) => `input ${i}`);
  const seed = await stage(inputs, "active");
  const empty = seed.chunks
    .map((c) => String(c.chunk_id))
    .sort()
    .filter((_, i) => i >= 15 && i < 25);
  await db
    .prepare(
      "UPDATE chunks SET data=json_set(data,'$.content','') WHERE revision=? AND chunk_id IN (SELECT value FROM json_each(?))",
    )
    .bind(seed.revision, JSON.stringify(empty))
    .run();
  await build(seed.revision);
  await publish(seed.revision);
  expect(embedded).toHaveLength(20);
  expect(await states()).toEqual(["ready:20"]);

  // An index of an earlier version: every chunk has a vector.
  const old = seed.chunks.find((c) => c.chunk_id === empty[0])!;
  await setInput(seed.revision, empty[0]!, "earlier version");
  await catchUpVectors(env, seed.revision, 2);
  await deleteAll();
  expect(stored.size).toBe(21);
  for (const sql of (
    await readFile("migrations/0026_empty_chunk_vectors.sql", "utf8")
  )
    .replace(/--[^\n]*/g, "")
    .split(";")
    .filter((s) => s.trim()))
    await db.prepare(sql).run();
  await deleteAll();
  expect(stored.size).toBe(20);

  // An edit that adds text creates a vector, and removing it takes it away.
  const members = () =>
    db
      .prepare("SELECT count(*) AS n FROM vector_members WHERE chunk_id=?")
      .bind(old.chunk_id)
      .first<number>("n");
  const without = { ...old, content: "", embedding_input_text: "heading " };
  const withText = { ...old, embedding_input_text: "heading text" };
  for (const [before, after, expected] of [
    [without, withText, 1],
    [withText, without, 0],
  ] as const) {
    const { statements } = await prepareDeltaChunkWrites(
      env,
      seed.revision,
      true,
      [before],
      core.prepareIndexDelta([before], [after], "chunk_id"),
    );
    await db.batch(statements);
    expect(await members()).toBe(expected);
  }
});
