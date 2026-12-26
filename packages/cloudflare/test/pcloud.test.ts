import { expect, it, vi } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SyntheticPCloud } from "../../core/test/helpers/pcloud.js";
import { DEFAULT_CONFIG } from "../../core/src/config.js";
import { indexVault } from "../../core/src/indexer.js";
import { IndexStore, getIndexPath } from "../../core/src/index-store.js";
import * as core from "../../core/src/portable/index.js";

it.each(["review", "direct"] as const)(
  "indexes the same pCloud corpus in SQLite and D1 without an R2 binding with %s writes",
  async (mode) => {
    const api = new SyntheticPCloud();
    api.set(
      "Notes/Apple.md",
      "# Apple\n\nSynthetic orchard. [[Pear]] [Pear](Pear.md)\n",
    );
    api.set("Notes/Pear.md", "# Pear\n\nSynthetic fruit.\n");
    api.set("Private/Skip.md", "# Excluded synthetic note\n");
    api.set("Notes/AGENTS.md", "# Synthetic rule");
    api.set("Private/AGENTS.md", "# Excluded synthetic rule");
    api.setBytes("Notes/synthetic.pdf", Uint8Array.of(0, 255, 128, 65));
    const bundle = await build({
      entryPoints: ["test/ingestion-worker.ts"],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      tsconfig: "tsconfig.json",
    });
    const admin = "a".repeat(64);
    let loseUploadResponse = false;
    let rateLimitFolder = false;
    let downloadFailure: number | undefined;
    let diffEdit: { path: string; parentId: string } | undefined;
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: bundle.outputFiles[0]!.text,
        compatibilityDate: "2026-10-29",
        d1Databases: { DB: "pcloud-synthetic" },
        // Deliberately no r2Buckets option.
        outboundService: async (request) => {
          const url = new URL(request.url);
          if (
            url.hostname === api.downloadHost &&
            downloadFailure &&
            downloadFailure < 600
          )
            return new Response(null, {
              status: downloadFailure,
              headers: downloadFailure === 429 ? { "Retry-After": "180" } : {},
            });
          if (downloadFailure === 5002 && url.pathname === "/getfilelink")
            return Response.json({ result: 5002 });
          const body = request.headers
            .get("Content-Type")
            ?.startsWith("multipart/form-data")
            ? await request.formData()
            : request.method === "POST"
              ? await request.text()
              : undefined;
          const params = new URLSearchParams(String(body));
          if (
            diffEdit &&
            new URL(request.url).pathname === "/diff" &&
            params.has("diffid")
          ) {
            const head = (await api
              .fetch(request.url, { method: "POST", body: "last=0" })
              .then((r) => r.json())) as { diffid: number };
            const file = api.files.get(diffEdit.path)!;
            return Response.json({
              result: 0,
              diffid: head.diffid,
              entries: [
                {
                  diffid: head.diffid,
                  event: "modifyfile",
                  time: "Mon, 02 Nov 2026 00:00:00 +0000",
                  metadata: {
                    isfolder: false,
                    ismine: true,
                    isshared: false,
                    fileid: file.fileid,
                    parentfolderid: diffEdit.parentId,
                    name: diffEdit.path.split("/").at(-1),
                    hash: file.hash,
                    size: new TextEncoder().encode(file.text).length,
                    modified: "Mon, 02 Nov 2026 00:00:00 +0000",
                  },
                },
              ],
            });
          }
          if (
            rateLimitFolder &&
            new URL(request.url).pathname === "/listfolder" &&
            new URLSearchParams(String(body)).get("folderid") !== "1"
          ) {
            rateLimitFolder = false;
            return new Response(null, { status: 429 });
          }
          const response = await api.fetch(request.url, {
            method: request.method,
            body,
          });
          if (
            loseUploadResponse &&
            new URL(request.url).pathname === "/uploadfile"
          ) {
            loseUploadResponse = false;
            return new Response(null, { status: 502 });
          }
          return response;
        },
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
          WRITE_ENABLED: "true",
          WRITE_MODE: mode,
          READWRITE_TOKEN: "c".repeat(64),
          EXTERNAL_EMBEDDING_CONSENT: "false",
          EMBEDDING_MODEL_REVISION: "operator-v1",
          SOURCE_PROVIDER: "pcloud",
          PCLOUD_REGION: "eu",
          PCLOUD_FOLDER_ID: "1",
          PCLOUD_ACCESS_TOKEN: "synthetic-token",
          ...(mode === "direct" ? { PCLOUD_DIFF_ENABLED: "false" } : {}),
        },
      }),
    );
    const dir = await mkdtemp(path.join(os.tmpdir(), "pcloud-parity-"));
    let local: IndexStore | undefined;
    try {
      const db = await mf.getD1Database("DB");
      for (const file of (await readdir("migrations"))
        .filter((f) => f.endsWith(".sql"))
        .sort())
        for (const sql of (await readFile("migrations/" + file, "utf8"))
          .replace(/--[^\n]*/g, "")
          .split(";")
          .filter((s) => s.trim()))
          await db.prepare(sql).run();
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
        return { status: response.status, ...((await response.json()) as any) };
      };

      const expireDiffBatch = () =>
        db.prepare("UPDATE pcloud_diff_pending SET started_at=0").run();
      const readyTick = async () => {
        expect((await request("/__tick")).status).toBe(200);
        await expireDiffBatch();
        expect((await request("/__tick")).status).toBe(200);
      };

      const metadataStart = api.requests.length;
      expect(await request("/agent-guidance")).toMatchObject({
        status: 200,
        data: {
          guidance: [
            expect.objectContaining({
              path: "Notes/AGENTS.md",
              scope: "Notes",
            }),
          ],
        },
        revision: { snapshot: null },
      });
      expect(await request("/attachments/Notes/synthetic.pdf")).toMatchObject({
        status: 200,
        data: {
          contentType: "application/pdf",
          size: 4,
          downloadAvailable: true,
        },
      });
      expect(
        api.requests
          .slice(metadataStart)
          .every((r) => r.method === "/listfolder"),
      ).toBe(true);
      expect(await request("/agent-guidance/Private/AGENTS.md")).toMatchObject({
        status: 403,
        error: { code: "SOURCE_EXCLUDED" },
      });
      expect(await request("/agent-guidance/Notes/AGENTS.md")).toMatchObject({
        status: 200,
        data: { content: "# Synthetic rule" },
      });
      const bytes = await mf.dispatchFetch(
        "https://vault.example.invalid/attachments/Notes/synthetic.pdf?download=true",
        { headers: { Authorization: `Bearer ${admin}` } },
      );
      expect(bytes.status).toBe(200);
      expect(new Uint8Array(await bytes.arrayBuffer())).toEqual(
        Uint8Array.of(0, 255, 128, 65),
      );
      expect(bytes.headers.get("X-Vault-Source-Version")).toMatch(
        /^[a-f0-9]{64}$/,
      );
      expect(await request("/status")).toMatchObject({
        data: {
          deployment: {
            capabilities: {
              attachments: true,
              guidance: true,
              attachmentMutations: true,
            },
          },
        },
      });
      const run = async (started?: any) => {
        let job = started ?? (await request("/index", {})).data;
        for (
          let n = 0;
          n < 100 && !["complete", "failed"].includes(job.state);
          n++
        )
          job = (
            await request(`/jobs/${job.jobId}/advance`, {
              checkpoint: job.checkpoint,
            })
          ).data;
        return job;
      };
      const config = structuredClone(DEFAULT_CONFIG);
      config.index.dir = dir;
      config.vault.pcloud = {
        region: "eu",
        folder_id: "1",
        access_token: "synthetic-token",
        includes: ["Notes"],
        poll_seconds: 300,
      };
      vi.stubGlobal("fetch", api.fetch);
      const compare = async () => {
        await indexVault(config);
        local ??= await IndexStore.open(getIndexPath(config));
        const cloudRows = (
          await db
            .prepare(
              "SELECT data FROM notes WHERE revision=(SELECT revision FROM deployment) ORDER BY path",
            )
            .all<{ data: string }>()
        ).results.map((r) => JSON.parse(r.data));
        const normalize = (r: core.IndexRow) => ({
          path: r.path,
          note_id: r.note_id,
          content_hash: r.content_hash,
          links_json: r.links_json,
          body_text: r.body_text,
        });
        expect(cloudRows.map(normalize)).toEqual(
          local
            .getAllNotes()
            .sort((a, b) => String(a.path).localeCompare(String(b.path)))
            .map(normalize),
        );
      };
      api.requests.length = 0;
      if (mode === "review")
        api.set("Notes/Retry/Quince.md", "# Quince\n\nSynthetic orchard.");
      let resumed = (await request("/index", {})).data;
      const advance = async (job: { jobId: string; checkpoint: number }) =>
        (
          await request(`/jobs/${job.jobId}/advance`, {
            checkpoint: job.checkpoint,
          })
        ).data;
      if (mode === "review") {
        resumed = await advance(resumed);
        expect(api.requests.map((r) => r.method)).toEqual(["/diff"]);
        api.requests.length = 0;
      }
      resumed = await advance(resumed);
      expect(resumed).toMatchObject({ state: "scanning", filesAccepted: 0 });
      expect(api.requests.map((r) => r.params.get("folderid"))).toEqual(["1"]);
      rateLimitFolder = true;
      const retry = await advance(resumed);
      expect(retry).toMatchObject({
        state: "scanning",
        checkpoint: resumed.checkpoint,
        error: { code: "SOURCE_RATE_LIMITED" },
      });
      expect(retry.retryAfterMs).toBeGreaterThan(1000);
      expect((await advance(retry)).checkpoint).toBe(resumed.checkpoint);
      expect(api.requests.map((r) => r.params.get("folderid"))).toEqual(["1"]);
      await db
        .prepare(
          "UPDATE ingestion_jobs SET data=json_remove(data,'$.sourceRetryAt') WHERE id=?",
        )
        .bind(retry.jobId)
        .run();
      let initial;
      if (mode === "review") {
        let job = retry;
        for (
          let n = 0;
          n < 20 && job.filesProcessed < 2 && job.state !== "failed";
          n++
        )
          job = await advance(job);
        expect(job).toMatchObject({
          state: "files",
          filesProcessed: 2,
          retryAt: null,
        });
        const checkpoint = job.checkpoint;
        const downloads = api.requests.filter(
          (r) => r.host === api.downloadHost,
        );
        expect(downloads).toHaveLength(2);
        const status = async () => (await request("/status")).data.deployment;
        const currentJob = async () =>
          (await request(`/jobs/${job.jobId}`)).data;
        const expireRetry = async () => {
          await db
            .prepare(
              "UPDATE ingestion_jobs SET data=json_set(data,'$.sourceRetryAt',0) WHERE id=?",
            )
            .bind(job.jobId)
            .run();
        };
        for (const [code, delay] of [
          [408, 2000],
          [503, 4000],
          [5002, 8000],
          [429, 180000],
        ] as const) {
          downloadFailure = code;
          const attempt = Date.now();
          await request("/__tick");
          const waiting = await currentJob();
          expect(waiting).toMatchObject({
            jobId: job.jobId,
            state: "files",
            checkpoint,
            filesProcessed: 2,
            error: {
              code:
                code === 429
                  ? "SOURCE_RATE_LIMITED"
                  : "SOURCE_TEMPORARY_UNAVAILABLE",
            },
          });
          expect(waiting.retryAt).toBeGreaterThanOrEqual(attempt + delay);
          expect(await status()).toMatchObject({
            activeRevision: null,
            activeJobId: job.jobId,
            detection: { retryAt: waiting.retryAt },
          });
          const reads = api.requests.length;
          await request("/__tick");
          expect((await advance(waiting)).checkpoint).toBe(checkpoint);
          expect(api.requests).toHaveLength(reads);
          await expireRetry();
        }
        downloadFailure = undefined;
        api.set(
          "Notes/Retry/Quince.md",
          "# Quince\n\nSynthetic cultivar after enumeration.",
        );
        job = await advance(job);
        expect(job).toMatchObject({
          state: "files",
          sourceRecovery: "SOURCE_FILE_REOBSERVED",
          filesProcessed: 2,
        });
        expect((await status()).activeRevision).toBeNull();
        await request("/__tick");
        initial = await run(await currentJob());
        expect(initial).toMatchObject({ jobId: job.jobId, filesProcessed: 3 });
        expect(
          api.requests.filter((r) => r.host === api.downloadHost),
        ).toHaveLength(3);
        expect(
          await request("/search", { query: "cultivar", mode: "lexical" }),
        ).toMatchObject({
          status: 200,
          data: {
            results: [
              expect.objectContaining({ path: "Notes/Retry/Quince.md" }),
            ],
          },
        });
      } else {
        initial = await run(retry);
      }
      expect(initial.error).toBeNull();
      expect(initial.state).toBe("complete");
      const scanningRequests = api.requests.filter(
        (r) => r.method === "/listfolder",
      );
      const recursive = scanningRequests.filter(
        (r) => r.params.get("recursive") === "1",
      );
      expect(recursive.length).toBeGreaterThan(0);
      expect(recursive.every((r) => r.params.get("folderid") !== "1")).toBe(
        true,
      );
      if (mode === "review") {
        api.files.delete("Notes/Retry/Quince.md");
        const reconciled = await run();
        expect(reconciled).toMatchObject({ state: "complete" });
        api.requests.length = 0;
        expect((await request("/__tick")).status).toBe(200);
        expect(api.requests.map((r) => r.method)).toEqual(["/diff"]);
        expect(
          await db
            .prepare("SELECT job FROM ingestion_state WHERE id=1")
            .first(),
        ).toEqual({ job: reconciled.jobId });
      }
      await compare();
      const id = await core.noteIdFromPath("Notes/Apple.md");
      expect(await request(`/links/notes/${id}`)).toMatchObject({
        status: 200,
        data: {
          outlinks: [
            expect.objectContaining({ resolved: true }),
            expect.objectContaining({ resolved: true }),
          ],
        },
      });
      expect(await request("/links/summary")).toMatchObject({
        status: 200,
        data: { noteCount: 2, resolvedLinkCount: 2, unresolvedLinkCount: 0 },
      });
      expect(
        await request("/profiles/metadata?pathPrefix=Notes"),
      ).toMatchObject({ status: 200, data: { scope: { noteCount: 2 } } });
      expect(await request("/profiles/style?pathPrefix=Notes")).toMatchObject({
        status: 200,
        data: { scope: { noteCount: 2 }, headings: { h1MatchesTitleCount: 2 } },
      });
      const searchStart = api.requests.length;
      expect(
        (await request("/search", { query: "orchard", mode: "lexical" }))
          .status,
      ).toBe(200);
      expect(api.requests).toHaveLength(searchStart);
      expect((await request(`/notes/${id}`)).data.content).toContain(
        "Synthetic orchard",
      );
      const note = (await request(`/notes/${id}`)).data;
      expect(
        (await request(`/chunks/${id}/0?expected_version=${note.version}`))
          .status,
      ).toBe(200);
      const before = await db
        .prepare("SELECT data FROM notes WHERE path='Notes/Pear.md'")
        .first();
      api.set("Notes/Apple.md", "# Apple\n\nSynthetic gardens. [[Pear]]\n");
      const chunkStart = api.requests.length;
      expect(
        await request(`/chunks/${id}/0?expected_version=${note.version}`),
      ).toMatchObject({
        status: 200,
        data: {
          content: expect.stringContaining("Synthetic orchard"),
          version: note.version,
          freshness: expect.any(String),
        },
      });
      expect(api.requests).toHaveLength(chunkStart);
      expect((await request(`/notes/${id}`)).data.index_state).toBe("pending");
      api.requests.length = 0;
      const update = await run();
      expect(
        api.requests.filter((r) => r.host === api.downloadHost),
      ).toHaveLength(1);
      expect(update.state).toBe("complete");
      expect(update.updatePath).toBe("incremental");
      await compare();
      expect(
        await request(`/chunks/${id}/0?expected_version=${note.version}`),
      ).toMatchObject({ status: 409, error: { code: "REVISION_CHANGED" } });
      expect(
        await db
          .prepare("SELECT data FROM notes WHERE path='Notes/Pear.md'")
          .first(),
      ).toEqual(before);
      await db
        .prepare(
          "INSERT INTO delta_fallbacks SELECT signature FROM ingestion_state WHERE id=1",
        )
        .run();
      await db
        .prepare("UPDATE ingestion_state SET signature=NULL WHERE id=1")
        .run();
      api.requests.length = 0;
      expect(await run()).toMatchObject({
        state: "complete",
        updatePath: "rebuild-recovery",
      });
      expect(
        api.requests.filter((r) => r.host === api.downloadHost),
      ).toHaveLength(0);
      await compare();
      // Metadata-only polling intentionally skips a body whose provider marker did not change.
      const pear = api.files.get("Notes/Pear.md")!;
      pear.text = "# Pear\n\nSynthetic plant.\n";
      api.requests.length = 0;
      expect(await run()).toMatchObject({ state: "complete" });
      expect(
        api.requests.filter((r) => r.host === api.downloadHost),
      ).toHaveLength(0);
      await compare();
      api.set("Notes/Plum.md", api.files.get("Notes/Pear.md")!.text);
      api.files.delete("Notes/Pear.md");
      expect(await run()).toMatchObject({ state: "complete" });
      await compare();
      const prior = (await request("/status")).data.deployment.activeRevision;
      let partial = await advance((await request("/index", {})).data);
      if (mode === "review") partial = await advance(partial);
      expect(partial.state).toBe("scanning");
      api.partial = true;
      partial = await advance(partial);
      expect(partial.state).toBe("failed");
      expect((await request("/status")).data.deployment.activeRevision).toBe(
        prior,
      );
      api.partial = false;
      expect(await run()).toMatchObject({ state: "complete" });
      // Stop between validation and publication, then mutate the source.
      api.set("Notes/Retry/New.md", "# New\n");
      let job = (await request("/reindex", {})).data;
      for (
        let n = 0;
        n < 100 &&
        job.state !== "publishing" &&
        !["failed", "complete"].includes(job.state);
        n++
      )
        job = (
          await request(`/jobs/${job.jobId}/advance`, {
            checkpoint: job.checkpoint,
          })
        ).data;
      expect(job.state).toBe("publishing");
      api.set("Notes/Retry/Race.md", "# Race\n");
      api.files.set("Notes/Pear.md", api.files.get("Notes/Plum.md")!);
      api.files.delete("Notes/Plum.md");
      api.files.delete("Notes/Retry/New.md");
      const stagedRevision = job.targetRevision;
      const appleFts = await db
        .prepare(
          "SELECT fts_rowid FROM pcloud_fts_rows WHERE revision=? AND chunk_id=?",
        )
        .bind(stagedRevision, `${id}:0`)
        .first();
      api.requests.length = 0;
      for (let n = 0; n < 10 && job.state === "publishing"; n++)
        job = await advance(job);
      expect(job).toMatchObject({
        state: "pcloud_repair_reset",
        sourceRecovery: "SOURCE_VALIDATION_REOBSERVED",
        targetRevision: stagedRevision,
      });
      for (let n = 0; n < 20 && job.state !== "pcloud_repair_apply"; n++)
        job = await advance(job);
      expect(job.state).toBe("pcloud_repair_apply");
      const repairCheckpoint = job;
      job = await advance(job);
      expect(job.checkpoint).toBe(repairCheckpoint.checkpoint + 1);
      expect(await advance(repairCheckpoint)).toMatchObject({
        checkpoint: job.checkpoint,
      });
      await db
        .prepare(
          "UPDATE ingestion_jobs SET lease='synthetic-expired',lease_until=1,attempts=1 WHERE id=?",
        )
        .bind(job.jobId)
        .run();
      expect(
        await request("/search", { query: "gardens", mode: "lexical" }),
      ).toMatchObject({
        status: 200,
        revision: { snapshot: prior },
        data: {
          results: [expect.objectContaining({ path: "Notes/Apple.md" })],
        },
      });
      expect(await run(job)).toMatchObject({
        jobId: job.jobId,
        state: "complete",
        targetRevision: stagedRevision,
      });
      expect(
        api.requests
          .filter((r) => r.host === api.downloadHost)
          .map((r) => r.method)
          .sort(),
      ).toEqual(
        [
          `/${api.files.get("Notes/Pear.md")!.fileid}`,
          `/${api.files.get("Notes/Retry/Race.md")!.fileid}`,
        ].sort(),
      );
      expect(
        await db
          .prepare(
            "SELECT fts_rowid FROM pcloud_fts_rows WHERE revision=? AND chunk_id=?",
          )
          .bind(stagedRevision, `${id}:0`)
          .first(),
      ).toEqual(appleFts);
      expect(await request(`/links/notes/${id}`)).toMatchObject({
        status: 200,
        data: { outlinks: [expect.objectContaining({ resolved: true })] },
      });
      await compare();
      if (mode === "direct") {
        const published = stagedRevision;
        let repairing = (await request("/reindex", {})).data;
        for (let n = 0; n < 80 && repairing.state !== "validating"; n++)
          repairing = await advance(repairing);
        expect(repairing.state).toBe("validating");
        const building = repairing.targetRevision;
        const race = "Notes/Retry/Race.md";
        api.set(race, "# Race\n\nSynthetic checkpoint edit.\n");
        for (let n = 0; n < 20 && repairing.state !== "pcloud_repair_scan"; n++)
          repairing = await advance(repairing);
        expect(repairing.state).toBe("pcloud_repair_scan");
        repairing = await advance(await advance(repairing));
        expect(repairing.state).toBe("pcloud_repair_scan");
        const queued = await db
          .prepare(
            "SELECT path FROM pcloud_scan_nodes WHERE job=? AND pass='repair' AND done=0",
          )
          .bind(repairing.jobId)
          .first();
        expect(queued).toEqual({ path: "Notes/Retry" });
        api.files.set("Notes/Renamed/Race.md", api.files.get(race)!);
        api.files.delete(race);
        repairing = await advance(repairing);
        expect(repairing).toMatchObject({
          state: "pcloud_resetting",
          sourceRecovery: "SOURCE_VALIDATION_REOBSERVATION_CHANGED",
        });
        expect(repairing.targetRevision).not.toBe(building);
        expect((await request("/status")).data.deployment.activeRevision).toBe(
          published,
        );
        expect(await run(repairing)).toMatchObject({ state: "complete" });
        await compare();
      }
      if (mode === "review") {
        const published = (await request("/status")).data.deployment
          .activeRevision;
        let rebuilding = (await request("/reindex", {})).data;
        for (
          let n = 0;
          n < 20 &&
          rebuilding.filesProcessed < 2 &&
          rebuilding.state !== "failed";
          n++
        )
          rebuilding = await advance(rebuilding);
        expect(rebuilding).toMatchObject({ state: "files", filesProcessed: 2 });
        downloadFailure = 503;
        for (let n = 0; n < 7; n++) {
          rebuilding = await advance(rebuilding);
          expect(rebuilding).toMatchObject({
            state: "files",
            filesProcessed: 2,
            retryAt: expect.any(Number),
          });
          if (n === 0)
            expect((await request("/status")).data.deployment).toMatchObject({
              activeRevision: published,
              activeJobId: rebuilding.jobId,
              detection: { state: "updating", retryAt: rebuilding.retryAt },
            });
          await db
            .prepare(
              "UPDATE ingestion_jobs SET data=json_set(data,'$.sourceRetryAt',0) WHERE id=?",
            )
            .bind(rebuilding.jobId)
            .run();
        }
        const saved = await request("/search", {
          query: "race",
          mode: "lexical",
        });
        expect(saved).toMatchObject({
          status: 200,
          revision: { snapshot: published },
          data: {
            results: [expect.objectContaining({ path: "Notes/Retry/Race.md" })],
          },
        });
        const failed = await advance(rebuilding);
        expect(failed).toMatchObject({
          jobId: rebuilding.jobId,
          state: "failed",
          filesProcessed: 2,
          retryAt: null,
          error: {
            code: "SOURCE_TEMPORARY_UNAVAILABLE",
            recovery: expect.any(String),
          },
        });
        downloadFailure = undefined;
        await request("/__tick");
        expect((await request("/status")).data.deployment).toMatchObject({
          activeRevision: published,
          activeJobId: null,
          detection: { state: "stale", lastJobId: failed.jobId, retryAt: null },
        });
        await db
          .prepare(
            "CREATE TRIGGER synthetic_full BEFORE INSERT ON ingestion_entries BEGIN SELECT raise(ABORT, 'Exceeded maximum DB size.'); END",
          )
          .run();
        try {
          expect(await run()).toMatchObject({
            state: "failed",
            error: {
              code: "INDEX_STORAGE_FULL",
              recovery: expect.stringContaining("Free D1 storage"),
            },
          });
          expect(
            (await request("/status")).data.deployment.activeRevision,
          ).toBe(published);
        } finally {
          await db.prepare("DROP TRIGGER synthetic_full").run();
        }
        expect(await run()).toMatchObject({ state: "complete" });

        let large = (await request("/reindex", {})).data;
        for (let n = 0; n < 100; n++) {
          if (large.state === "counting") {
            const row = await db
              .prepare("SELECT data FROM ingestion_jobs WHERE id=?")
              .bind(large.jobId)
              .first<{ data: string }>();
            const sizes = JSON.parse(row!.data).sizes;
            if (sizes?.notesCursor === null && sizes.chunksCursor === null)
              break;
          }
          large = await advance(large);
        }
        expect(large.state).toBe("counting");
        // Exercise the old aggregate byte ceiling without loading a large fixture.
        const indexedBytes = 16 * 1024 * 1024 + 1;
        await db
          .prepare(
            "UPDATE ingestion_jobs SET data=json_set(data,'$.sizes.bytes',?) WHERE id=?",
          )
          .bind(indexedBytes, large.jobId)
          .run();
        large = await run(large);
        expect(large.state).toBe("complete");
        expect(
          await db
            .prepare(
              "SELECT indexed_bytes FROM pcloud_snapshot_sizes WHERE revision=?",
            )
            .bind(large.targetRevision)
            .first(),
        ).toEqual({ indexed_bytes: indexedBytes });
        expect(
          (await request("/search", { query: "gardens", mode: "lexical" })).data
            .results.length,
        ).toBeGreaterThan(0);
        const gardenNote = (await request(`/notes/${id}`)).data;
        expect(gardenNote).toMatchObject({ index_state: "fresh" });
        expect(
          await request(
            `/chunks/${id}/0?expected_version=${gardenNote.version}`,
          ),
        ).toMatchObject({ status: 200 });
        api.set(
          "Notes/Apple.md",
          "# Apple\n\nSynthetic citrus gardens. [[Pear]]\n",
        );
        const observed = await db
          .prepare(
            "SELECT object_version FROM source_observations WHERE revision=? AND path='Notes/Apple.md'",
          )
          .bind(large.targetRevision)
          .first<{ object_version: string }>();
        diffEdit = {
          path: "Notes/Apple.md",
          parentId: JSON.parse(observed!.object_version)[4],
        };
        const baseline = await db
          .prepare(
            "SELECT cursor,captured_at FROM pcloud_diff_baseline WHERE id=1",
          )
          .first<{ cursor: string; captured_at: number }>();
        expect((await request("/__tick")).logs.at(-1).sync).toEqual({
          reason: "deferred",
          result: "deferred",
        });
        expect(
          await request("/search", { query: "gardens", mode: "lexical" }),
        ).toMatchObject({
          status: 200,
          revision: { snapshot: large.targetRevision },
          data: {
            results: expect.arrayContaining([
              expect.objectContaining({ path: "Notes/Apple.md" }),
            ]),
          },
        });
        expect(
          (await request("/search", { query: "citrus", mode: "lexical" })).data
            .results,
        ).toHaveLength(0);
        const pendingGarden = await request(`/notes/${id}`);
        expect(pendingGarden).toMatchObject({
          status: 200,
          data: {
            content: expect.stringContaining("Synthetic citrus gardens"),
            index_state: "pending",
          },
        });
        // The index still has the previous text, and only under its version.
        expect(
          await request(
            `/chunks/${id}/0?expected_version=${gardenNote.version}`,
          ),
        ).toMatchObject({
          status: 200,
          data: {
            content: expect.not.stringContaining("citrus"),
            version: gardenNote.version,
          },
        });
        expect(
          await request(
            `/chunks/${id}/0?expected_version=${pendingGarden.data.version}`,
          ),
        ).toMatchObject({ status: 409, error: { code: "REVISION_CHANGED" } });
        await expireDiffBatch();
        expect((await request("/__tick")).status).toBe(200);
        const scan = await db
          .prepare("SELECT job FROM ingestion_state WHERE id=1")
          .first<{ job: string }>();
        expect(scan!.job).not.toBe(large.jobId);
        const delta = await run((await request(`/jobs/${scan!.job}`)).data);
        diffEdit = undefined;
        expect(delta).toMatchObject({
          state: "complete",
          updatePath: "incremental",
        });
        expect(delta.targetRevision).not.toBe(large.targetRevision);
        expect(
          await db
            .prepare("SELECT count(*) AS n FROM pcloud_scan_nodes WHERE job=?")
            .bind(delta.jobId)
            .first(),
        ).toEqual({ n: 0 });
        expect(
          await db
            .prepare(
              "SELECT cursor,captured_at FROM pcloud_diff_baseline WHERE id=1",
            )
            .first(),
        ).toEqual({
          cursor: expect.not.stringMatching(`^${baseline!.cursor}$`),
          captured_at: baseline!.captured_at,
        });
        expect(
          await db
            .prepare("SELECT revision FROM deployment WHERE id=1")
            .first(),
        ).toEqual({ revision: large.targetRevision });
        expect(
          (await request("/search", { query: "citrus", mode: "lexical" })).data
            .results.length,
        ).toBeGreaterThan(0);
        const currentGarden = await request(`/notes/${id}`);
        expect(currentGarden).toMatchObject({
          status: 200,
          data: {
            content: expect.stringContaining("Synthetic citrus gardens"),
            index_state: "fresh",
            version: pendingGarden.data.version,
          },
        });
        expect(
          await request(
            `/chunks/${id}/0?expected_version=${currentGarden.data.version}`,
          ),
        ).toMatchObject({
          status: 200,
          data: {
            content: expect.stringContaining("Synthetic citrus gardens"),
          },
        });
        await compare();
        const selectedNote = "Notes/Marigold.md";
        const parentId = JSON.parse(observed!.object_version)[4];
        const eventTime = "Mon, 02 Nov 2026 00:00:00 +0000";
        const jobId = () =>
          db
            .prepare("SELECT job FROM ingestion_state WHERE id=1")
            .first<string>("job");
        const cursorState = () =>
          db
            .prepare("SELECT cursor,captured_at FROM pcloud_diff_baseline")
            .first<{ cursor: string; captured_at: number }>();
        const currentStore = () =>
          db
            .prepare("SELECT revision FROM deployment")
            .first<string>("revision");
        const fetchActive = async () =>
          run((await request(`/jobs/${await jobId()}`)).data);
        const scopedEvent =
          (event: string, metadata: Record<string, unknown>) =>
          (head: number) => [
            {
              event,
              diffid: head,
              time: eventTime,
              metadata: {
                isfolder: false,
                ismine: true,
                isshared: false,
                ...metadata,
              },
            },
          ];

        const beforeOutside = await cursorState();
        const beforeJob = await jobId();
        api.set("SyntheticOutside.md", "# Synthetic excluded edit");
        api.diffPage = scopedEvent("modifyfile", {
          fileid: api.files.get("SyntheticOutside.md")!.fileid,
          parentfolderid: 0,
          name: "SyntheticOutside.md",
          hash: "18446744073709551615",
          size: 10,
          modified: eventTime,
        });
        api.requests.length = 0;
        expect((await request("/__tick")).logs.at(-1).sync).toEqual({
          reason: "deferred",
          result: "deferred",
        });
        const pending = () =>
          db
            .prepare("SELECT started_at FROM pcloud_diff_pending")
            .first("started_at");
        const opened = await pending();
        expect(opened).toEqual(expect.any(Number));
        expect((await request("/__tick")).status).toBe(200);
        expect(await pending()).toBe(opened);
        expect(await jobId()).toBe(beforeJob);
        expect(await cursorState()).toEqual(beforeOutside);
        await expireDiffBatch();
        expect((await request("/__tick")).logs.at(-1).sync).toEqual({
          reason: "outside_scope",
          result: "unchanged",
        });
        expect(await jobId()).toBe(beforeJob);
        expect(await cursorState()).toEqual({
          cursor: expect.not.stringMatching(`^${beforeOutside!.cursor}$`),
          captured_at: beforeOutside!.captured_at,
        });
        expect(
          api.requests.every((request) => request.method === "/diff"),
        ).toBe(true);

        const beforeMembership = await currentStore();
        const body = "# Marigold\n\nSynthetic goldpetal.";
        api.set(selectedNote, body);
        const file = api.files.get(selectedNote)!;
        api.diffPage = scopedEvent("createfile", {
          fileid: file.fileid,
          parentfolderid: parentId,
          name: "Marigold.md",
          hash: file.hash,
          size: Buffer.byteLength(body),
          modified: eventTime,
        });
        await readyTick();
        const added = await fetchActive();
        expect(added).toMatchObject({
          state: "complete",
          updatePath: "incremental",
        });
        expect(await currentStore()).toBe(beforeMembership);
        expect(
          await db
            .prepare("SELECT count(*) AS n FROM pcloud_scan_nodes WHERE job=?")
            .bind(added.jobId)
            .first("n"),
        ).toBe(0);
        expect(
          (await request("/search", { query: "goldpetal", mode: "lexical" }))
            .data.results,
        ).toHaveLength(1);

        api.files.delete(selectedNote);
        await api.fetch("https://eapi.pcloud.com/diff", { body: "last=0" });
        const replacementBody = "# Marigold\n\nSynthetic copperpetal.";
        api.set(selectedNote, replacementBody);
        const replacement = api.files.get(selectedNote)!;
        api.diffPage = (head) => [
          ...scopedEvent("deletefile", {
            fileid: file.fileid,
            parentfolderid: parentId,
            name: "Marigold.md",
            isdeleted: true,
          })(head - 1),
          ...scopedEvent("createfile", {
            fileid: replacement.fileid,
            parentfolderid: parentId,
            name: "Marigold.md",
            hash: replacement.hash,
            size: Buffer.byteLength(replacementBody),
            modified: eventTime,
          })(head),
        ];
        await readyTick();
        const replaced = await fetchActive();
        expect(replaced).toMatchObject({
          state: "complete",
          updatePath: "incremental",
        });
        expect(await currentStore()).toBe(beforeMembership);
        expect(
          await db
            .prepare("SELECT count(*) AS n FROM pcloud_scan_nodes WHERE job=?")
            .bind(replaced.jobId)
            .first("n"),
        ).toBe(0);
        expect(
          (await request("/search", { query: "copperpetal", mode: "lexical" }))
            .data.results,
        ).toHaveLength(1);

        api.files.delete(selectedNote);
        api.diffPage = scopedEvent("deletefile", {
          fileid: replacement.fileid,
          parentfolderid: parentId,
          name: "Marigold.md",
          isdeleted: true,
        });
        await readyTick();
        const removed = await fetchActive();
        expect(removed).toMatchObject({
          state: "complete",
          updatePath: "incremental",
        });
        expect(await currentStore()).toBe(beforeMembership);
        expect(
          await db
            .prepare("SELECT count(*) AS n FROM pcloud_scan_nodes WHERE job=?")
            .bind(removed.jobId)
            .first("n"),
        ).toBe(0);
        expect(
          (await request("/search", { query: "copperpetal", mode: "lexical" }))
            .data.results,
        ).toHaveLength(0);
        api.diffPage = undefined;
        api.set(
          "Notes/Apple.md",
          "---\naliases: [Citrus]\n---\n# Apple\n\nSynthetic citrus gardens. [[Pear]]\n",
        );
        diffEdit = {
          path: "Notes/Apple.md",
          parentId: JSON.parse(observed!.object_version)[4],
        };
        await readyTick();
        const fallback = await db
          .prepare("SELECT job FROM ingestion_state WHERE id=1")
          .first<{ job: string }>();
        expect(fallback!.job).not.toBe(delta.jobId);
        expect(
          await run((await request(`/jobs/${fallback!.job}`)).data),
        ).toMatchObject({
          state: "complete",
          updatePath: "rebuild-budget",
        });
        diffEdit = undefined;
        expect(
          (await db
            .prepare("SELECT count(*) AS n FROM pcloud_scan_nodes WHERE job=?")
            .bind(fallback!.job)
            .first<{ n: number }>())!.n,
        ).toBeGreaterThan(0);
        await compare();

        // Eight distinct paths fit the lexical delta budget. The first path
        // is edited twice, so the event page contains nine events.
        const batchPaths = Array.from(
          { length: 9 },
          (_, i) => `Notes/Batch${i}.md`,
        );
        for (const [i, batchPath] of batchPaths.entries())
          api.set(batchPath, `# Batch ${i}\n\nSynthetic oldorchard.`);
        // The selective path requires an extended publication with its FTS map.
        let batchSeed = (await request("/reindex", {})).data;
        for (let n = 0; n < 100; n++) {
          if (batchSeed.state === "counting") {
            const row = await db
              .prepare("SELECT data FROM ingestion_jobs WHERE id=?")
              .bind(batchSeed.jobId)
              .first<{ data: string }>();
            const sizes = JSON.parse(row!.data).sizes;
            if (sizes?.notesCursor === null && sizes.chunksCursor === null)
              break;
          }
          batchSeed = await advance(batchSeed);
        }
        expect(batchSeed.state).toBe("counting");
        await db
          .prepare(
            "UPDATE ingestion_jobs SET data=json_set(data,'$.sizes.bytes',?) WHERE id=?",
          )
          .bind(indexedBytes, batchSeed.jobId)
          .run();
        expect((await run(batchSeed)).state).toBe("complete");
        const beforeBatch = await cursorState();
        const batchStore = await currentStore();
        const batchEvents: unknown[] = [];
        const editBatch = async (paths: string[], term: string) => {
          batchEvents.length = 0;
          for (const [position, batchPath] of paths.entries()) {
            const i = batchPaths.indexOf(batchPath);
            const intermediate = paths.indexOf(batchPath, position + 1) >= 0;
            const body = `# Batch ${i}\n\nSynthetic ${intermediate ? "transition" : term}.`;
            api.set(batchPath, body);
            const file = api.files.get(batchPath)!;
            const { diffid } = (await api
              .fetch("https://eapi.pcloud.com/diff", {
                body: "last=0",
              })
              .then((response) => response.json())) as { diffid: number };
            batchEvents.push(
              ...scopedEvent("modifyfile", {
                fileid: file.fileid,
                parentfolderid: parentId,
                name: batchPath.split("/").at(-1),
                hash: file.hash,
                size: Buffer.byteLength(body),
                modified: eventTime,
              })(diffid),
            );
          }
          api.diffPage = () => batchEvents;
        };
        await editBatch(
          [batchPaths[0]!, ...batchPaths.slice(0, 8)],
          "newpetals",
        );
        api.requests.length = 0;
        expect((await request("/__tick")).logs.at(-1).sync).toMatchObject({
          reason: "deferred",
        });
        expect(await cursorState()).toEqual(beforeBatch);
        await expireDiffBatch();
        expect((await request("/__tick")).logs.at(-1).sync).toMatchObject({
          reason: "apply_diff",
        });
        const admittedBatch = (await request(`/jobs/${await jobId()}`)).data;
        if (admittedBatch.state !== "complete")
          expect(await cursorState()).toEqual(beforeBatch);
        const publishedBatch = await run(admittedBatch);
        expect(publishedBatch).toMatchObject({
          state: "complete",
          updatePath: "incremental",
        });
        expect(await currentStore()).toBe(batchStore);
        expect(await cursorState()).toEqual({
          cursor: expect.not.stringMatching(`^${beforeBatch!.cursor}$`),
          captured_at: beforeBatch!.captured_at,
        });
        expect(
          await db
            .prepare("SELECT count(*) AS n FROM pcloud_scan_nodes WHERE job=?")
            .bind(publishedBatch.jobId)
            .first("n"),
        ).toBe(0);
        expect(
          (await request("/search", { query: "newpetals", mode: "lexical" }))
            .data.results,
        ).toHaveLength(8);

        // A ninth distinct path must select a complete observation, while the
        // published index and cursor remain available until completion.
        const beforeOversize = await cursorState();
        await editBatch(batchPaths, "granitecliff");
        expect((await request("/__tick")).logs.at(-1).sync).toMatchObject({
          reason: "deferred",
        });
        expect(await cursorState()).toEqual(beforeOversize);
        await expireDiffBatch();
        expect((await request("/__tick")).logs.at(-1).sync).toMatchObject({
          reason: "full_verification",
        });
        const oversizeBatch = await fetchActive();
        expect(oversizeBatch.state).toBe("complete");
        expect(
          await db
            .prepare("SELECT count(*) AS n FROM pcloud_scan_nodes WHERE job=?")
            .bind(oversizeBatch.jobId)
            .first("n"),
        ).toBeGreaterThan(0);
        expect(await currentStore()).not.toBe(batchStore);
        expect(
          (
            await request("/search", {
              query: "granitecliff",
              mode: "lexical",
            })
          ).data.results,
        ).toHaveLength(9);

        api.diffPage = undefined;
        for (const batchPath of batchPaths) api.files.delete(batchPath);
        await run();
      }
      expect(
        (await db.prepare("SELECT count(*) AS n FROM source_objects").first())!
          .n,
      ).toBe(0);
      expect(
        (await db.prepare("SELECT count(*) AS n FROM retired_objects").first())!
          .n,
      ).toBe(0);
      await db
        .prepare(
          "UPDATE snapshots SET created=0 WHERE revision NOT IN (SELECT revision FROM deployment)",
        )
        .run();
      await db
        .prepare(
          "UPDATE ingestion_jobs SET created=0 WHERE id IS NOT (SELECT job FROM ingestion_state)",
        )
        .run();
      for (let n = 0; n < 12; n++)
        expect((await request("/__tick")).status).toBe(200);
      // Cron checks pCloud metadata without requiring a bucket.
      api.set("Notes/Plum.md", "# Pear\n\nSynthetic bloom.\n");
      await readyTick();
      for (let n = 0; n < 12; n++)
        expect((await request("/__tick")).status).toBe(200);
      expect(
        (await db
          .prepare(
            "SELECT data FROM notes WHERE path='Notes/Plum.md' AND revision=(SELECT revision FROM deployment)",
          )
          .first<{ data: string }>())!.data,
      ).toContain("Synthetic bloom.");
      await compare();
      if (mode === "review") {
        const retry = () =>
          db
            .prepare("SELECT reason,retry_at FROM pcloud_diff_retry WHERE id=1")
            .first<{ reason: string; retry_at: number }>();
        const activeJob = () =>
          db.prepare("SELECT job FROM ingestion_state").first<string>("job");
        const baseline = () =>
          db
            .prepare("SELECT cursor,captured_at FROM pcloud_diff_baseline")
            .first();
        const finishScheduled = async () => {
          const current = (await request(`/jobs/${await activeJob()}`)).data;
          expect(await run(current)).toMatchObject({ state: "complete" });
        };
        const previous = await baseline();
        api.diffError = 2096;
        api.requests.length = 0;
        const denied = await request("/__tick");
        expect(denied.status).toBe(200);
        expect(denied.logs.at(-1)).toMatchObject({
          sync: { reason: "diff_unavailable" },
          writes: {
            detection: { source: "measured", rows: 0 },
            ingestion: { source: "measured", rows: expect.any(Number) },
          },
        });
        expect(denied.logs.at(-1).writes.ingestion.rows).toBeGreaterThan(0);
        await finishScheduled();
        expect(api.requests.filter((r) => r.method === "/diff")).toHaveLength(
          1,
        );
        expect(api.requests.map((r) => r.method)).toContain("/listfolder");
        expect(await baseline()).toEqual(previous);
        const waitingJob = await activeJob();
        const waiting = await retry();
        expect(waiting?.reason).toBe("permission_denied");
        expect(waiting!.retry_at - Date.now()).toBeGreaterThan(
          6 * 60 * 60 * 1000 - 30_000,
        );
        api.requests.length = 0;
        for (let n = 0; n < 3; n++) {
          const deferred = await request("/__tick");
          expect(deferred.status).toBe(200);
          expect(deferred.logs.at(-1)).toMatchObject({
            sync: { reason: "diff_unavailable", result: "deferred" },
            verification: {
              lastVerifiedAt: { source: "measured", time: expect.any(Number) },
              nextDueAt: { source: "estimated", time: waiting!.retry_at },
            },
            writes: {
              detection: { source: "measured", rows: 0 },
              ingestion: { source: "measured", rows: 0 },
            },
          });
        }
        expect(api.requests).toHaveLength(0);
        expect(await retry()).toEqual(waiting);
        expect(await activeJob()).toBe(waitingJob);

        // Expire the stored deadline while keeping the live workerd clock.
        await db.prepare("UPDATE pcloud_diff_retry SET retry_at=0").run();
        expect((await request("/__tick")).status).toBe(200);
        await finishScheduled();
        expect(await activeJob()).not.toBe(waitingJob);
        expect(await retry()).toMatchObject({ reason: "permission_denied" });
        expect(await baseline()).toEqual(previous);
        api.diffError = null;
        api.requests.length = 0;
        expect(await run()).toMatchObject({ state: "complete" });
        expect(api.requests.map((r) => r.method)).toContain("/listfolder");
        expect(await retry()).toBeNull();
        expect(await baseline()).not.toEqual(previous);
        api.requests.length = 0;
        const recovered = await request("/__tick");
        expect(recovered.status).toBe(200);
        expect(recovered.logs.at(-1)).toMatchObject({
          sync: { reason: "no_changes", result: "unchanged" },
          verification: {
            lastVerifiedAt: { source: "measured", time: expect.any(Number) },
            nextDueAt: { source: "estimated", time: expect.any(Number) },
          },
        });
        expect(JSON.stringify(recovered.logs)).not.toMatch(
          /synthetic-token|Notes\//,
        );
        expect(api.requests.map((r) => r.method)).toEqual(["/diff"]);
      }
      const tool = async (
        name: string,
        args: unknown,
        token = "c".repeat(64),
      ) => {
        const response = await mf.dispatchFetch(
          "https://vault.example.invalid/mcp",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          },
        );
        const body = (await response.json()) as any;
        if (body.error) return { error: body.error };
        return JSON.parse(body.result.content[0].text);
      };

      expect(await tool("vault_guidance_list", {})).toMatchObject({
        guidance: [expect.objectContaining({ path: "Notes/AGENTS.md" })],
      });
      expect(
        await tool("vault_guidance_get", { path: "Notes/AGENTS.md" }),
      ).toMatchObject({
        content: "# Synthetic rule",
      });
      const attachmentPath = "Notes/synthetic.pdf";
      const fileArgs = { vaultRelativePath: attachmentPath };
      const metadata = await tool("get_attachment", fileArgs, "b".repeat(64));
      expect(metadata).toMatchObject({
        size: 4,
        contentType: "application/pdf",
      });
      expect(metadata.content).toBeUndefined();
      const download = await tool("get_attachment", {
        ...fileArgs,
        download: true,
      });
      expect(download).toMatchObject({
        content: "AP+AQQ==",
        version: bytes.headers.get("X-Vault-Source-Version"),
        encoding: "base64",
      });
      const changeAttachment = async (operation: unknown) => {
        const operations = [operation];
        const plan = await tool("preview_changes", {
          operations,
          preview: mode === "review",
        });
        return (
          await tool("apply_changes", {
            operations,
            operation_id: plan.operation_id,
            preview_binding: plan.preview_binding,
          })
        ).results[0];
      };
      const replace = {
        type: "upload_attachment",
        path: attachmentPath,
        content_base64: "gAH/",
        replace: true,
        expected_version: download.version,
      };
      expect(
        await tool(
          "preview_changes",
          { operations: [replace] },
          "b".repeat(64),
        ),
      ).toMatchObject({ error: { code: "READWRITE_REQUIRED" } });
      const guidance = await tool("vault_guidance_get", {
        path: "Notes/AGENTS.md",
      });
      expect(guidance.version).toEqual(expect.any(String));
      const guidanceSaved = await changeAttachment({
        type: "replace_note",
        path: "Notes/AGENTS.md",
        expected_version: guidance.version,
        content: "# Updated synthetic rule",
      });
      expect(guidanceSaved.status).toBe("applied");
      expect(
        await tool("vault_guidance_get", { path: "Notes/AGENTS.md" }),
      ).toMatchObject({
        content: "# Updated synthetic rule",
        version: guidanceSaved.version,
      });
      const replaced = await changeAttachment(replace);
      expect(replaced.status).toBe("applied");
      expect(replaced.index_state).toBeUndefined();
      expect(
        await tool("get_attachment", { ...fileArgs, download: true }),
      ).toMatchObject({
        content: replace.content_base64,
        version: replaced.version,
      });
      expect(
        await changeAttachment({
          type: "delete_file",
          path: attachmentPath,
          expected_version: download.version,
        }),
      ).toMatchObject({ status: "failed", code: "SOURCE_REVISION_MISMATCH" });
      expect(
        await changeAttachment({
          type: "delete_file",
          path: attachmentPath,
          expected_version: replaced.version,
        }),
      ).toMatchObject({ status: "applied" });
      expect(await request("/attachments/Notes/synthetic.pdf")).toMatchObject({
        status: 404,
      });
      const target = "Notes/Created/Synthetic.md";
      const operations = [
        {
          type: "create_note",
          path: target,
          content: "# Synthetic\n\nUnique mutation marker.",
        },
      ];
      const uploadsBefore = api.requests.filter(
        (r) => r.method === "/uploadfile",
      ).length;
      expect(
        await tool(
          "preview_changes",
          { operations, preview: false },
          "b".repeat(64),
        ),
      ).toMatchObject({ error: { code: "READWRITE_REQUIRED" } });
      expect(
        api.requests.filter((r) => r.method === "/uploadfile"),
      ).toHaveLength(uploadsBefore);
      const preview = async (operations: unknown[]) =>
        tool("preview_changes", { operations, preview: mode === "review" });
      if (mode === "review")
        expect(
          await tool("preview_changes", { operations, preview: false }),
        ).toMatchObject({ error: { data: { errorCode: "PREVIEW_REQUIRED" } } });
      const proposal = await preview(operations);
      if (mode === "direct") {
        expect(proposal.preview).toBeUndefined();
        expect(proposal.preview_binding).toBeUndefined();
      }
      const mismatched = await tool("apply_changes", {
        operations: [
          { ...operations[0], content: "# Different synthetic request" },
        ],
        operation_id: proposal.operation_id,
        preview_binding: proposal.preview_binding,
      });
      expect(mismatched).toMatchObject({
        error: { data: { errorCode: "IDEMPOTENCY_CONFLICT" } },
      });
      const applied = await tool("apply_changes", {
        operations,
        operation_id: proposal.operation_id,
        preview_binding: proposal.preview_binding,
      });
      expect(applied.results[0]).toMatchObject({
        status: "applied",
        index_state: "pending",
      });
      expect(
        api.requests.filter((r) => r.method === "/uploadfile"),
      ).toHaveLength(uploadsBefore + 1);
      expect(
        await tool("apply_changes", {
          operations,
          operation_id: proposal.operation_id,
          preview_binding: proposal.preview_binding,
        }),
      ).toEqual(applied);
      expect(await run()).toMatchObject({ state: "complete" });
      expect(
        (
          await tool("get_change_status", {
            operation_id: proposal.operation_id,
          })
        ).results[0],
      ).toMatchObject({
        status: "applied",
        index_state: "fresh",
      });
      await compare();
      const createdId = await core.noteIdFromPath(target);
      const saved = (await request(`/notes/${createdId}`)).data;
      const raced = [
        {
          type: "replace_note",
          path: target,
          expected_version: saved.version,
          content: "# Replacement",
        },
      ];
      const racedPlan = await preview(raced);
      api.set(target, "# External synthetic edit");
      const chunkRequests = api.requests.length;
      const outdated = await tool("get_chunk", {
        noteId: createdId,
        chunkIndex: 0,
        expected_version: saved.version,
      });
      expect(outdated).toMatchObject({
        content: expect.stringContaining("Unique mutation marker"),
        version: saved.version,
        freshness: expect.any(String),
      });
      expect(api.requests).toHaveLength(chunkRequests);
      const racedResult = await tool("apply_changes", {
        operations: raced,
        operation_id: racedPlan.operation_id,
        preview_binding: racedPlan.preview_binding,
      });
      expect(racedResult.results[0]).toMatchObject({
        status: "failed",
        code: "SOURCE_REVISION_MISMATCH",
      });
      expect(api.files.get(target)!.text).toBe("# External synthetic edit");
      expect(
        api.requests.filter((r) => r.method === "/uploadfile"),
      ).toHaveLength(uploadsBefore + 1);
      const latest = (await request(`/notes/${createdId}`)).data;
      const stale = [
        {
          type: "replace_note",
          path: target,
          expected_version: "0".repeat(64),
          content: "# Stale",
        },
      ];
      const stalePreview = await preview(stale);
      const staleResult = await tool("apply_changes", {
        operations: stale,
        operation_id: stalePreview.operation_id,
        preview_binding: stalePreview.preview_binding,
      });
      expect(staleResult.results[0]).toMatchObject({
        status: "failed",
        code: "SOURCE_REVISION_MISMATCH",
      });
      const deletion = [
        { type: "delete_file", path: target, expected_version: latest.version },
      ];
      const deletePreview = await preview(deletion);
      const deleted = await tool("apply_changes", {
        operations: deletion,
        operation_id: deletePreview.operation_id,
        preview_binding: deletePreview.preview_binding,
      });
      expect(deleted.results[0]).toMatchObject({ status: "applied" });
      expect((await request(`/notes/${createdId}`)).status).toBe(404);
      expect(
        (
          await request(
            `/chunks/${createdId}/0?expected_version=${saved.version}`,
          )
        ).status,
      ).toBe(404);
      expect(await run()).toMatchObject({ state: "complete" });
      expect(
        (
          await tool("get_change_status", {
            operation_id: deletePreview.operation_id,
          })
        ).results[0],
      ).toMatchObject({
        status: "applied",
        index_state: "fresh",
      });
      await compare();
      const countUploads = () =>
        api.requests.filter((r) => r.method === "/uploadfile").length;
      const uploadedBefore = countUploads();
      const interrupted = await preview(operations);
      loseUploadResponse = true;
      const interruptedResult = await tool("apply_changes", {
        operations,
        operation_id: interrupted.operation_id,
        preview_binding: interrupted.preview_binding,
      });
      expect(interruptedResult.results[0]).toMatchObject({
        status: "reconciling",
      });
      expect(
        await tool("apply_changes", {
          operations,
          operation_id: interrupted.operation_id,
          preview_binding: interrupted.preview_binding,
        }),
      ).toEqual(interruptedResult);
      expect(countUploads()).toBe(uploadedBefore + 1);
      await db
        .prepare(
          "UPDATE r2_mutation_items SET retry_after=0 WHERE operation_id=?",
        )
        .bind(interrupted.operation_id)
        .run();
      expect((await request("/__tick")).status).toBe(200);
      expect(
        (
          await tool("get_change_status", {
            operation_id: interrupted.operation_id,
          })
        ).results[0],
      ).toMatchObject({
        status: "applied",
      });
      expect(countUploads()).toBe(uploadedBefore + 1);
      expect(await run()).toMatchObject({ state: "complete" });
      await compare();
      expect(
        (await request("/status")).data.deployment.capabilities.upload,
      ).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      local?.close();
      await mf.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  },
  60000,
);

