import { it, expect } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteIdFromPath } from "@vault-agent/core/portable";
import { SyntheticPCloud } from "../../core/test/helpers/pcloud.js";
import { VAULT_ID } from "../scripts/fixture.js";
import { scaleFixture } from "../scripts/pcloud-scale-fixture.js";

const target = process.env.VAULT_AGENT_PCLOUD_SCALE_CHUNKS;
type Job = {
  state: string;
  checkpoint: number;
  jobId: string;
  chunksIndexed: number;
  retryAt: number | null;
  error: { code: string } | null;
};
type Totals = Record<string, number>;

it.skipIf(!target)(
  "benchmarks resumable pCloud semantic publication and retrieval",
  async () => {
    const chunks = Number(target);
    const fixtures = scaleFixture(chunks);
    const source = new SyntheticPCloud();
    for (const { path, text } of fixtures) source.set(path, text);
    const admin = "a".repeat(64);
    const { outputFiles } = await build({
      entryPoints: ["test/ingestion-worker.ts"],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      tsconfig: "tsconfig.json",
    });
    const persistence = await mkdtemp(join(tmpdir(), "vault-agent-scale-"));
    const options = convertV4MiniflareOptions({
      modules: true,
      script: outputFiles[0]!.text,
      compatibilityDate: "2026-10-29",
      resourcePersistencePath: persistence,
      d1Databases: { DB: "pcloud-scale" },
      r2Buckets: { SOURCE: "pcloud-scale-unused" },
      outboundService: async (request) =>
        source.fetch(request.url, { body: await request.text() }),
      ratelimits: {
        REQUEST_LIMITER: {
          namespace_id: "1051",
          simple: { limit: 100000, period: 60 },
        },
      },
      bindings: {
        VAULT_ID,
        READ_TOKEN: "b".repeat(64),
        ADMIN_TOKEN: admin,
        INCLUDE_PATHS: '["Notes"]',
        EXCLUDE_PATHS: "[]",
        ALLOWED_ORIGINS: "[]",
        PROFILE_VALUE_ALLOWLIST: "[]",
        INGESTION_ENABLED: "true",
        EXTERNAL_EMBEDDING_CONSENT: "true",
        EMBEDDING_MODEL: "@cf/baai/bge-m3",
        EMBEDDING_MODEL_REVISION: "operator-v1",
        SOURCE_PROVIDER: "pcloud",
        PCLOUD_REGION: "eu",
        PCLOUD_FOLDER_ID: "1",
        PCLOUD_ACCESS_TOKEN: "synthetic-token",
        PCLOUD_DIFF_ENABLED: "false",
      },
    });
    let mf = new Miniflare(options);
    try {
      let db = await mf.getD1Database("DB");
      for (const migration of (await readdir("migrations"))
        .filter((name) => name.endsWith(".sql"))
        .sort())
        for (const sql of (
          await readFile(join("migrations", migration), "utf8")
        )
          .replace(/--[^\n]*/g, "")
          .split(";")
          .filter((s) => s.trim()))
          await db.prepare(sql).run();
      await db.batch([
        db.prepare(
          "CREATE TABLE synthetic_vectors(id TEXT PRIMARY KEY,namespace TEXT,data TEXT)",
        ),
        db.prepare(
          "CREATE INDEX synthetic_lookup ON synthetic_vectors(namespace,json_extract(data,'$.metadata.chunkId'))",
        ),
        db.prepare(
          "CREATE TABLE synthetic_usage(calls INTEGER,visible INTEGER,fail INTEGER,runs INTEGER)",
        ),
        db.prepare("INSERT INTO synthetic_usage VALUES(0,1,0,0)"),
      ]);
      let totals: Totals = {};
      let samples: number[] = [];
      let start = 0;
      let pcloudRequests = 0;
      let peakStorage = 0;
      const begin = () => {
        totals = {};
        samples = [];
        start = performance.now();
        pcloudRequests = source.requests.length;
        peakStorage = 0;
      };
      const sampleStorage = async () => {
        const result = await db.prepare("SELECT 1").all();
        // D1 metadata includes the file size and may include synthetic vector data.
        peakStorage = Math.max(peakStorage, result.meta.size_after);
      };
      const summarize = (phase: string, chunkCount?: number) => {
        const ms = Math.round(performance.now() - start);
        const ordered = samples.toSorted((a, b) => a - b);
        console.log(
          JSON.stringify({
            phase,
            ms,
            chunkCount,
            chunksPerMinute:
              chunkCount === undefined
                ? undefined
                : Math.round((chunkCount * 60000) / Math.max(1, ms)),
            requests: samples.length,
            p95Ms: ordered[Math.ceil(ordered.length * 0.95) - 1],
            pcloudRequests: source.requests.length - pcloudRequests,
            peakStorageBytes: peakStorage,
            ...totals,
          }),
        );
      };
      const request = async <T>(
        route: string,
        body?: object,
        expected = 200,
      ) => {
        const t = performance.now();
        const response = await mf.dispatchFetch(
          `https://vault.example.invalid${route}`,
          {
            method: body === undefined ? "GET" : "POST",
            headers: {
              Authorization: `Bearer ${admin}`,
              "Content-Type": "application/json",
              "X-Synthetic-Scale": "true",
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          },
        );
        const counts = JSON.parse(
          response.headers.get("X-Synthetic-Scale-Counts") ?? "{}",
        ) as Totals;
        for (const [name, count] of Object.entries(counts))
          totals[name] = (totals[name] ?? 0) + count;
        const result = (await response.json()) as {
          error?: { code: string };
          data: T;
        };
        samples.push(performance.now() - t);
        expect(response.status, result.error?.code).toBe(expected);
        return result.data;
      };
      const advance = (job: Job) =>
        request<Job>(`/jobs/${job.jobId}/advance`, {
          checkpoint: job.checkpoint,
        });
      const drive = async (
        job: Job,
        restart = false,
        checkPublished?: () => Promise<unknown>,
      ) => {
        for (
          let n = 0;
          n <= chunks * 5 + 1000 && !["complete", "failed"].includes(job.state);
          n++
        ) {
          job = await advance(job);
          if (job.retryAt) {
            const delay = Math.max(0, job.retryAt - Date.now());
            expect(delay, job.error?.code).toBeLessThan(30000);
            await new Promise((resolve) => setTimeout(resolve, delay + 50));
          }
          if (n % 100 === 0) await sampleStorage();
          if (restart && n === 10) {
            await db
              .prepare(
                "UPDATE ingestion_jobs SET lease='synthetic-expired',lease_until=1,attempts=1 WHERE id=?",
              )
              .bind(job.jobId)
              .run();
            await mf.dispose();
            mf = new Miniflare(options);
            db = await mf.getD1Database("DB");
            const resumed = await request<Job>(`/jobs/${job.jobId}`);
            expect(resumed.checkpoint).toBe(job.checkpoint);
          }
          if (n === 10) await checkPublished?.();
        }
        expect(job.state, job.error?.code).toBe("complete");
        await sampleStorage();
        return job;
      };
      const count = () =>
        db
          .prepare(
            "SELECT count(*) AS n FROM chunks WHERE revision=(SELECT revision FROM deployment)",
          )
          .first<number>("n");
      const search = (mode: string) =>
        request<{ results: unknown[] }>("/search", {
          query: "orchard",
          mode,
          limit: 3,
        });
      const getNote = async (path: string, status = 200) =>
        request(`/notes/${await noteIdFromPath(path)}`, undefined, status);

      begin();
      await drive(
        await request<Job>("/reindex", { requireEmbeddings: true }),
        true,
      );
      expect(await count()).toBe(chunks);
      expect(totals.vectorUpserts).toBe(chunks);
      expect(totals.vectorQueries).toBeGreaterThanOrEqual(chunks);
      expect(totals.vectorQueryDimensions).toBe(totals.vectorQueries! * 1024);
      summarize("initial-build-with-restart", chunks);
      for (const mode of ["lexical", "embedding", "hybrid"]) {
        begin();
        for (let n = 0; n < 20; n++)
          expect((await search(mode)).results.length).toBeGreaterThan(0);
        const expectedQueries = mode === "lexical" ? 0 : 20;
        expect(totals.vectorQueries).toBe(expectedQueries);
        expect(totals.vectorQueryDimensions).toBe(expectedQueries * 1024);
        summarize(mode);
      }

      const [edited, renamed, removed] = fixtures;
      const moved = renamed.path.replace(".md", "-renamed.md");
      begin();
      source.set(
        edited.path,
        edited.text.replace("Synthetic apple", "Synthetic pear"),
      );
      source.files.set(moved, source.files.get(renamed.path)!);
      source.files.delete(renamed.path);
      source.files.delete(removed.path);
      await drive(await request<Job>("/index", { requireEmbeddings: true }));
      const expected = chunks - removed.sectionCount;
      expect(await count()).toBe(expected);
      await getNote(moved);
      await getNote(renamed.path, 404);
      await getNote(removed.path, 404);
      expect((await search("embedding")).results.length).toBeGreaterThan(0);
      summarize("edit-rename-delete-to-semantic-visibility", expected);

      begin();
      await drive(
        await request<Job>("/reindex", { requireEmbeddings: true }),
        false,
        () => getNote(moved),
      );
      expect(await count()).toBe(expected);
      expect((await search("hybrid")).results.length).toBeGreaterThan(0);
      summarize("forced-rebuild", expected);
    } finally {
      await mf.dispose();
      await rm(persistence, { recursive: true, force: true });
    }
  },
  7_200_000,
);
