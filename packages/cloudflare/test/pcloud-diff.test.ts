import { afterEach, expect, it, vi } from "vitest";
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
  const state = { baseline: null as PCloudDiffBaseline | null, epoch: 1 };
  const prepare = vi.fn((sql: string) => ({
    async first() {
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
  state.baseline = await capturePCloudDiffBaseline(env, policy);
  expect(state.baseline).toEqual({
    cursor: "18446744073709551615",
    scope: expect.stringMatching(/^[a-f0-9]{64}$/),
    captured_at: expect.any(Number),
  });
  expect(await probePCloudDiff(env, policy, deadline())).toEqual({
    result: "unchanged",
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

it("reconciles on head advance, rewind, unusable responses and provider errors", async () => {
  const { env, state, fetch } = fixture();
  fetch.mockResolvedValueOnce(
    Response.json({ result: 0, diffid: 25, entries: [] }),
  );
  state.baseline = await capturePCloudDiffBaseline(env, policy);
  fetch.mockResolvedValueOnce(Response.json({ result: 0, diffid: 26 }));
  expect(await probePCloudDiff(env, policy, deadline())).toEqual({
    result: "changed",
    pages: 1,
    files: 0,
    nextHead: "26",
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
  for (const response of responses) {
    fetch.mockResolvedValueOnce(response);
    expect(await probePCloudDiff(env, policy, deadline())).toEqual({
      result: "changed",
      pages: 1,
      files: 0,
    });
  }
  expect(state.baseline?.cursor).toBe("25");
  fetch.mockResolvedValueOnce(new Response(null, { status: 501 }));
  expect(await capturePCloudDiffBaseline(env, policy)).toBeNull();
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
  expect(await source.readDiffModifications("25", "30")).toMatchObject([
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
  for (const payload of [
    { diffid: 30, entries: [{ ...event, event: "deletefile" }] },
    {
      diffid: 30,
      entries: [
        { ...event, metadata: { ...event.metadata, deletedfileid: 13 } },
      ],
    },
    {
      diffid: 30,
      entries: [{ ...event, metadata: { ...event.metadata, isshared: true } }],
    },
    { diffid: 30, entries: [{ ...event, diffid: 29 }] },
    { diffid: 30, entries: [event], has_more: true },
  ]) {
    fetch.mockResolvedValueOnce(Response.json({ result: 0, ...payload }));
    await expect(
      source.readDiffModifications("25", "30"),
    ).rejects.toMatchObject({ code: "SOURCE_UNAVAILABLE" });
  }
});

it("reconciles at the full baseline TTL and rejects a capture from the future", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { env, state, fetch } = fixture();
  state.baseline = await capturePCloudDiffBaseline(env, policy);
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
  state.baseline = await capturePCloudDiffBaseline(env, policy);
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
  state.baseline = await capturePCloudDiffBaseline(env, policy);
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

it("keeps diff disabled without consent and clears an invalid baseline after a successful opted-in scan", async () => {
  const { env, fetch, prepare } = fixture();
  const disabled = { ...env, PCLOUD_DIFF_ENABLED: "false" } as Env;
  expect(await capturePCloudDiffBaseline(disabled, policy)).toBeNull();
  expect(await probePCloudDiff(disabled, policy, deadline())).toMatchObject({
    result: "changed",
    pages: 0,
  });
  expect(pcloudDiffBaselineStatements(disabled)).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(pcloudDiffBaselineStatements(env, null)).toHaveLength(1);
  expect(prepare).toHaveBeenCalledWith(
    "DELETE FROM pcloud_diff_baseline WHERE id=1",
  );
});
