import { PGlite, type Transaction } from '@electric-sql/pglite';
import type { Database, Queryable } from '../src/db.js';

/** Postgres compiled to WASM, in memory. It has a single connection. */
export function connectPglite(): Database {
  const pglite = new PGlite();
  const queryable = (on: PGlite | Transaction): Queryable => ({
    query: async <Row>(sql: string, params?: unknown[]) =>
      (await on.query<Row>(sql, params)).rows,
    exec: async (sql) => {
      await on.exec(sql);
    },
  });
  return {
    ...queryable(pglite),
    transaction: (work) => pglite.transaction((tx) => work(queryable(tx))),
    listen: async (onChange) => {
      await pglite.listen('sync_changes', onChange);
    },
    close: () => pglite.close(),
  };
}
