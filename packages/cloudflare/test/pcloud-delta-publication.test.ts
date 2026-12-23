import { afterAll, beforeAll, expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { readFile, readdir } from "node:fs/promises";
import { SyntheticPCloud } from "../../core/test/helpers/pcloud.js";
import type { ReconciliationLog } from "../src/ingestion.js";

type Tick = {
  logs: ReconciliationLog[];
  usage: { queries: number; rowsRead: number; rowsWritten: number };
};
const admin = "a".repeat(64);
const modified = "Mon, 02 Nov 2026 00:00:00 +0000";
let bundle: string;
let mf: Miniflare;
let db: Awaited<ReturnType<Miniflare["getD1Database"]>>;
let api: SyntheticPCloud;
let onHead: (() => void) | undefined;

const sections = (topic: string, count: number, changed = -1) =>
  Array.from(
    { length: count },
    (_, i) =>
      `## Part ${i}\n\n${`${i === changed ? "zinnia" : topic} synthetic text ${i}. `.repeat(30)}`,
  ).join("\n\n");

beforeAll(async () => {
  const output = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "ts",
      contents: `
        import worker from "./test/pcloud-cron-worker.js";
        import { measured } from "./test/remote-ingestion-worker.js";
        export default {
          async fetch(request, env) {
            const meter = measured(env);
            const response = await worker.fetch(request, meter.env);
            const wrapped = new Response(response.body, response);
            wrapped.headers.set("X-Synthetic-Usage", JSON.stringify(meter.counts));
            return wrapped;
          }
        };`,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    tsconfig: "tsconfig.json",
  });
  bundle = output.outputFiles[0]!.text;
  api = new SyntheticPCloud();
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle,
      compatibilityDate: "2026-10-29",
      d1Databases: { DB: "pcloud-delta-publication" },
      outboundService: async (request) => {
        const body = await request.text();
        if (new URL(request.url).pathname === "/diff" && body.includes("last="))
          onHead?.();
        return api.fetch(request.url, { body });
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
        EXTERNAL_EMBEDDING_CONSENT: "false",
        SOURCE_PROVIDER: "pcloud",
        PCLOUD_REGION: "eu",
        PCLOUD_FOLDER_ID: "1",
        PCLOUD_ACCESS_TOKEN: "synthetic-token",
        PCLOUD_DIFF_BATCH_SECONDS: "0",
      },
    }),
  );
  db = await mf.getD1Database("DB");
  for (const file of (await readdir("migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort())
    for (const sql of (await readFile("migrations/" + file, "utf8"))
      .replace(/--[^\n]*/g, "")
      .split(";")
      .filter((s) => s.trim()))
      await db.prepare(sql).run();

  api.set("Notes/Long.md", `# Long\n\n[[Pear]]\n\n${sections("cedar", 60)}`);
  for (const name of ["A", "B", "C"])
    api.set(
      `Notes/Medium${name}.md`,
      `# Medium ${name}\n\n${sections("maple" + name, 24)}`,
    );
  api.set("Notes/Pear.md", "# Pear\n\nSynthetic pear. [[Unwritten]]\n");
  api.set("Notes/Fig.md", "---\naliases: [Sweet]\n---\n# Fig\n\nA fig.\n");
  api.set("Notes/Twin1.md", "# Twin\n\nFirst twin.\n");
  api.set("Notes/Twin2.md", "# Twin\n\nSecond twin.\n");
  api.set(
    "Notes/Linker.md",
    "# Linker\n\n[Pear](Pear.md) and [[Fig]] and [later](./Planned.md)\n",
  );
  for (let i = 0; i < 20; i++)
    api.set(`Notes/Small${i}.md`, `# Small ${i}\n\nSynthetic filler ${i}.\n`);
  await rebuild();
}, 60000);
afterAll(async () => mf?.dispose());

async function request(route: string, body?: unknown) {
  const response = await mf.dispatchFetch(
    "https://vault.example.invalid" + route,
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${admin}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  const payload = (await response.json()) as { data: any; error?: unknown };
  expect(payload.error).toBeUndefined();
  return payload.data;
}
async function tick(limit = 16): Promise<Tick> {
  const response = await mf.dispatchFetch(
    "https://vault.example.invalid/__tick",
    { headers: { "X-Synthetic-Cron-Limit": String(limit) } },
  );
  expect(response.status).toBe(200);
  return {
    logs: ((await response.json()) as Tick).logs,
    usage: JSON.parse(response.headers.get("X-Synthetic-Usage")!),
  };
}
async function rebuild() {
  let job = await request("/reindex", {});
  for (let n = 0; n < 300 && job.state !== "complete"; n++) {
    job = await request(`/jobs/${job.jobId}/advance`, {
      checkpoint: job.checkpoint,
    });
    expect(job.state).not.toBe("failed");
  }
  expect(job.state).toBe("complete");
  await markExtended();
}
/** The persisted counts and row map are genuine; only the size threshold is bypassed. */
const markExtended = () =>
  db
    .prepare(
      "INSERT OR REPLACE INTO pcloud_snapshot_sizes SELECT revision,note_count,chunk_count,entry_count,indexed_bytes,1 FROM snapshots WHERE revision=(SELECT revision FROM deployment)",
    )
    .run();
const store = () =>
  db.prepare("SELECT revision FROM deployment").first<string>("revision");
const cursor = () =>
  db.prepare("SELECT cursor FROM pcloud_diff_baseline").first<string>("cursor");
const currentJob = async () =>
  JSON.parse(
    (await db
      .prepare(
        "SELECT json_set(data,'$.state',state) AS data FROM ingestion_jobs WHERE id=(SELECT job FROM ingestion_state)",
      )
      .first<string>("data"))!,
  );

/** Apply source changes and expose them as one complete event page. */
async function change(entries: [path: string, text: string | null][]) {
  const version = await db
    .prepare(
      "SELECT object_version FROM source_observations WHERE path='Notes/Pear.md' LIMIT 1",
    )
    .first<string>("object_version");
  const events: unknown[] = [];
  for (const [path, text] of entries) {
    const before = api.files.get(path);
    if (text === null) api.files.delete(path);
    else api.set(path, text);
    const file = api.files.get(path) ?? before!;
    const head = (await (
      await api.fetch("https://eapi.pcloud.com/diff", { body: "last=0" })
    ).json()) as { diffid: number };
    events.push({
      event:
        text === null ? "deletefile" : before ? "modifyfile" : "createfile",
      diffid: head.diffid,
      time: modified,
      metadata: {
        isfolder: false,
        ismine: true,
        isshared: false,
        fileid: file.fileid,
        parentfolderid: JSON.parse(version!)[4],
        name: path.split("/").at(-1),
        ...(text === null
          ? { isdeleted: true }
          : { hash: file.hash, size: Buffer.byteLength(text), modified }),
      },
    });
  }
  api.diffPage = () => events;
}
const notesFolder = async () =>
  Number(
    JSON.parse(
      (await db
        .prepare(
          "SELECT object_version FROM source_observations WHERE path='Notes/Pear.md' LIMIT 1",
        )
        .first<string>("object_version"))!,
    )[4],
  );
/** Expose events as the newest account changes, with consecutive IDs. */
function feed(events: unknown[]) {
  const head = api.advanceHead(Math.max(1, events.length));
  api.diffPage = () =>
    events.map((event, i) => ({
      ...(event as object),
      diffid: head - events.length + 1 + i,
    }));
}
/** Run scheduled work to publication, then account for old index cleanup. */
async function publish(label: string) {
  const totals = { queries: 0, rowsRead: 0, writes: 0 };
  const started = performance.now();
  let ticks = 0;
  let last: ReconciliationLog;
  do {
    const { logs, usage } = await tick();
    last = logs.at(-1)!;
    ticks++;
    totals.queries += usage.queries;
    totals.rowsRead += usage.rowsRead;
    for (const [phase, count] of Object.entries(last.writes ?? {}))
      if (phase !== "indexCleanup") {
        expect(count.source).toBe("measured");
        if (count.source === "measured") totals.writes += count.rows;
      }
  } while (last.pcloudScan?.stopReason === "limit" && ticks < 50);
  const elapsedMs = Math.round(performance.now() - started);
  expect(last.pcloudScan?.stopReason).toBe("complete");
  const job = await currentJob();
  await markExtended();
  return {
    label,
    path: job.updatePath,
    chunks: job.chunksProcessed,
    ticks,
    ...totals,
    elapsedMs,
    transitions: last.pcloudTransitions ?? [],
  };
}
async function cleanup() {
  await db.batch([
    db.prepare(
      "UPDATE snapshots SET created=0 WHERE revision NOT IN (SELECT revision FROM deployment)",
    ),
    db.prepare(
      "UPDATE ingestion_jobs SET created=0 WHERE id IS NOT (SELECT job FROM ingestion_state)",
    ),
  ]);
  let rows = 0;
  for (let n = 0; n < 60; n++) {
    await db
      .prepare(
        "UPDATE index_cleanup_budget SET spent=0 WHERE id=1 AND spent>5000",
      )
      .run();
    const written = (await tick()).logs.at(-1)!.writes!.indexCleanup!;
    if (written.source !== "measured") throw new Error("Unmeasured cleanup");
    rows += written.rows;
    if (!written.rows) break;
  }
  return rows;
}
async function indexState() {
  const rows = async (table: string) =>
    (
      await db
        .prepare(
          `SELECT data FROM ${table} WHERE revision=(SELECT revision FROM deployment)`,
        )
        .all<{ data: string }>()
    ).results
      .map(({ data }) => {
        const row = JSON.parse(data) as Record<string, unknown>;
        return JSON.stringify(
          Object.fromEntries(
            Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)),
          ),
        );
      })
      .sort();
  const notes = await rows("indexed_notes");
  const search = [];
  for (const query of ["zinnia", "cedar", "quince", "pear", "synthetic"])
    search.push(
      (
        await request("/search", { query, mode: "lexical", limit: 20 })
      ).results.map((r: { chunkId: string }) => r.chunkId),
    );
  const links = [];
  for (const row of notes) {
    const { note_id } = JSON.parse(row);
    links.push(await request(`/links/notes/${note_id}`));
    links.push(await request(`/links/backlinks/${note_id}`));
  }
  return {
    notes,
    chunks: await rows("chunks"),
    // BM25 ties can follow row IDs, so compare membership rather than tied order.
    search: search.map((ids) => [...ids].sort()),
    links,
    broken: await request("/links/broken"),
  };
}
async function expectRebuildParity() {
  const incremental = await indexState();
  await rebuild();
  expect(incremental).toEqual(await indexState());
}

