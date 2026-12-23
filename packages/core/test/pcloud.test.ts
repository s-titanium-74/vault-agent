import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PCloudSource } from "../src/portable/pcloud.js";
import { SourceError } from "../src/portable/source-policy.js";
import { SyntheticPCloud } from "./helpers/pcloud.js";
import { contentRevision } from "../src/portable/identifiers.js";
import { DEFAULT_CONFIG, ConfigManager } from "../src/config.js";
import { indexVault } from "../src/indexer.js";
import { getIndexPath, IndexStore } from "../src/index-store.js";
import { checkPCloudConnection } from "../src/local/source.js";
import { getConfiguredNote } from "../src/local/retrieval.js";
import { noteIdFromPath } from "../src/identifiers.js";

const make = (writesEnabled = false) => {
  const api = new SyntheticPCloud();
  api.set("Notes/Apple.md", "# Apple\n\nSynthetic orchard. [[Pear]]\n");
  const source = new PCloudSource({
    vaultId: "synthetic-vault",
    region: "eu",
    folderId: "1",
    accessToken: "synthetic-secret",
    includes: ["Notes"],
    fetch: api.fetch,
    writesEnabled,
  });
  return { api, source };
};
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it("checks the pCloud cursor on scheduled polls by default and preserves it on a failed full observation", async () => {
  const { api } = make();
  vi.stubGlobal("fetch", api.fetch);
  const dir = await mkdtemp(path.join(os.tmpdir(), "pcloud-cursor-"));
  try {
    const config = structuredClone(DEFAULT_CONFIG);
    config.index.dir = dir;
    config.vault.pcloud = {
      region: "eu",
      folder_id: "1",
      access_token: "synthetic-secret",
      includes: ["Notes"],
      poll_seconds: 300,
    };
    const poll = { pcloudPoll: true };
    await indexVault(config, poll);
    api.requests.length = 0;
    expect(await indexVault(config, poll)).toMatchObject({ notesSkipped: 1 });
    expect(api.requests.map((request) => request.method)).toEqual(["/diff"]);
    const store = await IndexStore.open(getIndexPath(config));
    try {
      const baseline = () =>
        store
          .getDb()
          .prepare("SELECT cursor,captured_at FROM pcloud_diff_baseline")
          .get();
      const prior = baseline();
      api.set("Notes/Apple.md", "# Apple\n\nSynthetic blossom.\n");
      api.partial = true;
      await expect(indexVault(config, poll)).rejects.toMatchObject({
        code: "SOURCE_UNAVAILABLE",
      });
      expect(baseline()).toEqual(prior);
      api.partial = false;
      expect(await indexVault(config, poll)).toMatchObject({ notesIndexed: 1 });
      expect(baseline()).not.toEqual(prior);

      for (const options of [undefined, poll]) {
        if (options) config.vault.pcloud.diff_enabled = false;
        api.requests.length = 0;
        await indexVault(config, options);
        expect(
          api.requests.some((request) => request.method === "/listfolder"),
        ).toBe(true);
        if (options)
          expect(
            api.requests.some((request) => request.method === "/diff"),
          ).toBe(false);
      }
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("rejects selective deletion when the old ID survives a rename or the parent is inconclusive", async () => {
  const { api, source } = make();
  const path = "Notes/Apple.md";
  const original = api.files.get(path)!;
  const [entry] = await source.observe();
  const parentId = JSON.parse(entry!.version)[4];
  const change = { path, parentId, removedId: String(original.fileid) };
  api.files.set("Notes/Moved.md", original);
  api.files.delete(path);
  expect(await source.confirmDiffChange(change)).toBe(false);
  api.files.delete("Notes/Moved.md");
  api.set(
    "Notes/Sibling.md",
    "# Synthetic sibling that keeps the parent present",
  );
  api.addFolder("Notes/Empty");
  api.addFolder("Notes/Empty/Deep");
  const tree = await source.readFolderTree();
  expect(tree.get(parentId)).toBe("Notes");
  expect([...tree.values()].sort()).toEqual([
    "",
    "Notes",
    "Notes/Empty",
    "Notes/Empty/Deep",
  ]);
  expect(await source.confirmDiffChange(change)).toBe(true);
  expect(await source.confirmDiffChange({ ...change, parentId: "404" })).toBe(
    false,
  );
  api.partial = true;
  await expect(source.confirmDiffChange(change)).rejects.toMatchObject({
    code: "SOURCE_UNAVAILABLE",
  });
});
it("advances only the SQLite cursor for an outside account event", async () => {
  const { api } = make();
  vi.stubGlobal("fetch", api.fetch);
  const config = structuredClone(DEFAULT_CONFIG);
  const dir = await mkdtemp(path.join(os.tmpdir(), "pcloud-outside-"));
  config.index.dir = dir;
  config.vault.pcloud = {
    region: "eu",
    folder_id: "1",
    access_token: "synthetic-token",
    includes: ["Notes"],
    poll_seconds: 300,
  };
  const poll = { pcloudPoll: true };
  try {
    await indexVault(config, poll);
    const store = await IndexStore.open(getIndexPath(config));
    try {
      const baseline = () =>
        store
          .getDb()
          .prepare("SELECT cursor,captured_at FROM pcloud_diff_baseline")
          .get();
      const before = baseline();
      const manifest = store.getManifest();
      api.set("Outside.md", "# Synthetic note outside the vault");
      api.diffPage = (head) => [
        {
          diffid: head,
          event: "createfile",
          time: "Mon, 02 Nov 2026 00:00:00 +0000",
          metadata: {
            fileid: api.files.get("Outside.md")!.fileid,
            parentfolderid: 0,
            name: "Outside.md",
            ismine: true,
            isshared: false,
            isfolder: false,
            size: 33,
            modified: "Mon, 02 Nov 2026 00:00:00 +0000",
            hash: "1234",
          },
        },
      ];
      api.requests.length = 0;
      expect(await indexVault(config, poll)).toMatchObject({ notesSkipped: 1 });
      expect(api.requests.map(({ method }) => method)).toEqual([
        "/diff",
        "/diff",
        "/diff",
      ]);
      expect(baseline()).toEqual({ ...before, cursor: "2" });
      expect(store.getManifest()).toEqual(manifest);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("ignores outside folders and files locally but scans when a vault folder leaves (#138)", async () => {
  const { api } = make();
  vi.stubGlobal("fetch", api.fetch);
  const config = structuredClone(DEFAULT_CONFIG);
  const dir = await mkdtemp(path.join(os.tmpdir(), "pcloud-far-"));
  config.index.dir = dir;
  config.vault.pcloud = {
    region: "eu",
    folder_id: "1",
    access_token: "synthetic-token",
    includes: ["Notes"],
    poll_seconds: 300,
  };
  const time = "Mon, 02 Nov 2026 00:00:00 +0000";
  const methods = async () => {
    api.requests.length = 0;
    await indexVault(config, { pcloudPoll: true });
    return api.requests.map(({ method }) => method);
  };
  try {
    await indexVault(config);
    const head = api.advanceHead(300);
    api.diffPage = () =>
      Array.from({ length: 300 }, (_, i) => ({
        diffid: head - 299 + i,
        event: i % 2 ? "modifyfolder" : "createfile",
        time,
        metadata: {
          ismine: true,
          isshared: false,
          isfolder: i % 2 === 1,
          folderid: 9000 + i,
          fileid: 9000 + i,
          parentfolderid: 8000,
          name: "far.bin",
          size: 2 ** 33,
          modified: time,
          hash: "1",
        },
      }));
    // Head, two pages, one folder tree and the final head.
    expect(await methods()).toEqual([
      "/diff",
      "/diff",
      "/diff",
      "/listfolder",
      "/diff",
    ]);
    expect(await methods()).toEqual(["/diff"]);

    // Cancelled events are left out, including the one at the head (#143).
    const listed = api.diffPage();
    const cursor = async () => {
      const store = await IndexStore.open(getIndexPath(config));
      try {
        return store
          .getDb()
          .prepare("SELECT cursor FROM pcloud_diff_baseline")
          .pluck()
          .get();
      } finally {
        store.close();
      }
    };
    for (const [count, expected] of [
      [0, ["/diff", "/diff", "/diff"]],
      [1, ["/diff", "/diff", "/listfolder", "/diff"]],
      [200, ["/diff", "/diff", "/diff", "/listfolder", "/diff"]],
    ] as const) {
      const next = api.advanceHead(count + 1);
      api.cancelledDiffs.add(next);
      api.diffPage = () =>
        listed.slice(0, count + 1).map((event, i) => ({
          ...(event as object),
          diffid: next - count + i,
        }));
      expect(await methods()).toEqual(expected);
      expect(await cursor()).toBe(String(next));
    }

    const folderid = JSON.parse((await make().source.observe())[0]!.version)[4];
    api.files.delete("Notes/Apple.md");
    api.diffPage = (diffid) => [
      {
        diffid,
        event: "modifyfolder",
        time,
        metadata: { isfolder: true, folderid, parentfolderid: 8000 },
      },
    ];
    expect((await methods()).filter((m) => m === "/listfolder").length).toBe(3);
    const store = await IndexStore.open(getIndexPath(config));
    expect(store.getManifest()!.noteCount).toBe(0);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("checks a pinned folder path when outside folders change (#138)", async () => {
  const api = new SyntheticPCloud();
  api.set("Home/Vault/Notes/Apple.md", "# Apple");
  const options = {
    vaultId: "synthetic-vault",
    region: "eu" as const,
    folderPath: "/Home/Vault",
    accessToken: "synthetic-secret",
    includes: ["Notes"],
    fetch: api.fetch,
  };
  const { folderId } = await new PCloudSource(options).checkConnection();
  const pinned = new PCloudSource({ ...options, folderId });
  // The recursive response omits the path, so the pin is checked separately.
  api.requests.length = 0;
  expect([...(await pinned.readFolderTree()).values()]).toEqual(["", "Notes"]);
  expect(api.requests).toHaveLength(2);
  await expect(pinned.readDiffHead()).resolves.toEqual(expect.any(String));
  // Renaming a parent is an outside folder event, but breaks the pinned path.
  api.moveFolder("Home", "Renamed");
  await expect(pinned.readFolderTree()).rejects.toBeInstanceOf(SourceError);
  await expect(pinned.readDiffHead()).rejects.toMatchObject({
    code: "SOURCE_NOT_FOUND",
  });
  const byId = new PCloudSource({
    ...options,
    folderPath: undefined,
    folderId,
  });
  expect([...(await byId.readFolderTree()).values()]).toEqual(["", "Notes"]);
});
it("persists pCloud permission backoff across scheduled SQLite opens and bypasses it manually", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { api } = make();
  vi.stubGlobal("fetch", api.fetch);
  const config = structuredClone(DEFAULT_CONFIG);
  const dir = await mkdtemp(path.join(os.tmpdir(), "pcloud-diff-retry-"));
  config.index.dir = dir;
  config.vault.pcloud = {
    region: "eu",
    folder_id: "1",
    access_token: "synthetic-secret",
    includes: ["Notes"],
    poll_seconds: 300,
  };
  const poll = { pcloudPoll: true };
  const sixHours = 6 * 60 * 60 * 1000;
  try {
    api.diffError = 2096;
    expect(await indexVault(config, poll)).toMatchObject({ notesIndexed: 1 });
    for (let attempt = 0; attempt < 2; attempt++) {
      api.requests.length = 0;
      vi.setSystemTime(Date.now() + sixHours - 1);
      expect(await indexVault(config, poll)).toMatchObject({ notesSkipped: 1 });
      expect(api.requests).toHaveLength(0);
      vi.setSystemTime(Date.now() + 1);
      await indexVault(config, poll);
      expect(api.requests.map(({ method }) => method)).toContain("/listfolder");
      const store = await IndexStore.open(getIndexPath(config));
      try {
        expect(
          store
            .getDb()
            .prepare("SELECT reason,retry_at FROM pcloud_diff_retry")
            .get(),
        ).toEqual({
          reason: "permission_denied",
          retry_at: Date.now() + sixHours,
        });
      } finally {
        store.close();
      }
    }
    api.diffError = null;
    api.set("Notes/Apple.md", "# Synthetic recovered note");
    api.requests.length = 0;
    await indexVault(config, poll);
    expect(api.requests).toHaveLength(0);
    expect(await indexVault(config)).toMatchObject({ notesIndexed: 1 });
    expect(api.requests.map(({ method }) => method)).toContain("/listfolder");
    api.requests.length = 0;
    await indexVault(config, poll);
    expect(api.requests.map(({ method }) => method)).toEqual(["/diff"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("defers local scans during a short cursor outage and still completes embeddings (#137)", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { api } = make();
  vi.stubGlobal("fetch", api.fetch);
  const config = structuredClone(DEFAULT_CONFIG);
  const dir = await mkdtemp(path.join(os.tmpdir(), "pcloud-outage-"));
  config.index.dir = dir;
  config.vault.pcloud = {
    region: "eu",
    folder_id: "1",
    access_token: "synthetic-secret",
    includes: ["Notes"],
    poll_seconds: 300,
  };
  const poll = async () => {
    vi.setSystemTime(Date.now() + 300_000);
    api.requests.length = 0;
    await indexVault(config, { pcloudPoll: true });
    return api.requests.map(({ method }) => method);
  };
  const state = async () => {
    const store = await IndexStore.open(getIndexPath(config));
    try {
      const get = (sql: string) => store.getDb().prepare(sql).get();
      return {
        baseline: get("SELECT cursor FROM pcloud_diff_baseline"),
        retry: get("SELECT attempts FROM pcloud_diff_retry"),
      };
    } finally {
      store.close();
    }
  };
  try {
    await indexVault(config);
    const { baseline } = await state();
    api.diffError = 5000;
    expect(await poll()).toEqual(["/diff"]);
    expect(await poll()).toEqual(["/diff"]);
    expect(await state()).toEqual({ baseline, retry: { attempts: 2 } });
    api.diffError = null;
    expect(await poll()).toEqual(["/diff"]);
    expect(await state()).toEqual({ baseline, retry: undefined });

    api.diffError = 5000;
    await poll();
    await poll();
    expect(await poll()).toContain("/listfolder");
    expect(await state()).toEqual({ baseline, retry: { attempts: 3 } });
    vi.setSystemTime(Date.now() + 15 * 60_000);
    api.diffError = null;
    expect(await poll()).toEqual(["/diff"]);
    expect(await state()).toEqual({ baseline, retry: undefined });

    // Incomplete embeddings must not be hidden behind the kept cursor.
    config.embedding = { ...config.embedding, enabled: true, model: "" };
    api.diffError = 5000;
    await indexVault(config);
    expect(await state()).toEqual({
      baseline: undefined,
      retry: { attempts: 2 },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("preserves 64-bit observation hashes and verifies exact byte digests", async () => {
  const { api, source } = make();
  const [observed] = await source.observe();
  expect(observed!.version).toContain(api.files.get("Notes/Apple.md")!.hash);
  const { entry } = await source.readObserved(observed!);
  expect(entry.revision).toBe(
    await contentRevision(api.files.get(entry.path)!.text),
  );
  expect(
    await source.readText(entry.path, {
      expectedRevision: entry.revision,
      maxBytes: 1024,
    }),
  ).toContain("Synthetic orchard");
  expect(
    api.requests
      .filter((r) => r.host.endsWith("api.pcloud.com"))
      .every(
        (r) =>
          r.host === "eapi.pcloud.com" &&
          r.params.get("access_token") === "synthetic-secret",
      ),
  ).toBe(true);
  expect(
    api.requests
      .filter((r) => r.host === "c1.pcloud.com")
      .every((r) => !r.params.has("access_token")),
  ).toBe(true);
});
it("detects same-size, same-timestamp changes and refuses current content for an old digest", async () => {
  const { api, source } = make();
  const old = (await source.observe())[0]!;
  const { entry } = await source.readObserved(old);
  api.set(old.path, api.files.get(old.path)!.text.replace("Apple", "Plums"));
  await expect(source.readObserved(old)).rejects.toMatchObject({
    code: "SOURCE_REVISION_MISMATCH",
  });
  await expect(
    source.readText(old.path, {
      expectedRevision: entry.revision,
      maxBytes: 1024,
    }),
  ).rejects.toMatchObject({ code: "SOURCE_REVISION_MISMATCH" });
});
it("rejects a change during download before exposing bytes", async () => {
  const { api, source } = make();
  const entry = (await source.observe())[0]!;
  api.onDownload = () => api.set(entry.path, "# Changed\n");
  await expect(source.readObserved(entry)).rejects.toMatchObject({
    code: "SOURCE_REVISION_MISMATCH",
  });
});
it.each([
  "../Notes/Apple.md",
  "/Notes/Apple.md",
  "Notes\\Apple.md",
  "Other.md",
  "Notes/image.svg",
])("rejects unsafe or excluded read %s", async (p) => {
  const { api, source } = make();
  await expect(source.stat(p)).rejects.toBeDefined();
  expect(api.requests).toHaveLength(0);
});
it("rejects partial listing, authentication failure, and unsafe download hosts", async () => {
  const { api, source } = make();
  api.partial = true;
  await expect(source.observe()).rejects.toMatchObject({
    code: "SOURCE_UNAVAILABLE",
  });
  api.partial = false;
  api.failure = 2000;
  await expect(source.observe()).rejects.toMatchObject({
    code: "SOURCE_AUTH_FAILED",
    message: "Source operation failed.",
  });
  api.failure = null;
  api.downloadHost = "private.example.invalid";
  await expect(source.stat("Notes/Apple.md")).rejects.toMatchObject({
    code: "SOURCE_UNAVAILABLE",
  });
});
it("bounds bytes, validates UTF-8 and sanitizes transport and abort errors", async () => {
  const { api, source } = make();
  const [e] = await source.observe();
  await expect(
    source.readText(e!.path, { expectedRevision: "0".repeat(64), maxBytes: 1 }),
  ).rejects.toMatchObject({ code: "SOURCE_TOO_LARGE" });
  const controller = new AbortController();
  controller.abort(new Error("private abort reason"));
  await expect(source.observe(controller.signal)).rejects.toMatchObject({
    code: "SOURCE_UNAVAILABLE",
    message: "Source operation failed.",
  });
  api.fetch = async () => {
    throw new Error("private URL and secret");
  };
  const broken = new PCloudSource({
    vaultId: "test",
    region: "us",
    folderId: "1",
    accessToken: "secret",
    includes: ["."],
    fetch: api.fetch,
  });
  await expect(broken.observe()).rejects.toMatchObject({
    code: "SOURCE_UNAVAILABLE",
    message: "Source operation failed.",
  });
});
it("uses existing SQLite updates for additions, edits, link changes, rename and delete", async () => {
  const { api } = make();
  vi.stubGlobal("fetch", api.fetch);
  const dir = await mkdtemp(path.join(os.tmpdir(), "pcloud-local-"));
  let store: IndexStore | undefined;
  try {
    const config = structuredClone(DEFAULT_CONFIG);
    config.index.dir = dir;
    config.vault.pcloud = {
      region: "eu",
      folder_id: "1",
      access_token: "synthetic-secret",
      includes: ["Notes"],
      poll_seconds: 300,
    };
    expect((await indexVault(config)).notesIndexed).toBe(1);
    store = await IndexStore.open(getIndexPath(config));
    const id = noteIdFromPath("Notes/Apple.md");
    expect((await getConfiguredNote(store, id, config))!.content).toContain(
      "Synthetic orchard",
    );
    const before = store.getAllNotes();
    api.requests.length = 0;
    expect((await indexVault(config)).notesIndexed).toBe(0);
    expect(store.getAllNotes()).toEqual(before);
    expect(
      api.requests.filter((r) => r.host === api.downloadHost),
    ).toHaveLength(0);
    api.set("Notes/Pear.md", "# Pear\n\nSynthetic fruit.\n");
    await indexVault(config);
    expect(JSON.parse(String(store.getNote(id)!.links_json))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resolved: noteIdFromPath("Notes/Pear.md") }),
      ]),
    );
    api.requests.length = 0;
    api.set("Notes/Pear.md", "# Pear\n\nSynthetic plant.\n");
    expect((await indexVault(config)).notesIndexed).toBe(1);
    expect(
      api.requests.filter((r) => r.host === api.downloadHost),
    ).toHaveLength(1);
    api.set("Notes/Plum.md", api.files.get("Notes/Pear.md")!.text);
    api.files.delete("Notes/Pear.md");
    await indexVault(config);
    expect(store.getNote(noteIdFromPath("Notes/Pear.md"))).toBeNull();
    expect(store.getNote(noteIdFromPath("Notes/Plum.md"))).not.toBeNull();
    const preserved = store.getAllNotes();
    api.partial = true;
    await expect(indexVault(config)).rejects.toBeDefined();
    expect(store.getAllNotes()).toEqual(preserved);
    api.partial = false;
    api.set("Notes/Apple.md", "# Apple\n\nChanged orchard.\n");
    api.onDownload = () => api.set("Notes/New.md", "# New\n");
    await expect(indexVault(config)).rejects.toMatchObject({
      code: "SOURCE_REVISION_MISMATCH",
    });
    expect(store.getAllNotes()).toEqual(preserved);
  } finally {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
it("loads opt-in user-local config with an environment secret without persisting it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pcloud-config-"));
  try {
    const file = path.join(dir, "config.toml");
    await writeFile(
      file,
      '[vault.pcloud]\nregion="eu"\nfolder_id="1"\nincludes=["Notes"]\n',
    );
    vi.stubEnv("VAULT_AGENT_PCLOUD_ACCESS_TOKEN", "synthetic-env-token");
    const manager = new ConfigManager(file);
    expect(manager.load().vault.pcloud!.access_token).toBe(
      "synthetic-env-token",
    );
    expect(manager.isSecretKey("vault.pcloud.access_token")).toBe(true);
    manager.set("server.port", 8788);
    expect(await readFile(file, "utf8")).not.toContain("synthetic-env-token");
    expect(manager.load().vault.pcloud!.access_token).toBe(
      "synthetic-env-token",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("pins pagination to one provider observation and rejects changes between pages", async () => {
  const { api, source } = make();
  api.set("Notes/Pear.md", "# Pear\n");
  const first = await source.list({ limit: 1 });
  expect(first.items).toHaveLength(1);
  expect(first.cursor).toBeDefined();
  const second = await source.list({ limit: 1, cursor: first.cursor });
  expect(second.items[0]!.path).toBe("Notes/Pear.md");
  expect(second.cursor).toBeUndefined();
  api.set("Notes/New.md", "# New\n");
  await expect(
    source.list({ limit: 1, cursor: first.cursor }),
  ).rejects.toMatchObject({ code: "SOURCE_REVISION_MISMATCH" });
});
it("rejects invalid UTF-8 and redirects without forwarding credentials", async () => {
  const api = new SyntheticPCloud();
  api.set("Notes/Bad.md", "x");
  const binary: typeof fetch = async (input, init) =>
    String(input).includes("c1.pcloud.com")
      ? new Response(new Uint8Array([255]))
      : api.fetch(input, init);
  const source = new PCloudSource({
    vaultId: "test",
    region: "us",
    folderId: "1",
    accessToken: "secret",
    includes: ["Notes"],
    fetch: binary,
  });
  await expect(source.stat("Notes/Bad.md")).rejects.toMatchObject({
    code: "SOURCE_NOT_UTF8",
  });
  const redirect = new PCloudSource({
    vaultId: "test",
    region: "us",
    folderId: "1",
    accessToken: "secret",
    includes: ["Notes"],
    fetch: async (_input, init) => {
      expect(init!.redirect).toBe("manual");
      return new Response(null, {
        status: 302,
        headers: { Location: "https://private.example.invalid" },
      });
    },
  });
  await expect(redirect.observe()).rejects.toMatchObject({
    code: "SOURCE_UNAVAILABLE",
  });
});

it("enforces rate limits and deadlines with fixed failures", async () => {
  const limited = new PCloudSource({
    vaultId: "test",
    region: "us",
    folderId: "1",
    accessToken: "secret",
    includes: ["Notes"],
    fetch: async () => new Response(null, { status: 429 }),
  });
  await expect(limited.observe()).rejects.toMatchObject({
    code: "SOURCE_RATE_LIMITED",
  });
  const delayed = new PCloudSource({
    vaultId: "test",
    region: "us",
    folderId: "1",
    accessToken: "secret",
    includes: ["Notes"],
    timeoutMs: 10,
    fetch: async (_input, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener(
          "abort",
          () => reject(new Error("private transport error")),
          { once: true },
        );
      }),
  });
  await expect(delayed.observe()).rejects.toMatchObject({
    code: "SOURCE_UNAVAILABLE",
    message: "Source operation failed.",
  });
});

it("classifies a note body deadline as a retryable source failure", async () => {
  const { api, source } = make();
  const [entry] = await source.observe();
  const delayed = new PCloudSource({
    vaultId: "test",
    region: "us",
    folderId: "1",
    accessToken: "synthetic-token",
    includes: ["Notes"],
    timeoutMs: 50,
    fetch: async (input, init) => {
      if (new URL(String(input)).hostname !== api.downloadHost)
        return api.fetch(input, init);
      return new Promise((_resolve, reject) => {
        init!.signal!.addEventListener(
          "abort",
          () => reject(init!.signal!.reason),
          { once: true },
        );
      });
    },
  });
  await expect(
    delayed.readObserved(entry!, undefined, true),
  ).rejects.toMatchObject({
    code: "SOURCE_TEMPORARY_UNAVAILABLE",
    message: "Source operation failed.",
  });
});
it("excludes guidance, hidden files and configured exclusions from observations", async () => {
  const api = new SyntheticPCloud();
  for (const p of [
    "Notes/Good.md",
    "Notes/AGENTS.md",
    "Notes/.hidden.md",
    "Notes/Skip.md",
  ])
    api.set(p, "# Synthetic\n");
  const source = new PCloudSource({
    vaultId: "test",
    region: "us",
    folderId: "1",
    accessToken: "secret",
    includes: ["Notes"],
    excludes: ["**/Skip.md"],
    fetch: api.fetch,
  });
  expect((await source.observe()).map((e) => e.path)).toEqual([
    "Notes/Good.md",
  ]);
});

it("checks guidance and attachment limits before requesting any download", async () => {
  const { api, source } = make();
  const guidance = "Notes/AGENTS.md";
  const attachment = "Notes/large.png";
  const body = "a".repeat(200 * 1024 + 1);
  api.set(guidance, body);
  api.setBytes(attachment, new Uint8Array(20 * 1024 * 1024 + 1));

  await expect(source.getGuidance(guidance, false)).rejects.toMatchObject({
    code: "GUIDANCE_TOO_LARGE",
  });
  await expect(
    source.getAttachment(attachment, false, true),
  ).resolves.toMatchObject({
    metadata: { downloadAvailable: false },
  });
  await expect(
    source.getAttachment(attachment, true, true),
  ).rejects.toMatchObject({
    code: "ATTACHMENT_TOO_LARGE",
  });
  expect(api.requests.every((r) => r.method === "/listfolder")).toBe(true);
  await expect(source.getGuidance(guidance, true)).resolves.toMatchObject({
    content: body,
  });
});

it("verifies scoped writes against exact revisions and reads back the result", async () => {
  const { source, api } = make(true);
  const original = (await source.stat("Notes/Apple.md"))!;
  const bytes = new TextEncoder().encode("# Updated");
  await expect(
    source.writeNote("Notes/Apple.md", null, bytes),
  ).rejects.toMatchObject({
    code: "SOURCE_REVISION_MISMATCH",
  });
  await expect(
    source.writeNote("Outside.md", null, bytes),
  ).rejects.toMatchObject({
    code: "SOURCE_EXCLUDED",
  });
  expect(api.requests.some((request) => request.method === "/uploadfile")).toBe(
    false,
  );
  const updated = (await source.writeNote(
    original.path,
    original.revision,
    bytes,
  ))!;
  expect(updated.revision).toBe(await contentRevision(bytes));
  await expect(
    source.writeNote(original.path, original.revision, null),
  ).rejects.toMatchObject({
    code: "SOURCE_REVISION_MISMATCH",
  });
  const created = (await source.writeNote("Notes/New/Pear.md", null, bytes))!;
  await expect(
    source.writeNote(created.path, created.revision, null),
  ).resolves.toBeNull();
  expect(api.files.has(created.path)).toBe(false);
});

it("requires explicit opt-in for pCloud writes", async () => {
  const { source, api } = make();
  await expect(
    source.writeNote("Notes/Apple.md", null, null),
  ).rejects.toMatchObject({
    code: "SOURCE_UNAVAILABLE",
  });
  expect(api.requests).toHaveLength(0);
});

it("indexes more than 1,000 pCloud notes locally and downloads only the changed body", async () => {
  const { api, source } = make();
  const note = (i: number) => `Notes/Group-${Math.floor(i / 100)}/Note-${i}.md`;
  api.files.clear();
  for (let i = 0; i < 1001; i++)
    api.set(note(i), `# Synthetic note ${i}\n\nSynthetic orchard.`);
  await expect(source.observe()).rejects.toMatchObject({
    code: "SOURCE_TOO_LARGE",
  });
  vi.stubGlobal("fetch", api.fetch);
  const dir = await mkdtemp(path.join(os.tmpdir(), "pcloud-large-local-"));
  const config = structuredClone(DEFAULT_CONFIG);
  config.index.dir = dir;
  config.vault.pcloud = {
    region: "eu",
    folder_id: "1",
    access_token: "synthetic-secret",
    includes: ["Notes"],
    poll_seconds: 300,
  };
  const downloads = () =>
    api.requests.filter((request) => request.host === api.downloadHost).length;
  let store: IndexStore | undefined;
  try {
    api.requests.length = 0;
    expect((await indexVault(config)).notesIndexed).toBe(1001);
    expect(downloads()).toBe(1001);
    api.requests.length = 0;
    expect((await indexVault(config)).notesIndexed).toBe(0);
    expect(downloads()).toBe(0);
    api.set(note(999), "# Revised\n\nSynthetic garden.");
    expect((await indexVault(config)).notesIndexed).toBe(1);
    expect(downloads()).toBe(1);
    store = await IndexStore.open(getIndexPath(config));
    expect(
      (await getConfiguredNote(store, noteIdFromPath(note(999)), config))
        ?.content,
    ).toContain("Synthetic garden");
  } finally {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it.each([
  "edit",
  "replace",
  "rename",
  "move within scope",
  "move outside scope",
  "delete",
  "partial listing",
] as const)(
  "rejects a sibling batch if %s occurs during download",
  async (change) => {
    const { api, source } = make();
    api.files.clear();
    const first = "Notes/Orchard/Apple.md";
    const second = "Notes/Orchard/Pear.md";
    api.set(first, "# Apple");
    api.set(second, "# Pear");
    const observed = await source.observe();
    api.onDownload = () => {
      api.onDownload = undefined;
      if (change === "edit") {
        api.set(second, "# Plum");
      } else if (change === "replace") {
        api.files.delete(second);
        api.set(second, "# Pear");
      } else if (change === "partial listing") {
        api.partial = true;
      } else {
        const destination = {
          rename: "Notes/Garden",
          "move within scope": "Notes/Other/Orchard",
          "move outside scope": "Private/Orchard",
          delete: null,
        }[change];
        for (const [path, file] of api.files) {
          if (!path.startsWith("Notes/Orchard/")) continue;
          api.files.delete(path);
          if (destination)
            api.files.set(path.replace("Notes/Orchard", destination), file);
        }
      }
    };
    await expect(source.readObservedNotes(observed)).rejects.toMatchObject({
      code:
        change === "partial listing"
          ? "SOURCE_UNAVAILABLE"
          : expect.stringMatching(/^SOURCE_(REVISION_MISMATCH|NOT_FOUND)$/),
    });
  },
);

it("validates a sibling batch before downloading and rejects invalid Markdown bytes", async () => {
  const { api, source } = make();
  const path = "Notes/Pear.md";
  api.set(path, "# Pear");
  const observed = await source.observe();
  api.requests.length = 0;
  api.set(path, "# Plum");
  await expect(source.readObservedNotes(observed)).rejects.toMatchObject({
    code: "SOURCE_REVISION_MISMATCH",
  });
  expect(api.requests.every(({ method }) => method === "/listfolder")).toBe(
    true,
  );

  for (const invalid of [Uint8Array.of(0x80), Uint8Array.of(0)]) {
    api.setBytes(path, invalid);
    await expect(
      source.readObservedNotes(await source.observe()),
    ).rejects.toMatchObject({
      code: "SOURCE_NOT_UTF8",
    });
  }
});

it.each([
  "/",
  "Library/Vault",
  "//Vault",
  "/Vault/",
  "/Vault/../Other",
  "/Va\\ult",
  "/Vault\u0000",
])(
  "rejects invalid pCloud folder selection %j before connecting",
  (folderPath) => {
    const api = new SyntheticPCloud();
    expect(
      () =>
        new PCloudSource({
          vaultId: "synthetic",
          region: "eu",
          accessToken: "secret",
          folderPath,
          includes: ["."],
          fetch: api.fetch,
        }),
    ).toThrow(expect.objectContaining({ code: "INVALID_PATH" }));
    expect(api.requests).toHaveLength(0);
  },
);

it.each([false, true])(
  "checks an exact pCloud path, then uses its pinned ID under restricted authorization %s",
  async (restricted) => {
    const api = new SyntheticPCloud();
    const root = "Library/Example Vault";
    api.set(root + "/Notes/Apple.md", "# Apple\n");
    api.set(root + "/Notes/Private.md", "# Excluded\n");
    api.set(root + "/Private/Other.md", "# Other\n");
    api.set("Outside.md", "# Outside\n");
    if (restricted) api.restrictedFolder = root;
    const options = {
      vaultId: "synthetic",
      region: "eu" as const,
      accessToken: "secret",
      folderPath: "/" + root,
      includes: ["Notes"],
      excludes: ["Notes/Private.md"],
      fetch: api.fetch,
    };
    const unpinned = new PCloudSource(options);
    const checked = await unpinned.checkConnection();
    expect(checked).toEqual({
      region: "eu",
      folderPath: "/" + root,
      folderId: expect.stringMatching(/^[1-9]\d*$/),
      includes: ["Notes"],
      excludes: ["Notes/Private.md"],
    });
    expect(
      api.requests.map(({ method, params }) => [method, params.get("path")]),
    ).toEqual([["/listfolder", "/" + root]]);
    await expect(unpinned.observe()).rejects.toMatchObject({
      code: "SOURCE_UNAVAILABLE",
    });
    const pinned = new PCloudSource({
      ...options,
      folderId: checked.folderId,
      writesEnabled: true,
    });
    const [apple] = await pinned.observe();
    expect(apple?.path).toBe("Notes/Apple.md");
    expect(await pinned.observe()).toHaveLength(1);
    expect((await pinned.readObserved(apple!)).entry.path).toBe(
      "Notes/Apple.md",
    );
    api.requests.length = 0;
    await expect(pinned.stat("../Outside.md")).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
    await expect(
      pinned.writeNote("Private/New.md", null, new Uint8Array()),
    ).rejects.toMatchObject({ code: "SOURCE_EXCLUDED" });
    await expect(
      pinned.writeNote("Notes/Private.md", "a".repeat(64), null),
    ).rejects.toMatchObject({ code: "SOURCE_EXCLUDED" });
    expect(api.requests).toHaveLength(0);
    await pinned.writeNote(
      "Notes/New.md",
      null,
      new TextEncoder().encode("# New\n"),
    );
    expect(api.files.has(root + "/Notes/New.md")).toBe(true);

    if (!restricted) {
      api.moveFolder(root, "Library/Renamed Vault");
      await expect(pinned.stat("Notes/Apple.md")).rejects.toMatchObject({
        code: "SOURCE_NOT_FOUND",
      });
      api.moveFolder("Library/Renamed Vault", "Elsewhere/Example Vault");
      const moved = new PCloudSource({
        ...options,
        folderPath: "/Elsewhere/Example Vault",
      });
      expect((await moved.checkConnection()).folderId).toBe(checked.folderId);
      api.moveFolder("Elsewhere/Example Vault", root);
      api.removeFolder(root);
      api.set(root + "/Notes/Apple.md", "# Replacement\n");
      await expect(pinned.checkConnection()).rejects.toMatchObject({
        code: "SOURCE_REVISION_MISMATCH",
      });
      await expect(
        pinned.writeNote(
          "Notes/Apple.md",
          null,
          new TextEncoder().encode("# Wrong\n"),
        ),
      ).rejects.toMatchObject({ code: "SOURCE_REVISION_MISMATCH" });
      expect(api.files.get(root + "/Notes/Apple.md")?.text).toBe(
        "# Replacement\n",
      );
    }
    api.failure = 2003;
    await expect(pinned.checkConnection()).rejects.toMatchObject({
      code: "SOURCE_EXCLUDED",
    });
    expect(
      api.requests.every(({ params }) => params.get("folderid") !== "1"),
    ).toBe(true);
  },
);

it("keeps a new pCloud root isolated from the previous local index and cursor", async () => {
  const api = new SyntheticPCloud();
  api.set("Old/Notes/Apple.md", "# Apple\n");
  api.set("New/Notes/Pear.md", "# Pear\n");
  vi.stubGlobal("fetch", api.fetch);
  const dir = await mkdtemp(path.join(os.tmpdir(), "pcloud-selection-"));
  try {
    const config = structuredClone(DEFAULT_CONFIG);
    config.index.dir = dir;
    config.vault.pcloud = {
      region: "eu",
      folder_path: "/Old",
      access_token: "synthetic-secret",
      includes: ["Notes"],
      poll_seconds: 300,
    };
    const unpinned = config.vault.pcloud;
    const old = await checkPCloudConnection(config);
    await expect(indexVault(config)).rejects.toMatchObject({
      code: "CONFIG_INVALID",
    });
    unpinned.folder_id = old.folderId;
    await indexVault(config);
    const oldPath = getIndexPath(config);
    const oldStore = await IndexStore.open(oldPath);
    try {
      const previous = oldStore
        .getDb()
        .prepare("SELECT scope FROM pcloud_diff_baseline WHERE id=1")
        .pluck()
        .get();
      unpinned.folder_path = "/New";
      await expect(
        indexVault(config, { pcloudPoll: true }),
      ).rejects.toMatchObject({ code: "SOURCE_REVISION_MISMATCH" });
      expect(
        oldStore
          .getDb()
          .prepare("SELECT scope FROM pcloud_diff_baseline WHERE id=1")
          .pluck()
          .get(),
      ).toBe(previous);
      delete unpinned.folder_id;
      unpinned.folder_id = (await checkPCloudConnection(config)).folderId;
      expect(getIndexPath(config)).not.toBe(oldPath);
      expect(oldStore.checkStaleness(config)).toMatchObject({
        incompatible: true,
      });
      expect(await indexVault(config, { pcloudPoll: true })).toMatchObject({
        notesIndexed: 1,
      });
    } finally {
      oldStore.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("lists a whole included root once and counts direct notes by folder", async () => {
  const { api } = make();
  api.set("Notes/Nested/Pear.md", "# Pear");
  const source = new PCloudSource({
    vaultId: "synthetic",
    region: "eu",
    folderId: "1",
    accessToken: "synthetic",
    includes: ["."],
    fetch: api.fetch,
  });
  const result = await source.observeScanFolder(
    { id: "1", path: "", parentId: null },
    true,
  );
  expect(api.requests.map(({ params }) => params.get("recursive"))).toEqual([
    "1",
  ]);
  expect(result.notes).toHaveLength(2);
  expect(result.counts.get("1")).toBe(0);
  expect(result.folders.map(({ id }) => result.counts.get(id))).toEqual([1, 1]);
});

it("discards oversized recursive checkpoints and queues direct children", async () => {
  const { api, source } = make();
  for (let i = 0; i < 1280; i++)
    api.set("Notes/Nested/" + i + ".md", "# Sample");
  const root = await source.observeScanFolder(
    { id: "1", path: "", parentId: null },
    true,
  );
  const result = await source.observeScanFolder(root.folders[0]!, true);
  expect(api.requests.map(({ params }) => params.get("recursive"))).toEqual([
    null,
    "1",
    null,
  ]);
  expect(result.notes.map((n) => n.path)).toEqual(["Notes/Apple.md"]);
  expect(result.counts.has(result.folders[0]!.id)).toBe(false);
});

it.each(["truncated", "has_more"])(
  "rejects a nested %s marker without accepting a partial tree",
  async (flag) => {
    const { api } = make();
    const source = new PCloudSource({
      vaultId: "synthetic",
      region: "eu",
      folderId: "1",
      accessToken: "synthetic",
      includes: ["."],
      fetch: async (input, init) => {
        const response = await api.fetch(input, init);
        return new Response(
          (await response.text()).replace(
            '"name":"Notes"',
            '"name":"Notes","' + flag + '":true',
          ),
        );
      },
    });
    await expect(
      source.observeScanFolder({ id: "1", path: "", parentId: null }, true),
    ).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
    expect(api.requests).toHaveLength(1);
  },
);

it("retries a recursive response above 4 MiB as a direct listing", async () => {
  const { api } = make();
  const source = new PCloudSource({
    vaultId: "synthetic",
    region: "eu",
    folderId: "1",
    accessToken: "synthetic",
    includes: ["."],
    fetch: async (input, init) => {
      const response = await api.fetch(input, init);
      return api.requests.at(-1)?.params.has("recursive")
        ? new Response(new Uint8Array(4 * 1024 * 1024 + 1))
        : response;
    },
  });
  const result = await source.observeScanFolder(
    { id: "1", path: "", parentId: null },
    true,
  );
  expect(api.requests.map(({ params }) => params.get("recursive"))).toEqual([
    "1",
    null,
  ]);
  expect(result.notes).toHaveLength(0);
  expect(result.folders.map((folder) => folder.path)).toEqual(["Notes"]);
});
