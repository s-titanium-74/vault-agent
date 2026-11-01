// Local synthetic D1/workerd measurement only. No remote bindings or credentials.
// From packages/cloudflare: node --import tsx scripts/benchmark-trigram.ts REPORT [REPEATS] [historical|diverse] [--write-breakdown]
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import * as core from "../../core/src/portable/index.js";

const reportFile = process.argv[2];
const repeats = Number(process.argv[3] ?? 3);
const fixtureArg = process.argv[4];
const writeBreakdown = process.argv.includes("--write-breakdown");
assert(
  reportFile && Number.isInteger(repeats) && repeats > 0 && repeats <= 5,
  "Usage: benchmark-trigram.ts REPORT [REPEATS=3] [historical|diverse] [--write-breakdown]",
);
assert(!fixtureArg || ["historical", "diverse"].includes(fixtureArg));
const variants = ["current", "fts-only", "native-only", "fts-plus-native"];
const fixtureNames = fixtureArg ? [fixtureArg] : ["historical", "diverse"];
const sourceFiles = [
  "src/ingestion.ts",
  "src/incremental.ts",
  "src/d1.ts",
  "test/trigram-benchmark-worker.ts",
  "test/remote-ingestion-worker.ts",
  "scripts/benchmark-trigram.ts",
  ...(writeBreakdown ? ["test/ingestion-cost-worker.ts"] : []),
  ...(await readdir("migrations"))
    .filter((n) => n.endsWith(".sql"))
    .sort()
    .map((n) => "migrations/" + n),
];
const sourceSha256 = Object.fromEntries(
  await Promise.all(
    sourceFiles.map(async (name) => [
      name,
      createHash("sha256")
        .update(await readFile(name))
        .digest("hex"),
    ]),
  ),
);
const baseline = execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
const bundle = await build({
  entryPoints: [
    writeBreakdown
      ? "test/ingestion-cost-worker.ts"
      : "test/trigram-benchmark-worker.ts",
  ],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  tsconfig: "tsconfig.json",
});
const migrations = await Promise.all(
  (await readdir("migrations"))
    .filter((n) => n.endsWith(".sql"))
    .sort()
    .map(async (n) => await readFile("migrations/" + n, "utf8")),
);
const report = {
  date: new Date().toISOString(),
  runtime: "local-workerd",
  hosted: false,
  remoteD1Operations: 0,
  baseline,
  sourceSha256,
  runtimeBundleSha256: createHash("sha256")
    .update(bundle.outputFiles[0]!.text)
    .digest("hex"),
  repeats,
  writeBreakdown,
  cpuMs: null,
  peakMemoryBytes: null,
  boundary:
    "Production index admission, ticks and status only. Migrations, direct synthetic R2 mutations, integrity/report reads and separate search probes excluded. No telemetry receipt writes. Counts.queries is logical statement count; categories count physical statements, including mirrored FTS writes and zero-row SELECT substitutions.",
  method:
    "The production pipeline is unchanged. Test binding rewrites tokenizer creation, suppresses ordinary gram INSERT/DELETE, and mirrors FTS writes for the dual-index variant. Gram computation/checkpoint granularity remain unchanged; this is a write comparison, not CPU optimization or ranking parity.",
  fixtures: [] as unknown[],
  runs: [] as any[],
  searchProbe: null as unknown,
  comparisons: [] as unknown[],
};

