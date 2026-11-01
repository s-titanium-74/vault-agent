// Local fault injection only. Never deploy this entry point.
import counter from "./ingestion-cost-worker.js";
import type { Env } from "../src/config.js";

export default {
  async fetch(request: Request, env: Env) {
    const fault = request.headers.get("X-Coarse-Fault");
    const db = env.DB,
      bucket = env.SOURCE;
    let lists = 0,
      fired = false;
    const statements = new WeakMap<D1PreparedStatement, string>();
    function statement(
      original: D1PreparedStatement,
      sql: string,
    ): D1PreparedStatement {
      const wrapped = new Proxy(original, {
        get(target, key) {
          if (key === "bind")
            return (...values: unknown[]) =>
              statement(target.bind(...values), sql);
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      statements.set(wrapped, sql);
      return wrapped;
    }
    env = {
      ...env,
      SOURCE: new Proxy(bucket, {
        get(target, key) {
          if (key === "list")
            return async (options: R2ListOptions) => {
              lists++;
              if (lists === 2 && fault === "membership")
                await bucket.put(
                  `${env.VAULT_ID}/source/Notes/Unexpected.md`,
                  "# Unexpected\nSynthetic membership race.\n",
                );
              return target.list(options);
            };
          if (key === "put")
            return async (
              key: string,
              value: Parameters<R2Bucket["put"]>[1],
              options: R2PutOptions,
            ) => {
              const result = await target.put(key, value, options);
              if (
                !fired &&
                ((fault === "interrupted" && key.includes("/.updates/")) ||
                  (fault === "build-interrupted" &&
                    !key.includes("/source/") &&
                    !key.includes("/staging/")))
              ) {
                fired = true;
                // Emulate an unavailable D1 after R2 staging: no durable checkpoint.
                throw new Error("D1_ERROR: daily rows written quota exceeded");
              }
              return result;
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
      DB: new Proxy(db, {
        get(target, key) {
          if (key === "prepare")
            return (sql: string) => statement(target.prepare(sql), sql);
          if (key === "batch")
            return async (batch: D1PreparedStatement[]) => {
              const publishing = batch.some((s) =>
                statements.get(s)?.startsWith("INSERT INTO publications"),
              );
              if (
                !fired &&
                publishing &&
                ["epoch", "lease", "quota"].includes(fault ?? "")
              ) {
                fired = true;
                if (fault === "epoch")
                  await db
                    .prepare("UPDATE publications SET epoch=epoch+1")
                    .run();
                if (fault === "lease")
                  await db
                    .prepare(
                      "UPDATE ingestion_jobs SET lease='replacement-token' WHERE state='scanning'",
                    )
                    .run();
                if (fault === "quota")
                  throw new Error(
                    "D1_ERROR: daily rows written quota exceeded",
                  );
              }
              const result = await target.batch(batch);
              if (!fired && publishing && fault === "lost-response") {
                fired = true;
                throw new Error("Synthetic lost commit response");
              }
              return result;
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    return counter.fetch(request, env);
  },
};
