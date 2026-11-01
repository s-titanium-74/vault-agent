// Local synthetic write attribution only. Never deploy this wrapper.
import comparator from "./trigram-benchmark-worker.js";
import type { Env } from "../src/config.js";

type Counts = { statements: number; rowsRead: number; rowsWritten: number };
function label(sql: string): string {
  if (/^(SELECT|WITH|PRAGMA)\b/.test(sql)) return "reads";
  if (/^UPDATE ingestion_jobs SET lease=/.test(sql)) return "job.lease";
  if (/^INSERT OR REPLACE INTO ingestion_guard\b/.test(sql)) return "job.fence";
  if (/^UPDATE ingestion_jobs SET state=\?,data=/.test(sql))
    return "job.checkpoint";
  if (/^INSERT INTO ingestion_jobs\b/.test(sql)) return "job.admit";
  if (/^UPDATE ingestion_state SET job=/.test(sql)) return "job.select";
  if (/^INSERT OR REPLACE INTO ingestion_entries\b/.test(sql))
    return "staging.list_entries";
  if (/^UPDATE ingestion_entries AS e SET processed=1,digest=/.test(sql))
    return "staging.mark_unchanged";
  if (/^UPDATE ingestion_entries SET processed=1/.test(sql))
    return "staging.mark_processed";
  if (/^INSERT(?: OR REPLACE)? INTO prepared_deltas\b/.test(sql))
    return "staging.prepared_delta";
  if (/^(INSERT INTO|DELETE FROM|UPDATE) grams\b/.test(sql))
    return "index.ordinary_grams";
  if (
    /^(CREATE VIRTUAL TABLE|INSERT INTO|DELETE FROM|DROP TABLE IF EXISTS) tri_[a-f0-9]{64}\b/.test(
      sql,
    )
  )
    return "index.native_fts";
  if (
    /^(CREATE VIRTUAL TABLE|INSERT INTO|DELETE FROM|DROP TABLE IF EXISTS) fts_[a-f0-9]{64}\b/.test(
      sql,
    )
  )
    return "index.fts";
  if (/^(INSERT INTO|UPDATE|DELETE FROM) notes\b/.test(sql))
    return "data.notes";
  if (/^(INSERT INTO|UPDATE|DELETE FROM) chunks\b/.test(sql))
    return "data.chunks";
  if (/^(INSERT INTO|UPDATE|DELETE FROM) sources\b/.test(sql))
    return "data.sources";
  if (/^(INSERT INTO|UPDATE|DELETE FROM) source_objects\b/.test(sql))
    return "data.source_objects";
  if (
    /^(INSERT INTO|INSERT OR REPLACE INTO|DELETE FROM) source_observations\b/.test(
      sql,
    )
  )
    return "data.source_observations";
  if (/^(INSERT INTO|UPDATE|DELETE FROM) snapshots\b/.test(sql))
    return "data.manifest";
  if (/^(INSERT INTO|UPDATE) (publications|deployment)\b/.test(sql))
    return "data.publication";
  if (/^UPDATE ingestion_state SET (signature|observed)=/.test(sql))
    return "data.observation_summary";
  if (/^INSERT OR REPLACE INTO retired_objects\b/.test(sql))
    return "cleanup.retired_objects";
  if (/^DELETE FROM embedding_cache\b/.test(sql))
    return "cleanup.embedding_cache";
  return "other";
}
export default {
  async fetch(request: Request, env: Env) {
    let d1Requests = 0;
    const breakdown: Record<string, Counts> = {};
    const originals = new WeakMap<
      D1PreparedStatement,
      { statement: D1PreparedStatement; label: string }
    >();
    const count = (result: D1Result, name: string) => {
      const group = (breakdown[name] ??= {
        statements: 0,
        rowsRead: 0,
        rowsWritten: 0,
      });
      group.statements++;
      group.rowsRead += result.meta.rows_read;
      group.rowsWritten += result.meta.rows_written;
      return result;
    };
    function client<T extends D1Database | D1DatabaseSession>(db: T): T {
      function statement(
        original: D1PreparedStatement,
        name: string,
      ): D1PreparedStatement {
        const proxy = new Proxy(original, {
          get(target, key) {
            if (key === "bind")
              return (...args: unknown[]) =>
                statement(target.bind(...args), name);
            if (key === "first" || key === "all" || key === "run")
              return async (column?: string) => {
                d1Requests++;
                const result = count(
                  await target[key === "run" ? "run" : "all"](),
                  name,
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
        originals.set(proxy, { statement: original, label: name });
        return proxy;
      }
      return new Proxy(db, {
        get(target, key) {
          if (key === "prepare")
            return (sql: string) => statement(target.prepare(sql), label(sql));
          if (key === "withSession" && "withSession" in db)
            return (constraint?: string) => client(db.withSession(constraint));
          if (key === "batch")
            return async (statements: D1PreparedStatement[]) => {
              d1Requests++;
              const entries = statements.map(
                (s) => originals.get(s) ?? { statement: s, label: "untracked" },
              );
              return (await target.batch(entries.map((e) => e.statement))).map(
                (r, i) => count(r, entries[i]!.label),
              );
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }
    const response = await comparator.fetch(request, {
      ...env,
      DB: client(env.DB),
    });
    const metrics = JSON.parse(response.headers.get("X-Benchmark-Metrics")!);
    response.headers.set(
      "X-Benchmark-Metrics",
      JSON.stringify({ ...metrics, breakdown, d1Requests }),
    );
    return response;
  },
};
