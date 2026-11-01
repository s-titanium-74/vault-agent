import { afterEach, beforeEach, expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { readFile, readdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import * as core from "../../core/src/portable/index.js";
import { VAULT_ID } from "../scripts/fixture.js";

let mf: Miniflare, db: D1Database, bucket: R2Bucket;
const token = randomBytes(32).toString("hex"),
  prefix = `${VAULT_ID}/source/`;
const path = "Notes/Note-0.md",
  initial = "# Orchard 0\nSynthetic apples and winter pruning.\n";
let bundle: string;
async function request(route: string, input?: unknown, fault?: string) {
  const response = await mf.dispatchFetch(
    "https://vault.example.invalid" + route,
    {
      method: input === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Benchmark-Variant": "current",
        ...(fault ? { "X-Coarse-Fault": fault } : {}),
      },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    },
  );
  return {
    status: response.status,
    ...((await response.json()) as any),
    metrics: JSON.parse(response.headers.get("X-Benchmark-Metrics")!),
  };
}
async function start() {
  return (await request("/index", {})).data;
}
async function advance(job: any, fault?: string) {
  return request(
    `/jobs/${job.jobId}/advance`,
    { checkpoint: job.checkpoint },
    fault,
  );
}
async function settle(job: any) {
  for (let n = 0; n < 200 && !["complete", "failed"].includes(job.state); n++)
    job = (await advance(job)).data;
  expect(job.state).toBe("complete");
  return job;
}
async function content() {
  return (await request(`/notes/${await core.noteIdFromPath(path)}`)).data
    .content;
}
async function expire(id: string) {
  await db
    .prepare("UPDATE ingestion_jobs SET lease_until=0 WHERE id=?")
    .bind(id)
    .run();
}
beforeEach(async () => {
  bundle ??= (
    await build({
      entryPoints: ["test/coarse-worker.ts"],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      tsconfig: "tsconfig.json",
    })
  ).outputFiles[0]!.text;
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle,
      compatibilityDate: "2026-10-28",
      cf: false,
      d1Databases: { DB: "coarse-ingestion" },
      r2Buckets: { SOURCE: "coarse-ingestion" },
      ratelimits: {
        REQUEST_LIMITER: {
          namespace_id: "1060",
          simple: { limit: 100000, period: 60 },
        },
      },
      bindings: {
        VAULT_ID,
        READ_TOKEN: randomBytes(32).toString("hex"),
        ADMIN_TOKEN: token,
        INCLUDE_PATHS: '["Notes"]',
        EXCLUDE_PATHS: "[]",
        ALLOWED_ORIGINS: "[]",
        PROFILE_VALUE_ALLOWLIST: "[]",
        INGESTION_ENABLED: "true",
        EXTERNAL_EMBEDDING_CONSENT: "false",
        EMBEDDING_MODEL_REVISION: "operator-v1",
      },
    }),
  );
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  bucket = (await mf.getR2Bucket("SOURCE")) as unknown as R2Bucket;
  for (const name of (await readdir("migrations"))
    .filter((n) => n.endsWith(".sql"))
    .sort())
    for (const sql of (await readFile("migrations/" + name, "utf8"))
      .replace(/--[^\n]*/g, "")
      .split(";")
      .filter((s) => s.trim()))
      await db.prepare(sql).run();
  for (let n = 0; n < 6; n++)
    await bucket.put(
      prefix + `Notes/Note-${n}.md`,
      initial.replace("Orchard 0", `Orchard ${n}`),
    );
  await settle(await start());
});
afterEach(async () => mf?.dispose());

it("publishes an ordinary update in one checkpoint without manifest or preparation receipts", async () => {
  await bucket.put(prefix + path, initial + "\nNew synthetic revision.\n");
  const job = await start();
  expect(await content()).toBe(initial);
  const result = await advance(job);
  expect(result.data).toMatchObject({
    state: "complete",
    checkpoint: 1,
    updatePath: "incremental",
    filesProcessed: 6,
  });
  expect(await content()).toContain("New synthetic revision");
  for (const table of ["ingestion_entries", "prepared_deltas"])
    expect(
      (await db
        .prepare(`SELECT count(*) AS n FROM ${table} WHERE job=?`)
        .bind(job.jobId)
        .first())!.n,
    ).toBe(0);
  for (const purpose of [
    "staging.list_entries",
    "staging.mark_unchanged",
    "staging.mark_processed",
    "staging.prepared_delta",
  ])
    expect(result.metrics.breakdown[purpose]?.rowsWritten ?? 0).toBe(0);
  const replay = await advance(job);
  expect(replay.data.checkpoint).toBe(1);
  expect(replay.metrics.counts.rowsWritten).toBe(0);
});

