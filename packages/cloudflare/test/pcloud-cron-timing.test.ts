import { expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyntheticPCloud } from "../../core/test/helpers/pcloud.js";
import type { ReconciliationLog } from "../src/ingestion.js";
import { config, type Env } from "../src/config.js";

const bindings = {
  VAULT_ID: "11111111-1111-4111-8111-111111111111",
  ADMIN_TOKEN: "a".repeat(64),
  READ_TOKEN: "b".repeat(64),
  INCLUDE_PATHS: '["Notes"]',
  EXCLUDE_PATHS: "[]",
  ALLOWED_ORIGINS: "[]",
  PROFILE_VALUE_ALLOWLIST: "[]",
  INGESTION_ENABLED: "true",
  EXTERNAL_EMBEDDING_CONSENT: "false",
  SOURCE_PROVIDER: "pcloud" as const,
  PCLOUD_REGION: "eu" as const,
  PCLOUD_FOLDER_ID: "1",
  PCLOUD_ACCESS_TOKEN: "synthetic-token",
};
it("validates pCloud timing options", () => {
  const env = { ...bindings, DB: {}, REQUEST_LIMITER: {} } as Env;
  expect(config(env)).toMatchObject({
    pcloudDiffBatchSeconds: 120,
    pcloudCronMaxCheckpoints: 16,
  });
  for (const batch of ["0", "1", "120"])
    expect(
      config({ ...env, PCLOUD_DIFF_BATCH_SECONDS: batch })
        .pcloudDiffBatchSeconds,
    ).toBe(Number(batch));
  for (const batch of ["-1", "121", "1.5", "", " 1", "NaN"])
    expect(() =>
      config({ ...env, PCLOUD_DIFF_BATCH_SECONDS: batch }),
    ).toThrow();
  for (const cap of ["7", "33", "8.5", "", "NaN"])
    expect(() =>
      config({ ...env, PCLOUD_CRON_MAX_CHECKPOINTS: cap }),
    ).toThrow();
});

