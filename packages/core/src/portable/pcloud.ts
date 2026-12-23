import type {
  PageRequest,
  SourceEntry,
  SourceReadOptions,
  VaultSource,
} from "./contracts.js";
import { RetrievalSizeError } from "../errors.js";
import {
  DEFAULT_ATTACHMENT_DOWNLOAD_SIZE_LIMIT,
  DEFAULT_NOTE_RETRIEVAL_SIZE_LIMIT,
} from "../schemas.js";
import { uploadKind, uploadLimit } from "./ingestion.js";
import { contentRevision } from "./identifiers.js";
import {
  canonicalSourcePath,
  guidanceKind,
  pageLimit,
  sourcePolicy,
  SourceError,
} from "./source-policy.js";

export interface PCloudOptions {
  vaultId: string;
  region: "us" | "eu";
  folderId?: string;
  folderPath?: string;
  accessToken: string;
  includes: readonly string[];
  excludes?: readonly string[];
  timeoutMs?: number;
  maxNotes?: number;
  writesEnabled?: boolean;
  fetch?: typeof fetch;
}
export function validatePCloudFolderPath(path: string): string {
  if (typeof path !== "string" || !path.startsWith("/") || path.length > 512)
    throw new SourceError("INVALID_PATH");
  canonicalSourcePath(path.slice(1));
  return path;
}

export interface PCloudObservation<K extends SourceEntry["kind"] = "note"> {
  path: string;
  kind: K;
  size: number;
  updated: string;
  /** Provider evidence, deliberately distinct from the verified body digest. */
  version: string;
}
/** Compare durable provider evidence before reusing a planned note or body. */
export function matchesPCloudObservation(
  expected: PCloudObservation<SourceEntry["kind"]>,
  actual: PCloudObservation<SourceEntry["kind"]> | null | undefined,
): boolean {
  return (
    actual !== null &&
    actual !== undefined &&
    actual.path === expected.path &&
    actual.kind === expected.kind &&
    actual.version === expected.version &&
    actual.size === expected.size &&
    actual.updated === expected.updated
  );
}

const MAX_SCAN_ROWS = 1280;

export interface PCloudFolder {
  id: string;
  path: string;
  parentId: string | null;
}
export interface PCloudDiffModification {
  fileId: string;
  parentId: string;
  name: string;
  size: number;
  updated: string;
  version: string;
}

export type PCloudDiffEvent =
  | { action: "folder"; folderId: string; parentId: string }
  /** Usable only as evidence of a change outside the source scope. */
  | {
      action: "unsupported";
      fileId: string;
      parentId: string;
      name?: string;
      replacedId?: string;
      size?: number;
    }
  | { action: "delete"; fileId: string; parentId: string; name: string }
  | (PCloudDiffModification & { action: "create" | "modify" });

export type PCloudDiffChange =
  | { path: string; parentId: string; removedId: string; current?: undefined }
  | {
      path: string;
      parentId: string;
      removedId?: string;
      current: PCloudDiffModification;
      addition?: true;
    };

export function pcloudEventParent(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/** File identities whose published state decides how a page is handled. */
export function pcloudDiffFileIds(events: readonly PCloudDiffEvent[]) {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.action === "folder") continue;
    ids.add(event.fileId);
    if (event.action === "unsupported" && event.replacedId)
      ids.add(event.replacedId);
  }
  return [...ids];
}

/**
 * Validate every event before reducing a complete page to its final changes.
 * `outside` holds folder IDs that a complete vault folder tree does not contain.
 */
export function planPCloudDiffEvents(
  events: readonly PCloudDiffEvent[],
  published: ReadonlyMap<string, { path: string; version: string }>,
  parents: ReadonlyMap<string, string>,
  outside: ReadonlySet<string>,
  rootId: string,
  allowed: (path: string) => boolean,
): PCloudDiffChange[] | null {
  const isOutside = (id: string) =>
    rootId !== "0" && (id === "0" || outside.has(id));
  const locations = new Map<string, { parentId: string; name?: string }>();
  const outsideFiles = new Set<string>();
  const changes = new Map<string, PCloudDiffChange>();
  for (const event of events) {
    if (event.action === "folder") {
      if (!isOutside(event.folderId) || !isOutside(event.parentId)) return null;
      continue;
    }
    const { fileId, parentId, name, action } = event;
    const old = published.get(fileId);
    if (
      action === "unsupported" &&
      event.replacedId &&
      published.has(event.replacedId)
    )
      return null;
    if (!old && isOutside(parentId)) {
      // A file that was inside earlier in the page has left the vault.
      if (locations.has(fileId)) return null;
      outsideFiles.add(fileId);
      continue;
    }
    const earlier = locations.get(fileId);
    if (
      outsideFiles.has(fileId) ||
      (earlier && (earlier.parentId !== parentId || earlier.name !== name))
    )
      return null;
    locations.set(fileId, event);
    const parent = parentId === rootId ? "" : parents.get(parentId);
    if (!old && parent === undefined) return null;
    if (action === "unsupported") {
      if (
        !old &&
        name !== undefined &&
        !allowed(parent ? parent + "/" + name : name)
      )
        continue;
      if (event.size !== undefined && event.size > PCLOUD_MAX_NOTE_BYTES)
        throw new PCloudDiffPageError(
          "unsupported",
          event.size,
          PCLOUD_MAX_NOTE_BYTES,
        );
      return null;
    }
    const path = old?.path ?? (parent ? parent + "/" + name : name);
    if (old) {
      let marker: unknown;
      try {
        marker = JSON.parse(old.version);
      } catch {
        return null;
      }
      if (
        !Array.isArray(marker) ||
        marker.length !== 5 ||
        marker[0] !== fileId ||
        marker[4] !== parentId ||
        path.split("/").at(-1) !== name
      )
        return null;
    }
    if (!allowed(path)) {
      if (old) return null;
      continue;
    }
    if (uploadKind(path) !== "note") return null;
    const existing = changes.get(path);
    if (action === "delete") {
      if (!old || (existing && existing.current?.fileId !== fileId))
        return null;
      changes.set(path, { path, parentId, removedId: fileId });
    } else if (action === "create") {
      if (old || existing?.current) return null;
      changes.set(path, {
        path,
        parentId,
        current: event,
        removedId: existing?.removedId,
        ...(!existing ? { addition: true as const } : {}),
      });
    } else {
      if (existing) {
        if (existing.current?.fileId !== fileId) return null;
        changes.set(path, { ...existing, current: event });
      } else {
        if (!old) return null;
        changes.set(path, { path, parentId, current: event });
      }
    }
  }
  return [...changes.values()];
}

