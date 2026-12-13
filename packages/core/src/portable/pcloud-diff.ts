import { isPCloudDiffCursor } from "./pcloud.js";
import { SourceError } from "./source-policy.js";

export interface PCloudDiffBaseline {
  cursor: string;
  scope: string;
  captured_at: number;
}

export function freshPCloudDiffBaseline(baseline: PCloudDiffBaseline) {
  const age = Date.now() - baseline.captured_at;
  return (
    Number.isSafeInteger(baseline.captured_at) && age >= 0 && age < 86400000
  );
}

type ReadHead = (signal?: AbortSignal) => Promise<string>;

async function readHead(read: ReadHead, signal?: AbortSignal) {
  try {
    return await read(signal);
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    return null;
  }
}

export async function capturePCloudCursor(
  read: ReadHead,
  scope: string,
): Promise<PCloudDiffBaseline | null> {
  const captured_at = Date.now();
  const cursor = await readHead(read);
  return isPCloudDiffCursor(cursor) ? { cursor, scope, captured_at } : null;
}

export async function probePCloudCursor(
  baseline: PCloudDiffBaseline | null,
  scope: () => Promise<string>,
  read: ReadHead,
  deadline: number,
): Promise<{
  result: "unchanged" | "changed" | "deferred";
  pages: number;
  files: number;
  nextHead?: string;
}> {
  const changed = { result: "changed" as const, pages: 0, files: 0 };
  if (
    !baseline ||
    !isPCloudDiffCursor(baseline.cursor) ||
    !freshPCloudDiffBaseline(baseline) ||
    baseline.scope !== (await scope())
  )
    return changed;
  const remaining = deadline - Date.now();
  if (remaining < 1) return { ...changed, result: "deferred" };
  const cursor = await readHead(read, AbortSignal.timeout(remaining));
  const sameScope =
    isPCloudDiffCursor(cursor) && baseline.scope === (await scope());
  const observed = { ...changed, pages: 1 };
  if (Date.now() >= deadline) return { ...observed, result: "deferred" };
  if (!sameScope || !freshPCloudDiffBaseline(baseline)) return observed;
  if (cursor === baseline.cursor) return { ...observed, result: "unchanged" };
  return BigInt(cursor) > BigInt(baseline.cursor)
    ? { ...observed, nextHead: cursor }
    : observed;
}