it("compares scheduled caps using identical synthetic initial scans", async () => {
  const { outputFiles } = await build({
    entryPoints: ["test/pcloud-cron-worker.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    tsconfig: "tsconfig.json",
  });
  const results = [];
  for (const cap of [8, 16]) {
    const api = new SyntheticPCloud();
    for (let n = 0; n < 10; n++)
      api.set(
        `Notes/F${n}/Note${n}.md`,
        `# Synthetic note ${n}\n\nSample content.`,
      );
    const persistence = await mkdtemp(join(tmpdir(), "pcloud-cron-timing-"));
    const options = convertV4MiniflareOptions({
      modules: true,
      script: outputFiles[0]!.text,
      compatibilityDate: "2026-10-29",
      resourcePersistencePath: persistence,
      d1Databases: { DB: "timing" },
      r2Buckets: { SOURCE: "unused" },
      outboundService: async (request) =>
        api.fetch(request.url, { body: await request.text() }),
      ratelimits: {
        REQUEST_LIMITER: {
          namespace_id: "1051",
          simple: { limit: 100000, period: 60 },
        },
      },
      bindings: { ...bindings, PCLOUD_CRON_MAX_CHECKPOINTS: String(cap) },
    });
    let mf = new Miniflare(options);
    try {
      let db = await mf.getD1Database("DB");
      for (const file of (await readdir("migrations"))
        .filter((file) => file.endsWith(".sql"))
        .sort())
        for (const sql of (await readFile("migrations/" + file, "utf8"))
          .replace(/--[^\n]*/g, "")
          .split(";")
          .filter((sql) => sql.trim()))
          await db.prepare(sql).run();
      const tick = async (headers: Record<string, string> = {}) => {
        const response = await mf.dispatchFetch(
          "https://vault.example.invalid/__tick",
          { headers },
        );
        expect(response.status).toBe(200);
        return (
          (await response.json()) as { logs: ReconciliationLog[] }
        ).logs.at(-1)!;
      };
      let count = 0,
        advances = 0,
        max = 0,
        writes = 0;
      for (; count < 100; count++) {
        const { pcloudScan, writes: phases } = await tick();
        expect(pcloudScan).toBeDefined();
        advances += pcloudScan!.checkpointAdvances;
        max = Math.max(max, pcloudScan!.attemptedSteps);
        expect(pcloudScan!.attemptedSteps).toBeLessThanOrEqual(cap);
        for (const phase of Object.values(phases ?? {})) {
          if (phase.source === "measured") writes += phase.rows;
        }
        if (pcloudScan!.stopReason === "complete") break;
        expect(pcloudScan!.stopReason).toBe("limit");
      }
      expect(max).toBe(cap);
      expect(count).toBeLessThan(100);
      results.push({
        cap,
        ticks: count + 1,
        advances,
        requests: api.requests.length,
        writes,
      });
      const unchanged = await tick();
      expect(unchanged.writes?.detection).toEqual({
        source: "measured",
        rows: 0,
      });
      expect(unchanged.sync?.result).toBe("unchanged");
      expect(unchanged.pcloudScan).toBeUndefined();
      if (cap === 16) {
        // Mark this small synthetic index compatible with selective publication.
        // All persisted counts and FTS lookup rows are genuine test data.
        await db
          .prepare(
            "INSERT INTO pcloud_snapshot_sizes SELECT revision,note_count,chunk_count,entry_count,indexed_bytes,1 FROM snapshots WHERE revision=(SELECT revision FROM deployment)",
          )
          .run();
        const selected = "Notes/F0/Note0.md";
        const observed = await db
          .prepare(
            "SELECT object_version FROM source_observations WHERE revision=(SELECT revision FROM deployment) AND path=?",
          )
          .bind(selected)
          .first<string>("object_version");
        const parentId = JSON.parse(observed!)[4];
        const update = (text: string) => {
          api.set(selected, text);
          const file = api.files.get(selected)!;
          api.diffPage = (head) => [
            {
              event: "modifyfile",
              diffid: head,
              time: "Mon, 02 Nov 2026 00:00:00 +0000",
              metadata: {
                isfolder: false,
                ismine: true,
                isshared: false,
                fileid: file.fileid,
                parentfolderid: parentId,
                name: "Note0.md",
                hash: file.hash,
                size: Buffer.byteLength(text),
                modified: "Mon, 02 Nov 2026 00:00:00 +0000",
              },
            },
          ];
        };
        const timings = [];
        for (const continuous of [false, true])
          for (const window of [0, 60, 120]) {
            // Sample the same schedule using clock offsets, without waiting in real time.
            const base = timings.length * 900000;
            await db
              .prepare(
                "INSERT OR REPLACE INTO pcloud_snapshot_sizes SELECT revision,note_count,chunk_count,entry_count,indexed_bytes,1 FROM snapshots WHERE revision=(SELECT revision FROM deployment)",
              )
              .run();
            const before = api.requests.length;
            const pendingBefore = await db
              .prepare("SELECT started_at FROM pcloud_diff_pending")
              .first<number>("started_at");
            const headers = {
              "X-Synthetic-Batch-Seconds": String(window),
              "X-Synthetic-Cron-Limit": "16",
            };
            let publication = false;
            let admitted: number | undefined;
            let countedWrites = 0;
            let ticks = 0;
            update(`# Synthetic note 0

First save ${window} ${continuous}.`);
            for (let minute = 0; minute <= 12; minute++) {
              if (continuous && minute === 1)
                update(`# Synthetic note 0

Second save ${window} ${continuous}.`);
              const log = await tick({
                ...headers,
                "X-Synthetic-Clock-Offset": String(base + minute * 60000),
              });
              ticks++;
              if (window !== 0 && minute === 0) {
                const pending = await db
                  .prepare("SELECT started_at FROM pcloud_diff_pending")
                  .first<number>("started_at");
                expect(pending).not.toBeNull();
                if (window === 60 && !continuous) {
                  await mf.dispose();
                  mf = new Miniflare(options);
                  db = await mf.getD1Database("DB");
                  expect(
                    await db
                      .prepare("SELECT started_at FROM pcloud_diff_pending")
                      .first("started_at"),
                  ).toBe(pending);
                }
              } else if (window === 0 && minute === 0) {
                expect(
                  await db
                    .prepare("SELECT started_at FROM pcloud_diff_pending")
                    .first<number>("started_at"),
                ).toBe(pendingBefore);
              }
              if (log.sync?.reason === "apply_diff") admitted ??= minute;
              for (const phase of Object.values(log.writes ?? {}))
                if (phase.source === "measured") countedWrites += phase.rows;
              if (
                log.pcloudScan?.stopReason === "complete" &&
                (!continuous || minute >= 1)
              ) {
                publication = true;
                break;
              }
            }
            expect(publication).toBe(true);
            const completed = await db
              .prepare(
                "SELECT json_extract(data,'$.updatePath') AS mode FROM ingestion_jobs WHERE id=(SELECT job FROM ingestion_state)",
              )
              .first<string>("mode");
            expect(completed).toBe("incremental");
            const active = await db
              .prepare(
                "SELECT c.data FROM chunks c JOIN indexed_notes n ON n.revision=c.revision AND n.note_id=c.note_id WHERE c.revision=(SELECT revision FROM deployment) AND n.path=?",
              )
              .bind(selected)
              .first<string>("data");
            const note = JSON.parse(active!);
            expect(JSON.stringify(note)).toContain(
              continuous ? "Second save" : "First save",
            );
            expect(admitted).toBe(window / 60);
            timings.push({
              continuous,
              window,
              admitted,
              ticks,
              requests: api.requests.length - before,
              writes: countedWrites,
            });
          }
        console.log("Synthetic fixed-window counts", timings);
        update("# Synthetic note 0\n\nSynthetic deadline edit");
        const deadline = await tick({
          "X-Synthetic-Batch-Seconds": "0",
          "X-Synthetic-Deadline": "true",
          "X-Synthetic-Clock-Offset": "6000000",
        });
        expect(deadline.pcloudScan).toMatchObject({
          stopReason: "deadline",
          attemptedSteps: 0,
        });
        await db
          .prepare(
            "UPDATE ingestion_jobs SET data=json_set(data,'$.sourceRetryAt',?),error='SOURCE_RATE_LIMITED' WHERE id=(SELECT job FROM ingestion_state)",
          )
          .bind(Date.now() + 6120000)
          .run();
        const waiting = await tick({ "X-Synthetic-Clock-Offset": "6060000" });
        expect(waiting.pcloudScan).toMatchObject({
          attemptedSteps: 1,
          checkpointAdvances: 0,
          stopReason: "retry_wait",
        });
        const resumed = await tick({
          "X-Synthetic-Clock-Offset": "6180000",
          "X-Synthetic-Cron-Limit": "8",
          "X-Synthetic-Deadline": "3",
        });
        expect(resumed.pcloudScan).toMatchObject({
          checkpointAdvances: 1,
          attemptedSteps: 1,
          stopReason: "deadline",
        });
        // Admit work in a fresh tick so the failure assertion cannot be skipped.
        for (
          let n = 0;
          n < 10 &&
          !(
            (await db
              .prepare(
                "SELECT state FROM ingestion_jobs WHERE id=(SELECT job FROM ingestion_state)",
              )
              .first<string>("state")) === "complete"
          );
          n++
        )
          await tick({ "X-Synthetic-Clock-Offset": "6240000" });
        update("# Synthetic note 0\n\nManual sync test.");
        const manualPending = await tick({
          "X-Synthetic-Clock-Offset": "6300000",
        });
        expect(manualPending.sync?.result).toBe("deferred");
        const manual = async (path: string, input: object) => {
          const result = await mf.dispatchFetch(
            "https://vault.example.invalid" + path,
            {
              method: "POST",
              headers: {
                Authorization: "Bearer " + bindings.ADMIN_TOKEN,
                "Content-Type": "application/json",
                "X-Synthetic-Clock-Offset": "6300000",
              },
              body: JSON.stringify(input),
            },
          );
          expect(result.status).toBe(200);
          return (
            (await result.json()) as {
              data: { jobId: string; checkpoint: number; state: string };
            }
          ).data;
        };
        const manualJob = await manual("/index", {});
        expect(manualJob.state).not.toBe("complete");
        const advanced = await manual(`/jobs/${manualJob.jobId}/advance`, {
          checkpoint: manualJob.checkpoint,
        });
        expect(advanced.checkpoint).toBe(manualJob.checkpoint + 1);
        let manualState = advanced;
        for (let n = 0; n < 100 && manualState.state !== "complete"; n++)
          manualState = await manual(`/jobs/${manualJob.jobId}/advance`, {
            checkpoint: manualState.checkpoint,
          });
        expect(manualState.state).toBe("complete");
        await db
          .prepare(
            "INSERT OR REPLACE INTO pcloud_snapshot_sizes SELECT revision,note_count,chunk_count,entry_count,indexed_bytes,1 FROM snapshots WHERE revision=(SELECT revision FROM deployment)",
          )
          .run();
        // A due full verification proceeds even while a fixed window is open.
        update("# Synthetic note 0\n\nPending verification edit.");
        const pendingVerification = await tick({
          "X-Synthetic-Clock-Offset": "6300000",
        });
        expect(pendingVerification.sync).toEqual({
          reason: "deferred",
          result: "deferred",
        });
        const dueVerification = await tick({
          "X-Synthetic-Clock-Offset": "93000000",
        });
        expect(dueVerification.sync?.reason).toBe("full_verification");
        for (
          let n = 0;
          n < 10 &&
          !(
            (await db
              .prepare(
                "SELECT state FROM ingestion_jobs WHERE id=(SELECT job FROM ingestion_state)",
              )
              .first<string>("state")) === "complete"
          );
          n++
        )
          await tick({ "X-Synthetic-Clock-Offset": "93000000" });
        update("# Synthetic note 0\n\nTerminal failure test.");
        const failureAdmission = await tick({
          "X-Synthetic-Batch-Seconds": "0",
          "X-Synthetic-Deadline": "true",
          "X-Synthetic-Clock-Offset": "93100000",
        });
        expect(failureAdmission.pcloudScan?.stopReason).toBe("deadline");
        await db
          .prepare(
            "UPDATE ingestion_jobs SET attempts=3,lease_until=0 WHERE id=(SELECT job FROM ingestion_state)",
          )
          .run();
        const failed = await tick({ "X-Synthetic-Clock-Offset": "93200000" });
        expect(failed.pcloudScan).toMatchObject({
          attemptedSteps: 1,
          stopReason: "failed",
        });
      }
    } finally {
      await mf.dispose();
      await rm(persistence, { recursive: true, force: true });
    }
  }
  expect(results[1]!.ticks).toBeLessThan(results[0]!.ticks);
  console.log("Synthetic scheduled scan counts", results);
}, 120000);