it("batches deep sibling reads and skips unchanged link rows during pCloud builds", async () => {
  const api = new SyntheticPCloud();
  for (const title of ["Apple", "Pear", "Quince", "Plum"])
    api.set(
      `Notes/Orchard/${title}.md`,
      `# ${title}\n\nSynthetic orchard. ${title === "Apple" ? "[[Pear]]" : ""}\n`,
    );
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import worker from "./test/ingestion-worker.ts";
        const noteBytes = new Set(${JSON.stringify([...api.files.values()].map(({ text }) => text))});
        const decoder = new TextDecoder();
        const decode = TextDecoder.prototype.decode;
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        const isNote = (bytes) => bytes?.byteLength < 100 && noteBytes.has(decode.call(decoder, bytes));
        let decodes = 0;
        let hashes = 0;
        TextDecoder.prototype.decode = function (bytes, options) {
          if (isNote(bytes)) decodes++;
          return decode.call(this, bytes, options);
        };
        crypto.subtle.digest = (algorithm, bytes) => {
          if (isNote(bytes)) hashes++;
          return digest(algorithm, bytes);
        };
        export default {
          async fetch(...args) {
            decodes = hashes = 0;
            const response = await worker.fetch(...args);
            const measured = new Response(response.body, response);
            measured.headers.set("X-Synthetic-Decodes", String(decodes));
            measured.headers.set("X-Synthetic-Hashes", String(hashes));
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
  const admin = "a".repeat(64);
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2026-10-29",
      d1Databases: { DB: "pcloud-efficiency" },
      outboundService: async (request) =>
        api.fetch(request.url, { body: await request.text() }),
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
  try {
    const db = await mf.getD1Database("DB");
    for (const file of (await readdir("migrations"))
      .filter((f) => f.endsWith(".sql"))
      .sort())
      for (const sql of (await readFile("migrations/" + file, "utf8"))
        .replace(/--[^\n]*/g, "")
        .split(";")
        .filter((s) => s.trim()))
        await db.prepare(sql).run();
    await db
      .prepare("CREATE TABLE note_update_count (n INTEGER NOT NULL)")
      .run();
    await db.prepare("INSERT INTO note_update_count VALUES (0)").run();
    await db
      .prepare(
        "CREATE TRIGGER count_note_updates AFTER UPDATE OF data ON notes BEGIN UPDATE note_update_count SET n=n+1; END",
      )
      .run();

    type Job = {
      jobId: string;
      checkpoint: number;
      state: string;
      filesProcessed: number;
      targetRevision: string;
    };
    let bodyOperations = { decodes: 0, hashes: 0 };
    const request = async <T>(route: string, body: unknown) => {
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
      bodyOperations.decodes += Number(
        response.headers.get("X-Synthetic-Decodes"),
      );
      bodyOperations.hashes += Number(
        response.headers.get("X-Synthetic-Hashes"),
      );
      const json = (await response.json()) as {
        data: T;
        error?: { code: string };
      };
      expect(response.ok, json.error?.code).toBe(true);
      return json.data;
    };
    const advance = (job: Job) =>
      request<Job>(`/jobs/${job.jobId}/advance`, {
        checkpoint: job.checkpoint,
      });
    const buildIndex = async (route: string) => {
      api.requests.length = 0;
      bodyOperations = { decodes: 0, hashes: 0 };
      await db.prepare("UPDATE note_update_count SET n=0").run();
      const stages: Record<
        string,
        {
          listfolder: number;
          getfilelink: number;
          downloads: number;
          elapsedMs: number;
        }
      > = {};
      let job = await request<Job>(route, {});
      const start = performance.now();
      let pausesAfterUpdate = 0;
      let previousUpdates = 0;
      for (
        let n = 0;
        n < 100 && !["complete", "failed"].includes(job.state);
        n++
      ) {
        const state = job.state;
        const offset = api.requests.length;
        const before = performance.now();
        job = await advance(job);
        const stage = (stages[state] ??= {
          listfolder: 0,
          getfilelink: 0,
          downloads: 0,
          elapsedMs: 0,
        });
        stage.elapsedMs += performance.now() - before;
        for (const req of api.requests.slice(offset)) {
          if (req.method === "/listfolder") stage.listfolder++;
          else if (req.method === "/getfilelink") stage.getfilelink++;
          else if (req.host === api.downloadHost) stage.downloads++;
        }
        if (state === "links") {
          expect(
            (await advance({ ...job, checkpoint: job.checkpoint - 1 }))
              .checkpoint,
          ).toBe(job.checkpoint);
          const updates = await db
            .prepare("SELECT n FROM note_update_count")
            .first<number>("n");
          if (updates === previousUpdates && job.state === "links")
            pausesAfterUpdate++;
          previousUpdates = updates!;
        }
      }
      const elapsedMs = Math.round(performance.now() - start);
      expect(job).toMatchObject({ state: "complete", filesProcessed: 4 });
      expect(stages.files).toMatchObject({
        listfolder: 6,
        getfilelink: 4,
        downloads: 4,
      });
      expect(stages.scanning?.listfolder).toBe(2);
      expect(stages.validating?.listfolder).toBe(2);
      expect(stages.publishing?.listfolder).toBe(2);
      const updates = await db
        .prepare("SELECT n FROM note_update_count")
        .first<number>("n");
      expect(updates).toBe(1);
      expect(bodyOperations).toEqual({ decodes: 4, hashes: 4 });
      expect(pausesAfterUpdate).toBeGreaterThanOrEqual(2);
      const rows = (table: "notes" | "chunks") =>
        db
          .prepare(
            `SELECT data FROM ${table} WHERE revision=(SELECT revision FROM deployment) ORDER BY data`,
          )
          .all<{ data: string }>();
      const snapshot = {
        notes: (await rows("notes")).results.map(({ data }) =>
          JSON.parse(data),
        ),
        chunks: (await rows("chunks")).results.map(({ data }) =>
          JSON.parse(data),
        ),
        search: (
          await request<{ results: unknown[] }>("/search", {
            query: "orchard",
            mode: "lexical",
          })
        ).results,
      };
      if (process.env.VAULT_AGENT_MEASURE_PCLOUD)
        console.info(
          JSON.stringify({
            route,
            elapsedMs,
            stages,
            updates,
            bodyOperations,
            snapshotDigest: await core.contentRevision(
              JSON.stringify(snapshot),
            ),
          }),
        );
      return snapshot;
    };

    const initial = await buildIndex("/index");
    expect(initial.search).toHaveLength(4);
    expect(
      initial.notes.map((note) => JSON.parse(note.links_json)).flat(),
    ).toEqual([
      expect.objectContaining({
        resolved: await core.noteIdFromPath("Notes/Orchard/Pear.md"),
      }),
    ]);
    await expect(buildIndex("/reindex")).resolves.toEqual(initial);

    let legacy = await request<Job>("/reindex", {});
    for (let n = 0; n < 40 && legacy.state !== "links"; n++)
      legacy = await advance(legacy);
    expect(legacy.state).toBe("links");
    await db
      .prepare(
        "UPDATE notes SET data=json_remove(data,'$.wikilinks_json') WHERE revision=? AND path=?",
      )
      .bind(legacy.targetRevision, "Notes/Orchard/Pear.md")
      .run();
    await db.prepare("UPDATE note_update_count SET n=0").run();
    let legacyResult: Job = legacy;
    for (
      let n = 0;
      n < 40 && !["failed", "complete"].includes(legacyResult.state);
      n++
    )
      legacyResult = await advance(legacyResult);
    expect(legacyResult.state).toBe("complete");
    expect(await db.prepare("SELECT n FROM note_update_count").first("n")).toBe(
      2,
    );
    expect(
      await db
        .prepare(
          "SELECT json_extract(data,'$.wikilinks_json') AS inputs FROM notes WHERE revision=? AND path=?",
        )
        .bind(legacy.targetRevision, "Notes/Orchard/Pear.md")
        .first("inputs"),
    ).toBe("[]");

    const published = () =>
      db.prepare("SELECT revision FROM deployment").first<string>("revision");
    const prior = await published();
    let job = await request<Job>("/reindex", {});
    for (let n = 0; n < 20 && job.state !== "files"; n++)
      job = await advance(job);
    expect(job.state).toBe("files");
    await db
      .prepare("UPDATE ingestion_entries SET digest=? WHERE job=? AND path=?")
      .bind("0".repeat(64), job.jobId, "Notes/Orchard/Apple.md")
      .run();
    job = await advance(job);
    expect(job).toMatchObject({ state: "files", filesProcessed: 0 });
    job = await advance(job);
    expect(job).toMatchObject({
      state: "pcloud_resetting",
      filesProcessed: 0,
      sourceRecovery: "SOURCE_FILE_UNSTABLE",
    });
    expect(await published()).toBe(prior);
    for (let n = 0; n < 30 && job.state !== "files"; n++)
      job = await advance(job);
    expect(job.state).toBe("files");
    api.onDownload = () => {
      api.onDownload = undefined;
      for (const [path, file] of [...api.files]) {
        api.files.delete(path);
        api.files.set(path.replace("Notes/", "Private/"), file);
      }
    };
    job = await advance(job);
    expect(job).toMatchObject({ state: "files", filesProcessed: 0 });
    job = await advance(job);
    expect(job).toMatchObject({ state: "pcloud_resetting", filesProcessed: 0 });
    expect(await published()).toBe(prior);
    expect(
      (
        await request<{ results: unknown[] }>("/search", {
          query: "orchard",
          mode: "lexical",
        })
      ).results,
    ).toEqual(initial.search);
    for (let n = 0; n < 100 && !["failed", "complete"].includes(job.state); n++)
      job = await advance(job);
    expect(job.state).toBe("complete");
    expect(
      (
        await request<{ results: unknown[] }>("/search", {
          query: "orchard",
          mode: "lexical",
        })
      ).results,
    ).toEqual([]);
  } finally {
    await mf.dispose();
  }
});

it("requires a pinned Worker folder and isolates publications and cursors when configuration changes", async () => {
  const api = new SyntheticPCloud();
  const root = "Synthetic Library/Example Vault";
  api.set(root + "/Notes/Apple.md", "# Apple\n\nSynthetic orchard.\n");
  api.set(root + "/Private/Secret.md", "# Unselected\n");
  api.set("Outside.md", "# Outside\n");
  const bundle = await build({
    entryPoints: ["test/ingestion-worker.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    tsconfig: "tsconfig.json",
  });
  const admin = "a".repeat(64);
  const reader = "b".repeat(64);
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2026-10-29",
      d1Databases: { DB: "pcloud-path-synthetic" },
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
        READ_TOKEN: reader,
        ADMIN_TOKEN: admin,
        INCLUDE_PATHS: '["Notes"]',
        EXCLUDE_PATHS: "[]",
        ALLOWED_ORIGINS: "[]",
        PROFILE_VALUE_ALLOWLIST: "[]",
        INGESTION_ENABLED: "true",
        EXTERNAL_EMBEDDING_CONSENT: "false",
        SOURCE_PROVIDER: "pcloud",
        PCLOUD_REGION: "eu",
        PCLOUD_FOLDER_PATH: "/" + root,
        PCLOUD_ACCESS_TOKEN: "synthetic-token",
      },
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    for (const file of (await readdir("migrations"))
      .filter((f) => f.endsWith(".sql"))
      .sort())
      for (const sql of (await readFile("migrations/" + file, "utf8"))
        .replace(/--[^\n]*/g, "")
        .split(";")
        .filter((s) => s.trim()))
        await db.prepare(sql).run();
    let selector: string | undefined;
    const request = async (route: string, payload?: unknown, token = admin) => {
      const response = await mf.dispatchFetch(
        "https://vault.example.invalid" + route,
        {
          method: payload === undefined ? "GET" : "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...(selector === undefined
              ? {}
              : { "X-Synthetic-PCloud-Selector": selector }),
          },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        },
      );
      return { status: response.status, ...((await response.json()) as any) };
    };
    expect((await request("/pcloud/check", undefined, reader)).status).toBe(
      403,
    );
    expect(await request("/index", {})).toMatchObject({
      status: 503,
      error: { code: "CONFIG_INVALID" },
    });
    expect(api.requests).toHaveLength(0);
    const checked = await request("/pcloud/check");
    expect(checked).toMatchObject({
      status: 200,
      data: {
        folderPath: "/" + root,
        includes: ["Notes"],
        excludes: [],
        region: "eu",
      },
    });
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]!.params.get("path")).toBe("/" + root);
    expect(
      await db.prepare("SELECT count(*) AS n FROM ingestion_jobs").first("n"),
    ).toBe(0);

    const id = checked.data.folderId;
    selector = `/${root}|${id}`;
    api.restrictedFolder = root;
    const finish = async (job: {
      jobId: string;
      checkpoint: number;
      state: string;
    }) => {
      for (
        let i = 0;
        i < 90 && !["complete", "failed"].includes(job.state);
        ++i
      )
        job = (
          await request(`/jobs/${job.jobId}/advance`, {
            checkpoint: job.checkpoint,
          })
        ).data;
      expect(job).toMatchObject({ state: "complete" });
      return job;
    };
    await finish((await request("/index", {})).data);
    const baseline = () =>
      db
        .prepare("SELECT scope FROM pcloud_diff_baseline WHERE id=1")
        .first("scope");
    const originalScope = await baseline();
    expect(originalScope).toMatch(/^[\da-f]{64}$/);
    expect(await request("/search", { query: "Apple" })).toMatchObject({
      status: 200,
    });
    expect(
      (await request("/search", { query: "Unselected" })).data.results,
    ).toEqual([]);
    const previousPublication = await db
      .prepare("SELECT revision FROM deployment")
      .first("revision");

    selector = `/${root}|9999`;
    expect(await request("/pcloud/check")).toMatchObject({
      status: 409,
      error: { code: "SOURCE_REVISION_MISMATCH" },
    });
    expect(await request("/index", {})).toMatchObject({
      status: 409,
      error: { code: "INDEX_INCOMPATIBLE" },
    });
    expect(await request("/search", { query: "Apple" })).toMatchObject({
      status: 409,
      error: { code: "INDEX_INCOMPATIBLE" },
    });
    expect(await baseline()).toBe(originalScope);
    expect(
      await db.prepare("SELECT revision FROM deployment").first("revision"),
    ).toBe(previousPublication);

    selector = `/${root}|${id}`;
    api.set(root + "/Notes/Apple.md", "# Apple\n\nUpdated orchard.\n");
    await finish((await request("/index", {})).data);
    expect(await request("/search", { query: "Updated" })).toMatchObject({
      status: 200,
    });

    const moved = "Elsewhere/Renamed Vault";
    api.moveFolder(root, moved);
    api.restrictedFolder = moved;
    expect(await request("/pcloud/check")).toMatchObject({
      status: 404,
      error: { code: "SOURCE_NOT_FOUND" },
    });
    selector = `/${moved}|${id}`;
    await finish((await request("/reindex", {})).data);
    expect(await baseline()).not.toBe(originalScope);
    expect(await request("/search", { query: "Updated" })).toMatchObject({
      status: 200,
    });

    await db
      .prepare(
        "UPDATE snapshots SET manifest=json_remove(manifest,'$.pcloudRoot') WHERE revision=(SELECT revision FROM deployment)",
      )
      .run();
    expect(await request("/search", { query: "Apple" })).toMatchObject({
      status: 409,
      error: { code: "INDEX_INCOMPATIBLE" },
    });
    selector = `|${id}`;
    expect(await request("/search", { query: "Apple" })).toMatchObject({
      status: 200,
    });
  } finally {
    await mf.dispose();
  }
}, 60000);
