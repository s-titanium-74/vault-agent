import { expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { readFile, readdir } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { fixture, VAULT_ID } from "../scripts/fixture.js";

it("serves legacy grams through migration, fences old writers, then publishes a separate native store", async () => {
  const bundle = await build({
    entryPoints: ["test/ingestion-worker.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    tsconfig: "tsconfig.json",
  });
  const admin = randomBytes(32).toString("hex");
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2026-10-28",
      cf: false,
      d1Databases: { DB: "native-migration" },
      r2Buckets: { SOURCE: "native-migration" },
      ratelimits: {
        REQUEST_LIMITER: {
          namespace_id: "1070",
          simple: { limit: 100000, period: 60 },
        },
      },
      bindings: {
        VAULT_ID,
        READ_TOKEN: randomBytes(32).toString("hex"),
        ADMIN_TOKEN: admin,
        INCLUDE_PATHS: '["Guide","Archive","images","AGENTS.md"]',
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
    const apply = async (name: string) => {
      for (const sql of (await readFile("migrations/" + name, "utf8"))
        .replace(/--[^\n]*/g, "")
        .split(";")
        .filter((s) => s.trim()))
        await db.prepare(sql).run();
    };
    for (const name of (await readdir("migrations"))
      .filter((n) => n.endsWith(".sql") && !n.startsWith("0007"))
      .sort())
      await apply(name);
    const seed = await fixture({}, true);
    for (const sql of seed.statements) await db.prepare(sql).run();
    for (const object of seed.objects) {
      await bucket.put(object.key, object.content);
      await bucket.put(
        object.key.replace(`/${seed.revision}/`, "/source/"),
        object.content,
      );
    }
    const request = async (route: string, input?: unknown) => {
      const response = await mf.dispatchFetch(
        "https://vault.example.invalid" + route,
        {
          method: input === undefined ? "GET" : "POST",
          headers: {
            Authorization: `Bearer ${admin}`,
            "Content-Type": "application/json",
          },
          ...(input === undefined ? {} : { body: JSON.stringify(input) }),
        },
      );
      expect(response.status).toBe(200);
      return (await response.json()) as any;
    };
    const before = await request("/search", {
      query: "果樹園",
      mode: "lexical",
    });
    expect(before.data.results.length).toBeGreaterThan(0);
    const id = randomUUID(),
      data = {
        runner: 1,
        layout: 2,
        observations: 1,
        revision: "f".repeat(64),
        parent: seed.revision,
        manifest: seed.manifest,
      };
    await db
      .prepare(
        "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created,lease) VALUES(?,?,'scan','scanning',?,0,'old-token')",
      )
      .bind(id, id, JSON.stringify(data))
      .run();
    await db
      .prepare("UPDATE ingestion_state SET job=? WHERE id=1")
      .bind(id)
      .run();
    await db
      .prepare(
        "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created) VALUES('upload','upload','upload','uploading','{}',0)",
      )
      .run();
    await apply("0007_native_trigram.sql");
    expect(
      await db
        .prepare("SELECT state,lease,error FROM ingestion_jobs WHERE id=?")
        .bind(id)
        .first(),
    ).toMatchObject({
      state: "failed",
      lease: null,
      error: "INGESTION_UPGRADE_REQUIRED",
    });
    await expect(
      db
        .prepare(
          "INSERT INTO ingestion_jobs(id,request_hash,kind,state,data,created) VALUES('old-new','old-new','scan','scanning',?,0)",
        )
        .bind(JSON.stringify(data))
        .run(),
    ).rejects.toThrow();
    expect(
      (await db
        .prepare("SELECT state FROM ingestion_jobs WHERE id='upload'")
        .first())!.state,
    ).toBe("uploading");
    expect(
      (
        await request("/search", { query: "果樹園", mode: "lexical" })
      ).data.results.map((r: any) => r.id),
    ).toEqual(before.data.results.map((r: any) => r.id));
    let job = (await request("/index", {})).data;
    const oldStore = seed.revision;
    while (
      job.state !== "publishing" &&
      !["failed", "complete"].includes(job.state)
    )
      job = (
        await request(`/jobs/${job.jobId}/advance`, {
          checkpoint: job.checkpoint,
        })
      ).data;
    expect(job.state).toBe("publishing");
    expect(
      (await db.prepare("SELECT revision FROM deployment").first())!.revision,
    ).toBe(oldStore);
    expect(
      (await request("/search", { query: "果樹園", mode: "lexical" })).data
        .results.length,
    ).toBeGreaterThan(0);
    job = (
      await request(`/jobs/${job.jobId}/advance`, {
        checkpoint: job.checkpoint,
      })
    ).data;
    expect(job.state).toBe("complete");
    expect(
      (await db.prepare("SELECT revision FROM deployment").first())!.revision,
    ).not.toBe(oldStore);
    expect(
      (await db
        .prepare("SELECT count(*) AS n FROM grams WHERE revision=?")
        .bind(job.targetRevision)
        .first())!.n,
    ).toBe(0);
    expect(
      (await db
        .prepare("SELECT count(*) AS n FROM grams WHERE revision=?")
        .bind(oldStore)
        .first())!.n,
    ).toBeGreaterThan(0);
    const after = await request("/search", {
      query: "果樹園",
      mode: "lexical",
    });
    expect(after.data.results.map((r: any) => r.id)).toEqual(
      before.data.results.map((r: any) => r.id),
    );
    expect(
      (await db
        .prepare(`SELECT count(*) AS n FROM tri_${job.targetRevision}`)
        .first())!.n,
    ).toBe(seed.chunks.length);
  } finally {
    await mf.dispose();
  }
});