type Metadata = Record<string, unknown>;
export const PCLOUD_MAX_NOTE_BYTES = 2 * 1024 * 1024;
export const PCLOUD_READ_BATCH_SIZE = 4;
const PCLOUD_DIFF_HEAD_BYTES = 16 * 1024;
/** Bounds for reading the account feed, before any event is classified. */
const PCLOUD_DIFF_PAGE_EVENTS = 200;
const PCLOUD_DIFF_MAX_PAGES = 5;
const PCLOUD_DIFF_PAGE_BYTES = 512 * 1024;
const PCLOUD_LIST_BYTES = 4 * 1024 * 1024;
const PCLOUD_MAX_TREE_FOLDERS = 10000;
const unavailable = () => new SourceError("SOURCE_UNAVAILABLE");
/** A readable change page that cannot be used, with content-free evidence. */
export class PCloudDiffPageError extends SourceError {
  constructor(
    readonly reason:
      "event_limit" | "response_limit" | "folder_limit" | "unsupported",
    readonly observed?: number,
    readonly limit?: number,
  ) {
    super("SOURCE_UNAVAILABLE");
  }
}
export function isPCloudDiffCursor(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d{0,19})$/.test(value);
}
function record(value: unknown): Metadata {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw unavailable();
  return value as Metadata;
}
function ownedUnshared(metadata: Metadata) {
  return metadata.ismine === true && metadata.isshared === false;
}
function id(value: unknown): string {
  if (typeof value === "number" && !Number.isSafeInteger(value))
    throw unavailable();
  const result = String(value);
  if (!/^\d+$/.test(result)) throw unavailable();
  return result;
}
/** Preserve large JSON integer tokens, including pCloud's unsigned 64-bit hash. */
function parseMetadata(text: string): Metadata {
  return record(
    JSON.parse(
      text.replace(
        /"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
        (token) => (/^-?\d{16,}$/.test(token) ? JSON.stringify(token) : token),
      ),
    ),
  );
}
async function bounded(
  response: Response,
  max: number,
  reportTemporaryErrors = false,
): Promise<Uint8Array> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read().catch((error: unknown) => {
        if (reportTemporaryErrors)
          throw new SourceError("SOURCE_TEMPORARY_UNAVAILABLE");
        throw error;
      });
      if (next.done) break;
      size += next.value.length;
      if (size > max) throw new SourceError("SOURCE_TOO_LARGE");
      parts.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** The expected note state failed before a provider file write was sent. */
export class PCloudWriteConflict extends SourceError {
  constructor() {
    super("SOURCE_REVISION_MISMATCH");
  }
}

