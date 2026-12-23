import { afterEach, expect, it, vi } from "vitest";
import {
  schedulePCloudDiffRetry,
  type PCloudDiffRetry,
} from "@vault-agent/core/portable";
import type { Env } from "../src/config.js";
import { pcloudSource } from "../src/source.js";
import {
  capturePCloudDiffBaseline,
  pcloudDiffBaselineStatements,
  probePCloudDiff,
  type PCloudDiffBaseline,
} from "../src/pcloud-diff.js";

const policy = "synthetic-policy";
const vaultId = "11111111-1111-4111-8111-111111111111";
const credential = "synthetic-token";
const day = 24 * 60 * 60 * 1000;
const deadline = () => Date.now() + 1000;

function fixture() {
  const state = {
    baseline: null as PCloudDiffBaseline | null,
    retry: null as PCloudDiffRetry | null,
    epoch: 1,
  };
  const prepare = vi.fn((sql: string) => ({
    async first() {
      if (sql.includes("FROM pcloud_diff_retry")) return state.retry;
      if (sql.includes("FROM pcloud_diff_baseline")) return state.baseline;
      if (sql.includes("FROM sqlite_master"))
        return { table: "r2_mutation_meta" };
      if (sql.includes("FROM r2_mutation_meta")) return { epoch: state.epoch };
      throw new Error("Unexpected D1 read");
    },
    bind: vi.fn(),
  }));
  const env = {
    DB: { prepare },
    SOURCE_PROVIDER: "pcloud",
    VAULT_ID: vaultId,
    PCLOUD_REGION: "eu",
    PCLOUD_FOLDER_ID: "1",
    PCLOUD_ACCESS_TOKEN: credential,
    INCLUDE_PATHS: '["Notes"]',
    EXCLUDE_PATHS: "[]",
  } as unknown as Env;
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(
      async () => new Response('{"result":0,"diffid":18446744073709551615}'),
    );
  vi.stubGlobal("fetch", fetch);
  return { env, state, fetch, prepare };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("captures only the full-width account head and checks equality without altering the baseline", async () => {
  const { env, state, fetch, prepare } = fixture();
  expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
    result: "changed",
    pages: 0,
  });
  state.baseline = (await capturePCloudDiffBaseline(env, policy)).baseline;
  expect(state.baseline).toEqual({
    cursor: "18446744073709551615",
    scope: expect.stringMatching(/^[a-f0-9]{64}$/),
    captured_at: expect.any(Number),
  });
  expect(await probePCloudDiff(env, policy, deadline())).toEqual({
    result: "unchanged",
    reason: "head_unchanged",
    pages: 1,
    files: 0,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetch.mock.calls) {
    expect(url).toBe("https://eapi.pcloud.com/diff");
    expect(init).toMatchObject({ method: "POST", redirect: "manual" });
    const params = new URLSearchParams(String(init?.body));
    expect(params.get("last")).toBe("0");
    expect(params.get("access_token")).toBe(credential);
    for (const param of ["diffid", "after", "block"])
      expect(params.has(param)).toBe(false);
  }
  expect(prepare.mock.calls.every(([sql]) => sql.startsWith("SELECT"))).toBe(
    true,
  );
});

it("reconciles on head advance or rewind and defers unusable responses and provider errors", async () => {
  const { env, state, fetch } = fixture();
  fetch.mockResolvedValueOnce(
    Response.json({ result: 0, diffid: 25, entries: [] }),
  );
  state.baseline = (await capturePCloudDiffBaseline(env, policy)).baseline;
  fetch.mockResolvedValueOnce(Response.json({ result: 0, diffid: 26 }));
  expect(await probePCloudDiff(env, policy, deadline())).toEqual({
    result: "changed",
    pages: 1,
    files: 0,
    nextHead: "26",
    reason: "head_changed",
  });
  const responses = [
    Response.json({ result: 0, diffid: 0 }),
    Response.json({ result: 0, diffid: 25, has_more: true }),
    Response.json({
      result: 0,
      diffid: 25,
      entries: [{ path: "unrelated-account-content" }],
    }),
    Response.json({ result: 0, diffid: "00025" }),
    Response.json({ result: 0, diffid: 25, padded: "x".repeat(16 * 1024) }),
    Response.json({ result: 2000, error: "synthetic provider detail" }),
    new Response(null, { status: 429 }),
    new Response(null, { status: 501 }),
    new Response("invalid JSON"),
  ];
  for (const [index, response] of responses.entries()) {
    fetch.mockResolvedValueOnce(response);
    expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
      // Only a rewound cursor and the authentication failure need a scan now.
      result: [0, 5].includes(index) ? "changed" : "deferred",
      pages: 1,
      files: 0,
    });
  }
  expect(state.baseline?.cursor).toBe("25");
  fetch.mockResolvedValueOnce(new Response(null, { status: 501 }));
  expect(await capturePCloudDiffBaseline(env, policy)).toMatchObject({
    baseline: null,
    failure: { reason: "temporary_failure" },
  });
});