function noteText(n: number, kind: string) {
  const id = String(n).padStart(4, "0"),
    next = String((n + 1) % 100).padStart(4, "0");
  const text =
    "---\ntags: [synthetic, orchard]\ntype: example\n---\n# Orchard " +
    id +
    "\n\nSynthetic apple trees and winter pruning. 日本語の合成ノート。果樹園と冬の剪定。\n\n[[Note-" +
    next +
    "]] ![chart](../images/chart.svg)\n\n## Checklist\n\n" +
    "Water the synthetic orchard. 果樹園の水やり。\n".repeat(24);
  if (kind === "historical") return text;
  const paragraphs = [
    "Red apples mature beside the northern orchard. 秋の果樹園では収穫時期を記録する。",
    "Irrigation channels carry water to young trees. 水路の点検と苗木への水やりを整理する。",
    "Library catalogues connect topics through references. 図書館の目録と相互参照を確認する。",
    "Network routers forward packets between local segments. ルーターと経路情報の設定を記録する。",
    "Winter pruning removes damaged branches before spring. 冬の剪定では枝の状態を確認する。",
    "Scientific notebooks describe controlled sample measurements. 合成試料の測定手順と結果を比較する。",
  ];
  return (
    `---\ntags: [synthetic, mixed]\ntype: example\n---\n# Collection ${id}\n\n[[Note-${next}]]\n\n` +
    Array.from(
      { length: 12 },
      (_, i) =>
        `${paragraphs[(n + i) % paragraphs.length]} Sample ${n}-${i}; batch ${n * 12 + i}.`,
    ).join("\n\n") +
    "\n"
  );
}
function addNumbers(
  target: Record<string, number>,
  source: Record<string, number>,
) {
  for (const [key, value] of Object.entries(source))
    target[key] = (target[key] ?? 0) + value;
}
async function save() {
  await writeFile(reportFile!, JSON.stringify(report, null, 2) + "\n");
}