/** Scoped Web API adapter shared by Node and Workers. */
export class PCloudSource implements VaultSource {
  readonly vaultId: string;
  private readonly allowed: (path: string) => boolean;
  private readonly api: string;
  private readonly fetcher: typeof fetch;
  constructor(private readonly options: PCloudOptions) {
    if (
      !options.includes.length ||
      !["us", "eu"].includes(options.region) ||
      (options.folderId === undefined && options.folderPath === undefined) ||
      (options.folderId !== undefined && !/^\d+$/.test(options.folderId)) ||
      !options.accessToken ||
      (options.maxNotes !== undefined &&
        (!Number.isSafeInteger(options.maxNotes) || options.maxNotes < 1)) ||
      (options.timeoutMs !== undefined &&
        (!Number.isSafeInteger(options.timeoutMs) ||
          options.timeoutMs < 1 ||
          options.timeoutMs > 120000))
    )
      throw unavailable();
    if (options.folderPath !== undefined)
      validatePCloudFolderPath(options.folderPath);
    this.vaultId = options.vaultId;
    this.allowed = sourcePolicy(options.includes, options.excludes);
    this.api =
      options.region === "eu"
        ? "https://eapi.pcloud.com"
        : "https://api.pcloud.com";
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  }
  private async operation<T>(
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(this.options.timeoutMs ?? 15000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      combined.throwIfAborted();
      return await run(combined);
    } catch (error) {
      // Never propagate fetch URLs, signed links, provider messages or caller reasons.
      if (
        error instanceof SourceError &&
        error.code === "SOURCE_TEMPORARY_UNAVAILABLE" &&
        combined.aborted
      )
        throw new SourceError(error.code, undefined, error.retryAfterMs, true);
      if (error instanceof SourceError) throw error;
      throw unavailable();
    }
  }
  private async call(
    method:
      | "listfolder"
      | "diff"
      | "getfilelink"
      | "uploadfile"
      | "deletefile"
      | "createfolderifnotexists",
    params: Record<string, string>,
    signal: AbortSignal,
    upload?: { name: string; bytes: Uint8Array },
    reportTemporaryErrors = false,
  ) {
    const fields = new URLSearchParams({
      ...params,
      logout: "1",
      filtermeta: "0",
      filterfilemeta: "0",
      filterfoldermeta: "0",
      timeformat: "rfc2822",
      access_token: this.options.accessToken,
    });
    let body: URLSearchParams | FormData = fields;
    if (upload) {
      const form = new FormData();
      fields.forEach((value, key) => form.append(key, value));
      form.append(
        "file",
        new Blob([Uint8Array.from(upload.bytes)]),
        upload.name,
      );
      body = form;
    }
    const response = await this.providerResponse(
      `${this.api}/${method}`,
      { method: "POST", redirect: "manual", signal, body },
      reportTemporaryErrors,
    );
    if (response.status === 401 || response.status === 403)
      throw new SourceError("SOURCE_AUTH_FAILED");
    const data = parseMetadata(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await bounded(
          response,
          method !== "diff"
            ? PCLOUD_LIST_BYTES
            : "diffid" in params
              ? PCLOUD_DIFF_PAGE_BYTES
              : PCLOUD_DIFF_HEAD_BYTES,
          reportTemporaryErrors,
        ),
      ),
    );
    if ([1000, 2000, 2094].includes(Number(data.result)))
      throw new SourceError("SOURCE_AUTH_FAILED");
    if (method === "diff" && Number(data.result) === 2096)
      throw new SourceError("SOURCE_DIFF_PERMISSION_DENIED");
    if (Number(data.result) === 2003) throw new SourceError("SOURCE_EXCLUDED");
    if (reportTemporaryErrors && Number(data.result) === 4000)
      throw new SourceError("SOURCE_RATE_LIMITED");
    if (reportTemporaryErrors && [5000, 5002].includes(Number(data.result)))
      throw new SourceError("SOURCE_TEMPORARY_UNAVAILABLE");
    if ([2002, 2005, 2009].includes(Number(data.result)))
      throw new SourceError("SOURCE_NOT_FOUND");
    if (data.result !== 0) throw unavailable();
    return data;
  }

  private async providerResponse(
    url: string | URL,
    init: RequestInit,
    reportTemporaryErrors: boolean,
  ) {
    const response = await this.fetcher(url, init).catch((error: unknown) => {
      if (reportTemporaryErrors)
        throw new SourceError("SOURCE_TEMPORARY_UNAVAILABLE");
      throw error;
    });
    const limited = response.status === 429;
    if (
      limited ||
      (reportTemporaryErrors &&
        (response.status === 408 || response.status >= 500))
    ) {
      await response.body?.cancel().catch(() => {});
      const header = response.headers.get("Retry-After") ?? "";
      const delay = /^\d+$/.test(header)
        ? Number(header) * 1000
        : Date.parse(header) - Date.now();
      throw new SourceError(
        limited ? "SOURCE_RATE_LIMITED" : "SOURCE_TEMPORARY_UNAVAILABLE",
        undefined,
        Number.isSafeInteger(delay) && delay > 0 ? delay : undefined,
        response.status === 408,
      );
    }
    return response;
  }
  private folder(metadata: unknown, expected: string): Metadata {
    const m = record(metadata);
    if (
      m.isfolder !== true ||
      id(m.folderid) !== expected ||
      m.encrypted ||
      m.isencrypted ||
      m.isdeleted ||
      !Array.isArray(m.contents)
    )
      throw unavailable();
    return m;
  }
  /** Inspect a folder selector without downloading files or altering source state. */
  async checkConnection(signal?: AbortSignal) {
    const folderId = await this.operation(signal, (signal) =>
      this.resolveFolderSelection(signal),
    );
    return {
      region: this.options.region,
      folderId,
      ...(this.options.folderPath === undefined
        ? {}
        : { folderPath: this.options.folderPath }),
      includes: [...this.options.includes],
      excludes: [...(this.options.excludes ?? [])],
    };
  }

  private async resolveFolderSelection(
    signal: AbortSignal,
    reportTemporaryErrors = false,
  ) {
    const path = this.options.folderPath;
    const data = await this.call(
      "listfolder",
      path === undefined ? { folderid: this.rootId } : { path },
      signal,
      undefined,
      reportTemporaryErrors,
    );
    const metadata = record(data.metadata);
    const folderId = id(metadata.folderid);
    this.folder(metadata, folderId);
    this.verifyFolderPath(metadata);
    if (
      data.truncated ||
      data.has_more ||
      metadata.truncated ||
      metadata.has_more
    )
      throw unavailable();
    if (
      (path !== undefined &&
        (metadata.name !== path.split("/").at(-1) || /^0+$/.test(folderId))) ||
      (this.options.folderId !== undefined &&
        folderId !== this.options.folderId)
    )
      throw new SourceError("SOURCE_REVISION_MISMATCH");
    return folderId;
  }

  private folderSelector(
    folderid: string,
    relativePath = "",
  ): Record<string, string> {
    const root = this.options.folderPath;
    return root === undefined
      ? { folderid }
      : {
          path: relativePath
            ? `${root}/${canonicalSourcePath(relativePath)}`
            : root,
        };
  }

  private verifyFolderPath(metadata: Metadata, relativePath = "") {
    const root = this.options.folderPath;
    if (root === undefined) return;
    const expected = relativePath ? `${root}/${relativePath}` : root;
    if (metadata.path !== expected)
      throw new SourceError("SOURCE_REVISION_MISMATCH");
  }

  private async confirmPinnedConnection(
    signal: AbortSignal,
    reportTemporaryErrors = false,
  ) {
    if (this.options.folderId === undefined) throw unavailable();
    await this.resolveFolderSelection(signal, reportTemporaryErrors);
  }

  private get rootId(): string {
    if (this.options.folderId === undefined) throw unavailable();
    return this.options.folderId;
  }

  private observation<K extends SourceEntry["kind"]>(
    m: Metadata,
    path: string,
    parent: string,
    kind: K,
  ): PCloudObservation<K> {
    if (
      m.isfolder !== false ||
      m.encrypted ||
      m.isencrypted ||
      m.isdeleted ||
      id(m.parentfolderid) !== parent ||
      !Number.isSafeInteger(m.size) ||
      Number(m.size) < 0 ||
      !Number.isFinite(Date.parse(String(m.modified)))
    )
      throw unavailable();
    return {
      path,
      kind,
      size: Number(m.size),
      updated: new Date(String(m.modified)).toISOString(),
      version: JSON.stringify([
        id(m.fileid),
        id(m.hash),
        m.size,
        String(m.modified),
        parent,
      ]),
    };
  }
  private check(path: string) {
    canonicalSourcePath(path);
    if (path.length > 512) throw new SourceError("INVALID_PATH");
    const kind = uploadKind(path);
    if (!this.allowed(path) || !kind) throw new SourceError("SOURCE_EXCLUDED");
    return kind;
  }

  /** Read the account change cursor without requesting event payloads. */
  async readDiffHead(signal?: AbortSignal) {
    return this.operation(signal, async (signal) => {
      if (this.options.folderPath !== undefined) {
        // A diff cursor alone cannot establish that the pinned path still exists.
        await this.confirmPinnedConnection(signal, true);
      }
      const data = await this.call(
        "diff",
        { last: "0" },
        signal,
        undefined,
        true,
      );
      if (
        data.truncated ||
        data.has_more ||
        (data.entries !== undefined &&
          (!Array.isArray(data.entries) || data.entries.length !== 0))
      )
        throw unavailable();
      const cursor = id(data.diffid);
      if (!isPCloudDiffCursor(cursor)) throw unavailable();
      return cursor;
    });
  }

  /** Read every event after a cursor through a sampled head, within bounds. */
  async readDiffEvents(after: string, head: string, signal?: AbortSignal) {
    return this.operation(signal, async (signal) => {
      if (
        this.options.folderId === undefined ||
        !isPCloudDiffCursor(after) ||
        !isPCloudDiffCursor(head) ||
        BigInt(after) >= BigInt(head)
      )
        throw unavailable();
      const last = BigInt(head);
      let previous = BigInt(after);
      const events: PCloudDiffEvent[] = [];
      for (let page = 0; page < PCLOUD_DIFF_MAX_PAGES; page++) {
        const { entries, cursor: end } = await this.diffPage(
          String(previous),
          signal,
        );
        for (const value of entries) {
          const entry = record(value);
          const cursor = id(entry.diffid);
          if (!isPCloudDiffCursor(cursor) || BigInt(cursor) <= previous)
            throw unavailable();
          previous = BigInt(cursor);
          // Later events belong to the next check.
          if (previous <= last) events.push(this.diffEvent(entry));
        }
        if (end < previous) throw unavailable();
        if (previous >= last) return events;
        // pCloud omits events that cancel out, possibly the one at the head.
        // Only a short page proves that nothing else is listed before its end.
        if (entries.length < PCLOUD_DIFF_PAGE_EVENTS) {
          if (end < last) throw unavailable();
          return events;
        }
      }
      throw new PCloudDiffPageError(
        "event_limit",
        events.length + 1,
        PCLOUD_DIFF_MAX_PAGES * PCLOUD_DIFF_PAGE_EVENTS,
      );
    });
  }

  private async diffPage(after: string, signal: AbortSignal) {
    const data = await this.call(
      "diff",
      { diffid: after, limit: String(PCLOUD_DIFF_PAGE_EVENTS) },
      signal,
      undefined,
      true,
    ).catch((error: unknown) => {
      if (error instanceof SourceError && error.code === "SOURCE_TOO_LARGE")
        throw new PCloudDiffPageError(
          "response_limit",
          PCLOUD_DIFF_PAGE_BYTES + 1,
          PCLOUD_DIFF_PAGE_BYTES,
        );
      throw error;
    });
    const entries: unknown = data.entries;
    const cursor = id(data.diffid);
    if (
      data.truncated ||
      data.has_more ||
      !Array.isArray(entries) ||
      entries.length > PCLOUD_DIFF_PAGE_EVENTS ||
      !isPCloudDiffCursor(cursor)
    )
      throw unavailable();
    return { entries: entries as unknown[], cursor: BigInt(cursor) };
  }

  /** Keep only the evidence needed to place an event and plan a note change. */
  private diffEvent(entry: Metadata): PCloudDiffEvent {
    if (
      typeof entry.event !== "string" ||
      !Number.isFinite(Date.parse(String(entry.time)))
    )
      throw unavailable();
    const match = /^(create|modify|delete)(file|folder)$/.exec(entry.event);
    if (!match) throw new PCloudDiffPageError("unsupported");
    const item = record(entry.metadata);
    if (item.isfolder !== (match[2] === "folder"))
      throw new PCloudDiffPageError("unsupported");
    const parentId = id(item.parentfolderid);
    if (item.isfolder)
      return { action: "folder", folderId: id(item.folderid), parentId };
    const fileId = id(item.fileid);
    const replacedId = Object.hasOwn(item, "deletedfileid")
      ? id(item.deletedfileid)
      : undefined;
    let name: string | undefined;
    try {
      if (typeof item.name === "string" && !item.name.includes("/"))
        name = canonicalSourcePath(item.name);
    } catch {
      // The name matters only when the file is inside the vault.
    }
    if (
      name === undefined ||
      replacedId !== undefined ||
      !ownedUnshared(item) ||
      item.encrypted ||
      item.isencrypted
    )
      return { action: "unsupported", fileId, parentId, name, replacedId };
    if (match[1] === "delete")
      return { action: "delete", fileId, parentId, name };
    const { size, updated, version } = this.observation(
      item,
      name,
      parentId,
      "note",
    );
    if (size > PCLOUD_MAX_NOTE_BYTES)
      return { action: "unsupported", fileId, parentId, name, size };
    return {
      action: match[1] === "create" ? "create" : "modify",
      fileId,
      parentId,
      name,
      size,
      updated,
      version,
    };
  }

  /** Map every folder ID in the vault, including empty folders, to its path. */
  async readFolderTree(signal?: AbortSignal) {
    return this.operation(signal, async (signal) => {
      const root = this.rootId;
      const data = await this.call(
        "listfolder",
        { ...this.folderSelector(root), recursive: "1", nofiles: "1" },
        signal,
        undefined,
        true,
      ).catch((error: unknown) => {
        if (error instanceof SourceError && error.code === "SOURCE_TOO_LARGE")
          throw new PCloudDiffPageError(
            "folder_limit",
            PCLOUD_LIST_BYTES + 1,
            PCLOUD_LIST_BYTES,
          );
        throw error;
      });
      if (
        this.options.folderPath !== undefined &&
        id(record(data.metadata).folderid) !== root
      )
        throw new SourceError("SOURCE_REVISION_MISMATCH");
      const top = this.folder(data.metadata, root);
      // Some recursive responses omit the path needed to verify a pinned folder.
      if (this.options.folderPath !== undefined && top.path === undefined)
        await this.confirmPinnedConnection(signal, true);
      else this.verifyFolderPath(top);
      if (data.truncated || data.has_more || !ownedUnshared(top))
        throw unavailable();
      const tree = new Map([[root, ""]]);
      const walk = (folder: Metadata, parentId: string, depth: number) => {
        if (depth > 64 || folder.truncated || folder.has_more)
          throw unavailable();
        const prefix = tree.get(parentId)!;
        for (const value of folder.contents as unknown[]) {
          const child = record(value);
          if (child.isfolder !== true) continue;
          const folderId = id(child.folderid);
          if (
            typeof child.name !== "string" ||
            !child.name ||
            child.name.includes("/") ||
            id(child.parentfolderid) !== parentId ||
            tree.has(folderId)
          )
            throw unavailable();
          if (tree.size >= PCLOUD_MAX_TREE_FOLDERS)
            throw new PCloudDiffPageError(
              "folder_limit",
              tree.size + 1,
              PCLOUD_MAX_TREE_FOLDERS,
            );
          tree.set(folderId, prefix ? `${prefix}/${child.name}` : child.name);
          walk(this.folder(child, folderId), folderId, depth + 1);
        }
      };
      walk(top, root, 0);
      return tree;
    });
  }

  /** Recheck a scoped file or its absence in the identified owned parent. */
  async confirmDiffChange(change: PCloudDiffChange, signal?: AbortSignal) {
    if (this.check(change.path) !== "note")
      throw new SourceError("SOURCE_EXCLUDED");
    return this.operation(signal, async (signal) => {
      const target = await this.locate(change.path, signal, false, true, true);
      if (
        !target ||
        target.folderId !== change.parentId ||
        (target.entry?.version ?? null) !== (change.current?.version ?? null)
      )
        return false;
      if (!change.removedId) return true;
      return (target.folder.contents as unknown[]).every((item) => {
        const child = record(item);
        this.checkChild(child, target.folderId);
        if (child.isfolder === true) return true;
        return (
          child.isfolder === false && id(child.fileid) !== change.removedId
        );
      });
    });
  }
  /** Observe one complete direct-child list for a durable indexing scan. */
  async observeFolder(target: PCloudFolder, signal?: AbortSignal) {
    const { folders, notes } = await this.observeScanFolder(
      target,
      false,
      signal,
    );
    return { folders, notes };
  }

  async observeScanFolder(
    target: PCloudFolder,
    allowRecursive: boolean,
    signal?: AbortSignal,
  ) {
    if (allowRecursive && this.options.includes.includes(target.path || ".")) {
      const tree = await this.listScanFolder(target, true, signal);
      if (tree) return tree;
    }
    const direct = await this.listScanFolder(target, false, signal);
    if (!direct) throw new SourceError("SOURCE_FOLDER_TOO_LARGE");
    return direct;
  }

  private async listScanFolder(
    target: PCloudFolder,
    recursive: boolean,
    signal?: AbortSignal,
  ) {
    return this.operation(signal, async (signal) => {
      const rootId = this.rootId;
      if (!target.path && target.id !== rootId)
        throw new SourceError("SOURCE_REVISION_MISMATCH");
      let data;
      try {
        data = await this.call(
          "listfolder",
          {
            ...this.folderSelector(target.id, target.path),
            ...(recursive ? { recursive: "1" } : {}),
          },
          signal,
          undefined,
          true,
        );
      } catch (error) {
        if (error instanceof SourceError && error.code === "SOURCE_TOO_LARGE") {
          if (recursive) return null;
          throw new SourceError("SOURCE_FOLDER_TOO_LARGE");
        }
        if (signal.aborted)
          throw new SourceError("SOURCE_TEMPORARY_UNAVAILABLE");
        throw error;
      }
      const metadata = record(data.metadata);
      if (
        this.options.folderPath !== undefined &&
        id(metadata.folderid) !== target.id
      )
        throw new SourceError("SOURCE_REVISION_MISMATCH");
      const folder = this.folder(metadata, target.id);
      // Some recursive responses omit the path needed to verify a pinned selector.
      if (
        recursive &&
        this.options.folderPath !== undefined &&
        folder.path === undefined
      )
        return null;
      this.verifyFolderPath(folder, target.path);
      if (
        target.parentId !== null &&
        (id(folder.parentfolderid) !== target.parentId ||
          folder.name !== target.path.split("/").at(-1))
      )
        throw new SourceError("SOURCE_REVISION_MISMATCH");
      if (data.truncated || data.has_more) throw unavailable();
      const folders: PCloudFolder[] = [];
      const notes: (PCloudObservation & { fileId: string })[] = [];
      const seen = new Set<string>();
      const fileIds = new Set<string>();
      const counts = new Map<string, number>();
      const folderIds = new Set([target.id]);
      let entries = 0;
      const walk = (folder: Metadata, target: PCloudFolder): boolean => {
        if (folder.truncated || folder.has_more) throw unavailable();
        let count = 0;
        for (const value of folder.contents as unknown[]) {
          if (recursive && ++entries > 10000) return false;
          const child = record(value);
          if (
            typeof child.name !== "string" ||
            child.name.includes("/") ||
            id(child.parentfolderid) !== target.id
          )
            throw unavailable();
          const path = canonicalSourcePath(
            target.path ? `${target.path}/${child.name}` : child.name,
          );
          if (seen.has(path)) throw unavailable();
          seen.add(path);
          if (child.encrypted || child.isencrypted || child.isdeleted)
            throw new SourceError("SOURCE_EXCLUDED");
          if (child.isfolder === true) {
            if (
              !this.options.includes.some(
                (prefix) =>
                  prefix === "." ||
                  prefix === path ||
                  prefix.startsWith(`${path}/`) ||
                  path.startsWith(`${prefix}/`),
              )
            )
              continue;
            if (path.length > 512 || path.split("/").length >= 64)
              throw new SourceError("INVALID_PATH");
            const next = { id: id(child.folderid), path, parentId: target.id };
            if (folderIds.has(next.id))
              throw new SourceError("SOURCE_REVISION_MISMATCH");
            folderIds.add(next.id);
            folders.push(next);
            if (
              recursive &&
              (folders.length + notes.length > MAX_SCAN_ROWS ||
                !walk(this.folder(child, next.id), next))
            )
              return false;
          } else if (child.isfolder !== false) {
            throw unavailable();
          } else if (this.allowed(path) && uploadKind(path) === "note") {
            if (path.length > 512) throw new SourceError("INVALID_PATH");
            const note = this.observation(child, path, target.id, "note");
            if (note.size > PCLOUD_MAX_NOTE_BYTES)
              throw new SourceError("SOURCE_TOO_LARGE");
            const fileId = id(child.fileid);
            if (fileIds.has(fileId))
              throw new SourceError("SOURCE_REVISION_MISMATCH");
            fileIds.add(fileId);
            notes.push({ ...note, fileId });
            count++;
            if (recursive && folders.length + notes.length > MAX_SCAN_ROWS)
              return false;
          }
        }
        counts.set(target.id, count);
        return true;
      };
      if (!walk(folder, target)) return null;
      return { folders, notes, counts };
    });
  }
  /** Complete bounded observation; failures never return partial membership. */
  async observe(signal?: AbortSignal): Promise<PCloudObservation[]> {
    return this.observeKind("note", this.options.maxNotes ?? 500, signal);
  }
  private async observeKind<K extends "note" | "guidance">(
    kind: K,
    limit: number,
    signal?: AbortSignal,
  ): Promise<PCloudObservation<K>[]> {
    return this.operation(signal, async (signal) => {
      if (this.options.folderPath !== undefined)
        await this.confirmPinnedConnection(signal);
      const data = await this.call(
        "listfolder",
        { folderid: this.rootId, recursive: "1" },
        signal,
      );
      if (data.truncated || data.has_more) throw unavailable();
      const items: PCloudObservation<K>[] = [];
      const seen = new Set<string>();
      let nodes = 0;
      const walk = (
        value: unknown,
        folderId: string,
        prefix: string,
        depth: number,
      ) => {
        if (depth > 64 || seen.has(`d${folderId}`)) throw unavailable();
        seen.add(`d${folderId}`);
        const folder = this.folder(value, folderId);
        for (const value of folder.contents as unknown[]) {
          if (++nodes > 10000) throw new SourceError("SOURCE_TOO_LARGE");
          const child = record(value);
          if (typeof child.name !== "string" || child.name.includes("/"))
            throw unavailable();
          const path = canonicalSourcePath(prefix + child.name);
          if (path.length > 512) throw new SourceError("INVALID_PATH");
          if (id(child.parentfolderid) !== folderId) throw unavailable();
          if (seen.has(`p:${path}`)) throw unavailable();
          seen.add(`p:${path}`);
          if (child.encrypted || child.isencrypted || child.isdeleted)
            throw new SourceError("SOURCE_EXCLUDED");
          if (child.isfolder === true)
            walk(child, id(child.folderid), path + "/", depth + 1);
          else if (child.isfolder !== false) throw unavailable();
          else if (this.allowed(path) && uploadKind(path) === kind) {
            const fileId = `f${id(child.fileid)}`;
            if (seen.has(fileId)) throw unavailable();
            seen.add(fileId);
            const entry = this.observation(child, path, folderId, kind);
            items.push(entry);
            if (
              items.length > limit ||
              (kind === "note" && entry.size > PCLOUD_MAX_NOTE_BYTES)
            )
              throw new SourceError("SOURCE_TOO_LARGE");
          }
        }
      };
      walk(data.metadata, this.rootId, "", 0);
      return items.sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      );
    });
  }
  private pathChild(folder: Metadata, name: string) {
    const matches = (folder.contents as unknown[])
      .map(record)
      .filter((child) => child.name === name);
    if (matches.length > 1) throw unavailable();
    return matches[0];
  }
  private checkChild(child: Metadata, folderId: string, requireOwned = false) {
    if (
      id(child.parentfolderid) !== folderId ||
      child.encrypted ||
      child.isencrypted ||
      child.isdeleted ||
      (requireOwned && !ownedUnshared(child))
    )
      throw new SourceError("SOURCE_EXCLUDED");
  }
  private async locate(
    path: string,
    signal: AbortSignal,
    createParents = false,
    requireOwned = false,
    reportTemporaryErrors = false,
  ) {
    const kind = this.check(path);
    const segments = path.split("/");
    if (segments.length > 64) throw new SourceError("SOURCE_EXCLUDED");
    let folderId = this.rootId;
    for (let i = 0; i < segments.length; i++) {
      const parentPath = segments.slice(0, i).join("/");
      const data = await this.call(
        "listfolder",
        this.folderSelector(folderId, parentPath),
        signal,
        undefined,
        reportTemporaryErrors,
      );
      const metadata = record(data.metadata);
      if (
        this.options.folderPath !== undefined &&
        id(metadata.folderid) !== folderId
      )
        throw new SourceError("SOURCE_REVISION_MISMATCH");
      const folder = this.folder(metadata, folderId);
      this.verifyFolderPath(folder, parentPath);
      if (
        data.truncated ||
        data.has_more ||
        folder.truncated ||
        folder.has_more
      )
        throw unavailable();
      if (requireOwned && !ownedUnshared(folder)) throw unavailable();
      const child = this.pathChild(folder, segments[i]!);
      if (!child) {
        if (i === segments.length - 1) return { folderId, folder, entry: null };
        if (!createParents) return null;
        const created = record(
          (
            await this.call(
              "createfolderifnotexists",
              { folderid: folderId, name: segments[i]! },
              signal,
            )
          ).metadata,
        );
        if (
          created.isfolder !== true ||
          created.name !== segments[i] ||
          id(created.parentfolderid) !== folderId ||
          created.encrypted ||
          created.isencrypted ||
          created.isdeleted
        )
          throw unavailable();
        folderId = id(created.folderid);
        continue;
      }
      this.checkChild(child, folderId, requireOwned);
      if (i === segments.length - 1)
        return child.isfolder === true
          ? null
          : {
              folderId,
              folder,
              entry: this.observation(child, path, folderId, kind),
            };
      if (child.isfolder !== true) return null;
      folderId = id(child.folderid);
    }
    return null;
  }
  private async resolve(
    path: string,
    signal: AbortSignal,
    reportTemporaryErrors = false,
  ) {
    return (
      (await this.locate(path, signal, false, false, reportTemporaryErrors))
        ?.entry ?? null
    );
  }
  async observeNote(path: string, signal?: AbortSignal) {
    if (this.check(path) !== "note") throw new SourceError("SOURCE_EXCLUDED");
    return this.operation(signal, (s) => this.resolve(path, s, true));
  }

  async writeNote(
    path: string,
    expectedRevision: string | null,
    bytes: Uint8Array | null,
    signal?: AbortSignal,
  ): Promise<SourceEntry | null> {
    if (this.check(path) !== "note") throw new SourceError("SOURCE_EXCLUDED");
    return this.writeFile(path, expectedRevision, bytes, signal);
  }

  /** Requires exclusive write ownership of the configured folder scope. */
  async writeFile(
    path: string,
    expectedRevision: string | null,
    bytes: Uint8Array | null,
    signal?: AbortSignal,
  ): Promise<SourceEntry | null> {
    if (!this.options.writesEnabled) throw unavailable();
    const kind = this.check(path);
    if (
      kind === "guidance" &&
      (!/\.(md|markdown)$/i.test(path) ||
        expectedRevision === null ||
        bytes === null)
    )
      throw new SourceError("SOURCE_EXCLUDED");
    if (bytes && bytes.length > uploadLimit(kind))
      throw new SourceError("SOURCE_TOO_LARGE");
    if (bytes && kind !== "attachment") decodeText(bytes);
    const desired = bytes ? await contentRevision(bytes) : null;
    return this.operation(signal, async (signal) => {
      const target = await this.locate(
        path,
        signal,
        expectedRevision === null && bytes !== null,
      );
      if (!target) throw new PCloudWriteConflict();
      const current = target.entry
        ? (await this.readObserved(target.entry, signal)).entry.revision
        : null;
      if (current !== expectedRevision) throw new PCloudWriteConflict();
      if (bytes) {
        await this.call(
          "uploadfile",
          { folderid: target.folderId, nopartial: "1" },
          signal,
          { name: path.split("/").at(-1)!, bytes },
        );
      } else if (target.entry) {
        const [fileid] = JSON.parse(target.entry.version) as [string];
        await this.call("deletefile", { fileid }, signal);
      }
      const after =
        (await this.readCurrentFile(path, undefined, signal))?.entry ?? null;
      if ((after?.revision ?? null) !== desired)
        throw new SourceError("SOURCE_REVISION_MISMATCH");
      return after;
    });
  }

  async readObserved(
    entry: PCloudObservation<SourceEntry["kind"]>,
    signal?: AbortSignal,
    reportTemporaryErrors = false,
  ) {
    if (entry.size > uploadLimit(entry.kind))
      throw new SourceError("SOURCE_TOO_LARGE");
    return this.operation(signal, async (signal) => {
      const before = await this.resolve(
        entry.path,
        signal,
        reportTemporaryErrors,
      );
      if (!matchesPCloudObservation(entry, before))
        throw new SourceError("SOURCE_REVISION_MISMATCH");
      const bytes = await this.downloadObserved(
        entry,
        signal,
        reportTemporaryErrors,
      );
      const after = await this.resolve(
        entry.path,
        signal,
        reportTemporaryErrors,
      );
      if (
        bytes.length !== entry.size ||
        !matchesPCloudObservation(entry, after)
      )
        throw new SourceError("SOURCE_REVISION_MISMATCH");
      return this.verifiedBody(entry, bytes);
    });
  }

  /** Re-observe a bounded group of siblings on both sides of the downloads. */
  async readObservedNotes(entries: readonly PCloudObservation[]) {
    const first = entries[0];
    if (
      !first ||
      entries.length > PCLOUD_READ_BATCH_SIZE ||
      entries.reduce((size, entry) => size + entry.size, 0) >
        PCLOUD_MAX_NOTE_BYTES
    )
      throw new SourceError("SOURCE_TOO_LARGE");
    const parent = first.path.slice(0, first.path.lastIndexOf("/") + 1);
    for (const entry of entries) {
      if (
        this.check(entry.path) !== "note" ||
        entry.kind !== "note" ||
        entry.path.slice(0, entry.path.lastIndexOf("/") + 1) !== parent
      )
        throw new SourceError("SOURCE_EXCLUDED");
    }
    return this.operation(undefined, async (signal) => {
      const verify = async () => {
        const located = await this.locate(
          first.path,
          signal,
          false,
          false,
          true,
        );
        if (!located || !matchesPCloudObservation(first, located.entry))
          throw new SourceError("SOURCE_REVISION_MISMATCH");
        for (const entry of entries.slice(1)) {
          const child = this.pathChild(
            located.folder,
            entry.path.slice(parent.length),
          );
          if (!child || child.isfolder === true)
            throw new SourceError("SOURCE_REVISION_MISMATCH");
          this.checkChild(child, located.folderId);
          const observed = this.observation(
            child,
            entry.path,
            located.folderId,
            "note",
          );
          if (!matchesPCloudObservation(entry, observed))
            throw new SourceError("SOURCE_REVISION_MISMATCH");
        }
      };
      await verify();
      const bodies: Uint8Array[] = [];
      for (const entry of entries)
        bodies.push(await this.downloadObserved(entry, signal, true));
      await verify();
      return Promise.all(
        entries.map((entry, i) => {
          const bytes = bodies[i]!;
          if (bytes.length !== entry.size)
            throw new SourceError("SOURCE_REVISION_MISMATCH");
          return this.verifiedBody(entry, bytes);
        }),
      );
    });
  }

  private async verifiedBody(
    entry: PCloudObservation<SourceEntry["kind"]>,
    bytes: Uint8Array,
  ) {
    const text = entry.kind === "attachment" ? undefined : decodeText(bytes);
    return {
      bytes,
      text,
      entry: {
        path: entry.path,
        kind: entry.kind,
        size: bytes.length,
        updated: entry.updated,
        revision: await contentRevision(bytes),
      } satisfies SourceEntry,
    };
  }

  private async downloadObserved(
    entry: PCloudObservation<SourceEntry["kind"]>,
    signal: AbortSignal,
    reportTemporaryErrors: boolean,
  ) {
    const [fileid] = JSON.parse(entry.version) as string[];
    const data = await this.call(
      "getfilelink",
      { fileid: fileid!, forcedownload: "1" },
      signal,
      undefined,
      reportTemporaryErrors,
    );
    const host = Array.isArray(data.hosts) ? data.hosts[0] : null;
    if (
      typeof host !== "string" ||
      !/^[a-z\d-]+\.pcloud\.com$/i.test(host) ||
      typeof data.path !== "string" ||
      !data.path.startsWith("/") ||
      data.path.startsWith("//") ||
      /[\\\r\n]/.test(data.path)
    )
      throw unavailable();
    const url = new URL(`https://${host}${data.path}`);
    if (
      url.hostname !== host.toLowerCase() ||
      url.username ||
      url.password ||
      url.port
    )
      throw unavailable();
    const init = { signal, redirect: "manual" } as const;
    const response = reportTemporaryErrors
      ? await this.providerResponse(url, init, true)
      : await this.fetcher(url, init);
    if (reportTemporaryErrors && response.status === 404) {
      await response.body?.cancel().catch(() => {});
      throw new SourceError("SOURCE_NOT_FOUND");
    }
    return bounded(response, entry.size, reportTemporaryErrors).catch(
      (error: unknown) => {
        if (
          reportTemporaryErrors &&
          error instanceof SourceError &&
          error.code === "SOURCE_TOO_LARGE"
        )
          throw new SourceError("SOURCE_REVISION_MISMATCH");
        throw error;
      },
    );
  }
  async readCurrent(
    path: string,
    maxBytes = PCLOUD_MAX_NOTE_BYTES,
    signal?: AbortSignal,
  ) {
    if (this.check(path) !== "note") throw new SourceError("SOURCE_EXCLUDED");
    return this.readCurrentFile(path, maxBytes, signal);
  }
  async readCurrentFile(path: string, maxBytes?: number, signal?: AbortSignal) {
    const observed = await this.operation(signal, (s) => this.resolve(path, s));
    if (!observed) return null;
    if (observed.size > (maxBytes ?? uploadLimit(observed.kind)))
      throw new SourceError("SOURCE_TOO_LARGE");
    return this.readObserved(observed, signal);
  }
  async stat(path: string, signal?: AbortSignal): Promise<SourceEntry | null> {
    return (await this.readCurrent(path, undefined, signal))?.entry ?? null;
  }
  async listGuidance() {
    return {
      guidance: (await this.observeKind("guidance", 500)).map(
        guidanceCandidate,
      ),
    };
  }
  async getGuidance(path: string, allowLarge: boolean) {
    if (this.check(path) !== "guidance") return null;
    const observed = await this.operation(undefined, (signal) =>
      this.resolve(path, signal),
    );
    if (!observed) return null;
    const limit = allowLarge
      ? uploadLimit("guidance")
      : DEFAULT_NOTE_RETRIEVAL_SIZE_LIMIT;
    if (observed.size > limit)
      throw new RetrievalSizeError(
        "GUIDANCE_TOO_LARGE",
        "Guidance exceeds the retrieval size limit.",
      );
    const { bytes, entry } = await this.readObserved(observed);
    return {
      ...guidanceCandidate(observed),
      version: entry.revision,
      content: new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes),
      contentType: /\.(md|markdown|mdc)$/i.test(path)
        ? "text/markdown; charset=utf-8"
        : "text/plain; charset=utf-8",
    };
  }
  async getAttachment(path: string, download: boolean, allowLarge: boolean) {
    if (this.check(path) !== "attachment") return null;
    const observed = await this.operation(undefined, (signal) =>
      this.resolve(path, signal),
    );
    if (!observed) return null;
    const limit = allowLarge
      ? uploadLimit("attachment")
      : DEFAULT_ATTACHMENT_DOWNLOAD_SIZE_LIMIT;
    const metadata = {
      path,
      fileName: path.split("/").at(-1)!,
      size: observed.size,
      downloadAvailable: observed.size <= limit,
    };
    if (!download) return { metadata };
    if (!metadata.downloadAvailable)
      throw new RetrievalSizeError(
        "ATTACHMENT_TOO_LARGE",
        "Attachment exceeds the download size limit.",
      );
    const { bytes, entry } = await this.readObserved(observed);
    return { metadata, bytes, version: entry.revision };
  }
  async readBytes(path: string, options: SourceReadOptions) {
    if (this.check(path) !== "note") throw new SourceError("SOURCE_EXCLUDED");
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0)
      throw new SourceError("SOURCE_TOO_LARGE");
    const observed = await this.operation(options.signal, (s) =>
      this.resolve(path, s),
    );
    if (!observed) throw new SourceError("SOURCE_NOT_FOUND");
    if (observed.size > options.maxBytes)
      throw new SourceError("SOURCE_TOO_LARGE");
    const { bytes, entry } = await this.readObserved(observed, options.signal);
    if (entry.revision !== options.expectedRevision)
      throw new SourceError("SOURCE_REVISION_MISMATCH");
    return new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    });
  }
  async readText(path: string, options: SourceReadOptions) {
    const bytes = await bounded(
      new Response(await this.readBytes(path, options)),
      options.maxBytes,
    );
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new SourceError("SOURCE_NOT_UTF8");
    }
  }
  async list(request: PageRequest) {
    pageLimit(request.limit);
    const observed = await this.observe(request.signal);
    const signature = await contentRevision(JSON.stringify(observed));
    let after = "";
    if (request.cursor) {
      try {
        if (request.cursor.length > 2048) throw new Error();
        const cursor: unknown = JSON.parse(request.cursor);
        if (
          !Array.isArray(cursor) ||
          cursor.length !== 2 ||
          typeof cursor[0] !== "string" ||
          typeof cursor[1] !== "string" ||
          !/^[a-f0-9]{64}$/.test(cursor[0])
        )
          throw new Error();
        after = canonicalSourcePath(cursor[1]);
        if (cursor[0] !== signature)
          throw new SourceError("SOURCE_REVISION_MISMATCH");
      } catch (error) {
        if (
          error instanceof SourceError &&
          error.code === "SOURCE_REVISION_MISMATCH"
        )
          throw error;
        throw new SourceError("INVALID_CURSOR");
      }
    }
    const remaining = observed.filter((e) => e.path > after);
    const page = remaining.slice(0, request.limit);
    const items: SourceEntry[] = [];
    for (const entry of page)
      items.push((await this.readObserved(entry, request.signal)).entry);
    return {
      items,
      cursor:
        remaining.length > page.length
          ? JSON.stringify([signature, page.at(-1)!.path])
          : undefined,
    };
  }
}

function decodeText(bytes: Uint8Array) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) throw new Error();
    return text;
  } catch {
    throw new SourceError("SOURCE_NOT_UTF8");
  }
}

function guidanceCandidate(
  entry: Pick<PCloudObservation<"guidance">, "path" | "size" | "updated">,
) {
  const { path, size, updated } = entry;
  const kind = guidanceKind(path)!;
  const scope =
    kind === "cursor_rule"
      ? path.split(/(?:^|\/)\.cursor\/rules\//)[0]!
      : path.split("/").slice(0, -1).join("/");
  return {
    path,
    kind,
    scope,
    appliesTo: scope ? `${scope}/**` : "**",
    size,
    updated,
  };
}