it("appends to a long note and edits several longer notes by actual change", async () => {
  await cleanup();
  const measurements = [];
  const cases: [string, [string, string][]][] = [
    [
      "append",
      [
        [
          "Notes/Long.md",
          `# Long\n\n[[Pear]]\n\n${sections("cedar", 60)}\n\n## Appendix\n\nA zinnia appendix.\n`,
        ],
      ],
    ],
    [
      "multiple",
      ["A", "B", "C"].map((name): [string, string] => [
        `Notes/Medium${name}.md`,
        `# Medium ${name}\n\n${sections("maple" + name, 24, 12)}`,
      ]),
    ],
    // Offsets move in every following chunk, but their search text is unchanged.
    [
      "offsets",
      [
        [
          "Notes/Long.md",
          `# Long\n\nA zinnia introduction. [[Pear]]\n\n${sections("cedar", 60)}\n`,
        ],
      ],
    ],
    // Near the statement limit: most of the note receives new search text.
    [
      "large",
      [
        [
          "Notes/Long.md",
          `# Long\n\nA zinnia introduction. [[Pear]]\n\n${sections("cedar", 60)
            .split("\n\n## ")
            .map((part, i) =>
              i < 45 ? part.replaceAll("cedar", "aspen") : part,
            )
            .join("\n\n## ")}\n`,
        ],
      ],
    ],
  ];
  for (const [label, edits] of cases) {
    const before = await store();
    await change(edits);
    const result = await publish(label);
    expect(result.path).toBe("incremental");
    expect(result.transitions).toEqual([]);
    if (label === "append" || label === "multiple")
      expect(result.chunks).toBeLessThan(10);
    expect(await store()).toBe(before);
    measurements.push({ ...result, cleanup: await cleanup() });
  }
  console.log("Synthetic changed-work publication", measurements);
  await expectRebuildParity();
}, 120000);

