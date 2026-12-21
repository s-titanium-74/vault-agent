// Test-only wrapper for deterministic simulated Cron clock/configuration.
import worker from "./ingestion-worker.js";
import type { Env } from "../src/config.js";
export default {
  async fetch(request: Request, env: Env) {
    const batch = request.headers.get("X-Synthetic-Batch-Seconds");
    const limit = request.headers.get("X-Synthetic-Cron-Limit");
    const offset = Number(request.headers.get("X-Synthetic-Clock-Offset") ?? 0);
    const deadline = request.headers.get("X-Synthetic-Deadline");
    let jobReads = 0;
    const realNow = Date.now;
    let extra = 0;
    Date.now = () => realNow() + offset + extra;
    if (deadline !== null) {
      const db = env.DB;
      env = {
        ...env,
        DB: new Proxy(db, {
          get(target, key) {
            if (key === "prepare")
              return (sql: string) => {
                if (
                  sql.startsWith("SELECT * FROM ingestion_jobs WHERE id=") &&
                  ++jobReads === (deadline === "true" ? 1 : Number(deadline))
                )
                  extra = 20000;
                return target.prepare(sql);
              };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      };
    }
    try {
      return await worker.fetch(request, {
        ...env,
        ...(batch === null ? {} : { PCLOUD_DIFF_BATCH_SECONDS: batch }),
        ...(limit === null ? {} : { PCLOUD_CRON_MAX_CHECKPOINTS: limit }),
      });
    } finally {
      Date.now = realNow;
    }
  },
};
