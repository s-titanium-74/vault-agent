import {
  orientationAccumulators,
  type OrientationContext,
  type OrientationParams,
} from "@vault-agent/core/portable";
import type { D1MetadataStore } from "./d1.js";
import { CloudError } from "./errors.js";

type Operation = keyof typeof orientationAccumulators;
const PAGE_SIZE = 64;
const MAX_PAGES = 512;
const MAX_KEYS = 50_000;
const MAX_KEY_BYTES = 8 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const TIME_BUDGET_MS = 15_000;

function budgetExceeded(): never {
  throw new CloudError("INDEX_BUDGET_EXCEEDED", 413);
}

export function isOrientationOperation(
  operation: string,
): operation is Operation {
  return Object.hasOwn(orientationAccumulators, operation);
}

export async function readPCloudOrientation(
  metadata: D1MetadataStore,
  operation: Operation,
  params: OrientationParams,
  context: Omit<OrientationContext, "store">,
) {
  const encoder = new TextEncoder();
  const deadline = Date.now() + TIME_BUDGET_MS;
  let keys = 0;
  let keyBytes = 0;
  const accumulator = orientationAccumulators[operation](
    { ...context, store: { getManifest: () => metadata.manifest } },
    params,
    (key) => {
      keys++;
      keyBytes += encoder.encode(key).byteLength;
      if (keys > MAX_KEYS || keyBytes > MAX_KEY_BYTES) budgetExceeded();
    },
  );
  const fields =
    operation === "vault_tree"
      ? "path"
      : operation === "vault_tags"
        ? "tags"
        : "facets";
  let cursor = "";
  for (let i = 0; i < MAX_PAGES; i++) {
    if (Date.now() >= deadline) budgetExceeded();
    const page = await metadata.orientationPage(cursor, PAGE_SIZE, fields);
    if (Date.now() >= deadline) budgetExceeded();
    for (const row of page.items) accumulator.add(row);
    if (page.cursor === undefined) {
      const result = accumulator.finish();
      let textBytes = 0;
      const payload = JSON.stringify(result.data, (_key, value: unknown) => {
        if (typeof value === "string") {
          textBytes += encoder.encode(JSON.stringify(value)).byteLength;
          if (textBytes > MAX_PAYLOAD_BYTES) budgetExceeded();
        }
        return value;
      });
      if (
        Date.now() >= deadline ||
        encoder.encode(payload).byteLength > MAX_PAYLOAD_BYTES
      )
        budgetExceeded();
      return result;
    }
    cursor = page.cursor;
  }
  return budgetExceeded();
}