it("publishes a new note with links using rebuild-equivalent results", async () => {
  await cleanup();
  const before = await store();
  await change([
    [
      "Notes/Quince.md",
      "# Quince\n\nA quince. [[Pear]] [[Sweet]] [[Twin]] [[Absent]] [Long](Long.md) [[Quince]] [[Medlar]]\n",
    ],
    [
      "Notes/Medlar.md",
      "# Medlar\n\n[Quince](./Quince.md) [Fig](/Notes/Fig.md)\n",
    ],
  ]);
  const result = await publish("linked addition");
  expect(result.path).toBe("incremental");
  expect(result.transitions).toEqual([]);
  expect(await store()).toBe(before);
  console.log("Synthetic linked addition", {
    ...result,
    cleanup: await cleanup(),
  });
  const row = await db
    .prepare(
      "SELECT data FROM indexed_notes WHERE revision=? AND path='Notes/Quince.md'",
    )
    .bind(before)
    .first<string>("data");
  const links = JSON.parse(JSON.parse(row!).links_json) as {
    target: string;
    resolved: string | null;
  }[];
  expect(links.filter((l) => !l.resolved).map((l) => l.target)).toEqual([
    "Twin",
    "Absent",
  ]);
  await expectRebuildParity();
}, 120000);

it.each([
  ["an unresolved link", "Notes/Unwritten.md", "# Draft\n\n[[Pear]]\n"],
  [
    "an unresolved Markdown path",
    "Notes/Planned.md",
    "# Drafted\n\n[[Pear]]\n",
  ],
  [
    "a unique alias",
    "Notes/Other.md",
    "---\naliases: [Fig]\n---\n# Other\n\n[[Pear]]\n",
  ],
])(
  "uses a complete scan when an added note affects %s",
  async (_, path, text) => {
    await change([[path, text]]);
    const result = await publish("affected links");
    expect(result.transitions).toEqual([
      {
        from: "selective",
        to: "scan",
        stage: "delta_prepare",
        code: "LINK_TARGET_AFFECTED",
      },
      {
        from: "scan",
        to: "rebuild",
        stage: "planning",
        code: "MEMBERSHIP_CHANGED",
      },
    ]);
    await expectRebuildParity();
  },
  120000,
);

