import { expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { SyntheticPCloud } from "../../core/test/helpers/pcloud.js";

type Work = { rowsRead: number; rowsWritten: number; elapsed: number };
type Job = {
  jobId: string;
  checkpoint: number;
  state: string;
  sourceRecovery?: string | null;
  filesAccepted: number;
  notesSkipped: number;
};

it("resumes compact folder scans and preserves the previous publication through repair", async () => {
  const api = new SyntheticPCloud();
  for (const section of ["A", "B", "C", "D"])
    for (let n = 0; n < 6; n++)
      api.set(
        `Notes/${section}/Note-${n}.md`,
        `# Sample ${section}${n}\n\nSynthetic orchard.\n`,
      );
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "ts",
      contents: `
        import worker from "./src/index.js";
        import { measured } from "./test/remote-ingestion-worker.js";
        import { tick } from "./src/ingestion.js";
        export default {
          async fetch(request, env) {
            const meter = measured(env);
            let response;
            if (new URL(request.url).pathname === "/__tick") {
              const entries = [];
              await tick(meter.env, (entry) => entries.push(entry));
              response = Response.json({ data: entries });
            } else {
              response = await worker.fetch(request, meter.env);
            }
            const wrapped = new Response(response.body, response);
            wrapped.headers.set("X-Synthetic-Usage", JSON.stringify(meter.counts));
            return wrapped;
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
  const admin = "a".repeat(64);
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2026-10-29",
      d1Databases: { DB: "pcloud-compact-synthetic" },
      outboundService: async (request) =>
        api.fetch(request.url, {
          method: request.method,
          body: request.method === "POST" ? await request.text() : undefined,
        }),
      ratelimits: {
        REQUEST_LIMITER: {
          namespace_id: "1051",
          simple: { limit: 100000, period: 60 },
        },
      },
      bindings: {
        VAULT_ID: "11111111-1111-4111-8111-111111111111",
        READ_TOKEN: "b".repeat(64),
        ADMIN_TOKEN: admin,
        INCLUDE_PATHS: '["Notes"]',
        EXCLUDE_PATHS: "[]",
        ALLOWED_ORIGINS: "[]",
        PROFILE_VALUE_ALLOWLIST: "[]",
        INGESTION_ENABLED: "true",
        EXTERNAL_EMBEDDING_CONSENT: "false",
        SOURCE_PROVIDER: "pcloud",
        PCLOUD_REGION: "eu",
        PCLOUD_FOLDER_ID: "1",
        PCLOUD_ACCESS_TOKEN: "synthetic-token",
        PCLOUD_DIFF_ENABLED: "false",
      },
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    for (const file of (await readdir("migrations"))
      .filter((f) => f.endsWith(".sql"))
      .sort())
      for (const sql of (await readFile(path.join("migrations", file), "utf8"))
        .replace(/--[^\n]*/g, "")
        .split(";")
        .filter((s) => s.trim()))
        await db.prepare(sql).run();
    const telemetry: Record<string, Work> = {};
    const request = async <T>(
      route: string,
      data?: Record<string, unknown>,
      phase?: string,
    ): Promise<T> => {
      const start = performance.now();
      const response = await mf.dispatchFetch(
        "https://vault.example.invalid" + route,
        {
          method: data === undefined ? "GET" : "POST",
          headers: {
            Authorization: `Bearer ${admin}`,
            "Content-Type": "application/json",
          },
          ...(data === undefined ? {} : { body: JSON.stringify(data) }),
        },
      );
      const elapsed = performance.now() - start;
      if (phase) {
        const summary = (telemetry[phase] ??= {
          rowsRead: 0,
          rowsWritten: 0,
          elapsed: 0,
        });
        const counts = JSON.parse(
          response.headers.get("X-Synthetic-Usage")!,
        ) as Work;
        summary.rowsRead += counts.rowsRead;
        summary.rowsWritten += counts.rowsWritten;
        summary.elapsed += elapsed;
      }
      const payload = (await response.json()) as { error?: unknown; data: T };
      expect(payload.error).toBeUndefined();
      return payload.data;
    };
    const step = (job: Job, scenario: string) => {
      const phase = ["scanning", "validating", "publishing"].includes(job.state)
        ? job.state
        : job.state.startsWith("pcloud_repair")
          ? "recovery"
          : "preparing";
      return request<Job>(
        `/jobs/${job.jobId}/advance`,
        { checkpoint: job.checkpoint },
        `${scenario}.${phase}`,
      );
    };
    const finish = async (job: Job, scenario: string) => {
      for (
        let i = 0;
        i < 250 && !["complete", "failed"].includes(job.state);
        i++
      )
        job = await step(job, scenario);
      expect(job.state, JSON.stringify(job)).toBe("complete");
      return job;
    };
    const start = (rebuild = false) =>
      request<Job>(rebuild ? "/reindex" : "/index", { newScan: true });
    const publishedPaths = async () =>
      (
        await db
          .prepare(
            "SELECT path FROM notes WHERE revision=(SELECT revision FROM deployment) ORDER BY path",
          )
          .all<{ path: string }>()
      ).results.map(({ path }) => path);
    await finish(await start(), "initial");
    const originalPaths = await publishedPaths();
    expect(originalPaths).toHaveLength(24);

    const beforeUnchanged = api.requests.length;
    let unchanged = await start();
    const before = unchanged;
    unchanged = await step(unchanged, "unchanged");
    const replayed = await request<Job>(
      `/jobs/${before.jobId}/advance`,
      { checkpoint: before.checkpoint },
      "unchanged.resume",
    );
    expect(replayed.checkpoint).toBe(unchanged.checkpoint);
    unchanged = await finish(replayed, "unchanged");
    expect(unchanged.notesSkipped).toBe(24);
    const requests = api.requests.slice(beforeUnchanged);
    expect(requests.every(({ method }) => method === "/listfolder")).toBe(true);
    expect(requests.map(({ params }) => params.get("recursive"))).toEqual([
      null,
      "1",
    ]);
    expect(await publishedPaths()).toEqual(originalPaths);

    api.set("Notes/A/Note-0.md", "# Updated\n\nSynthetic blossom.\n");
    const beforeEdit = api.requests.length;
    let edited = await start();
    let firstValidationFolder: { provider_id: string } | null = null;
    for (let i = 0; i < 120 && !firstValidationFolder; ++i) {
      expect(edited.state).not.toBe("failed");
      edited = await step(edited, "edited");
      firstValidationFolder = await db
        .prepare(
          "SELECT provider_id FROM pcloud_scan_nodes WHERE job=? AND pass='validating' AND path='Notes/A' AND done=1 AND observation='6'",
        )
        .bind(edited.jobId)
        .first<{ provider_id: string }>();
    }
    expect(firstValidationFolder).not.toBeNull();
    // Simulate a folder that the old Worker confirmed before deployment.
    await db.batch([
      db
        .prepare(
          `INSERT INTO pcloud_scan_nodes(job,pass,kind,provider_id,path,parent_id,done)
         SELECT job,'validating','note',json_extract(object_version,'$[0]'),path,?,1
         FROM ingestion_entries WHERE job=? AND path LIKE 'Notes/A/%'`,
        )
        .bind(firstValidationFolder!.provider_id, edited.jobId),
      db
        .prepare(
          "UPDATE pcloud_scan_nodes SET observation=NULL WHERE job=? AND pass='validating' AND path='Notes/A'",
        )
        .bind(edited.jobId),
    ]);
    await finish(edited, "edited");
    const editedRequests = api.requests.slice(beforeEdit);
    expect(
      editedRequests.filter(({ params }) => params.get("recursive") === "1"),
    ).toHaveLength(3);
    expect(
      editedRequests.filter(({ method }) => method === "/getfilelink"),
    ).toHaveLength(1);
    expect(await publishedPaths()).toEqual(originalPaths);

    let repair = await start(true);
    for (let i = 0; i < 200 && repair.state !== "validating"; i++)
      repair = await step(repair, "moved");
    expect(repair.state).toBe("validating");
    const moved = api.files.get("Notes/A/Note-1.md")!;
    api.files.delete("Notes/A/Note-1.md");
    api.files.set("Notes/D/Moved.md", moved);
    api.files.delete("Notes/B/Note-2.md");
    expect(await publishedPaths()).toEqual(originalPaths);
    const readsBeforeRepair = api.requests.length;
    repair = await finish(repair, "moved");
    expect(repair.sourceRecovery).toBe("SOURCE_VALIDATION_REOBSERVED");
    expect(await publishedPaths()).toEqual([...api.files.keys()].sort());
    const recoveryRequests = api.requests.slice(readsBeforeRepair);
    expect(
      recoveryRequests.filter(({ method }) => method === "/getfilelink"),
    ).toHaveLength(1);

    // With scanning paused, measure retirement of the exact no-op job above.
    await db.batch([
      db
        .prepare("UPDATE ingestion_jobs SET created=0 WHERE id=?")
        .bind(unchanged.jobId),
      db
        .prepare(
          "UPDATE ingestion_jobs SET state='failed',data=json_set(data,'$.stopPCloudCron',1) WHERE id=?",
        )
        .bind(repair.jobId),
    ]);
    const retiredJob = db
      .prepare("SELECT id FROM ingestion_jobs WHERE id=?")
      .bind(unchanged.jobId);
    let cleanupTicks = 0;
    expect(await retiredJob.first()).not.toBeNull();
    while (cleanupTicks < 12 && (await retiredJob.first())) {
      const entries = await request<
        { result: string; indexCleanupFailed?: true }[]
      >("/__tick", undefined, "unchanged.cleanup");
      expect(entries.some((entry) => entry.result === "deferred")).toBe(true);
      expect(
        entries.some(
          (entry) => entry.result === "failed" || entry.indexCleanupFailed,
        ),
      ).toBe(false);
      cleanupTicks++;
    }
    expect(await retiredJob.first()).toBeNull();

    const orphaned = api.files.values().next().value!;
    api.files.set("Notes/C/Duplicate.md", orphaned);
    let duplicate = await start();
    const prior = await publishedPaths();
    for (let i = 0; i < 125 && duplicate.state !== "failed"; i++)
      duplicate = await step(duplicate, "duplicate");
    expect(duplicate.state).toBe("failed");
    expect(await publishedPaths()).toEqual(prior);
    if (process.env.VAULT_AGENT_SCAN_METRICS)
      console.log(
        JSON.stringify({
          telemetry,
          cleanupTicks,
          recoveryLists: recoveryRequests.filter(
            ({ method }) => method === "/listfolder",
          ).length,
        }),
      );
  } finally {
    await mf.dispose();
  }
}, 90000);
