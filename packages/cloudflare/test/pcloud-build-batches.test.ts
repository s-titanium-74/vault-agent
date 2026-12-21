import { expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { SyntheticPCloud } from "../../core/test/helpers/pcloud.js";

type Work = { rowsRead: number; rowsWritten: number };
type Job = {
  jobId: string;
  checkpoint: number;
  state: string;
  targetRevision: string;
  updatePath: string;
  sourceRecovery?: string | null;
  filesAccepted: number;
  notesSkipped: number;
};

it("batches pCloud construction checkpoints and resumes staged replacements", async () => {
  const api = new SyntheticPCloud();
  for (const section of ["A", "B", "C", "D"])
    for (let n = 0; n < 6; n++)
      api.set(
        `Notes/${section}/Note-${n}.md`,
        `# Sample ${section}${n}\n\nSynthetic orchard.\n\n[[Sample A1]]\n`,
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
      d1Databases: { DB: "pcloud-build-batch-synthetic" },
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
        PCLOUD_CRON_MAX_CHECKPOINTS: "8",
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
    const request = async <T>(
      route: string,
      body?: Record<string, unknown>,
    ) => {
      const response = await mf.dispatchFetch(
        "https://vault.example.invalid" + route,
        {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Authorization: `Bearer ${admin}`,
            "Content-Type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
      );
      const payload = (await response.json()) as { error?: unknown; data: T };
      expect(payload.error).toBeUndefined();
      return {
        data: payload.data,
        usage: JSON.parse(response.headers.get("X-Synthetic-Usage")!) as Work,
      };
    };
    const published = () =>
      db.prepare("SELECT revision FROM deployment").first<string>("revision");
    const rows = async (table: "indexed_notes" | "chunks") =>
      (
        await db
          .prepare(
            `SELECT data FROM ${table} WHERE revision=(SELECT revision FROM deployment) ORDER BY data`,
          )
          .all<{ data: string }>()
      ).results.map(({ data }) => JSON.parse(data));
    const search = async (query: string) =>
      (
        await request<{ results: unknown[] }>("/search", {
          query,
          mode: "lexical",
        })
      ).data.results;
    const baseline = {
      initial: { checkpoints: 58, ticks: 8, rowsWritten: 953 },
      replacement: { checkpoints: 126, ticks: 16, rowsWritten: 2715 },
    };
    const telemetry: Partial<
      Record<
        keyof typeof baseline,
        Work & {
          checkpoints: number;
          ticks: number;
          notes: number;
          chunks: number;
          downloads: number;
        }
      >
    > = {};
    const drive = async (
      name: keyof typeof baseline,
      job: Job,
      old: string | null,
    ) => {
      const initial = job.checkpoint;
      let rowsRead = 0;
      let rowsWritten = 0;
      let ticks = 0;
      let replayed = false;
      const before = api.requests.length;
      while (job.state !== "complete" && ticks < 150) {
        expect(job.state).not.toBe("failed");
        const prior = job;
        const tick = await request("/__tick");
        rowsRead += tick.usage.rowsRead;
        rowsWritten += tick.usage.rowsWritten;
        ticks++;
        job = (await request<Job>(`/jobs/${job.jobId}`)).data;
        if (job.state !== "complete") {
          expect(await published()).toBe(old);
          if (!replayed && ["files", "chunks", "links"].includes(job.state)) {
            const replay = await request<Job>(`/jobs/${job.jobId}/advance`, {
              checkpoint: prior.checkpoint,
            });
            expect(replay.data.checkpoint).toBe(job.checkpoint);
            await db
              .prepare(
                "UPDATE ingestion_jobs SET lease='expired',lease_until=1,attempts=1 WHERE id=?",
              )
              .bind(job.jobId)
              .run();
            replayed = true;
          }
        }
      }
      expect(job.state).toBe("complete");
      expect(replayed).toBe(true);
      const downloads = api.requests
        .slice(before)
        .filter(({ host }) => host === api.downloadHost);
      if (name === "replacement")
        expect(new Set(downloads.map(({ method }) => method))).toEqual(
          new Set([`/${api.files.get("Notes/A/Note-0.md")!.fileid}`]),
        );
      telemetry[name] = {
        checkpoints: job.checkpoint - initial,
        ticks,
        rowsRead,
        rowsWritten,
        downloads: downloads.length,
        notes: (await rows("indexed_notes")).length,
        chunks: (await rows("chunks")).length,
      };
      const measured = telemetry[name];
      expect(measured.rowsRead).toBeGreaterThan(0);
      expect(measured.rowsWritten).toBeGreaterThan(0);
      expect(measured.rowsWritten).toBeLessThanOrEqual(
        baseline[name].rowsWritten,
      );
      expect(measured.checkpoints).toBeGreaterThan(0);
      expect(measured.checkpoints).toBeLessThan(baseline[name].checkpoints);
      expect(measured.ticks).toBeGreaterThan(0);
      expect(measured.ticks).toBeLessThan(baseline[name].ticks);
      expect(measured.notes).toBe(24);
      expect(measured.chunks).toBe(name === "initial" ? 24 : 204);
      return job;
    };
    let job = await drive(
      "initial",
      (await request<Job>("/index", { newScan: true })).data,
      null,
    );
    const original = await rows("indexed_notes");
    const originalChunks = await rows("chunks");
    expect(original).toHaveLength(24);
    const linked = original.find((note) => note.path === "Notes/A/Note-1.md");
    expect(
      JSON.parse(
        original.find((note) => note.path === "Notes/B/Note-2.md").links_json,
      ),
    ).toEqual([expect.objectContaining({ resolved: linked.note_id })]);
    expect(await search("orchard")).not.toHaveLength(0);
    const first = job.targetRevision;
    // A replacement over the atomic delta budget requires a separate staging revision.
    // Keep unchanged notes identical, including their link fields and source versions.
    const added = Array.from(
      { length: 180 },
      (_, n) =>
        `## Section ${n}

${"Synthetic bloom in the garden. ".repeat(45)}`,
    ).join("\n\n");
    api.set("Notes/A/Note-0.md", "# Replaced\n\n" + added);
    job = await drive(
      "replacement",
      (await request<Job>("/index", { newScan: true })).data,
      first,
    );
    expect(job.updatePath).toBe("rebuild-budget");
    expect(job.notesSkipped).toBe(23);
    const unchanged = (note: { path: string }) =>
      note.path !== "Notes/A/Note-0.md";
    expect((await rows("indexed_notes")).filter(unchanged)).toEqual(
      original.filter(unchanged),
    );
    expect((await rows("chunks")).filter(unchanged)).toEqual(
      originalChunks.filter(unchanged),
    );
    expect(await search("bloom")).not.toHaveLength(0);
    const updated = (await rows("indexed_notes")).find(
      (note) => note.path === "Notes/A/Note-0.md",
    );
    const body = await request<{ content: string }>(
      `/notes/${updated.note_id}?allowLarge=true`,
    );
    expect(body.data.content).toBe("# Replaced\n\n" + added);
    // The failed delta and staged replacement may both fetch the changed file.
    // No unchanged file may be fetched.
    expect(telemetry.replacement!.downloads).toBeLessThan(8);
    if (process.env.VAULT_AGENT_BUILD_BATCH_METRICS)
      console.log(JSON.stringify(telemetry));
  } finally {
    await mf.dispose();
  }
}, 90000);
