import { afterAll, beforeAll, expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFile, readdir } from "node:fs/promises";
import * as core from "@vault-agent/core/portable";
import type { Env } from "../src/config.js";
import { ftsName } from "../src/d1.js";
import { vectorInputKey } from "../src/shared-vectors.js";
import { descriptor } from "../src/provider.js";
import { DELTA_MAX_BYTES } from "../src/incremental.js";
import { loggedTransitions } from "../src/pcloud-fallbacks.js";
import { resolvePCloudDeltaLinks } from "../src/pcloud-links.js";
import { VAULT_ID } from "../scripts/fixture.js";
import {
  PCLOUD_DELTA_COMPARE_BYTES,
  pcloudFtsInsert,
  planPCloudDelta,
  preparePCloudDeltaCommit,
} from "../src/pcloud-delta.js";

const notePath = "Notes/Orchard.md";
const companionPath = "Notes/Companion.md";
const updated = "2026-01-01T00:00:00.000Z";
let mf: Miniflare;
let db: D1Database;
let env: Env;

const text = (topic: string, sections: number) =>
  `# Orchard\n\n[[Companion]]\n\n${Array.from(
    { length: sections },
    (_, i) =>
      `## Section ${i + 1}\n\n${`${topic} is a synthetic topic. `.repeat(45)}`,
  ).join("\n\n")}\n`;

async function source(path: string, markdown: string) {
  const size = new TextEncoder().encode(markdown).length;
  const revision = await core.contentRevision(markdown);
  const entry = { path, kind: "note" as const, size, revision, updated };
  return { entry, ...(await core.prepareSourceNote(entry, markdown)) };
}

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {fetch() { return new Response('ok'); }};",
      compatibilityDate: "2026-10-29",
      d1Databases: { DB: "pcloud-delta-local" },
    }),
  );
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const name of (await readdir("migrations"))
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    const sql = (await readFile(`migrations/${name}`, "utf8")).replace(
      /--[^\n]*/g,
      "",
    );
    for (const statement of sql.split(";").filter((s) => s.trim()))
      await db.prepare(statement).run();
  }
  env = {
    DB: db,
    VAULT_ID,
    SOURCE_PROVIDER: "pcloud",
    PCLOUD_REGION: "eu",
    PCLOUD_FOLDER_ID: "1234",
    PCLOUD_ACCESS_TOKEN: "synthetic",
    READ_TOKEN: "a".repeat(64),
    ADMIN_TOKEN: "b".repeat(64),
    REQUEST_LIMITER: {},
    INCLUDE_PATHS: '["Notes"]',
    EXCLUDE_PATHS: "[]",
    ALLOWED_ORIGINS: "[]",
    PROFILE_VALUE_ALLOWLIST: "[]",
    INGESTION_ENABLED: "true",
    EXTERNAL_EMBEDDING_CONSENT: "true",
    EMBEDDING_MODEL: "@cf/baai/bge-m3",
    EMBEDDING_MODEL_REVISION: "operator-v1",
    AI: {},
    VECTORS: {},
  } as unknown as Env;
});
afterAll(async () => mf?.dispose());

async function seed(
  label: string,
  additional: Awaited<ReturnType<typeof source>>[] = [],
  semantic = true,
) {
  const store = await core.contentRevision(label);
  const original = await source(notePath, text("olivetree", 2));
  const companion = await source(companionPath, "# Companion\n\n[[Orchard]]\n");
  const sources = [original, companion, ...additional];
  const resolve = core.createIndexLinkResolver(sources.map(({ note }) => note));
  const notes = sources.map(({ note }) => resolve(note));
  const chunks = sources.flatMap((s) => s.chunks);
  const model = descriptor(env.EMBEDDING_MODEL_REVISION);
  const manifest: core.IndexManifest = {
    vaultIdentity: VAULT_ID,
    schemaVersion: core.INDEX_SCHEMA_VERSION,
    indexedFileExtensions: [".md", ".markdown"],
    effectiveExcludePatterns: core.DEFAULT_EXCLUDE_PATTERNS,
    targetChunkSize: core.TARGET_CHUNK_SIZE,
    maxChunkSize: core.MAX_CHUNK_SIZE,
    embeddingModel: semantic ? model.model : null,
    embeddingDimension: semantic ? model.dimension : null,
    noteCount: notes.length,
    chunkCount: chunks.length,
    indexedAt: Date.parse(updated),
  };
  const inputKeys = new Map(
    await Promise.all(
      chunks.map(
        async (chunk) =>
          [
            chunk,
            await vectorInputKey(
              env.EMBEDDING_MODEL_REVISION,
              String(chunk.embedding_input_text),
            ),
          ] as const,
      ),
    ),
  );
  const simulatedIndexedBytes = 16777216 + 100000;
  await db.batch([
    db
      .prepare(
        "INSERT INTO snapshots(revision,vault_id,manifest,note_count,chunk_count,entry_count,indexed_bytes) VALUES(?,?,?,?,?,?,16777216)",
      )
      .bind(
        store,
        VAULT_ID,
        JSON.stringify(manifest),
        notes.length,
        chunks.length,
        sources.length,
      ),
    db
      .prepare(
        "INSERT INTO pcloud_snapshot_sizes(revision,note_count,chunk_count,entry_count,indexed_bytes,fts_lookup) VALUES(?,?,?,?,?,1)",
      )
      .bind(
        store,
        notes.length,
        chunks.length,
        sources.length,
        simulatedIndexedBytes,
      ),
    db.prepare(
      `CREATE VIRTUAL TABLE ${ftsName(store)} USING fts5(chunk_id UNINDEXED,lexical_text,tokenize='unicode61')`,
    ),
    db.prepare(core.nativeTrigramCreateSql(store)),
    ...notes.map((note) =>
      db
        .prepare("INSERT INTO notes VALUES(?,?,?,?)")
        .bind(store, note.note_id, note.path, JSON.stringify(note)),
    ),
    ...sources.flatMap(({ entry }) => [
      db
        .prepare("INSERT INTO sources VALUES(?,?,?,?,?,?)")
        .bind(
          store,
          entry.path,
          entry.kind,
          entry.size,
          entry.revision,
          entry.updated,
        ),
      db
        .prepare("INSERT INTO source_observations VALUES(?,?,?,?,?)")
        .bind(
          store,
          entry.path,
          entry.revision,
          `v-${entry.revision}`,
          `v-${entry.revision}`,
        ),
    ]),
    ...chunks.flatMap((chunk) => [
      db
        .prepare("INSERT INTO chunks VALUES(?,?,?,?,?)")
        .bind(
          store,
          chunk.chunk_id,
          chunk.note_id,
          chunk.chunk_index,
          JSON.stringify(chunk),
        ),
      ...pcloudFtsInsert(
        env,
        store,
        String(chunk.chunk_id),
        String(chunk.lexical_text),
        core.normalizeTrigramText(String(chunk.lexical_text)),
      ),
      db
        .prepare(
          "INSERT INTO vector_members(revision,input_key,chunk_id) VALUES(?,?,?)",
        )
        .bind(store, inputKeys.get(chunk)!, chunk.chunk_id),
      db
        .prepare(
          "INSERT OR IGNORE INTO shared_vectors(vector_id,state) VALUES(?,'ready')",
        )
        .bind(`${inputKeys.get(chunk)}-synthetic000`),
    ]),
    db
      .prepare(
        "INSERT INTO embedding_generations(revision,generation,descriptor,state,vector_layout) VALUES(?,?,?,'ready',2)",
      )
      .bind(
        store,
        await core.contentRevision(JSON.stringify(model)),
        JSON.stringify(model),
      ),
  ]);
  return { store, sources, notes, chunks, manifest, original };
}

async function staged(
  job: string,
  baseline: Awaited<ReturnType<typeof seed>>,
  markdown: string,
) {
  const replacement = await source(notePath, markdown);
  await db.batch([
    db
      .prepare(
        "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created) VALUES(?,?,'scan','planning',?,0)",
      )
      .bind(
        job,
        job,
        JSON.stringify({
          layout: 2,
          observations: 1,
          manifest: baseline.manifest,
        }),
      ),
    ...[replacement, baseline.sources[1]!].map(({ entry }) =>
      db
        .prepare(
          "INSERT INTO ingestion_entries(job,path,kind,size,digest,etag,updated,processed,object_version) VALUES(?,?,?,?,?,?,?,1,?)",
        )
        .bind(
          job,
          entry.path,
          entry.kind,
          entry.size,
          entry.revision,
          `v-${entry.revision}`,
          entry.updated,
          `v-${entry.revision}`,
        ),
    ),
    db
      .prepare("INSERT INTO prepared_deltas VALUES(?,?,?)")
      .bind(
        job,
        notePath,
        JSON.stringify({ note: replacement.note, chunks: replacement.chunks }),
      ),
  ]);
  return replacement;
}

it("publishes changed chunks using mapped FTS rows while preserving link targets and unrelated vectors", async () => {
  const initial = await seed("eligible");
  const { store, manifest } = initial;
  const replacement = await staged(
    "eligible-job",
    initial,
    text("citrustree", 6),
  );
  expect(replacement.chunks.length).toBeGreaterThan(
    initial.original.chunks.length,
  );
  const plan = await planPCloudDelta(env, "eligible-job", store, 2, true);
  if ("reason" in plan) throw new Error(plan.reason.code);
  expect(plan.paths).toEqual([notePath]);
  const result = await preparePCloudDeltaCommit(
    env,
    "eligible-job",
    store,
    manifest,
    true,
    plan.paths,
  );
  expect(result.fits).toBe(true);
  // The heading/link chunk is identical between edits.
  expect(result.changedChunks).toBe(replacement.chunks.length - 1);
  const fts = ftsName(store);
  const query = (word: string) =>
    db
      .prepare(`SELECT chunk_id FROM ${fts} WHERE ${fts} MATCH ?`)
      .bind(word)
      .all();
  expect((await query("olivetree")).results.length).toBeGreaterThan(0);
  // A later statement failing must roll back the earlier writes.
  await expect(
    db.batch([
      ...result.statements,
      db.prepare("INSERT INTO snapshots(revision) VALUES(?)").bind(store),
    ]),
  ).rejects.toThrow();
  expect((await query("citrustree")).results).toEqual([]);
  await db.batch(result.statements);
  expect((await query("olivetree")).results).toEqual([]);
  expect((await query("citrustree")).results.length).toBeGreaterThan(0);
  const rows = await db
    .prepare("SELECT data FROM notes WHERE revision=? ORDER BY path")
    .bind(store)
    .all<{ data: string }>();
  expect(rows.results.map(({ data }) => JSON.parse(data).links_json)).toEqual(
    [...initial.notes]
      .sort((a, b) => String(a.path).localeCompare(String(b.path)))
      .map(({ links_json }) => links_json),
  );
  expect(
    (
      await db
        .prepare(
          "SELECT COUNT(*) AS total FROM pcloud_fts_rows WHERE revision=?",
        )
        .bind(store)
        .first()
    )?.total,
  ).toBe(manifest.chunkCount);
  expect(
    (
      await db
        .prepare(
          "SELECT COUNT(*) AS ready FROM vector_members m JOIN shared_vectors v ON substr(v.vector_id,1,40)=m.input_key WHERE m.revision=? AND v.state='ready'",
        )
        .bind(store)
        .first()
    )?.ready,
  ).toBe(2);
  expect(
    (
      await db
        .prepare(
          "SELECT COUNT(*) AS pending FROM vector_members m JOIN shared_vectors v ON substr(v.vector_id,1,40)=m.input_key WHERE m.revision=? AND v.state='pending'",
        )
        .bind(store)
        .first()
    )?.pending,
  ).toBe(replacement.chunks.length - 1);

  const shrink = await staged("shrink-job", initial, text("crabapple", 1));
  const narrower = await preparePCloudDeltaCommit(
    env,
    "shrink-job",
    store,
    manifest,
    true,
    [notePath],
  );
  expect(narrower.fits).toBe(true);
  await db.batch(narrower.statements);
  expect((await query("citrustree")).results).toEqual([]);
  expect(
    (
      await db
        .prepare(
          "SELECT COUNT(*) AS total FROM pcloud_fts_rows WHERE revision=?",
        )
        .bind(store)
        .first()
    )?.total,
  ).toBe(shrink.chunks.length + 1);
  expect(
    (
      await db
        .prepare(
          "SELECT chunk_count FROM pcloud_snapshot_sizes WHERE revision=?",
        )
        .bind(store)
        .first()
    )?.chunk_count,
  ).toBe(shrink.chunks.length + 1);
});

it("falls back to rebuild when link evidence or membership changes or the row map is incomplete", async () => {
  const initial = await seed("fallback");
  await staged("renamed-title", initial, "# Changed title\n\n[[Companion]]\n");
  const { store, manifest } = initial;
  expect(
    await planPCloudDelta(env, "renamed-title", store, 2, true),
  ).toMatchObject({ paths: [notePath] });
  expect(
    await preparePCloudDeltaCommit(
      env,
      "renamed-title",
      store,
      manifest,
      true,
      [notePath],
    ),
  ).toMatchObject({ fits: false, reason: { code: "LINK_INPUT_CHANGED" } });
  expect(await planPCloudDelta(env, "renamed-title", store, 1, true)).toEqual({
    reason: { code: "MEMBERSHIP_CHANGED" },
  });
  expect(await planPCloudDelta(env, "renamed-title", store, 2, false)).toEqual({
    reason: { code: "INDEX_INCOMPATIBLE" },
  });
  await staged("missing-map", initial, text("citrustree", 2));
  await db
    .prepare("DELETE FROM pcloud_fts_rows WHERE revision=? AND chunk_id=?")
    .bind(store, initial.original.chunks[0]!.chunk_id)
    .run();
  expect(
    await preparePCloudDeltaCommit(env, "missing-map", store, manifest, true, [
      notePath,
    ]),
  ).toMatchObject({ fits: false, reason: { code: "INDEX_INCOMPATIBLE" } });
  expect(
    (
      await db
        .prepare("SELECT digest FROM sources WHERE revision=? AND path=?")
        .bind(store, notePath)
        .first()
    )?.digest,
  ).toBe(initial.original.entry.revision);
});

it("bounds the lexical publication of eight small note edits", async () => {
  const paths = Array.from({ length: 9 }, (_, i) => `Notes/Synthetic${i}.md`);
  const before = await Promise.all(
    paths.map((path, i) => source(path, `# Synthetic ${i}\n\nOld sample.`)),
  );
  const after = await Promise.all(
    paths.map((path, i) => source(path, `# Synthetic ${i}\n\nNew sample.`)),
  );
  const { store, manifest } = await seed("eight-small-edits", before, false);
  const job = "eight-small-edits-job";
  await db.batch([
    db
      .prepare(
        "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created) VALUES(?,?,'scan','planning',?,0)",
      )
      .bind(job, job, JSON.stringify({ layout: 2, observations: 1, manifest })),
    ...after.flatMap(({ entry, note, chunks }) => [
      db
        .prepare(
          "INSERT INTO ingestion_entries(job,path,kind,size,digest,etag,updated,processed,object_version) VALUES(?,?,?,?,?,?,?,1,?)",
        )
        .bind(
          job,
          entry.path,
          entry.kind,
          entry.size,
          entry.revision,
          entry.revision,
          entry.updated,
          entry.revision,
        ),
      db
        .prepare("INSERT INTO prepared_deltas VALUES(?,?,?)")
        .bind(job, entry.path, JSON.stringify({ note, chunks })),
    ]),
  ]);
  expect(
    await preparePCloudDeltaCommit(env, job, store, manifest, false, paths),
  ).toMatchObject({
    fits: false,
    reason: { code: "FILE_LIMIT", observed: 9, limit: 8 },
  });
  const result = await preparePCloudDeltaCommit(
    env,
    job,
    store,
    manifest,
    false,
    paths.slice(0, 8),
  );
  expect(result.fits).toBe(true);
  expect(result.changedChunks).toBe(8);
  expect(result.changedNotes).toBe(8);
  const writes = await db.batch(result.statements);
  const rowsWritten = writes.reduce(
    (total, item) => total + item.meta.rows_written,
    0,
  );
  expect(result.statements.length).toBeLessThanOrEqual(70);
  expect(rowsWritten).toBeLessThanOrEqual(100);
  expect(rowsWritten).toBeGreaterThan(0);
});

