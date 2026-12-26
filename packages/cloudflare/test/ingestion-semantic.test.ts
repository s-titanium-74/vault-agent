import { it, expect } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { readFile, readdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { VAULT_ID } from "../scripts/fixture.js";
import { sharedVectorIdentity } from "../src/shared-vectors.js";
import { SyntheticPCloud } from "../../core/test/helpers/pcloud.js";
import { noteIdFromPath } from "@vault-agent/core/portable";

it("retains visible vectors for untouched pCloud chunks during staged repair", async () => {
  const api = new SyntheticPCloud();
  api.set("Notes/Apple.md", "# Apple\n\nSynthetic orchard.");
  api.set("Notes/Pear.md", "# Pear\n\nSynthetic tree.");
  const admin = "a".repeat(64);
  const { outputFiles } = await build({
    entryPoints: ["test/ingestion-worker.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    tsconfig: "tsconfig.json",
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: outputFiles[0]!.text,
      compatibilityDate: "2026-10-29",
      d1Databases: { DB: "pcloud-semantic-repair" },
      outboundService: async (request) =>
        api.fetch(request.url, { body: await request.text() }),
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
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    for (const migration of (await readdir("migrations"))
      .filter((name) => name.endsWith(".sql"))
      .sort())
      for (const sql of (await readFile("migrations/" + migration, "utf8"))
        .replace(/--[^\n]*/g, "")
        .split(";")
        .filter((s) => s.trim()))
        await db.prepare(sql).run();
    await db.batch([
      db.prepare(
        "CREATE TABLE synthetic_vectors(id TEXT PRIMARY KEY,namespace TEXT,data TEXT)",
      ),
      db.prepare(
        "CREATE TABLE synthetic_usage(calls INTEGER,visible INTEGER,fail INTEGER,runs INTEGER)",
      ),
      db.prepare("INSERT INTO synthetic_usage VALUES(0,1,0,0)"),
    ]);
    const request = async (route: string, body: object) => {
      const response = await mf.dispatchFetch(
        "https://vault.example.invalid" + route,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${admin}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
      const result = (await response.json()) as {
        error?: { code: string };
        data: {
          state: string;
          checkpoint: number;
          jobId: string;
          targetRevision: string;
          sourceRecovery: string;
          error: unknown;
        };
      };
      expect(response.ok, result.error?.code).toBe(true);
      return result.data;
    };
    let job = await request("/reindex", { requireEmbeddings: true });
    const advance = () =>
      request(`/jobs/${job.jobId}/advance`, { checkpoint: job.checkpoint });
    for (
      let n = 0;
      n < 80 && job.state !== "validating" && job.state !== "failed";
      n++
    )
      job = await advance();
    expect(job.state, JSON.stringify(job.error)).toBe("validating");
    const target = job.targetRevision;
    const vectorId = async (path: string) =>
      db
        .prepare(
          "SELECT v.vector_id FROM vector_members m JOIN shared_vectors v ON substr(v.vector_id,1,40)=m.input_key WHERE m.revision=? AND m.chunk_id=? AND v.state='ready'",
        )
        .bind(target, `${await noteIdFromPath(path)}:0`)
        .first<string>("vector_id");
    const pear = await vectorId("Notes/Pear.md");
    const apple = await vectorId("Notes/Apple.md");
    expect(pear).toEqual(expect.any(String));
    expect(apple).toEqual(expect.any(String));
    api.set("Notes/Apple.md", "# Apple\n\nSynthetic evergreen grove.");
    for (let n = 0; n < 100 && !["complete", "failed"].includes(job.state); n++)
      job = await advance();
    expect(job).toMatchObject({
      state: "complete",
      error: null,
      targetRevision: target,
      sourceRecovery: "SOURCE_VALIDATION_REOBSERVED",
    });
    expect(await vectorId("Notes/Pear.md")).toBe(pear);
    expect(await vectorId("Notes/Apple.md")).not.toBe(apple);
    expect(await vectorId("Notes/Apple.md")).toEqual(expect.any(String));
    expect(
      await db.prepare("SELECT calls FROM synthetic_usage").first("calls"),
    ).toBe(3);
  } finally {
    await mf.dispose();
  }
});

it("caches unchanged embedding inputs, waits for visibility and revokes deleted vectors at publication", async () => {
  const bundle = await build({
    entryPoints: ["test/ingestion-worker.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    tsconfig: "tsconfig.json",
  });
  const read = randomBytes(32).toString("hex"),
    admin = randomBytes(32).toString("hex");
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2026-10-28",
      d1Databases: { DB: "semantic-ingestion" },
      r2Buckets: { SOURCE: "semantic-ingestion" },
      ratelimits: {
        REQUEST_LIMITER: {
          namespace_id: "1003",
          simple: { limit: 100000, period: 60 },
        },
      },
      bindings: {
        VAULT_ID,
        READ_TOKEN: read,
        ADMIN_TOKEN: admin,
        INCLUDE_PATHS: '["Notes"]',
        EXCLUDE_PATHS: "[]",
        ALLOWED_ORIGINS: "[]",
        PROFILE_VALUE_ALLOWLIST: "[]",
        INGESTION_ENABLED: "true",
        EXTERNAL_EMBEDDING_CONSENT: "true",
        EMBEDDING_MODEL: "@cf/baai/bge-m3",
        EMBEDDING_MODEL_REVISION: "operator-v1",
      },
    }),
  );
  try {
    const db = await mf.getD1Database("DB"),
      bucket = await mf.getR2Bucket("SOURCE");
    for (const file of (await readdir("migrations"))
      .filter((name) => name.endsWith(".sql"))
      .sort())
      for (const sql of (await readFile("migrations/" + file, "utf8"))
        .replace(/--[^\n]*/g, "")
        .split(";")
        .filter((s) => s.trim()))
        await db.prepare(sql).run();
    await db
      .prepare(
        "CREATE TABLE synthetic_vectors(id TEXT PRIMARY KEY,namespace TEXT,data TEXT)",
      )
      .run();
    await db
      .prepare(
        "CREATE TABLE synthetic_usage(calls INTEGER,visible INTEGER,fail INTEGER,runs INTEGER)",
      )
      .run();
    await db.prepare("INSERT INTO synthetic_usage VALUES(0,0,0,0)").run();
    const req = async (
      route: string,
      input?: unknown,
      extra: Record<string, string> = {},
    ) => {
      const response = await mf.dispatchFetch(
        "https://vault.example.invalid" + route,
        {
          method: input === undefined ? "GET" : "POST",
          headers: {
            Authorization: `Bearer ${admin}`,
            "Content-Type": "application/json",
            ...extra,
          },
          ...(input !== undefined ? { body: JSON.stringify(input) } : {}),
        },
      );
      return response.json() as Promise<any>;
    };
    const catchUp = async (extra: Record<string, string> = {}) => {
      const current = (await db
        .prepare(
          "SELECT j.id,j.checkpoint FROM ingestion_state s JOIN ingestion_jobs j ON j.id=s.job WHERE s.id=1",
        )
        .first())!;
      return req(
        `/jobs/${current.id}/advance`,
        { checkpoint: current.checkpoint },
        extra,
      );
    };
    const prefix = `${VAULT_ID}/source/`;
    await bucket.put(
      prefix + "Notes/Apple.md",
      "# Apple\nApples in orchards.\n",
    );
    await bucket.put(prefix + "Notes/Pear.md", "# Pear\nPear trees.\n");
    const start = async () => (await req("/index", {})).data;
    const step = async (job: any) =>
      (await req(`/jobs/${job.jobId}/advance`, { checkpoint: job.checkpoint }))
        .data;
    const finish = async (job: any) => {
      for (
        let n = 0;
        n < 150 && !["complete", "failed"].includes(job.state);
        n++
      )
        job = await step(job);
      expect(job.error).toBeNull();
      expect(job.state).toBe("complete");
      return job;
    };
    let job = await start();
    for (let n = 0; n < 100; n++) {
      job = await step(job);
      const count = await db
        .prepare(
          "SELECT count(*) AS n FROM shared_vectors WHERE state='uploaded'",
        )
        .first<{ n: number }>();
      if (count!.n) break;
    }
    expect(job.state).toBe("vectors");
    expect(
      await db
        .prepare(
          "SELECT count(*) AS n,count(DISTINCT due) AS batches FROM shared_vectors",
        )
        .first(),
    ).toMatchObject({ n: 2, batches: 1 });
    expect(
      await db.prepare("SELECT calls,runs FROM synthetic_usage").first(),
    ).toMatchObject({ calls: 2, runs: 1 });
    const checkpoint = job.checkpoint;
    job = await step(job);
    expect(job.checkpoint).toBeGreaterThan(checkpoint);
    expect(job.state).toBe("vectors");
    expect(
      await db.prepare("SELECT revision FROM deployment").first(),
    ).toBeNull();
    await db.prepare("UPDATE synthetic_usage SET visible=1").run();
    job = await finish(job);
    expect(
      (await db.prepare("SELECT calls FROM synthetic_usage").first())!.calls,
    ).toBe(2);
    const firstRevision = job.targetRevision;
    // An unchanged rebuild uses the existing vectors.
    const vectorIds = async () =>
      (
        await db.prepare("SELECT id FROM synthetic_vectors ORDER BY id").all()
      ).results.map((row) => row.id);
    const initialVectors = await vectorIds();
    const rebuild = (await req("/reindex", {})).data;
    await finish(rebuild);
    expect(await vectorIds()).toEqual(initialVectors);
    expect(
      (await db.prepare("SELECT calls FROM synthetic_usage").first())!.calls,
    ).toBe(2);
    await bucket.put(
      prefix + "Notes/Apple.md",
      "# Apple\nRevised citrus orchard.\n",
    );
    await bucket.delete(prefix + "Notes/Pear.md");
    await finish(await start());
    const pending = await req("/search", {
      query: "orchard",
      mode: "embedding",
      limit: 10,
    });
    expect(pending.data.results).toHaveLength(0);
    expect(
      pending.warnings.some((w: any) => w.code === "SEMANTIC_UPDATING"),
    ).toBe(true);
    expect((await req("/status")).data.deployment.semantic.state).toBe(
      "updating",
    );
    expect(
      (await req("/search", { query: "citrus", mode: "lexical" })).data.results
        .length,
    ).toBeGreaterThan(0);
    await catchUp();
    expect(
      (await db.prepare("SELECT calls FROM synthetic_usage").first())!.calls,
    ).toBe(4);
    const search = await req("/search", {
      query: "orchard",
      mode: "embedding",
      limit: 10,
    });
    expect(JSON.stringify(search)).not.toContain("Pear");
    expect(search.data.results).toHaveLength(1);
    expect(
      (await db.prepare("SELECT revision FROM deployment").first())!.revision,
    ).not.toBe(firstRevision);
    // A rebuild creates a vector again when Vectorize no longer has it.
    const callsBeforeRepair = Number(
      (await db.prepare("SELECT calls FROM synthetic_usage").first())!.calls,
    );
    await db.prepare("DELETE FROM synthetic_vectors").run();
    await finish((await req("/reindex", { requireEmbeddings: true })).data);
    expect(
      Number(
        (await db.prepare("SELECT calls FROM synthetic_usage").first())!.calls,
      ),
    ).toBe(callsBeforeRepair + 1);
    await finish((await req("/reindex", { requireEmbeddings: true })).data);
    expect(
      Number(
        (await db.prepare("SELECT calls FROM synthetic_usage").first())!.calls,
      ),
    ).toBe(callsBeforeRepair + 1);
    // Provider failure publishes a consistent lexical-only target with explicit state.
    await db.prepare("UPDATE synthetic_usage SET fail=1").run();
    await bucket.put(
      prefix + "Notes/Apple.md",
      "# Apple\nNew unavailable input.\n",
    );
    await finish(await start());
    await catchUp();
    expect(
      (await db
        .prepare(
          "SELECT v.error FROM vector_members m JOIN shared_vectors v ON substr(v.vector_id,1,40)=m.input_key WHERE m.revision=(SELECT revision FROM deployment) AND v.state='pending'",
        )
        .first())!.error,
    ).toBe("EMBEDDING_UNAVAILABLE");
    expect((await req("/status")).data.deployment.semantic.state).toBe(
      "failed",
    );
    const strict = (await req("/reindex", { requireEmbeddings: true })).data;
    let failed = strict;
    for (
      let n = 0;
      n < 100 && !["complete", "failed"].includes(failed.state);
      n++
    )
      failed = await step(failed);
    expect(failed.state).toBe("failed");
    const admission = await mf.dispatchFetch(
      "https://vault.example.invalid/index",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${admin}`,
          "Content-Type": "application/json",
          "X-Synthetic-Lost-Admission": "true",
        },
        body: JSON.stringify({ requireEmbeddings: true }),
      },
    );
    expect(admission.status).toBe(409);
    expect(((await admission.json()) as any).error.code).toBe("INDEX_BUSY");

    expect(JSON.stringify(failed)).not.toContain(
      "synthetic-private-provider-error",
    );
    // A title-only edit changes the embedding input, even when chunk bytes do not.
    await db.prepare("UPDATE synthetic_usage SET fail=0").run();
    await bucket.put(
      prefix + "Notes/Apple.md",
      "---\ntitle: Variant A\n---\n# Apple\nSame orchard body.\n",
    );
    await finish(await start());
    const oldWork = (await db
      .prepare(
        "SELECT * FROM vector_members m JOIN shared_vectors v ON substr(v.vector_id,1,40)=m.input_key WHERE m.revision=(SELECT revision FROM deployment)",
      )
      .first())!;
    await bucket.put(
      prefix + "Notes/Apple.md",
      "---\ntitle: Variant B\n---\n# Apple\nSame orchard body.\n",
    );
    await finish(await start());
    const newWork = (await db
      .prepare(
        "SELECT * FROM vector_members m JOIN shared_vectors v ON substr(v.vector_id,1,40)=m.input_key WHERE m.revision=(SELECT revision FROM deployment)",
      )
      .first())!;
    expect(newWork.chunk_id).toBe(oldWork.chunk_id);
    expect(newWork.input_key).not.toBe(oldWork.input_key);
    expect(newWork.vector_id).not.toBe(oldWork.vector_id);
    // Simulate the superseded writer finishing its immutable upsert late.
    const { namespace, generation } = await sharedVectorIdentity(
      VAULT_ID,
      "operator-v1",
    );
    const id = String(oldWork.vector_id);
    await db
      .prepare("INSERT OR REPLACE INTO synthetic_vectors VALUES(?,?,?)")
      .bind(
        id,
        namespace,
        JSON.stringify({
          id,
          namespace,
          values: Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)),
          metadata: { chunkId: id, generation },
        }),
      )
      .run();
    expect(
      (await req("/search", { query: "orchard", mode: "embedding" })).data
        .results,
    ).toHaveLength(0);
    const calls = (await db
      .prepare("SELECT calls FROM synthetic_usage")
      .first())!.calls;
    await catchUp({
      "X-Synthetic-Disable-Semantic": "true",
    });
    expect(
      (await db.prepare("SELECT calls FROM synthetic_usage").first())!.calls,
    ).toBe(calls);
    await db.prepare("UPDATE synthetic_usage SET visible=0").run();
    await catchUp();
    expect((await req("/status")).data.deployment.semantic.state).toBe(
      "updating",
    );
    const afterInference = (await db
      .prepare("SELECT calls FROM synthetic_usage")
      .first())!.calls;
    await db.prepare("UPDATE synthetic_usage SET visible=1").run();
    await catchUp();
    expect(
      (await db.prepare("SELECT calls FROM synthetic_usage").first())!.calls,
    ).toBe(afterInference);
    expect((await req("/status")).data.deployment.semantic.state).toBe("ready");
    const current = await req("/search", {
      query: "orchard",
      mode: "embedding",
    });
    expect(current.data.results).toHaveLength(1);
    expect(JSON.stringify(current.data.results)).toContain("Variant B");
    await bucket.put(
      prefix + "Notes/Pine.md",
      "# Pine\nAnother synthetic orchard.\n",
    );
    await finish(await start());
    const partial = await req("/search", {
      query: "orchard",
      mode: "embedding",
    });
    expect(partial.data.results).toHaveLength(1);
    expect(JSON.stringify(partial.data.results)).toContain("Variant B");
    expect(
      partial.warnings.some((w: any) => w.code === "SEMANTIC_UPDATING"),
    ).toBe(true);
    // Old revisions still wait for D1 cleanup, and its budget is spent.
    await db
      .prepare("UPDATE index_cleanup_budget SET day=date('now'),spent=1000000")
      .run();
    const makeDue = () =>
      db
        .prepare(
          "UPDATE shared_vectors SET due=0 WHERE state IN ('retired','deleting')",
        )
        .run();
    for (let n = 0; n < 3; n++) {
      await req("/__tick");
      await makeDue();
    }
    expect(
      (await db.prepare("SELECT count(*) AS n FROM snapshots").first())!.n,
    ).toBeGreaterThan(1);
    expect(
      await db
        .prepare(
          `SELECT (SELECT count(*) FROM shared_vectors) AS vectors,
           (SELECT count(*) FROM synthetic_vectors) AS stored,
           (SELECT count(DISTINCT input_key) FROM vector_members
            WHERE revision=(SELECT revision FROM deployment)) AS used`,
        )
        .first(),
    ).toEqual({ vectors: 2, stored: 2, used: 2 });
    const retained = (
      await db
        .prepare("SELECT vector_id FROM shared_vectors WHERE state='ready'")
        .all()
    ).results;
    expect(retained.length).toBeGreaterThan(0);
    for (const row of retained)
      expect(
        await db
          .prepare("SELECT id FROM synthetic_vectors WHERE id=?")
          .bind(row.vector_id)
          .first(),
      ).not.toBeNull();
  } finally {
    await mf.dispose();
  }
}, 30000);
