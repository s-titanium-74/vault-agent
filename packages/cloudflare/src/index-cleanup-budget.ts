import { planCleanupBatch } from "@vault-agent/core/portable";

// The reservation, transaction fence and settlement each update one row
// in a singleton table with an INTEGER PRIMARY KEY and no secondary indexes.
const accountingWrites = 3;

export async function indexCleanupBudget(db: D1Database, limit: number) {
  if (limit <= accountingWrites) return null;
  const available = await db
    .prepare(
      `SELECT date('now') AS day,
     IIF(day=date('now'),spent,0) AS spent
     FROM index_cleanup_budget WHERE id=1 AND lease_until<=unixepoch()`,
    )
    .first<{ day: string; spent: number }>();
  if (!available) return null;
  const remaining = limit - available.spent;
  if (remaining <= accountingWrites) return null;
  return {
    units(max: number, writesPerUnit: number) {
      return planCleanupBatch(remaining, max, writesPerUnit, accountingWrites);
    },
    async run(
      estimatedWrites: number | "fts",
      statements: D1PreparedStatement[],
      eligibility = "1",
      args: (number | string)[] = [],
    ) {
      const reserved =
        estimatedWrites === "fts"
          ? remaining
          : estimatedWrites + accountingWrites;
      if (reserved > remaining) return;
      const token = crypto.randomUUID();
      const { meta } = await db
        .prepare(
          `UPDATE index_cleanup_budget SET day=?,spent=?+?,token=?,lease_until=unixepoch()+120
         WHERE id=1 AND date('now')=? AND lease_until<=unixepoch()
         AND IIF(day=date('now'),spent,0)=?`,
        )
        .bind(
          available.day,
          available.spent,
          reserved,
          token,
          available.day,
          available.spent,
        )
        .run();
      if (!meta.changes) return;
      const batch = await db.batch([
        db
          .prepare(
            `UPDATE index_cleanup_budget SET spent=CASE
           WHEN day=date('now') AND token=? AND lease_until>unixepoch()
           AND (${eligibility}) THEN spent ELSE -1 END WHERE id=1`,
          )
          .bind(token, ...args),
        ...statements,
      ]);
      const spent = [meta, ...batch.map((result) => result.meta)].reduce(
        (total, result) => total + result.rows_written,
        1, // settlement
      );
      // The result of a successfully committed batch may be lost, in which
      // case the reservation is retained until rollover. Honor higher actual
      // costs if D1 wrote more rows, including index maintenance.
      if (!Number.isSafeInteger(spent) || spent < 1) return;
      await db
        .prepare(
          "UPDATE index_cleanup_budget SET spent=spent-?+?,lease_until=0 WHERE id=1 AND token=?",
        )
        .bind(reserved, spent, token)
        .run();
    },
  };
}

export type IndexCleanupBudget = NonNullable<
  Awaited<ReturnType<typeof indexCleanupBudget>>
>;

/** Delete from an ordinary table using an explicit upper bound on index work. */
export async function deleteCleanupPage(
  db: D1Database,
  budget: IndexCleanupBudget,
  table: string,
  where: string,
  args: (number | string)[],
  max: number,
  writesPerRow: number,
  eligibility: string,
  eligibilityArgs: (number | string)[],
): Promise<boolean> {
  const units = budget.units(max, writesPerRow);
  const candidates = await db
    .prepare(`SELECT rowid AS id FROM ${table} WHERE ${where} LIMIT ?`)
    .bind(...args, Math.max(1, units))
    .all<{ id: number }>();
  if (!candidates.results.length) return false;
  if (units) {
    await budget.run(
      candidates.results.length * writesPerRow,
      [
        db
          .prepare(
            `DELETE FROM ${table} WHERE ${where} AND rowid IN (SELECT value FROM json_each(?))`,
          )
          .bind(
            ...args,
            JSON.stringify(candidates.results.map(({ id }) => id)),
          ),
      ],
      eligibility,
      eligibilityArgs,
    );
  }
  return true;
}