/** Expand a parsed note into controlled synthetic chunk rows. */
async function chunked(path: string, words: readonly string[]) {
  const base = await source(path, `# Limits\n\n${words.join(" ")}\n`);
  const chunks = words.map((word, i) => ({
    ...base.chunks[0]!,
    chunk_id: `${base.note.note_id}:${i}`,
    chunk_index: i,
    content: word,
    content_hash: `synthetic-${word}`,
    char_start: 0,
    char_end: 1,
    lexical_text: word,
    embedding_input_text: word,
  }));
  return { ...base, chunks: chunks as core.IndexRow[] };
}
type Chunked = Awaited<ReturnType<typeof chunked>>;
const words = (count: number, changed = 0) =>
  Array.from({ length: count }, (_, i) =>
    i < changed ? `new${i}` : `old${i}`,
  );

let limitCase = 0;
async function limitFixture(count: number) {
  const path = "Notes/Limits.md";
  const original = await chunked(path, words(count));
  const { store, manifest } = await seed(
    `limit-${++limitCase}`,
    [original],
    false,
  );
  return {
    path,
    store,
    original,
    async prepare(next: Chunked, semantic = false) {
      const job = `limit-job-${++limitCase}`;
      await db.batch([
        db
          .prepare(
            "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created) VALUES(?,?,'scan','planning',?,0)",
          )
          .bind(
            job,
            job,
            JSON.stringify({ layout: 2, observations: 1, manifest }),
          ),
        db
          .prepare(
            "INSERT INTO ingestion_entries(job,path,kind,size,digest,etag,updated,processed,object_version) VALUES(?,?,'note',?,?,?,?,1,?)",
          )
          .bind(
            job,
            path,
            next.entry.size,
            next.entry.revision,
            next.entry.revision,
            updated,
            next.entry.revision,
          ),
        db
          .prepare("INSERT INTO prepared_deltas VALUES(?,?,?)")
          .bind(
            job,
            path,
            JSON.stringify({ note: next.note, chunks: next.chunks }),
          ),
      ]);
      return preparePCloudDeltaCommit(
        env,
        job,
        store,
        structuredClone(manifest),
        semantic,
        [path],
      );
    },
  };
}