for (const fixture of fixtureNames) {
  const files = Array.from({ length: 100 }, (_, n) => ({
    path: `Notes/Note-${String(n).padStart(4, "0")}.md`,
    text: noteText(n, fixture),
  }));
  let expectedChunks = 0,
    expectedGrams = 0;
  for (const file of files) {
    const prepared = await core.prepareNoteUpdate(
      {
        path: file.path,
        kind: "note",
        revision: await core.contentRevision(file.text),
        size: Buffer.byteLength(file.text),
        updated: "2026-01-01T00:00:00.000Z",
      },
      null,
      async () => file.text,
    );
    assert.equal(prepared.action, "upsert");
    if (prepared.action === "upsert")
      for (const chunk of prepared.chunks) {
        expectedChunks++;
        expectedGrams += core.textToTrigrams(String(chunk.lexical_text)).length;
      }
  }
  if (fixture === "historical")
    assert.equal(Buffer.byteLength(files[0]!.text), 1521);
  report.fixtures.push({
    name: fixture,
    notes: files.length,
    chunks: expectedChunks,
    sourceNoteBytes: files.reduce((n, f) => n + Buffer.byteLength(f.text), 0),
    distinctChunkGramRows: expectedGrams,
    realLineBreaks: true,
    attachments: 1,
  });
  for (const variant of variants)
    for (let repeat = 1; repeat <= repeats; repeat++) {
      const token = randomBytes(32).toString("hex"),
        vaultId = randomUUID();
      const prefix = vaultId + "/source/";
      const mf = new Miniflare(
        convertV4MiniflareOptions({
          modules: true,
          script: bundle.outputFiles[0]!.text,
          compatibilityDate: "2026-10-28",
          cf: false,
          d1Databases: { DB: "trigram-comparison" },
          r2Buckets: { SOURCE: "trigram-comparison" },
          ratelimits: {
            REQUEST_LIMITER: {
              namespace_id: "1044",
              simple: { limit: 100000, period: 60 },
            },
          },
          bindings: {
            VAULT_ID: vaultId,
            READ_TOKEN: randomBytes(32).toString("hex"),
            ADMIN_TOKEN: token,
            INCLUDE_PATHS: '["Notes","images"]',
            EXCLUDE_PATHS: "[]",
            ALLOWED_ORIGINS: "[]",
            PROFILE_VALUE_ALLOWLIST: "[]",
            INGESTION_ENABLED: "true",
            EXTERNAL_EMBEDDING_CONSENT: "false",
            EMBEDDING_MODEL_REVISION: "operator-v1",
          },
        }),
      );
      try {
        const db = await mf.getD1Database("DB"),
          bucket = await mf.getR2Bucket("SOURCE");
        for (const migration of migrations)
          for (const sql of migration
            .replace(/--[^\n]*/g, "")
            .split(";")
            .filter((s) => s.trim()))
            await db.prepare(sql).run();
        for (const file of files)
          await bucket.put(prefix + file.path, file.text);
        await bucket.put(
          prefix + "images/chart.svg",
          '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="green"/></svg>\n',
        );
        let collecting: {
          counts: Record<string, number>;
          categories: Record<string, Record<string, number>>;
          breakdown: Record<string, Record<string, number>>;
          invocations: number;
          invocationWallMs: number;
          maxD1Requests: number;
        } | null = null;
        async function request(
          route: string,
          input?: unknown,
          expectedStatus = 200,
        ) {
          const response = await mf.dispatchFetch(
            "https://synthetic.example.invalid" + route,
            {
              method: input === undefined ? "GET" : "POST",
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
                "X-Benchmark-Variant": variant,
              },
              ...(input === undefined ? {} : { body: JSON.stringify(input) }),
            },
          );
          const metrics = JSON.parse(
            response.headers.get("X-Benchmark-Metrics") ?? "null",
          );
          const payload = (await response.json()) as any;
          assert.equal(
            response.status,
            expectedStatus,
            `${route}: ${payload.error?.code}`,
          );
          assert(metrics, "Missing native D1 counters");
          assert.equal(
            metrics.counts.rowsWritten,
            Object.values(
              metrics.categories as Record<string, { rowsWritten: number }>,
            ).reduce((n, c) => n + c.rowsWritten, 0),
            "Native counter accounting mismatch",
          );
          if (writeBreakdown)
            assert.equal(
              metrics.counts.rowsWritten,
              Object.values(
                metrics.breakdown as Record<string, { rowsWritten: number }>,
              ).reduce((n, c) => n + c.rowsWritten, 0),
              "SQL write attribution mismatch",
            );
          if (collecting) {
            collecting.maxD1Requests = Math.max(
              collecting.maxD1Requests,
              metrics.d1Requests ?? 0,
            );
            collecting.invocations++;
            collecting.invocationWallMs += metrics.wallMs;
            addNumbers(collecting.counts, metrics.counts);
            for (const [name, values] of Object.entries(
              metrics.categories as Record<string, Record<string, number>>,
            )) {
              collecting.categories[name] ??= {};
              addNumbers(collecting.categories[name]!, values);
            }
            for (const [name, values] of Object.entries(
              (metrics.breakdown ?? {}) as Record<
                string,
                Record<string, number>
              >,
            )) {
              collecting.breakdown[name] ??= {};
              addNumbers(collecting.breakdown[name]!, values);
            }
          }
          return payload;
        }
        async function drive() {
          let job = (await request("/index", { newScan: true })).data;
          for (
            let n = 0;
            n < 200 && !["complete", "failed"].includes(job.state);
            n++
          ) {
            await request("/__tick");
            job = (await request(`/jobs/${job.jobId}`)).data;
          }
          assert.equal(job.state, "complete", job.error?.code);
          return {
            checkpoints: job.checkpoint,
            updatePath: job.updatePath,
            notes: job.notesIndexed,
            chunks: job.chunksIndexed,
          };
        }
        async function phase(name: string) {
          const counters = {
            counts: {} as Record<string, number>,
            categories: {} as Record<string, Record<string, number>>,
            breakdown: {} as Record<string, Record<string, number>>,
            invocations: 0,
            invocationWallMs: 0,
            maxD1Requests: 0,
          };
          collecting = counters;
          const start = Date.now();
          const summary = await drive();
          collecting = null;
          const indexRowsWritten = ["grams", "unicodeFts", "nativeFts"].reduce(
            (n, c) => n + (counters.categories[c]?.rowsWritten ?? 0),
            0,
          );
          return {
            name,
            ...summary,
            ...counters,
            maxD1Requests: writeBreakdown ? counters.maxD1Requests : null,
            wallMs: Date.now() - start,
            indexRowsWritten,
            otherRowsWritten: counters.categories.other?.rowsWritten ?? 0,
            physicalStatements: Object.values(counters.categories).reduce(
              (n, c) => n + c.statements!,
              0,
            ),
          };
        }
        async function integrity(expectedNotes: number) {
          const store = (await db
            .prepare("SELECT revision FROM deployment")
            .first<{ revision: string }>())!.revision;
          assert(/^[a-f0-9]{64}$/.test(store));
          const count = (await db
            .prepare("SELECT count(*) AS n FROM notes WHERE revision=?")
            .bind(store)
            .first<{ n: number }>())!.n;
          assert.equal(count, expectedNotes);
          const chunks = (
            await db
              .prepare(
                "SELECT chunk_id,json_extract(data,'$.lexical_text') AS lexical_text FROM chunks WHERE revision=? ORDER BY chunk_id",
              )
              .bind(store)
              .all()
          ).results;
          for (const name of [
            "fts_" + store,
            ...(variant === "fts-plus-native" ? ["tri_" + store] : []),
          ]) {
            const schema = (await db
              .prepare("SELECT sql FROM sqlite_master WHERE name=?")
              .bind(name)
              .first<{ sql: string }>())!.sql;
            const native = variant === "native-only" || name.startsWith("tri_");
            assert(
              schema.includes(
                native ? "tokenize='trigram'" : "tokenize='unicode61'",
              ),
              "Unexpected actual FTS tokenizer",
            );
            const indexed = (
              await db
                .prepare(
                  `SELECT chunk_id,lexical_text FROM ${name} ORDER BY chunk_id`,
                )
                .all()
            ).results;
            assert.deepEqual(indexed, chunks);
            await db
              .prepare(`INSERT INTO ${name}(${name}) VALUES('integrity-check')`)
              .run();
            if (native) {
              const phrase = fixture === "historical" ? "冬の剪定" : "枝の状態";
              const expected = chunks.filter((c) =>
                String(c.lexical_text).includes(phrase),
              ).length;
              assert(expected > 0);
              const actual = (await db
                .prepare(
                  `SELECT count(*) AS n FROM ${name} WHERE ${name} MATCH ?`,
                )
                .bind('"' + phrase + '"')
                .first<{ n: number }>())!.n;
              assert.equal(
                actual,
                expected,
                "Actual native index failed Japanese substring probe",
              );
            }
          }
          const grams = (await db
            .prepare("SELECT count(*) AS n FROM grams")
            .first<{ n: number }>())!.n;
          if (variant === "current" && expectedNotes === 100)
            assert.equal(grams, expectedGrams);
          if (variant !== "current") assert.equal(grams, 0);
          return {
            notes: count,
            chunks: chunks.length,
            ordinaryGramRows: grams,
            ftsIntegrityPassed: true,
            actualTokenizerSchemaVerified: true,
            nativeJapaneseSubstringVerified:
              variant === "native-only" || variant === "fts-plus-native",
          };
        }
        const phases = [];
        phases.push(await phase("initial"));
        assert.equal(phases[0]!.chunks, expectedChunks);
        const initialIntegrity = await integrity(100);
        const marker = "\nSynthetic revisionmarker 改訂.\n";
        const target = files[0]!.text + marker;
        await bucket.put(prefix + files[0]!.path, target);
        phases.push(await phase("one-note-update"));
        assert.equal(phases[1]!.updatePath, "incremental");
        const id = await core.noteIdFromPath(files[0]!.path);
        assert.equal((await request(`/notes/${id}`)).data.content, target);
        // Updated grams legitimately differ; verify all FTS rows directly instead.
        const store = (await db
          .prepare("SELECT revision FROM deployment")
          .first<{ revision: string }>())!.revision;
        const ftsTable =
          variant === "fts-plus-native" ? "tri_" + store : "fts_" + store;
        assert(
          (await db
            .prepare(
              `SELECT count(*) AS n FROM ${ftsTable} WHERE ${ftsTable} MATCH ?`,
            )
            .bind('"revisionmarker"')
            .first<{ n: number }>())!.n > 0,
        );
        await bucket.delete(prefix + files[0]!.path);
        phases.push(await phase("one-note-delete"));
        assert.equal(phases[2]!.updatePath, "incremental");
        await request(`/notes/${id}`, undefined, 404);
        await request(`/chunks/${id}/0`, undefined, 404);
        assert.equal(
          (await db
            .prepare(
              `SELECT count(*) AS n FROM ${ftsTable} WHERE ${ftsTable} MATCH ?`,
            )
            .bind('"revisionmarker"')
            .first<{ n: number }>())!.n,
          0,
        );
        const finalIntegrity = await integrity(99);
        if (!report.searchProbe && variant === "native-only") {
          await db
            .prepare(
              "CREATE VIRTUAL TABLE search_probe USING fts5(body,tokenize='trigram')",
            )
            .run();
          for (const body of ["東京都立図書館", "市立図書館", "図書館"])
            await db
              .prepare("INSERT INTO search_probe VALUES(?)")
              .bind(body)
              .run();
          const phrase = (
            await db
              .prepare(
                "SELECT body FROM search_probe WHERE search_probe MATCH ? ORDER BY rowid",
              )
              .bind('"都立図書館"')
              .all()
          ).results.map((r) => r.body);
          const short = (
            await db
              .prepare(
                "SELECT body FROM search_probe WHERE search_probe MATCH ?",
              )
              .bind('"図書"')
              .all()
          ).results.map((r) => r.body);
          const like = (
            await db
              .prepare(
                "SELECT body FROM search_probe WHERE body LIKE ? ORDER BY rowid",
              )
              .bind("%図書%")
              .all()
          ).results.map((r) => r.body);
          assert.deepEqual(phrase, ["東京都立図書館"]);
          assert.deepEqual(short, []);
          assert.equal(like.length, 3);
          report.searchProbe = {
            nativePhraseMatches: phrase,
            nativeTwoCharacterMatch: short,
            twoCharacterLikeMatches: like,
            includedInWriteTotals: false,
          };
        }
        report.runs.push({
          fixture,
          variant,
          repeat,
          phases,
          initialIntegrity,
          finalIntegrity,
          updatedBodyVerified: true,
          deletedNoteAndChunkRevoked: true,
        });
        await save();
        console.log(
          JSON.stringify({
            fixture,
            variant,
            repeat,
            writes: phases.map((p) => p.counts.rowsWritten),
            indexWrites: phases.map((p) => p.indexRowsWritten),
          }),
        );
      } finally {
        await mf.dispose();
      }
    }
}
for (const fixture of fixtureNames) {
  const runs = report.runs.filter((r) => r.fixture === fixture);
  for (const variant of variants)
    for (const phase of ["initial", "one-note-update", "one-note-delete"]) {
      const samples = runs
        .filter((r) => r.variant === variant)
        .map((r) => r.phases.find((p: any) => p.name === phase));
      const reference = runs
        .filter((r) => r.variant === "current")
        .map((r) => r.phases.find((p: any) => p.name === phase));
      assert.equal(samples.length, repeats);
      // Only index persistence changes: all note/source/job writes must be retained.
      assert(
        samples.every(
          (p) => p.otherRowsWritten === reference[0].otherRowsWritten,
        ),
        "Non-index writes changed between variants",
      );
      const range = (values: number[]) => ({
        min: Math.min(...values),
        max: Math.max(...values),
      });
      const mean = (values: number[]) =>
        values.reduce((a, b) => a + b, 0) / values.length;
      const baselineWrites = mean(reference.map((p) => p.counts.rowsWritten));
      report.comparisons.push({
        fixture,
        variant,
        phase,
        samples: samples.length,
        rowsWritten: range(samples.map((p) => p.counts.rowsWritten)),
        rowsRead: range(samples.map((p) => p.counts.rowsRead)),
        indexRowsWritten: range(samples.map((p) => p.indexRowsWritten)),
        otherRowsWritten: range(samples.map((p) => p.otherRowsWritten)),
        wallMs: range(samples.map((p) => p.wallMs)),
        reductionPercentVsCurrent:
          100 *
          (1 - mean(samples.map((p) => p.counts.rowsWritten)) / baselineWrites),
      });
    }
}
await save();
