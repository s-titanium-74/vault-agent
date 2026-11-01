// Local synthetic measurement only. Never deploy this unauthenticated wrapper.
import worker from "../src/index.js";
import { tick } from "../src/ingestion.js";
import type { Env } from "../src/config.js";
import { measured } from "./remote-ingestion-worker.js";

type Category = "grams" | "unicodeFts" | "nativeFts" | "other";
function measuredIndexes(db: D1Database) {
  const originals = new WeakMap<
    D1PreparedStatement,
    { original: D1PreparedStatement; category: Category }
  >();
  const categories: Record<
    Category,
    { statements: number; rowsRead: number; rowsWritten: number }
  > = {
    grams: { statements: 0, rowsRead: 0, rowsWritten: 0 },
    unicodeFts: { statements: 0, rowsRead: 0, rowsWritten: 0 },
    nativeFts: { statements: 0, rowsRead: 0, rowsWritten: 0 },
    other: { statements: 0, rowsRead: 0, rowsWritten: 0 },
  };
  function count(result: D1Result, category: Category) {
    categories[category].statements++;
    categories[category].rowsRead += result.meta.rows_read;
    categories[category].rowsWritten += result.meta.rows_written;
    return result;
  }
  function client<T extends D1Database | D1DatabaseSession>(db: T): T {
    function statement(
      original: D1PreparedStatement,
      category: Category,
    ): D1PreparedStatement {
      const proxy = new Proxy(original, {
        get(target, key) {
          if (key === "bind")
            return (...values: unknown[]) =>
              statement(target.bind(...values), category);
          if (key === "first" || key === "all" || key === "run")
            return async (column?: string) => {
              const result = count(
                await target[key === "run" ? "run" : "all"](),
                category,
              );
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
      originals.set(proxy, { original, category });
      return proxy;
    }
    return new Proxy(db, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            const category: Category =
              /^(INSERT INTO|DELETE FROM) grams\b/.test(sql)
                ? "grams"
                : /^(CREATE VIRTUAL TABLE|INSERT INTO|DELETE FROM|DROP TABLE IF EXISTS) fts_[a-f0-9]{64}\b/.test(
                      sql,
                    )
                  ? "unicodeFts"
                  : /^(CREATE VIRTUAL TABLE|INSERT INTO|DELETE FROM|DROP TABLE IF EXISTS) tri_[a-f0-9]{64}\b/.test(
                        sql,
                      )
                    ? "nativeFts"
                    : "other";
            return statement(target.prepare(sql), category);
          };
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            const entries = statements.map(
              (s) =>
                originals.get(s) ?? {
                  original: s,
                  category: "other" as Category,
                },
            );
            const results = await target.batch(entries.map((e) => e.original));
            return results.map((r, i) => count(r, entries[i]!.category));
          };
        if (key === "withSession" && "withSession" in db)
          return (constraint?: string) => client(db.withSession(constraint));
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  return { DB: client(db), categories };
}

export default {
  async fetch(request: Request, env: Env) {
    const e = measuredIndexes(env.DB);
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