it("separates compared chunks from changed work at the count boundary", async () => {
  const fixture = await limitFixture(127);
  const append = await chunked(fixture.path, [...words(127), "zinnia"]);
  const result = await fixture.prepare(append);
  expect(result).toMatchObject({ fits: true, changedChunks: 1 });
  expect(result.statements.length).toBeLessThan(15);
  expect(
    await fixture.prepare(await chunked(fixture.path, words(129))),
  ).toMatchObject({
    fits: false,
    statements: [],
    reason: { code: "COMPARE_CHUNK_LIMIT", observed: 129, limit: 128 },
  });
  const long = await limitFixture(129);
  expect(await long.prepare(await chunked(long.path, ["short"]))).toMatchObject(
    {
      fits: false,
      reason: { code: "COMPARE_CHUNK_LIMIT", observed: 129, limit: 128 },
    },
  );
});

it("admits exactly the SQL statement limit including its reserve", async () => {
  const fixture = await limitFixture(100);
  // 48 lexical replacements use 240 statements; the note and source rows use
  // three and ten are reserved. Offset-only updates add one statement each.
  const edit = async (moved: number) => {
    const next = await chunked(fixture.path, words(100, 48));
    for (const chunk of next.chunks.slice(48, 48 + moved))
      chunk.char_start = Number(chunk.char_start) + 1;
    return fixture.prepare(next);
  };
  const fits = await edit(3);
  expect(fits).toMatchObject({ fits: true, changedChunks: 51 });
  // Two snapshot summaries are already part of the ten reserved statements.
  expect(fits.statements.length + 8).toBe(256);
  expect(await edit(4)).toMatchObject({
    fits: false,
    statements: [],
    reason: { code: "STATEMENT_LIMIT", observed: 257, limit: 256 },
  });
  const semantic = await fixture.prepare(
    {
      ...(await chunked(fixture.path, words(100))),
      chunks: (await chunked(fixture.path, words(100))).chunks.map((c, i) =>
        i < 48
          ? { ...c, lexical_text: `new${i}`, embedding_input_text: `new${i}` }
          : c,
      ),
    },
    true,
  );
  // Vector bookkeeping consumes the same budget.
  expect(semantic).toMatchObject({
    fits: false,
    reason: { code: "STATEMENT_LIMIT", observed: 17 + 48 * 5 },
  });
});

