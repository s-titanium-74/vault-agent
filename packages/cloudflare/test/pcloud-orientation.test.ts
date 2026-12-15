import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { keys } from "../../core/test/access-cases.js";
import { VAULT_ID } from "../scripts/fixture.js";

let mf: Miniflare;
let db: Awaited<ReturnType<Miniflare["getD1Database"]>>;
const revision = "d".repeat(64);
const publicRevision = "e".repeat(64);
const bodyMarker = "Synthetic note body for projection tests.";

function noteRow(
  path: string,
  tags: string[] = [],
  fields: Record<string, unknown> = {},
) {
  return {
    path,
    tags_json: JSON.stringify(tags),
    frontmatter_fields_json: JSON.stringify(fields),
    has_frontmatter: 1,
    body_text: bodyMarker,
  };
}

async function query(path: string) {
  const response = await mf.dispatchFetch(
    "https://vault.example.invalid" + path,
    {
      headers: { Authorization: `Bearer ${keys.read}` },
    },
  );
  const raw = await response.text();
  expect(raw).not.toContain(bodyMarker);
  return { status: response.status, body: JSON.parse(raw) };
}

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    tsconfig: "tsconfig.json",
  });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2026-10-29",
      d1Databases: { DB: "synthetic-orientation" },
      ratelimits: {
        REQUEST_LIMITER: {
          namespace_id: "1003",
          simple: { limit: 1000, period: 60 },
        },
      },
      bindings: {
        VAULT_ID,
        SOURCE_PROVIDER: "pcloud",
        PCLOUD_REGION: "eu",
        PCLOUD_FOLDER_ID: "1",
        PCLOUD_ACCESS_TOKEN: "synthetic-token",
        INCLUDE_PATHS: '["."]',
        EXCLUDE_PATHS: '["00-excluded/"]',
        PROFILE_VALUE_ALLOWLIST: '["type","status"]',
        ALLOWED_ORIGINS: "[]",
        READ_TOKEN: keys.read,
        ADMIN_TOKEN: keys.admin,
      },
    }),
  );
  db = await mf.getD1Database("DB");
  for (const file of [
    "0001_retrieval.sql",
    "0003_ingestion.sql",
    "0004_incremental.sql",
    "0005_source_observations.sql",
    "0007_r2_mutations.sql",
    "0012_pcloud_snapshot_sizes.sql",
    "0016_pcloud_large_notes.sql",
  ]) {
    const sql = (await readFile(`migrations/${file}`, "utf8")).replace(
      /--[^\n]*/g,
      "",
    );
    for (const statement of sql.split(";").filter((value) => value.trim())) {
      await db.prepare(statement).run();
    }
  }
  const notes = [
    ...Array.from({ length: 64 }, (_, i) =>
      noteRow(`00-excluded/note-${String(i).padStart(2, "0")}.md`, [
        "excluded",
      ]),
    ),
    noteRow("A/Direct.md", ["#shared", "shared"], {
      type: ["guide", "guide"],
      status: [true, "true"],
      private: "unused-secret",
    }),
    noteRow("A/Deep/Nested.md", ["shared", "focus"], { type: "reference" }),
    noteRow("B/Hidden.md", ["suppressed"], { type: "suppressed" }),
    noteRow("B/Other.md", ["focus"], { type: "guide" }),
    noteRow("Root.md"),
  ];
  await db
    .prepare(
      "INSERT INTO snapshots(revision,vault_id,manifest,note_count,chunk_count,entry_count,indexed_bytes) VALUES(?,?,?,?,?,?,0)",
    )
    .bind(
      revision,
      VAULT_ID,
      JSON.stringify({ noteCount: notes.length, chunkCount: 2001 }),
      notes.length,
      2000,
      notes.length,
    )
    .run();
  await db.batch([
    db
      .prepare("INSERT INTO pcloud_snapshot_sizes VALUES(?,?,?,?,0)")
      .bind(revision, notes.length, 2001, notes.length),
    db.prepare("INSERT INTO deployment VALUES(1,?)").bind(revision),
    db
      .prepare("INSERT INTO publications VALUES(?,?,1)")
      .bind(revision, publicRevision),
    ...notes.map((row, i) =>
      db
        .prepare("INSERT INTO notes VALUES(?,?,?,?)")
        .bind(
          revision,
          String(i).padStart(32, "0"),
          row.path,
          JSON.stringify(row),
        ),
    ),
    db
      .prepare("INSERT INTO sources VALUES(?,?,'note',0,'digest','updated')")
      .bind(revision, "B/Hidden.md"),
    db
      .prepare(
        "INSERT INTO r2_mutation_paths(path,owner,item_index,state,updated) VALUES(?,'test',0,'deleted',0)",
      )
      .bind("B/Hidden.md"),
  ]);
});