it("keeps the publication and cursor when a source changes just before publication", async () => {
  const before = { store: await store(), cursor: await cursor() };
  const publications = await db.prepare("SELECT * FROM publications").all();
  await change([["Notes/Late.md", "# Late\n\nA late nectarine. [[Pear]]\n"]]);
  let reads = 0;
  // Detection, admission and validation each confirm the account head.
  onHead = () => {
    if (++reads === 4)
      api.set("Notes/Later.md", "# Late\n\nConcurrent synthetic note.\n");
  };
  const { logs } = await tick(8);
  onHead = undefined;
  expect(logs.at(-1)).toMatchObject({
    pcloudScan: { stopReason: "limit" },
    pcloudTransitions: [
      {
        from: "selective",
        to: "scan",
        stage: "publishing",
        code: "SOURCE_CHANGED",
      },
    ],
  });
  expect({ store: await store(), cursor: await cursor() }).toEqual(before);
  expect(
    (await db.prepare("SELECT * FROM publications").all()).results,
  ).toEqual(publications.results);
  expect(
    (await request("/search", { query: "nectarine", mode: "lexical" })).results,
  ).toEqual([]);
  const result = await publish("late change");
  // The first decision remains visible after later ticks add another.
  expect(result.transitions.map(({ stage, code }) => [stage, code])).toEqual([
    ["publishing", "SOURCE_CHANGED"],
    ["planning", "MEMBERSHIP_CHANGED"],
  ]);
  await expectRebuildParity();
}, 120000);

it("logs numeric budget transitions without source content or extra writes", async () => {
  const fits = `# Long\n\n[[Pear]]\n\n${sections("secretmarker", 60)}`;
  await change([["Notes/Long.md", fits]]);
  const { logs } = await tick(8);
  const log = logs.at(-1)!;
  expect(log.pcloudScan?.stopReason).toBe("limit");
  expect(log.pcloudTransitions).toEqual([
    {
      from: "selective",
      to: "scan",
      stage: "delta_prepare",
      code: "STATEMENT_LIMIT",
      observed: expect.any(Number),
      limit: 256,
    },
  ]);
  const result = await publish("statement limit");
  expect(
    result.transitions.map(({ from, to, code }) => [from, to, code]),
  ).toEqual([
    ["selective", "scan", "STATEMENT_LIMIT"],
    ["scan", "rebuild", "STATEMENT_LIMIT"],
  ]);
  const text = JSON.stringify([logs, result.transitions]);
  for (const secret of [
    "secretmarker",
    "Long",
    "Notes",
    "Pear",
    "synthetic-token",
    String(api.files.get("Notes/Long.md")!.fileid) + '"',
  ])
    expect(text).not.toContain(secret);
  const nine = Array.from({ length: 9 }, (_, i): [string, string] => [
    `Notes/Small${i}.md`,
    `# Small ${i}\n\nRevised filler ${i}.\n`,
  ]);
  await change(nine);
  expect((await publish("file limit")).transitions).toEqual([
    {
      from: "selective",
      to: "scan",
      stage: "detection",
      code: "FILE_LIMIT",
      observed: 9,
      limit: 8,
    },
    {
      from: "scan",
      to: "rebuild",
      stage: "planning",
      code: "FILE_LIMIT",
      observed: 9,
      limit: 8,
    },
  ]);
  const unchanged = (await tick()).logs.at(-1)!;
  expect(unchanged.sync?.result).toBe("unchanged");
  expect(unchanged.pcloudTransitions).toBeUndefined();
  expect(unchanged.writes?.detection).toEqual({ source: "measured", rows: 0 });
  expect(unchanged.writes?.ingestion).toEqual({ source: "measured", rows: 0 });
}, 120000);

const linksOf = async (path: string) => {
  const data = await db
    .prepare(
      "SELECT data FROM indexed_notes WHERE revision=(SELECT revision FROM deployment) AND path=?",
    )
    .bind(path)
    .first<string>("data");
  return (
    JSON.parse(JSON.parse(data!).links_json) as {
      target: string;
      resolved: string | null;
    }[]
  ).map((link) => [link.target, link.resolved !== null]);
};
/** Leave the selective path so the next delta is planned from a complete scan. */
const expireBaseline = () =>
  db.prepare("UPDATE pcloud_diff_baseline SET captured_at=0").run();

it.each(["selective", "complete scan"])(
  "publishes link edits in existing notes in place (%s)",
  async (mode) => {
    const scan = mode !== "selective";
    // Both observation modes start from the same published notes.
    for (const [path, text] of [
      ["Notes/Quince.md", "# Quince\n\nA quince. [[Absent]]\n"],
      ["Notes/Linker.md", "# Linker\n\n[Pear](Pear.md) and [[Twin]]\n"],
      ["Notes/Small1.md", "# Small 1\n\nPlain filler.\n"],
      ["Notes/Small2.md", "# Small 2\n\n[[Pear]] [Long](Long.md)\n"],
    ] as const)
      api.set(path, text);
    await rebuild();
    await cleanup();
    const cases: [string, [string, string][], [string, boolean][]][] = [
      [
        "add one link",
        [
          [
            "Notes/Linker.md",
            "# Linker\n\n[Pear](Pear.md) and [[Twin]] and [[Quince]]\n",
          ],
        ],
        [
          ["Twin", false],
          ["Quince", true],
          ["Pear", true],
        ],
      ],
      [
        "add, change and remove links in three notes",
        [
          [
            "Notes/Linker.md",
            "# Linker\n\n[[Linker]] [[Twin]] [[Nowhere]] [Self](./Linker.md) [Gone](Gone.md) [Fig](/Notes/Fig.md) [[Small 1]]\n",
          ],
          ["Notes/Small1.md", "# Small 1\n\n[[Linker]] [[Small 2]]\n"],
          ["Notes/Small2.md", "# Small 2\n\nPlain filler.\n"],
        ],
        [
          ["Linker", true],
          ["Twin", false],
          ["Nowhere", false],
          ["Small 1", true],
          ["Linker", true],
          ["Gone", false],
          ["Fig", true],
        ],
      ],
    ];
    for (const [label, edits, links] of cases) {
      const before = await store();
      if (scan) await expireBaseline();
      await change(edits);
      const result = await publish(label);
      console.log("Synthetic link edit", {
        mode,
        ...result,
        cleanup: await cleanup(),
      });
      expect(result.path).toBe("incremental");
      expect(result.transitions.map(({ to, code }) => [to, code])).toEqual(
        scan ? [["scan", "BASELINE_EXPIRED"]] : [],
      );
      expect(await store()).toBe(before);
      const sorted = (value: unknown[]) =>
        value.map((v) => JSON.stringify(v)).sort();
      expect(sorted(await linksOf("Notes/Linker.md"))).toEqual(sorted(links));
    }
    expect(await linksOf("Notes/Small2.md")).toEqual([]);
    await expectRebuildParity();
  },
  120000,
);