it("bounds publication and comparison bytes separately", async () => {
  const fixture = await limitFixture(4);
  const edit = async (padding: number) => {
    const next = await chunked(fixture.path, words(4));
    next.chunks[0]!.embedding_input_text = "x".repeat(padding);
    return fixture.prepare(next);
  };
  const over = await edit(DELTA_MAX_BYTES);
  if (over.fits) throw new Error("Expected a byte limit");
  expect(over.reason).toMatchObject({
    code: "BYTE_LIMIT",
    limit: DELTA_MAX_BYTES,
  });
  const exact = DELTA_MAX_BYTES - (over.reason.observed! - DELTA_MAX_BYTES);
  expect((await edit(exact)).fits).toBe(true);
  expect(await edit(exact + 1)).toMatchObject({
    fits: false,
    reason: { code: "BYTE_LIMIT", observed: DELTA_MAX_BYTES + 1 },
  });
  const large = await chunked(fixture.path, words(4));
  for (const chunk of large.chunks)
    chunk.embedding_input_text = "x".repeat(PCLOUD_DELTA_COMPARE_BYTES / 4);
  const compareLimit = {
    fits: false,
    reason: {
      code: "COMPARE_BYTE_LIMIT",
      observed: expect.any(Number),
      limit: PCLOUD_DELTA_COMPARE_BYTES,
    },
  };
  expect(await fixture.prepare(large)).toMatchObject(compareLimit);

  const many = await limitFixture(10);
  await db
    .prepare(
      "UPDATE chunks SET data=json_set(data,'$.embedding_input_text',?) WHERE revision=? AND note_id=?",
    )
    .bind("x".repeat(220000), many.store, many.original.note.note_id)
    .run();
  expect(
    await many.prepare(await chunked(many.path, words(10, 1))),
  ).toMatchObject(compareLimit);
});