afterAll(async () => {
  await mf?.dispose();
});

it("aggregates visible metadata through filtered pages in the published revision", async () => {
  const overview = await query("/overview");
  expect(overview.status).toBe(200);
  expect(overview.body.revision).toEqual({
    vaultId: VAULT_ID,
    snapshot: publicRevision,
  });
  expect(overview.body.data).toEqual({
    noteCount: 4,
    chunkCount: 2001,
    topLevelFolders: [
      { path: "A", noteCount: 2 },
      { path: "B", noteCount: 1 },
    ],
    topTags: [
      { tag: "focus", noteCount: 2 },
      { tag: "shared", noteCount: 2 },
    ],
    frontmatterFields: [
      { name: "tags", noteCount: 3 },
      { name: "type", noteCount: 3 },
      { name: "private", noteCount: 1 },
      { name: "status", noteCount: 1 },
    ],
    indexFreshness: "fresh",
  });
  expect((await query("/tags?limit=1")).body.data.tags).toEqual([
    { tag: "focus", noteCount: 2 },
  ]);
  expect((await query("/facets")).body.data.fields).toEqual([
    { name: "tags", noteCount: 3 },
    {
      name: "type",
      noteCount: 3,
      values: [
        { value: "guide", noteCount: 2 },
        { value: "reference", noteCount: 1 },
      ],
    },
    { name: "private", noteCount: 1 },
    { name: "status", noteCount: 1, values: [{ value: "true", noteCount: 1 }] },
  ]);
  expect((await query("/tree?depth=2")).body.data.tree).toEqual({
    path: "",
    childFolders: 2,
    noteCount: 4,
    children: [
      { path: "A", noteCount: 2, childFolders: 1, children: [] },
      { path: "B", noteCount: 1, childFolders: 0, children: [] },
    ],
  });
  const tree = (await query("/tree?depth=3&directOnly=true&limit=2")).body;
  expect(tree.data.tree).toEqual({
    path: "",
    childFolders: 2,
    noteCount: 1,
    children: [{ path: "A", noteCount: 1, childFolders: 1, children: [] }],
  });
  expect(tree.warnings).toMatchObject([{ code: "TREE_LIMIT_EXCEEDED" }]);
});

it("returns a budget error instead of a partial facet response", async () => {
  const paths = Array.from({ length: 5 }, (_, i) => `Wide/${i}.md`);
  try {
    for (const [i, path] of paths.entries()) {
      await db
        .prepare("INSERT INTO notes VALUES(?,?,?,?)")
        .bind(
          revision,
          (i + 1000).toString(16).padStart(32, "0"),
          path,
          JSON.stringify(
            noteRow(path, [], { type: `${i}${"x".repeat(220_000)}` }),
          ),
        )
        .run();
    }
    expect(await query("/facets")).toMatchObject({
      status: 413,
      body: { error: { code: "INDEX_BUDGET_EXCEEDED" } },
    });
  } finally {
    await db
      .prepare("DELETE FROM notes WHERE revision=? AND path GLOB 'Wide/*'")
      .bind(revision)
      .run();
  }
});
