// Local synthetic measurement only. Never deploy this unauthenticated wrapper.
import worker from "../src/index.js";
import { tick } from "../src/ingestion.js";
import type { Env } from "../src/config.js";
import { measured } from "./remote-ingestion-worker.js";

type Variant = "current" | "fts-only" | "native-only" | "fts-plus-native";
type Category =
  "grams" | "unicodeFts" | "nativeFts" | "other" | "suppressedGrams";
type Entry = { statements: D1PreparedStatement[]; categories: Category[] };
function experiment(db: D1Database, variant: Variant) {
  const entries = new WeakMap<D1PreparedStatement, Entry>();
  const categories: Record<
    Category,
    { statements: number; rowsRead: number; rowsWritten: number }
  > = {
    grams: { statements: 0, rowsRead: 0, rowsWritten: 0 },
    unicodeFts: { statements: 0, rowsRead: 0, rowsWritten: 0 },
    nativeFts: { statements: 0, rowsRead: 0, rowsWritten: 0 },
    other: { statements: 0, rowsRead: 0, rowsWritten: 0 },
    suppressedGrams: { statements: 0, rowsRead: 0, rowsWritten: 0 },
  };
  const count = (result: D1Result, category: Category) => {
    categories[category].statements++;
    categories[category].rowsRead += result.meta.rows_read;
    categories[category].rowsWritten += result.meta.rows_written;
  };
  const combine = (results: D1Result[]): D1Result => ({
    ...results[0]!,
    meta: {
      ...results[0]!.meta,
      rows_read: results.reduce((n, r) => n + r.meta.rows_read, 0),
      rows_written: results.reduce((n, r) => n + r.meta.rows_written, 0),
      duration: results.reduce((n, r) => n + r.meta.duration, 0),
      changes: results.reduce((n, r) => n + r.meta.changes, 0),
    },
  });
  function wrapClient<T extends D1Database | D1DatabaseSession>(client: T): T {
    async function batch(statements: D1PreparedStatement[]) {
      const groups = statements.map(
        (statement) =>
          entries.get(statement) ?? {
            statements: [statement],
            categories: ["other" as Category],
          },
      );
      const results = await client.batch(groups.flatMap((g) => g.statements));
      let offset = 0;
      return groups.map((group) => {
        const part = results.slice(offset, offset + group.statements.length);
        offset += group.statements.length;
        part.forEach((result, index) =>
          count(result, group.categories[index]!),
        );
        return combine(part);
      });
    }
    function wrap(entry: Entry): D1PreparedStatement {
      const statement = new Proxy(entry.statements[0]!, {
        get(target, key) {
          if (key === "bind")
            return (...args: unknown[]) =>
              wrap({
                ...entry,
                statements: entry.statements.map((s) => s.bind(...args)),
              });
          if (key === "first" || key === "all" || key === "run")
            return async (column?: string) => {
              let result: D1Result;
              if (entry.statements.length > 1)
                result = (await batch([statement]))[0]!;
              else {
                result =
                  await entry.statements[0]![key === "run" ? "run" : "all"]();
                count(result, entry.categories[0]!);
              }
              if (key !== "first") return result;
              const row = (result.results[0] ?? null) as Record<
                string,
                unknown
              > | null;
              return column && row ? row[column] : row;
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      entries.set(statement, entry);
      return statement;
    }
    return new Proxy(client, {
      get(target, key) {
        if (key === "batch") return batch;
        if (key === "withSession" && "withSession" in client)
          return (constraint?: string) =>
            wrapClient(client.withSession(constraint));
        if (key === "prepare")
          return (sql: string) => {
            const gramMutation =
              /^(INSERT INTO grams|DELETE FROM grams)\b/.test(sql);
            const ftsMutation =
              /^(CREATE VIRTUAL TABLE|INSERT INTO|DELETE FROM|DROP TABLE IF EXISTS) fts_[a-f0-9]{64}\b/.test(
                sql,
              );
            if (gramMutation && variant !== "current") {
              const params = (sql.match(/\?/g) ?? []).length;
              return wrap({
                statements: [
                  client.prepare(
                    `SELECT ${Array(params).fill("?").join(",") || "1"} WHERE 0`,
                  ),
                ],
                categories: ["suppressedGrams"],
              });
            }
            if (ftsMutation) {
              const native = sql.replace(
                "tokenize='unicode61'",
                "tokenize='trigram'",
              );
              if (variant === "native-only")
                return wrap({
                  statements: [client.prepare(native)],
                  categories: ["nativeFts"],
                });
              if (variant === "fts-plus-native")
                return wrap({
                  statements: [
                    client.prepare(sql),
                    client.prepare(
                      native.replace(/fts_([a-f0-9]{64})/g, "tri_$1"),
                    ),
                  ],
                  categories: ["unicodeFts", "nativeFts"],
                });
              return wrap({
                statements: [client.prepare(sql)],
                categories: ["unicodeFts"],
              });
            }
            return wrap({
              statements: [client.prepare(sql)],
              categories: [gramMutation ? "grams" : "other"],
            });
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  return { DB: wrapClient(db), categories };
}

export default {
  async fetch(request: Request, env: Env) {
    const variant = request.headers.get("X-Benchmark-Variant") as Variant;
    if (
      !["current", "fts-only", "native-only", "fts-plus-native"].includes(
        variant,
      )
    )
      return new Response(null, { status: 400 });
    const e = experiment(env.DB, variant);
    const m = measured({ ...env, DB: e.DB });
    const started = Date.now();
    let response: Response;
    if (new URL(request.url).pathname === "/__tick") {
      await tick(m.env, () => {});
      response = Response.json({ ok: true });
    } else response = await worker.fetch(request, m.env);
    response.headers.set(
      "X-Benchmark-Metrics",
      JSON.stringify({
        counts: m.counts,
        categories: e.categories,
        wallMs: Date.now() - started,
      }),
    );
    return response;
  },
};