it("accepts a complete modification page and rejects membership or ambiguous evidence", async () => {
  const { env, fetch } = fixture();
  const time = "Mon, 02 Nov 2026 00:00:00 +0000";
  const event = {
    diffid: 30,
    event: "modifyfile",
    time,
    metadata: {
      name: "Note.md",
      isfolder: false,
      ismine: true,
      isshared: false,
      fileid: 12,
      parentfolderid: 5,
      hash: "18446744073709551615",
      size: 3,
      modified: time,
    },
  };
  const source = pcloudSource(env);
  fetch.mockResolvedValueOnce(
    Response.json({ result: 0, diffid: 30, entries: [event] }),
  );
  expect(await source.readDiffEvents("25", "30")).toMatchObject([
    {
      fileId: "12",
      parentId: "5",
      name: "Note.md",
      version: expect.stringContaining(event.metadata.hash),
    },
  ]);
  expect(
    new URLSearchParams(String(fetch.mock.calls[0]![1]?.body)).get("diffid"),
  ).toBe("25");
  fetch.mockResolvedValueOnce(
    Response.json({
      result: 0,
      diffid: 30,
      entries: [
        {
          ...event,
          event: "deletefile",
          metadata: { ...event.metadata, isdeleted: true },
        },
      ],
    }),
  );
  expect(await source.readDiffEvents("25", "30")).toEqual([
    { action: "delete", fileId: "12", parentId: "5", name: "Note.md" },
  ]);
  // Usable only to place the event, never as an eligible note change.
  for (const metadata of [
    { deletedfileid: 13 },
    { isshared: true },
    { encrypted: true },
    { name: "a/b" },
    { size: 3 * 1024 * 1024 },
  ]) {
    fetch.mockResolvedValueOnce(
      Response.json({
        result: 0,
        diffid: 30,
        entries: [{ ...event, metadata: { ...event.metadata, ...metadata } }],
      }),
    );
    expect(await source.readDiffEvents("25", "30")).toMatchObject([
      { action: "unsupported", fileId: "12", parentId: "5" },
    ]);
  }
  // Events after the sampled head are left for the next check.
  fetch.mockResolvedValueOnce(
    Response.json({
      result: 0,
      diffid: 31,
      entries: [event, { ...event, diffid: 31 }],
    }),
  );
  expect(await source.readDiffEvents("25", "30")).toHaveLength(1);
  // The event at the sampled head may be left out (#143).
  for (const [diffid, ids] of [
    [30, [29]],
    [31, [29]],
    [31, [29, 31]],
    [30, []],
    [31, []],
  ] as const) {
    const entries = ids.map((diffid) => ({ ...event, diffid }));
    fetch.mockResolvedValueOnce(Response.json({ result: 0, diffid, entries }));
    expect(await source.readDiffEvents("25", "30")).toHaveLength(
      ids.filter((id) => id <= 30).length,
    );
  }
  for (const payload of [
    { diffid: 29, entries: [{ ...event, diffid: 29 }] },
    { diffid: 29, entries: [] },
    { diffid: 29, entries: [event] },
    { diffid: 30, entries: [{ ...event, diffid: 31 }] },
    { entries: [] },
    { diffid: 30 },
    { diffid: 30, entries: [event], has_more: true },
    { diffid: 30, entries: [], truncated: true },
    { diffid: 30, entries: [event, event] },
    { diffid: 30, entries: [{ ...event, diffid: 25 }] },
  ]) {
    fetch.mockResolvedValueOnce(Response.json({ result: 0, ...payload }));
    await expect(source.readDiffEvents("25", "30")).rejects.toMatchObject({
      code: "SOURCE_UNAVAILABLE",
    });
  }
});

