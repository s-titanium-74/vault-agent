type MeasuredWrites = { source: "measured"; rows: number };
export type CronWrites = MeasuredWrites | { source: "unavailable" };

/** Cron uses prepare/bind and batch. Its first() calls are all read-only. */
export function cronWriteMeter(db: D1Database) {
  let rows = 0;
  let missing = false;
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const measure = async <T>(
    execute: () => Promise<T>,
    results: (value: T) => D1Result[],
  ) => {
    try {
      const value = await execute();
      for (const result of results(value)) {
        const count = result.meta?.rows_written;
        if (Number.isSafeInteger(count) && count >= 0) rows += count;
        else missing = true;
      }
      return value;
    } catch (error) {
      missing = true;
      throw error;
    }
  };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, key) {
        if (key === "bind")
          return (...args: unknown[]) => wrap(target.bind(...args));
        if (key === "run" || key === "all")
          return () =>
            measure(
              () => target[key](),
              (result) => [result],
            );
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    originals.set(proxy, statement);
    return proxy;
  };
  return {
    db: new Proxy(db, {
      get(target, key) {
        if (key === "prepare")
          return (query: string) => wrap(target.prepare(query));
        if (key === "batch")
          return (statements: D1PreparedStatement[]) =>
            measure(
              () => target.batch(statements.map((s) => originals.get(s) ?? s)),
              (results) => results,
            );
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
    collect(): CronWrites {
      const measurement: CronWrites = missing
        ? { source: "unavailable" }
        : { source: "measured", rows };
      rows = 0;
      missing = false;
      return measurement;
    },
  };
}