it("repeats volatile preparation after interruption and never overwrites a prior digest's bytes", async () => {
  const first = initial + "\nFirst attempted bytes.\n";
  await bucket.put(prefix + path, first);
  const job = await start();
  const interrupted = await advance(job, "interrupted");
  expect(interrupted.status).toBe(503);
  expect(interrupted.error.code).toBe("D1_QUOTA_EXCEEDED");
  expect(
    await db
      .prepare("SELECT state,checkpoint FROM ingestion_jobs WHERE id=?")
      .bind(job.jobId)
      .first(),
  ).toEqual({ state: "scanning", checkpoint: 0 });
  expect(await content()).toBe(initial);
  const objects = (
    await bucket.list({
      prefix: `${VAULT_ID}/${job.parentRevision}/.updates/${job.jobId}/`,
    })
  ).objects;
  expect(objects).toHaveLength(1);
  expect(await (await bucket.get(objects[0]!.key))!.text()).toBe(first);
  await bucket.put(prefix + path, initial + "\nSecond attempted bytes.\n");
  await expire(job.jobId);
  expect((await advance(job)).data.state).toBe("complete");
  expect(await content()).toContain("Second attempted bytes");
  expect(await (await bucket.get(objects[0]!.key))!.text()).toBe(first);
  const key = (await db
    .prepare("SELECT object_key FROM source_objects WHERE path=?")
    .bind(path)
    .first())!.object_key;
  expect(key).not.toBe(objects[0]!.key);
});

it("leaves the last durable job for recovery on D1 quota exhaustion without error-write retries", async () => {
  await bucket.put(prefix + path, initial + "\nQuota attempt.\n");
  const job = await start();
  const result = await advance(job, "quota");
  expect(result.status).toBe(503);
  expect(result.metrics.counts.rowsWritten).toBe(1); // lease only
  expect(await content()).toBe(initial);
  await expire(job.jobId);
  expect((await advance(job)).data.state).toBe("complete");
});

it("rejects new membership discovered during the final LIST and preserves old content", async () => {
  await bucket.put(prefix + path, initial + "\nUnpublished bytes.\n");
  const result = await advance(await start(), "membership");
  expect(result.data).toMatchObject({
    state: "failed",
    error: { code: "REVISION_CONFLICT" },
  });
  expect(await content()).toBe(initial);
  expect(
    (
      await request(
        `/notes/${await core.noteIdFromPath("Notes/Unexpected.md")}`,
      )
    ).status,
  ).toBe(404);
  await settle(await start());
  expect(await content()).toContain("Unpublished bytes");
});

it.each(["epoch", "lease"])(
  "aborts the entire live delta when the %s guard is lost",
  async (fault) => {
    await bucket.put(prefix + path, initial + "\nGuarded bytes.\n");
    const job = await start();
    const result = await advance(job, fault);
    expect(result.data.state).not.toBe("complete");
    expect(await content()).toBe(initial);
    if (fault === "lease") {
      expect(result.data.state).toBe("scanning");
      await expire(job.jobId);
      await settle(job);
    } else await settle(await start());
    expect(await content()).toContain("Guarded bytes");
  },
);

it("resolves a lost response from atomic durable completion without republishing", async () => {
  await bucket.put(
    prefix + path,
    initial + "\nCommitted despite lost response.\n",
  );
  const job = await start();
  expect((await advance(job, "lost-response")).data.state).toBe("complete");
  const before = await db.prepare("SELECT * FROM publications").first();
  expect((await advance(job)).metrics.counts.rowsWritten).toBe(0);
  expect(await db.prepare("SELECT * FROM publications").first()).toEqual(
    before,
  );
  expect(await content()).toContain("Committed despite lost response");
});

it("uses one Cron lease for multiple committed batches and releases it on return", async () => {
  const job = (await request("/reindex", {})).data;
  const result = await request("/__tick");
  expect(result.metrics.breakdown["job.lease"].rowsWritten).toBe(1);
  expect(
    result.metrics.breakdown["job.checkpoint"].rowsWritten,
  ).toBeGreaterThan(2);
  expect(
    await db
      .prepare("SELECT lease,lease_until FROM ingestion_jobs WHERE id=?")
      .bind(job.jobId)
      .first(),
  ).toEqual({ lease: null, lease_until: 0 });
  await settle((await request(`/jobs/${job.jobId}`)).data);
  expect(await content()).toBe(initial);
});