it("defers a short run of temporary cursor failures before scanning (#137)", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { env, state, fetch } = fixture();
  const ok = () => Response.json({ result: 0, diffid: 25 });
  const down = (headers?: HeadersInit) =>
    new Response(null, { status: 503, headers });
  const probe = () => probePCloudDiff(env, policy, deadline());
  const fail = async (response = down()) => {
    fetch.mockResolvedValueOnce(response);
    const result = await probe();
    state.retry = schedulePCloudDiffRetry(result.failure!);
    return result;
  };
  fetch.mockResolvedValueOnce(ok());
  state.baseline = (await capturePCloudDiffBaseline(env, policy)).baseline;
  const captured = state.baseline!.captured_at;

  // One failure, no request while waiting, then an unchanged cursor.
  expect(await fail()).toMatchObject({
    result: "deferred",
    reason: "temporary_failure",
    retryAt: Date.now() + 60_000,
  });
  const calls = fetch.mock.calls.length;
  expect(await probe()).toMatchObject({ result: "deferred", pages: 0 });
  expect(fetch).toHaveBeenCalledTimes(calls);
  vi.setSystemTime(state.retry!.retry_at);
  fetch.mockResolvedValueOnce(ok());
  expect(await probe()).toMatchObject({
    result: "unchanged",
    recovered: true,
  });
  fetch.mockResolvedValueOnce(Response.json({ result: 0, diffid: 26 }));
  expect(await probe()).toMatchObject({
    result: "changed",
    nextHead: "26",
    recovered: true,
  });

  // The third consecutive failure scans, and so does every later one.
  state.retry = null;
  for (const [result, minutes] of [
    ["deferred", 1],
    ["deferred", 5],
    ["changed", 15],
    ["changed", 30],
    ["changed", 60],
    ["changed", 60],
  ] as const) {
    expect(await fail()).toMatchObject({
      result,
      retryAt: Date.now() + minutes * 60_000,
    });
    vi.setSystemTime(state.retry!.retry_at);
  }

  // Retry-After is kept, but cannot postpone the regular verification.
  state.retry = null;
  expect(await fail(down({ "Retry-After": "7200" }))).toMatchObject({
    result: "deferred",
    retryAt: Date.now() + 7_200_000,
  });
  state.retry = null;
  expect(await fail(down({ "Retry-After": "864000" }))).toMatchObject({
    result: "deferred",
    retryAt: captured + day,
  });
  vi.setSystemTime(captured + day);
  expect(await probe()).toMatchObject({
    result: "changed",
    reason: "full_verification",
    pages: 0,
  });

  // Permission failures and a pinned folder that moved are not deferred.
  vi.setSystemTime(captured);
  state.retry = null;
  expect(await fail(Response.json({ result: 2096 }))).toMatchObject({
    result: "changed",
    reason: "permission_denied",
  });
  state.retry = null;
  expect(await fail(Response.json({ result: 2005 }))).toMatchObject({
    result: "changed",
    failure: { cause: "source_changed" },
  });
});

it("classifies cursor failures without retaining provider details", async () => {
  const { env, fetch } = fixture();
  const cause = async (response: Response | Error) => {
    if (response instanceof Error) fetch.mockRejectedValueOnce(response);
    else fetch.mockResolvedValueOnce(response);
    const { failure } = await capturePCloudDiffBaseline(env, policy);
    expect(JSON.stringify(failure)).not.toContain("private");
    return failure?.cause;
  };
  const status = (code: number) => new Response("private", { status: code });
  expect(await cause(status(401))).toBe("permission_denied");
  expect(await cause(Response.json({ result: 2096 }))).toBe(
    "permission_denied",
  );
  expect(await cause(status(429))).toBe("rate_limited");
  expect(await cause(status(408))).toBe("timeout");
  expect(await cause(status(503))).toBe("provider_error");
  expect(await cause(new Error("private transport"))).toBe("provider_error");
  expect(await cause(new Response("private"))).toBe("invalid");

  fetch.mockImplementationOnce(
    (_, init) =>
      new Promise((_, reject) =>
        init!.signal!.addEventListener("abort", () =>
          reject(new Error("private abort")),
        ),
      ),
  );
  await expect(
    pcloudSource(env).readDiffHead(AbortSignal.timeout(10)),
  ).rejects.toMatchObject({
    code: "SOURCE_TEMPORARY_UNAVAILABLE",
    timedOut: true,
  });
  // The pinned path is part of the same check.
  fetch.mockResolvedValueOnce(status(503));
  const pinned = pcloudSource({ ...env, PCLOUD_FOLDER_PATH: "/Vault" });
  await expect(pinned.readDiffHead()).rejects.toMatchObject({
    code: "SOURCE_TEMPORARY_UNAVAILABLE",
    timedOut: false,
  });
});