it("resolves link edits against targets added or removed in the same batch", async () => {
  const steps: [[string, string | null][], [string, boolean][]][] = [
    // The unique name of the added note resolves; the shared name does not.
    [
      [
        ["Notes/Linker.md", "# Linker\n\n[[Damson]] [[Plum]]\n"],
        ["Notes/Damson.md", "# Damson\n\nA damson.\n"],
        ["Notes/PlumA.md", "# Plum\n\nFirst plum.\n"],
        ["Notes/PlumB.md", "# Plum\n\nSecond plum.\n"],
      ],
      [
        ["Damson", true],
        ["Plum", false],
      ],
    ],
    // Removing one candidate makes the shared name unique.
    [
      [
        ["Notes/Linker.md", "# Linker\n\n[[Damson]] [[Plum]] [[Pear]]\n"],
        ["Notes/PlumB.md", null],
      ],
      [
        ["Damson", true],
        ["Plum", true],
        ["Pear", true],
      ],
    ],
    // One removed target is no longer linked, the other becomes unresolved.
    [
      [
        ["Notes/Linker.md", "# Linker\n\n[[Plum]]\n"],
        ["Notes/PlumA.md", null],
        ["Notes/Damson.md", null],
      ],
      [["Plum", false]],
    ],
  ];
  for (const [edits, links] of steps) {
    const before = await store();
    await change(edits);
    const result = await publish("membership and links");
    expect(result).toMatchObject({ path: "incremental", transitions: [] });
    expect(await store()).toBe(before);
    expect(await linksOf("Notes/Linker.md")).toEqual(links);
    await expectRebuildParity();
  }
}, 120000);

it("falls back when a link edit exceeds its limit or its batch affects another note", async () => {
  const many = Array.from({ length: 257 }, (_, i) => `[[Missing ${i}]]`);
  const cases: [[string, string][], object][] = [
    [
      [["Notes/Linker.md", `# Linker\n\n${many.join(" ")}\n`]],
      { code: "LINK_LOOKUP_LIMIT", observed: 257, limit: 256 },
    ],
    // Quince keeps an unresolved link to the added name.
    [
      [
        ["Notes/Linker.md", "# Linker\n\n[[Absent]]\n"],
        ["Notes/Absent.md", "# Absent\n\nNow present.\n"],
      ],
      { code: "LINK_TARGET_AFFECTED" },
    ],
    [
      [["Notes/Linker.md", "# Relinked\n\n[[Pear]]\n"]],
      { code: "LINK_INPUT_CHANGED" },
    ],
  ];
  for (const [edits, reason] of cases) {
    const before = { store: await store(), cursor: await cursor() };
    await change(edits);
    const { logs } = await tick(8);
    expect(logs.at(-1)!.pcloudTransitions).toEqual([
      { from: "selective", to: "scan", stage: "delta_prepare", ...reason },
    ]);
    expect({ store: await store(), cursor: await cursor() }).toEqual(before);
    const result = await publish("link fallback");
    expect(result.transitions.at(-1)).toMatchObject({ to: "rebuild" });
    await expectRebuildParity();
  }
}, 120000);

it("keeps the previous links when an edited source changes just before publication", async () => {
  const before = {
    store: await store(),
    cursor: await cursor(),
    links: await linksOf("Notes/Linker.md"),
  };
  await change([["Notes/Linker.md", "# Relinked\n\n[[Quince]]\n"]]);
  let reads = 0;
  onHead = () => {
    if (++reads === 4)
      api.set("Notes/Linker.md", "# Relinked\n\n[[Medlar]] [[Quince]]\n");
  };
  const { logs } = await tick(8);
  onHead = undefined;
  expect(logs.at(-1)!.pcloudTransitions).toEqual([
    {
      from: "selective",
      to: "scan",
      stage: "publishing",
      code: "SOURCE_CHANGED",
    },
  ]);
  expect({
    store: await store(),
    cursor: await cursor(),
    links: await linksOf("Notes/Linker.md"),
  }).toEqual(before);
  await publish("late link change");
  expect(await linksOf("Notes/Linker.md")).toEqual([
    ["Medlar", true],
    ["Quince", true],
  ]);
  await expectRebuildParity();
}, 120000);

