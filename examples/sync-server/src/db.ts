import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

export interface Queryable {
  query<Row>(sql: string, params?: unknown[]): Promise<Row[]>;
  /** Runs a script of several statements. */
  exec(sql: string): Promise<void>;
}

/** The small part of Postgres the server uses; the tests implement it with PGlite. */
export interface Database extends Queryable {
  /** Runs `work` in one READ COMMITTED transaction. */
  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T>;
  /**
   * Receives the user id of every committed push, from all server processes.
   * `onGap` runs after a lost connection is restored: notifications may be missing.
   */
  listen(onChange: (userId: string) => void, onGap: () => void): Promise<void>;
  close(): Promise<void>;
}

export function connectPostgres(connectionString: string): Database {
  const pool = new pg.Pool({ connectionString });
  // Without a handler, a dropped idle connection would end the process.
  pool.on('error', (error) => console.error('Postgres pool:', error.message));

  let listener: pg.Client | undefined;
  let closed = false;

  const queryable = (on: pg.Pool | pg.PoolClient): Queryable => ({
    query: async <Row>(sql: string, params?: unknown[]) =>
      (await on.query(sql, params)).rows as Row[],
    exec: async (sql) => {
      await on.query(sql);
    },
  });

  return {
    ...queryable(pool),

    async transaction(work) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const result = await work(queryable(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch((e: Error) => {
          broken = e;
        });
        throw error;
      } finally {
        client.release(broken);
      }
    },

    async listen(onChange, onGap) {
      const connect = async () => {
        const client = new pg.Client({
          connectionString,
          keepAlive: true,
          keepAliveInitialDelayMillis: 10_000,
        });
        client.on('error', (error) =>
          console.error('Postgres listener:', error.message),
        );
        client.on('notification', ({ payload }) => {
          if (payload) onChange(payload);
        });
        try {
          await client.connect();
          await client.query('LISTEN sync_changes');
        } catch (error) {
          await client.end().catch(() => {});
          throw error;
        }
        if (closed) return client.end();
        listener = client;
        client.once('end', () => void reconnect());
      };
      const reconnect = async () => {
        while (!closed) {
          await sleep(1000);
          try {
            await connect();
            onGap();
            return;
          } catch (error) {
            console.error('Postgres listener:', (error as Error).message);
          }
        }
      };
      await connect();
    },

    async close() {
      closed = true;
      await listener?.end();
      await pool.end();
    },
  };
}

/** Applies the files in `migrations/` that this database has not seen, in name order. */
export async function migrate(db: Database): Promise<void> {
  const folder = new URL('../migrations/', import.meta.url);
  const names = (await readdir(folder)).filter((f) => f.endsWith('.sql')).sort();
  await db.transaction(async (tx) => {
    // Server processes that start at the same time take turns.
    await tx.query('SELECT pg_advisory_xact_lock(7203948571)');
    await tx.exec(
      'CREATE TABLE IF NOT EXISTS sync_migrations (name text PRIMARY KEY)',
    );
    const rows = await tx.query<{ name: string }>('SELECT name FROM sync_migrations');
    const done = new Set(rows.map((row) => row.name));
    for (const name of names) {
      if (done.has(name)) continue;
      await tx.exec(await readFile(new URL(name, folder), 'utf8'));
      await tx.query('INSERT INTO sync_migrations (name) VALUES ($1)', [name]);
    }
  });
}