it("reconciles at the full baseline TTL and rejects a capture from the future", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { env, state, fetch } = fixture();
  state.baseline = (await capturePCloudDiffBaseline(env, policy)).baseline;
  const captured = state.baseline!.captured_at;
  vi.setSystemTime(captured + day - 1);
  expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
    result: "unchanged",
  });
  vi.setSystemTime(captured + day);
  expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
    result: "changed",
    pages: 0,
  });
  vi.setSystemTime(captured - 1);
  expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
    result: "changed",
    pages: 0,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("requires the same policy, credential and mutation epoch throughout the probe", async () => {
  const { env, state, fetch } = fixture();
  state.baseline = (await capturePCloudDiffBaseline(env, policy)).baseline;
  expect(
    await probePCloudDiff(env, "changed-policy", deadline()),
  ).toMatchObject({ result: "changed", pages: 0 });
  expect(
    await probePCloudDiff(
      { ...env, PCLOUD_ACCESS_TOKEN: "rotated-synthetic-token" },
      policy,
      deadline(),
    ),
  ).toMatchObject({ result: "changed", pages: 0 });
  fetch.mockImplementationOnce(async () => {
    state.epoch++;
    return new Response('{"result":0,"diffid":18446744073709551615}');
  });
  expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
    result: "changed",
    pages: 1,
  });
  expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
    result: "changed",
    pages: 0,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("defers when the remaining Cron budget is depleted", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { env, state, fetch } = fixture();
  state.baseline = (await capturePCloudDiffBaseline(env, policy)).baseline;
  expect(await probePCloudDiff(env, policy, Date.now())).toMatchObject({
    result: "deferred",
    pages: 0,
  });
  fetch.mockImplementationOnce(async () => {
    vi.setSystemTime(Date.now() + 1000);
    return new Response('{"result":0,"diffid":18446744073709551615}');
  });
  expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
    result: "deferred",
    pages: 1,
  });
});

it("uses full polling when diff is explicitly disabled", async () => {
  const { env, fetch, prepare } = fixture();
  const disabled = { ...env, PCLOUD_DIFF_ENABLED: "false" } as Env;
  expect(await capturePCloudDiffBaseline(disabled, policy)).toEqual({
    baseline: null,
    failure: null,
  });
  expect(await probePCloudDiff(disabled, policy, deadline())).toMatchObject({
    result: "changed",
    reason: "disabled",
    pages: 0,
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(pcloudDiffBaselineStatements(disabled, null, null)).toHaveLength(2);
  expect(prepare).toHaveBeenCalledWith(
    "DELETE FROM pcloud_diff_retry WHERE id=1",
  );
  expect(prepare).toHaveBeenCalledWith(
    "DELETE FROM pcloud_diff_baseline WHERE id=1",
  );
});

it("uses persisted permission and temporary failure deadlines with the shared backoff", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { env, state, fetch } = fixture();
  expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
    result: "changed",
    reason: "uninitialized",
  });
  fetch.mockImplementation(async () => Response.json({ result: 2096 }));
  const sixHours = 6 * 60 * 60 * 1000;
  const capture = await capturePCloudDiffBaseline(env, policy);
  expect(capture).toMatchObject({
    baseline: null,
    failure: { reason: "permission_denied", delayMs: sixHours },
  });
  state.retry = schedulePCloudDiffRetry(capture.failure!);
  const retryAt = state.retry!.retry_at;
  vi.setSystemTime(retryAt - 1);
  expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
    result: "deferred",
    reason: "permission_denied",
    retryAt,
    pages: 0,
  });
  expect(
    await probePCloudDiff(
      { ...env, PCLOUD_ACCESS_TOKEN: "synthetic-rotated" },
      policy,
      deadline(),
    ),
  ).toMatchObject({
    result: "changed",
    reason: "scope_changed",
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.setSystemTime(retryAt);
  expect(await probePCloudDiff(env, policy, deadline())).toMatchObject({
    result: "changed",
    reason: "permission_denied",
  });
  fetch.mockImplementation(async () => new Response(null, { status: 503 }));
  for (const minutes of [5, 15, 30, 60, 60]) {
    const capture = await capturePCloudDiffBaseline(env, policy);
    state.retry = schedulePCloudDiffRetry(capture.failure!);
    const retryAt = Date.now() + minutes * 60_000;
    expect(capture).toMatchObject({
      baseline: null,
      failure: { reason: "temporary_failure", delayMs: minutes * 60_000 },
    });
    vi.setSystemTime(retryAt);
  }
  fetch.mockResolvedValueOnce(
    new Response(null, { status: 429, headers: { "Retry-After": "7200" } }),
  );
  expect(await capturePCloudDiffBaseline(env, policy)).toMatchObject({
    failure: { delayMs: 120 * 60_000 },
  });
  fetch.mockResolvedValueOnce(Response.json({ result: 0, diffid: 42 }));
  expect(await capturePCloudDiffBaseline(env, policy)).toMatchObject({
    baseline: { cursor: "42" },
    failure: null,
  });
});
