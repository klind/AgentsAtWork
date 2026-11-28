import { PGlite } from '@electric-sql/pglite';
import type { PostgresPool, PostgresPoolClient } from 'kysely';
import { openPostgres, type Db } from '../../src/runtime/store/database.js';

/**
 * A real Postgres for tests, with no server: PGlite is Postgres compiled to WebAssembly, run in
 * the test process. It has one connection, so this pool hands it to one client at a time, as a pool
 * of one would: a transaction never interleaves with another query.
 */
export async function openPglite(): Promise<{ db: Db; close: () => Promise<void> }> {
  const pglite = await PGlite.create();
  let free: Promise<void> = Promise.resolve();
  const pool: PostgresPool = {
    async connect(): Promise<PostgresPoolClient> {
      let release!: () => void;
      const held = free;
      free = new Promise((resolve) => (release = resolve));
      await held;
      return {
        async query(sql: string, parameters: ReadonlyArray<unknown>) {
          const result = await pglite.query(sql, parameters as unknown[]);
          const command = /^\s*(\w+)/.exec(sql)?.[1]?.toUpperCase() ?? '';
          return { command, rowCount: result.affectedRows ?? result.rows.length, rows: result.rows };
        },
        release: () => release(),
      } as unknown as PostgresPoolClient;
    },
    end: async () => {},
    options: {},
  };
  const db = await openPostgres(pool);
  return { db, close: async () => {
    await db.destroy();
    await pglite.close();
  } };
}