it("admits only fixed codes and safe numbers from persisted transitions", () => {
  const item = {
    from: "selective",
    to: "scan",
    stage: "detection",
    code: "FILE_LIMIT",
    observed: 9,
    limit: 8,
  };
  expect(
    loggedTransitions([
      { ...item, path: "Notes/Private.md", cursor: "123" },
      { ...item, observed: "Notes/Private.md", limit: -1 },
      { ...item, code: "Notes/Private.md" },
      { ...item, stage: "Notes/Private.md" },
      null,
    ]),
  ).toEqual([
    item,
    { from: "selective", to: "scan", stage: "detection", code: "FILE_LIMIT" },
  ]);
  expect(loggedTransitions(null)).toEqual([]);
});

it("bounds link targets and candidate notes for additions", async () => {
  const twins = await Promise.all(
    Array.from({ length: 513 }, (_, i) =>
      source(`Notes/Twin${i}.md`, "# Shared twin\n"),
    ),
  );
  const { store } = await seed("link-limits", [], false);
  const resolve = async (targets: string[]) => {
    const added = await source(
      "Notes/Added.md",
      `# Added\n\n${targets.map((target) => `[[${target}]]`).join(" ")}\n`,
    );
    return resolvePCloudDeltaLinks(
      env,
      store,
      [added.note],
      new Set(["Notes/Added.md"]),
    );
  };
  const targets = Array.from({ length: 257 }, (_, i) => `Missing ${i}`);
  expect(await resolve(targets.slice(1))).toHaveProperty("rows");
  expect(await resolve(targets)).toEqual({
    reason: { code: "LINK_LOOKUP_LIMIT", observed: 257, limit: 256 },
  });
  await db.batch(
    twins.map(({ note }) =>
      db
        .prepare("INSERT INTO notes VALUES(?,?,?,?)")
        .bind(store, note.note_id, note.path, JSON.stringify(note)),
    ),
  );
  expect(await resolve(["Shared twin"])).toEqual({
    reason: { code: "LINK_LOOKUP_LIMIT", observed: 513, limit: 512 },
  });
});
