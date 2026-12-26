import { readFile, readdir } from "node:fs/promises";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { expect, it } from "vitest";
import * as core from "@vault-agent/core/portable";
import { SyntheticPCloud } from "../../core/test/helpers/pcloud.js";

const vaultId = "11111111-1111-4111-8111-111111111111";
const path = "Notes/Large.md";
const apiHost = "https://vault.example.invalid";
const admin = "a".repeat(64);
type Job = {
  jobId: string;
  checkpoint: number;
  state: string;
  filesProcessed: number;
  targetRevision: string;
  updatePath: string;
  sourceRecovery: string | null;
  error: { code: string } | null;
};
type Metrics = {
  rows: number;
  filesMs: number;
  filesRows: number;
  maxFilesMs: number;
  filesSteps: number;
};

const markdown = (marker: string, repeat = 29) =>
  `# Synthetic vault\n\n[[Zebra]]\n\n${Array.from(
    { length: 440 },
    (_, i) =>
      `## Section ${i + 1}\n\n${`${marker} synthetic paragraph for the vault test. `.repeat(repeat)}`,
  ).join("\n\n")}\n`;

it("resumes large pCloud notes and atomically publishes verified replacements", async () => {
  const api = new SyntheticPCloud();
  const old = markdown("evergreen");
  const discarded = markdown("goldenrod");
  const latest = markdown("blackwood");
  const fixture = async (text: string) => {
    const size = Buffer.byteLength(text);
    const revision = await core.contentRevision(text);
    const parsed = await core.prepareSourceNote(
      { path, kind: "note", size, revision, updated: "2026-11-02T00:00:00Z" },
      text,
    );
    return { ...parsed, revision, size };
  };
  const expected = await fixture(old);
  const noteBytes = Buffer.byteLength(JSON.stringify(expected.note));
  const chunkBytes = Buffer.byteLength(JSON.stringify(expected.chunks));
  expect(noteBytes).toBeGreaterThan(256 * 1024);
  expect(noteBytes).toBeLessThan(1024 * 1024);
  expect(chunkBytes).toBeGreaterThan(2_000_000);
  api.set(path, old);
  api.set("Notes/Zebra.md", "# Zebra\n\nSynthetic anchor.\n");

  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import worker from "./src/index.ts";
        export default {
          async fetch(request, env) {
            let rows = 0;
            const db = env.DB;
            const DB = new Proxy(db, {
              get(target, key) {
                if (key === "prepare") {
                  const wrap = (statement) => new Proxy(statement, {
                    get(target, key) {
                      if (key === "bind") return (...args) => wrap(target.bind(...args));
                      if (key === "run") return async () => {
                        const result = await target.run();
                        rows += result.meta.rows_written;
                        return result;
                      };
                      const value = Reflect.get(target, key);
                      return typeof value === "function" ? value.bind(target) : value;
                    },
                  });
                  return (sql) => wrap(db.prepare(sql));
                }
                if (key === "batch")
                  return async (statements) => {
                    const results = await db.batch(statements);
                    rows += results.reduce((n, r) => n + r.meta.rows_written, 0);
                    return results;
                  };
                const value = Reflect.get(target, key);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
            const response = await worker.fetch(request, { ...env, DB });
            const measured = new Response(response.body, response);
            measured.headers.set("X-Synthetic-D1-Rows", String(rows));
            return measured;
          }
        };
      `,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    tsconfig: "tsconfig.json",
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2026-10-29",
      d1Databases: { DB: "pcloud-large-note" },
      outboundService: async (request) =>
        api.fetch(request.url, { body: await request.text() }),
      ratelimits: {
        REQUEST_LIMITER: {
          namespace_id: "1051",
          simple: { limit: 100000, period: 60 },
        },
      },
      bindings: {
        VAULT_ID: vaultId,
        READ_TOKEN: "b".repeat(64),
        ADMIN_TOKEN: admin,
        INCLUDE_PATHS: '["Notes"]',
        EXCLUDE_PATHS: "[]",
        ALLOWED_ORIGINS: "[]",
        PROFILE_VALUE_ALLOWLIST: "[]",
        EMBEDDING_MODEL_REVISION: "operator-v1",
        INGESTION_ENABLED: "true",
        SOURCE_PROVIDER: "pcloud",
        PCLOUD_REGION: "eu",
        PCLOUD_FOLDER_ID: "1",
        PCLOUD_ACCESS_TOKEN: "synthetic-token",
        PCLOUD_DIFF_ENABLED: "false",
      },
    }),
  );
  const metrics: Record<string, Metrics> = {};
  try {
    const db = await mf.getD1Database("DB");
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
    let current: Metrics | undefined;
    const request = async <T>(route: string, body?: object, stage?: string) => {
      const start = performance.now();
      const response = await mf.dispatchFetch(apiHost + route, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${admin}`,
          "Content-Type": "application/json",
        },
        body: body && JSON.stringify(body),
      });
      const payload = (await response.json()) as {
        data: T;
        error?: { code: string };
      };
      expect(response.ok, payload.error?.code).toBe(true);
      if (current) {
        const rows = Number(response.headers.get("X-Synthetic-D1-Rows"));
        current.rows += rows;
        if (stage === "files") {
          const ms = performance.now() - start;
          current.filesMs += ms;
          current.filesRows += rows;
          current.maxFilesMs = Math.max(current.maxFilesMs, ms);
          current.filesSteps++;
        }
      }
      return payload.data;
    };
    const start = (label: string, route: "/index" | "/reindex") => {
      current = metrics[label] = {
        rows: 0,
        filesMs: 0,
        filesRows: 0,
        maxFilesMs: 0,
        filesSteps: 0,
      };
      return request<Job>(route, {});
    };
    const advance = (job: Job) =>
      request<Job>(
        `/jobs/${job.jobId}/advance`,
        { checkpoint: job.checkpoint },
        job.state,
      );
    const until = async (job: Job, stop: (value: Job) => boolean) => {
      for (
        let n = 0;
        n < 400 && !stop(job) && !["complete", "failed"].includes(job.state);
        n++
      )
        job = await advance(job);
      expect(stop(job), JSON.stringify(job.error)).toBe(true);
      if (["complete", "failed"].includes(job.state)) current = undefined;
      return job;
    };
    const finish = (job: Job) =>
      until(job, (value) => value.state === "complete");
    const noteId = String(expected.note.note_id);
    const published = () =>
      db.prepare("SELECT revision FROM deployment").first<string>("revision");
    const chunks = (revision: string) =>
      db
        .prepare(
          "SELECT data FROM chunks WHERE revision=? AND note_id=? ORDER BY chunk_index",
        )
        .bind(revision, noteId)
        .all<{ data: string }>();
    const search = (query: string) =>
      request<{ results: unknown[] }>("/search", {
        query,
        mode: "lexical",
      });
    const verify = async (
      job: Job,
      text: string,
      marker: string,
      expected: Awaited<ReturnType<typeof fixture>>,
    ) => {
      expect(job.filesProcessed).toBe(2);
      expect(await published()).toBe(job.targetRevision);
      const row = await db
        .prepare(
          "SELECT data FROM indexed_notes WHERE revision=? AND note_id=?",
        )
        .bind(job.targetRevision, noteId)
        .first<string>("data");
      const matched = JSON.parse(row!);
      expect(matched.body_text).toBe(expected.note.body_text);
      expect(matched.content_hash).toBe(expected.revision);
      expect(JSON.parse(matched.links_json)).toEqual([
        expect.objectContaining({
          resolved: await core.noteIdFromPath("Notes/Zebra.md"),
        }),
      ]);
      const rows = (await chunks(job.targetRevision)).results.map(({ data }) =>
        JSON.parse(data),
      );
      expect(await core.contentRevision(JSON.stringify(rows))).toBe(
        await core.contentRevision(JSON.stringify(expected.chunks)),
      );
      const note = await request<{ content: string }>(
        `/notes/${noteId}?allowLarge=true`,
      );
      expect(note.content).toBe(text);
      const sourceDigest = await db
        .prepare("SELECT digest FROM sources WHERE revision=? AND path=?")
        .bind(job.targetRevision, path)
        .first("digest");
      expect(sourceDigest).toBe(expected.revision);
      const requests = api.requests.length;
      const chunk = await request<{ content: string; freshness: string }>(
        `/chunks/${noteId}/0`,
      );
      expect(chunk.content).toBe(expected.chunks[0]?.content);
      expect(chunk.freshness).toEqual(expect.any(String));
      expect(api.requests).toHaveLength(requests);
      const found = await search(marker);
      expect(found.results.length).toBeGreaterThan(0);
    };

    let job = await until(
      await start("initial", "/index"),
      (value) => value.state === "files",
    );
    const previousCheckpoint = job;
    job = await advance(job);
    expect(job).toMatchObject({ state: "files", filesProcessed: 0 });
    const partial = (await chunks(job.targetRevision)).results.length;
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(expected.chunks.length);
    expect(await published()).toBeNull();
    // The caller lost the response. Repeating the previous checkpoint must not insert rows twice.
    expect(await advance(previousCheckpoint)).toMatchObject({
      checkpoint: job.checkpoint,
    });
    expect((await chunks(job.targetRevision)).results).toHaveLength(partial);
    // A terminated Worker left a lease but never committed its next chunk page.
    await db
      .prepare(
        "UPDATE ingestion_jobs SET lease='synthetic-expired',lease_until=1,attempts=1 WHERE id=?",
      )
      .bind(job.jobId)
      .run();
    job = await advance(job);
    expect((await chunks(job.targetRevision)).results.length).toBeGreaterThan(
      partial,
    );
    job = await until(job, (value) => value.state === "validating");
    const initialTarget = job.targetRevision;
    api.set("Notes/Zebra.md", "# Zebra\n\nSynthetic first publication.\n");
    api.requests.length = 0;
    job = await finish(job);
    expect(job).toMatchObject({
      targetRevision: initialTarget,
      sourceRecovery: "SOURCE_VALIDATION_REOBSERVED",
    });
    expect(
      api.requests
        .filter((r) => r.host === api.downloadHost)
        .map((r) => r.method),
    ).toEqual([`/${api.files.get("Notes/Zebra.md")!.fileid}`]);
    await verify(job, old, "evergreen", expected);

    const rebuilt = await finish(await start("forced", "/reindex"));
    await verify(rebuilt, old, "evergreen", expected);

    api.set(path, discarded);
    job = await until(
      await start("updateWithEdit", "/index"),
      (value) => value.state === "files",
    );
    expect(job.updatePath).toBe("rebuild-budget");
    job = await advance(job);
    expect(job).toMatchObject({ state: "files", filesProcessed: 0 });
    const abandoned = job.targetRevision;
    expect((await chunks(abandoned)).results.length).toBeGreaterThan(0);
    api.set(path, latest);
    job = await advance(job);
    expect(job).toMatchObject({
      state: "pcloud_resetting",
      sourceRecovery: "SOURCE_PARTIAL_NOTE_CHANGED",
    });
    expect(await published()).toBe(rebuilt.targetRevision);
    expect((await search("evergreen")).results.length).toBeGreaterThan(0);
    expect((await search("goldenrod")).results).toEqual([]);
    job = await finish(job);
    expect(job.targetRevision).not.toBe(abandoned);
    await verify(job, latest, "blackwood", await fixture(latest));
    expect((await search("goldenrod")).results).toEqual([]);
    expect((await search("evergreen")).results).toEqual([]);

    api.set(path, markdown("blackwood", 55));
    const failed = await until(
      await start("noteRowLimit", "/index"),
      (value) => value.state === "failed",
    );
    expect(failed.error).toMatchObject({ code: "INDEX_NOTE_ROW_TOO_LARGE" });
    expect(await published()).toBe(job.targetRevision);

    api.set(
      path,
      `---\ntitle: ${"x".repeat(145_000)}\n---\n\nSynthetic overflow.\n`,
    );
    const chunkFailed = await until(
      await start("chunkRowLimit", "/reindex"),
      (value) => value.state === "failed",
    );
    expect(chunkFailed.error).toMatchObject({
      code: "INDEX_CHUNK_ROW_TOO_LARGE",
    });
    expect(await published()).toBe(job.targetRevision);

    // Compare the existing restart path and staged repair on the same sources
    // and the same edit, after both have already indexed the large note.
    api.set(path, latest);
    const comparison: Record<
      string,
      { rows: number; downloads: number; files: number }
    > = {};
    for (const label of ["validationRestart", "validationRepair"]) {
      api.set("Notes/Zebra.md", "# Zebra\n\nSynthetic original anchor.\n");
      let trial = await until(
        await start(label, "/reindex"),
        (value) => value.state === "validating",
      );
      const staged = trial.targetRevision;
      if (label === "validationRestart") {
        // Simulate an older staging store without reusable lexical row identities.
        await db
          .prepare(
            "UPDATE ingestion_jobs SET data=json_set(data,'$.pcloudFtsLookup',json('false')) WHERE id=?",
          )
          .bind(trial.jobId)
          .run();
      }
      const rowsBefore = metrics[label]!.rows;
      api.requests.length = 0;
      api.set("Notes/Zebra.md", "# Zebra\n\nSynthetic wisteria anchor.\n");
      trial = await finish(trial);
      const downloads = api.requests.filter((r) => r.host === api.downloadHost);
      comparison[label] = {
        rows: metrics[label]!.rows - rowsBefore,
        downloads: downloads.length,
        files: new Set(downloads.map((request) => request.method)).size,
      };
      if (label === "validationRestart") {
        expect(trial.targetRevision).not.toBe(staged);
        expect(trial.sourceRecovery).toBe(
          "SOURCE_VALIDATION_REUSE_UNAVAILABLE",
        );
      } else {
        expect(trial.targetRevision).toBe(staged);
        expect(trial.sourceRecovery).toBe("SOURCE_VALIDATION_REOBSERVED");
      }
      expect((await search("wisteria")).results).toHaveLength(1);
    }
    expect(comparison.validationRestart!.downloads).toBeGreaterThan(1);
    expect(comparison.validationRepair!.downloads).toBe(1);
    expect(comparison.validationRestart!.files).toBe(2);
    expect(comparison.validationRepair!.files).toBe(1);
    expect(comparison.validationRepair!.rows).toBeLessThan(
      comparison.validationRestart!.rows,
    );

    if (process.env.VAULT_AGENT_MEASURE_PCLOUD)
      console.info(
        JSON.stringify({
          sourceBytes: expected.size,
          noteBytes,
          chunkBytes,
          chunks: expected.chunks.length,
          metrics,
          comparison,
        }),
      );
  } finally {
    await mf.dispose();
  }
}, 90_000);