it("replays an interrupted full-build file batch with its data and cursor committed together", async () => {
  let job = (await request("/reindex", {})).data;
  while (job.state !== "files") job = (await advance(job)).data;
  expect((await advance(job, "build-interrupted")).status).toBe(503);
  const before = await db
    .prepare("SELECT data,checkpoint FROM ingestion_jobs WHERE id=?")
    .bind(job.jobId)
    .first<{ data: string; checkpoint: number }>();
  expect(JSON.parse(before!.data).fileCursor).toBeUndefined();
  expect(
    (await db
      .prepare("SELECT count(*) AS n FROM sources WHERE revision=?")
      .bind(job.targetRevision)
      .first())!.n,
  ).toBe(0);
  expect(await content()).toBe(initial);
  await expire(job.jobId);
  const progressed = (await advance(job)).data;
  expect(progressed.filesProcessed).toBe(2);
  expect(progressed.checkpoint).toBe(before!.checkpoint + 1);
  expect(
    (await db
      .prepare("SELECT count(*) AS n FROM sources WHERE revision=?")
      .bind(job.targetRevision)
      .first())!.n,
  ).toBe(2);
  expect(
    (await db
      .prepare(
        "SELECT count(*) AS n FROM ingestion_entries WHERE job=? AND processed=1",
      )
      .bind(job.jobId)
      .first())!.n,
  ).toBe(0);
  await settle(progressed);
  expect(await content()).toBe(initial);
});

it("publishes once under duplicate concurrent advances", async () => {
  await bucket.put(prefix + path, initial + "\nConcurrent update.\n");
  const before = (await db.prepare("SELECT epoch FROM publications").first())!
    .epoch as number;
  const job = await start();
  await Promise.all([advance(job), advance(job)]);
  expect((await request(`/jobs/${job.jobId}`)).data.state).toBe("complete");
  expect(
    (await db.prepare("SELECT epoch FROM publications").first())!.epoch,
  ).toBe(before + 1);
  expect(await content()).toContain("Concurrent update");
});

it("selects durable preparation before reading oversized changed source bytes", async () => {
  await bucket.put(prefix + "Notes/Large.svg", "x".repeat(128 * 1024 + 1));
  const job = await start();
  const admitted = await advance(job);
  expect(admitted.data.state).toBe("planning");
  expect(admitted.metrics.counts.r2Get).toBe(0);
  expect(
    admitted.metrics.breakdown["staging.list_entries"].rowsWritten,
  ).toBeGreaterThan(0);
  await settle(admitted.data);
  expect(await content()).toBe(initial);
});

it("switches repeated interrupted volatile work to durable preparation instead of replaying it forever", async () => {
  await bucket.put(prefix + path, initial + "\nRepeated interruption.\n");
  const job = await start();
  await db
    .prepare(
      "UPDATE ingestion_jobs SET attempts=3,lease='interrupted',lease_until=0 WHERE id=?",
    )
    .bind(job.jobId)
    .run();
  expect((await advance(job)).data).toMatchObject({
    state: "failed",
    error: { code: "INDEX_BUDGET_EXCEEDED" },
  });
  const replacement = await start();
  const admitted = await advance(replacement);
  expect(admitted.data.state).toBe("planning");
  await settle(admitted.data);
  expect(await content()).toContain("Repeated interruption");
});

it("fences old runner jobs during migration without dropping upload intent or published data", async () => {
  const published = await db.prepare("SELECT * FROM publications").all();
  await expect(
    db
      .prepare(
        "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created) VALUES('old','old','scan','scanning',?,0)",
      )
      .bind(JSON.stringify({ layout: 2, observations: 1 }))
      .run(),
  ).rejects.toThrow();
  const data = { layout: 2, observations: 1, runner: 1, lexical: 1 };
  await db
    .prepare(
      "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created,lease) VALUES('new','new','scan','scanning',?,0,'old-token')",
    )
    .bind(JSON.stringify(data))
    .run();
  await db
    .prepare(
      "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created) VALUES('upload','upload','upload','applying','{}',0)",
    )
    .run();
  // Reapply the revocation part against a native DB, as during upgrade.
  const migration = (
    await readFile("migrations/0006_coarse_ingestion.sql", "utf8")
  )
    .replace(/--[^\n]*/g, "")
    .split(";")
    .filter((s) => s.trim());
  await db.prepare(migration[0]!).run();
  expect(
    await db
      .prepare("SELECT state,lease FROM ingestion_jobs WHERE id='new'")
      .first(),
  ).toEqual({ state: "failed", lease: null });
  expect(
    (await db
      .prepare("SELECT state FROM ingestion_jobs WHERE id='upload'")
      .first())!.state,
  ).toBe("applying");
  expect(
    (await db.prepare("SELECT * FROM publications").all()).results,
  ).toEqual(published.results);
  expect(await content()).toBe(initial);
});
