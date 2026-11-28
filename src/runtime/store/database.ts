import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { Kysely, PostgresDialect, SqliteDialect, type PostgresPool, type SqliteDatabase } from 'kysely';
import { Migrator } from 'kysely/migration';
import pg from 'pg';
import type { Config } from '../config/config.js';
import { migrationProvider, type Dialect } from './migrations.js';
import type { Database } from './schema.js';

export type Db = Kysely<Database>;

/** An open database and which of the two it is. */
export interface OpenDatabase {
  db: Db;
  dialect: Dialect;
}

/** Open the database the config names and bring it to the current schema. */
export async function openDatabase(database: Config['database']): Promise<OpenDatabase> {
  if (database.kind === 'sqlite') return { db: await openSqlite(database.file), dialect: 'sqlite' };
  const pool = new pg.Pool({ connectionString: database.url, max: 10, connectionTimeoutMillis: 30_000 });
  try {
    return { db: await openPostgres(pool), dialect: 'postgres' };
  } catch (error) {
    // A pool left open would keep the process alive after it refused to start.
    await pool.end().catch(() => undefined);
    throw error;
  }
}

/** Open a SQLite database and bring it to the current schema. `:memory:` is for tests. */
export async function openSqlite(file: string): Promise<Db> {
  const sqlite = new DatabaseSync(file);
  sqlite.exec('PRAGMA journal_mode = WAL');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const db = new Kysely<Database>({ dialect: new SqliteDialect({ database: forKysely(sqlite) }) });
  await migrate(db, 'sqlite');
  return db;
}

/**
 * Open Postgres through a pool and bring it to the current schema. Several runtimes may do this at
 * once against one database: Kysely's migrator takes a lock, so the migrations run once.
 */
export async function openPostgres(pool: PostgresPool): Promise<Db> {
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  await migrate(db, 'postgres');
  return db;
}

/**
 * Node's built-in SQLite (decided 2026-09-19: nothing to install, nothing to compile) in the shape
 * Kysely's SQLite dialect expects. Kysely passes parameters as one array and asks each statement
 * whether it returns rows; `node:sqlite` takes parameters spread and answers through `columns()`.
 */
function forKysely(sqlite: DatabaseSync): SqliteDatabase {
  return {
    close: () => sqlite.close(),
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      const spread = (parameters: ReadonlyArray<unknown>) => parameters as SQLInputValue[];
      return {
        reader: statement.columns().length > 0,
        all: (parameters) => statement.all(...spread(parameters)),
        run: (parameters) => statement.run(...spread(parameters)),
        iterate: (parameters) => statement.iterate(...spread(parameters)),
      };
    },
  };
}

async function migrate(db: Db, dialect: Dialect): Promise<void> {
  const migrator = new Migrator({ db, provider: migrationProvider(dialect) });
  const { error } = await migrator.migrateToLatest();
  if (error) throw new Error('database migration failed', { cause: error });
}
