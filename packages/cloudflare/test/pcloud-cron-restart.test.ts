import { expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { readFile, readdir } from "node:fs/promises";
import { SyntheticPCloud } from "../../core/test/helpers/pcloud.js";
import type { ReconciliationLog } from "../src/ingestion.js";

const minute = 60_000;

it("restarts scheduled pCloud scans after the source kept changing", async () => {
  const { outputFiles } = await build({
    entryPoints: ["test/pcloud-cron-worker.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    tsconfig: "tsconfig.json",
  });
  const api = new SyntheticPCloud();
  api.set("Notes/A.md", "# Synthetic A\n\nFirst.");
  api.set("Notes/B.md", "# Synthetic B\n\nStable.");
  let unsettled = false;
  let serial = 0;
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: outputFiles[0]!.text,
      compatibilityDate: "2026-10-29",
      d1Databases: { DB: "restart" },
      r2Buckets: { SOURCE: "unused" },
      outboundService: async (request) => {
        const response = await api.fetch(request.url, {
          body: await request.text(),
        });
        // Replacing the file after every listing prevents any stable observation.
        if (unsettled && new URL(request.url).pathname === "/listfolder") {
          api.files.delete("Notes/A.md");
          api.set("Notes/A.md", `# Synthetic A\n\nEdit ${++serial}.`);
        }
        return response;
      },
      ratelimits: {
        REQUEST_LIMITER: {
          namespace_id: "1052",
          simple: { limit: 100000, period: 60 },
        },
      },
      bindings: {
        VAULT_ID: "11111111-1111-4111-8111-111111111111",
        ADMIN_TOKEN: "a".repeat(64),
        READ_TOKEN: "b".repeat(64),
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
      },
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    for (const file of (await readdir("migrations"))
      .filter((file) => file.endsWith(".sql"))
      .sort())
      for (const sql of (await readFile("migrations/" + file, "utf8"))
        .replace(/--[^\n]*/g, "")
        .split(";")
        .filter((sql) => sql.trim()))
        await db.prepare(sql).run();
    let clock = 0;
    const tick = async () => {
      const response = await mf.dispatchFetch(
        "https://vault.example.invalid/__tick",
        { headers: { "X-Synthetic-Clock-Offset": String(clock) } },
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { logs: ReconciliationLog[] }).logs.at(
        -1,
      )!;
    };
    const until = async (stop: "complete" | "failed") => {
      for (let n = 0; n < 40; n++) {
        const log = await tick();
        if (log.pcloudScan?.stopReason === stop) return log;
      }
      throw new Error(`The scheduled scan did not reach ${stop}`);
    };
    const job = async () =>
      (await db
        .prepare(
          "SELECT id,state,error,json_extract(data,'$.stopPCloudCron') AS stopped,json_extract(data,'$.pcloudRestartCount') AS count FROM ingestion_jobs WHERE id=(SELECT job FROM ingestion_state)",
        )
        .first<{
          id: string;
          state: string;
          error: string | null;
          stopped: number | null;
          count: number | null;
        }>())!;
    const published = () =>
      db
        .prepare(
          "SELECT p.snapshot FROM publications p JOIN deployment d ON d.revision=p.store",
        )
        .first<string>("snapshot");
    await until("complete");
    const initial = await published();

    unsettled = true;
    // Reach the restart cap, then confirm that it stays there.
    for (const [index, delay] of [5, 30, 120, 360, 360].entries()) {
      clock += 25 * 60 * minute * (index === 0 ? 1 : 0);
      expect((await until("failed")).errorCode).toBe(
        "SOURCE_REVISION_MISMATCH",
      );
      const failed = await job();
      expect(failed).toMatchObject({
        state: "failed",
        error: "SOURCE_REVISION_MISMATCH",
        stopped: 0,
        count: Math.min(index + 1, 4),
      });
      expect(await published()).toBe(initial);
      const requests = api.requests.length;
      clock += (delay - 1) * minute;
      expect(await tick()).toMatchObject({
        result: "deferred",
        sync: { result: "deferred" },
        errorCode: "SOURCE_REVISION_MISMATCH",
      });
      expect(api.requests).toHaveLength(requests);
      expect((await job()).id).toBe(failed.id);
      clock += minute;
    }

    // Existing deployments can hold a stopped job without a deadline.
    unsettled = false;
    const status = await mf.dispatchFetch(
      `https://vault.example.invalid/jobs/${(await job()).id}`,
      { headers: { Authorization: `Bearer ${"a".repeat(64)}` } },
    );
    expect(((await status.json()) as any).data.error.recovery).toContain(
      "Cron will start a new scan automatically",
    );
    clock -= minute;
    await db
      .prepare(
        "UPDATE ingestion_jobs SET data=json_set(json_remove(data,'$.pcloudRestartAt','$.pcloudRestartCount'),'$.stopPCloudCron',json('true')) WHERE id=(SELECT job FROM ingestion_state)",
      )
      .run();
    await until("complete");
    expect(await published()).not.toBe(initial);
    expect((await tick()).sync?.result).toBe("unchanged");

    // Failures that need an operator still hold Cron and now name the reason.
    await db.batch([
      db.prepare(
        "UPDATE ingestion_jobs SET state='failed',error='SOURCE_AUTH_FAILED',data=json_set(data,'$.stopPCloudCron',json('true')) WHERE id=(SELECT job FROM ingestion_state)",
      ),
      db.prepare("UPDATE ingestion_state SET error='SOURCE_AUTH_FAILED'"),
    ]);
    clock += 24 * 60 * minute;
    expect(await tick()).toMatchObject({
      result: "deferred",
      errorCode: "SOURCE_AUTH_FAILED",
    });
  } finally {
    await mf.dispose();
  }
}, 60000);