const verifiedAt = () =>
  db
    .prepare("SELECT full_verified_at FROM ingestion_state")
    .first<number>("full_verified_at");
const expired = {
  from: "selective",
  to: "scan",
  stage: "detection",
  code: "BASELINE_EXPIRED",
};

it.each<[string, [string, string | null][]]>([
  ["edit", [["Notes/Small0.md", "# Small 0\n\nAn edited kumquat.\n"]]],
  ["addition", [["Notes/Extra.md", "# Extra\n\nAn added kumquat.\n"]]],
  ["deletion", [["Notes/Extra.md", null]]],
])(
  "finishes an unchanged complete scan without a rebuild after a selective %s (#135)",
  async (label, entries) => {
    await change(entries);
    expect(await publish(label)).toMatchObject({
      path: "incremental",
      transitions: [],
    });
    const active = await store();
    const publications = await db.prepare("SELECT * FROM publications").all();

    // The second scan compares complete signatures.
    for (let n = 0; n < 2; n++) {
      await expireBaseline();
      await db.prepare("UPDATE ingestion_state SET full_verified_at=0").run();
      expect((await publish("verification")).transitions).toEqual([expired]);
      expect(await store()).toBe(active);
      expect(
        (await db.prepare("SELECT * FROM publications").all()).results,
      ).toEqual(publications.results);
      expect(await verifiedAt()).toBeGreaterThan(0);
      expect(
        await db
          .prepare("SELECT captured_at FROM pcloud_diff_baseline")
          .first<number>("captured_at"),
      ).toBeGreaterThan(0);
    }
    await expectRebuildParity();
  },
  120000,
);

it("rebuilds after a selective update when the policy or sources differ (#135)", async () => {
  const active = async (text: string) => {
    await change([["Notes/Small1.md", `# Small 1\n\n${text}\n`]]);
    expect((await publish("edit")).path).toBe("incremental");
    await expireBaseline();
    return store();
  };
  // Another policy, and the format that did not record one.
  for (const signature of [
    `pcloud-selective-v2:${"0".repeat(64)}:${"1".repeat(64)}`,
    "2".repeat(64),
  ]) {
    const before = await active(`Policy ${signature.length}.`);
    await db
      .prepare("UPDATE ingestion_state SET signature=?")
      .bind(signature)
      .run();
    expect((await publish("policy")).transitions).toEqual([
      expired,
      {
        from: "scan",
        to: "rebuild",
        stage: "planning",
        code: "VERSION_MISMATCH",
      },
    ]);
    expect(await store()).not.toBe(before);
  }
  const before = await active("Membership.");
  api.files.delete("Notes/Small2.md");
  expect((await publish("removed")).transitions.at(-1)).toMatchObject({
    to: "rebuild",
    code: "MEMBERSHIP_CHANGED",
  });
  expect(await store()).not.toBe(before);
}, 120000);

it("logs fixed reasons for unusable change pages and cursor failures (#139)", async () => {
  const secret = "secret-folder-name";
  const folderid = await notesFolder();
  const metadata = {
    isfolder: false,
    ismine: true,
    isshared: false,
    fileid: 987654321,
    parentfolderid: folderid,
    name: `${secret}.md`,
    hash: "1",
    size: 1,
    modified,
  };
  const page = (count: number, overrides: object = {}, event = "modifyfile") =>
    Array.from({ length: count }, () => ({
      event,
      time: modified,
      metadata: { ...metadata, ...overrides },
    }));
  const cases: [unknown[], object][] = [
    [
      page(1, { isfolder: true, folderid }, "createfolder"),
      { code: "EVENTS_UNSUPPORTED" },
    ],
    [
      page(1, { size: 3 * 1024 * 1024 }),
      {
        code: "EVENTS_UNSUPPORTED",
        observed: 3 * 1024 * 1024,
        limit: 2 * 1024 * 1024,
      },
    ],
    [
      page(1001, { parentfolderid: 987654322 }),
      { code: "DIFF_EVENT_LIMIT", observed: 1001, limit: 1000 },
    ],
    [
      page(1, { padding: "x".repeat(512 * 1024) }),
      {
        code: "DIFF_RESPONSE_LIMIT",
        observed: 512 * 1024 + 1,
        limit: 512 * 1024,
      },
    ],
    [page(1, { fileid: "invalid" }), { code: "DIFF_INVALID" }],
  ];
  const logged: unknown[] = [];
  const reason = async () => {
    const { transitions } = await publish("reason");
    logged.push(transitions);
    return transitions[0];
  };
  for (const [events, expected] of cases) {
    feed(events);
    expect(await reason()).toEqual({
      from: "selective",
      to: "scan",
      stage: "detection",
      ...expected,
    });
  }
  const attempts = (value: number) =>
    db
      .prepare(
        "INSERT INTO pcloud_diff_retry SELECT 1,scope,'temporary_failure',?,0 FROM pcloud_diff_baseline WHERE true ON CONFLICT(id) DO UPDATE SET attempts=excluded.attempts,retry_at=0",
      )
      .bind(value)
      .run();
  for (const [result, code] of [
    [2096, "DIFF_PERMISSION_DENIED"],
    [4000, "DIFF_RATE_LIMITED"],
    [5000, "DIFF_PROVIDER_ERROR"],
    [9999, "DIFF_INVALID"],
  ] as const) {
    api.diffError = result;
    if (result !== 2096) await attempts(2);
    expect(await reason()).toMatchObject({ code });
    await db.prepare("UPDATE pcloud_diff_retry SET retry_at=0").run();
    // A temporary failure is read again. A permission failure is not.
    expect(await reason()).toMatchObject({
      code: result === 2096 ? "DIFF_RETRY" : code,
    });
    api.diffError = null;
    await rebuild();
  }
  const text = JSON.stringify(logged);
  for (const value of [secret, "98765432", "synthetic-token"])
    expect(text).not.toContain(value);
}, 120000);

it("does not scan for short cursor outages while the cursor is unchanged (#137)", async () => {
  await rebuild();
  const job = () =>
    db.prepare("SELECT job FROM ingestion_state").first<string>("job");
  const retry = () =>
    db
      .prepare("SELECT reason,attempts,retry_at FROM pcloud_diff_retry")
      .first<{ reason: string; attempts: number; retry_at: number }>();
  const elapse = () =>
    db.prepare("UPDATE pcloud_diff_retry SET retry_at=0").run();
  const detect = async () => {
    api.requests.length = 0;
    const log = (await tick()).logs.at(-1)!;
    return {
      log,
      rows: log.writes!.detection,
      scanned: api.requests.some(({ method }) => method === "/listfolder"),
    };
  };
  const before = { job: await job(), cursor: await cursor() };
  api.diffError = 5000;
  for (const attempt of [1, 2]) {
    const failed = await detect();
    expect(failed).toMatchObject({
      scanned: false,
      rows: { source: "measured", rows: 1 },
      log: {
        sync: { reason: "diff_unavailable", result: "deferred" },
        pcloudDeferral: { code: "DIFF_PROVIDER_ERROR" },
      },
    });
    expect(failed.log.pcloudTransitions).toBeUndefined();
    expect((await retry())!.attempts).toBe(attempt);
    // Waiting neither calls the provider nor writes.
    const waiting = await detect();
    expect(waiting.rows).toEqual({ source: "measured", rows: 0 });
    expect(waiting.log.pcloudDeferral).toBeUndefined();
    expect(api.requests).toHaveLength(0);
    expect(waiting.log.verification!.nextDueAt).toMatchObject({
      time: expect.any(Number),
    });
    await elapse();
  }
  api.diffError = null;
  expect(await detect()).toMatchObject({
    scanned: false,
    rows: { source: "measured", rows: 1 },
    log: { sync: { reason: "no_changes", result: "unchanged" } },
  });
  expect(await retry()).toBeNull();
  expect({ job: await job(), cursor: await cursor() }).toEqual(before);

  // An advanced cursor uses the change page after an outage.
  api.diffError = 5000;
  await detect();
  await elapse();
  api.diffError = null;
  await change([["Notes/Small3.md", "# Small 3\n\nA late tangerine.\n"]]);
  expect(await publish("after outage")).toMatchObject({
    path: "incremental",
    transitions: [],
  });
  expect(await retry()).toBeNull();

  // Persistent failure scans once. The kept cursor then avoids another scan.
  api.diffError = 5000;
  for (let n = 0; n < 2; n++) {
    await detect();
    await elapse();
  }
  await db.prepare("UPDATE ingestion_state SET full_verified_at=0").run();
  expect((await publish("persistent")).transitions[0]).toMatchObject({
    code: "DIFF_PROVIDER_ERROR",
  });
  expect(await verifiedAt()).toBeGreaterThan(0);
  expect((await retry())!.attempts).toBe(3);
  await elapse();
  api.diffError = null;
  expect(await detect()).toMatchObject({
    scanned: false,
    log: { sync: { result: "unchanged" } },
  });
  expect(await retry()).toBeNull();
  await expectRebuildParity();
}, 120000);

it("advances past cancelled events without a complete scan (#143)", async () => {
  await rebuild();
  const outside = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      event: "modifyfile",
      time: modified,
      metadata: {
        isfolder: false,
        ismine: true,
        isshared: false,
        fileid: 730000 + i,
        parentfolderid: 740000,
        name: "outside.bin",
        hash: "1",
        size: 1,
        modified,
      },
    }));
  const active = await store();
  // An empty list, a short page, a later page, and a full page before an empty one.
  for (const [count, pages] of [
    [1, 1],
    [3, 1],
    [250, 2],
    [201, 2],
  ] as const) {
    feed(outside(count));
    const head = api.advanceHead(0);
    api.cancelledDiffs.add(head);
    api.requests.length = 0;
    expect((await tick()).logs.at(-1)).toMatchObject({
      sync: { reason: "outside_scope", result: "unchanged" },
    });
    expect(
      api.requests.filter(({ params }) => params.has("diffid")),
    ).toHaveLength(pages);
    expect(await cursor()).toBe(String(head));
    expect(await store()).toBe(active);
  }
  // A note change listed before the omitted head is still published.
  await change([["Notes/Small3.md", "# Small 3\n\nAn edited quince.\n"]]);
  const head = api.advanceHead(1);
  api.cancelledDiffs.add(head);
  expect(await publish("cancelled head")).toMatchObject({
    path: "incremental",
    transitions: [],
  });
  expect(await cursor()).toBe(String(head));
  await expectRebuildParity();
}, 120000);

it("ignores outside changes of any number, size or type (#138)", async () => {
  await rebuild();
  // Pending index cleanup would add queries to the measured ticks.
  await cleanup();
  const folderid = await notesFolder();
  const event = (event: string, overrides: object = {}) => ({
    event,
    time: modified,
    metadata: {
      isfolder: event.endsWith("folder"),
      ismine: true,
      isshared: false,
      folderid: 700001,
      fileid: 700002,
      parentfolderid: 700003,
      name: "private-outside-name.zip",
      hash: "1",
      size: 5 * 1024 ** 3,
      modified,
      ...overrides,
    },
  });
  const detect = async () => {
    api.requests.length = 0;
    const { logs, usage } = await tick();
    return {
      log: logs.at(-1)!,
      usage,
      lists: api.requests.filter(({ method }) => method === "/listfolder"),
    };
  };
  const state = async () => ({
    store: await store(),
    job: await db
      .prepare("SELECT job FROM ingestion_state")
      .first<string>("job"),
    baseline: await db
      .prepare("SELECT captured_at FROM pcloud_diff_baseline")
      .first<number>("captured_at"),
  });
  const before = await state();
  const outside = [
    event("createfolder"),
    event("modifyfolder", { folderid: 700004, parentfolderid: 0 }),
    event("deletefolder"),
    event("modifyfile", { isshared: true, deletedfileid: 700005 }),
    event("deletefile", { encrypted: true }),
    ...Array.from({ length: 600 }, (_, i) =>
      event("modifyfile", {
        fileid: 710000 + (i >> 1),
        parentfolderid: 720000 + (i % 2),
      }),
    ),
  ];
  const queries: number[] = [];
  const rowsRead: number[] = [];
  for (const events of [outside.slice(3, 5), outside]) {
    feed(events);
    const { log, usage, lists } = await detect();
    expect(log).toMatchObject({
      sync: { reason: "outside_scope", result: "unchanged" },
      writes: { detection: { source: "measured", rows: 1 } },
    });
    expect(log.pcloudTransitions).toBeUndefined();
    expect(lists.map(({ params }) => params.has("nofiles"))).toEqual([true]);
    expect(JSON.stringify(log)).not.toMatch(/private-outside|7[012]000/);
    queries.push(usage.queries);
    rowsRead.push(usage.rowsRead);
  }
  // Lookups of the 300 added identities use an index. Reading every note for
  // each of them would exceed 8,000 rows.
  expect(rowsRead[1]! - rowsRead[0]!).toBeLessThan(1000);
  // One more query reads all indexed folders. Event counts add none.
  expect(queries[1]! - queries[0]!).toBeLessThanOrEqual(1);
  expect(await state()).toEqual(before);
  expect(await cursor()).toBe(String(api.advanceHead(0)));

  // Later outside activity does not turn the skipped page into a scan.
  feed(outside.slice(0, 5));
  let reads = 0;
  onHead = () => {
    if (++reads === 2) api.advanceHead(1);
  };
  const seen = api.advanceHead(0);
  expect((await detect()).log.sync).toMatchObject({ reason: "outside_scope" });
  onHead = undefined;
  expect(await cursor()).toBe(String(seen));
  feed([event("modifyfile")]);
  expect((await detect()).log.sync).toMatchObject({ reason: "outside_scope" });

  // A mixed page still publishes its note change in place.
  await change([["Notes/Small4.md", "# Small 4\n\nA mixed persimmon.\n"]]);
  const notes = api.diffPage!(0);
  feed([...outside, ...notes, event("createfolder")]);
  expect(await publish("mixed")).toMatchObject({
    path: "incremental",
    transitions: [],
  });
  expect((await state()).store).toBe(before.store);
  expect(
    (await request("/search", { query: "persimmon", mode: "lexical" })).results,
  ).toHaveLength(1);

  // Changes to vault folders, and moves in either direction, still scan.
  const pear = api.files.get("Notes/Pear.md")!.fileid;
  for (const events of [
    [event("modifyfolder", { folderid })],
    [event("createfolder", { parentfolderid: folderid })],
    [event("deletefolder", { parentfolderid: 1 })],
    [event("modifyfile", { fileid: pear, name: "Pear.md", size: 1 })],
    [
      event("modifyfile", { size: 1 }),
      event("modifyfile", { size: 1, parentfolderid: folderid, name: "In.md" }),
    ],
  ]) {
    feed(events);
    expect((await publish("vault change")).transitions[0]).toMatchObject({
      code: "EVENTS_UNSUPPORTED",
    });
  }
  const persisted = JSON.stringify(
    await Promise.all(
      ["ingestion_jobs", "pcloud_diff_baseline", "ingestion_state"].map(
        async (table) =>
          (await db.prepare(`SELECT * FROM ${table}`).all()).results,
      ),
    ),
  );
  expect(persisted).not.toMatch(/private-outside|7[012]000\d/);
  await expectRebuildParity();
}, 120000);
