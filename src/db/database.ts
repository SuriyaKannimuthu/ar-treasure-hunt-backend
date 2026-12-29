import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isBusy } from '../shared/errors.ts';

// src/db and dist/db sit at the same depth, so this resolves in both.
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

export class Database {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA busy_timeout = 5000');
    this.#enableWal();
    this.#db.exec('PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  }

  /**
   * Switching a new file to WAL can fail with SQLITE_BUSY at once, ignoring busy_timeout, when
   * several processes open it together. The mode is persistent, so this only matters on first start.
   */
  #enableWal(): void {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        this.#db.exec('PRAGMA journal_mode = WAL');
        return;
      } catch (err) {
        if (!isBusy(err) || Date.now() > deadline) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  }

  #prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.#prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.#prepare(sql).all(...params) as T[];
  }

  /** Returns the number of changed rows. */
  run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.#prepare(sql).run(...params).changes);
  }

  /**
   * Runs `fn` atomically. IMMEDIATE takes the write lock up front, so everything read inside is
   * still true at commit, even with other processes writing. `fn` must be synchronous.
   */
  transaction<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (err) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Applies pending migrations; safe when several processes start at once. */
  migrate(): string[] {
    return this.transaction(() => {
      this.#db.exec(
        'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT',
      );
      const done = new Set(
        this.all<{ name: string }>('SELECT name FROM schema_migrations').map((r) => r.name),
      );
      const pending = readdirSync(MIGRATIONS_DIR)
        .filter((f) => f.endsWith('.sql') && !done.has(f))
        .sort();
      for (const file of pending) {
        this.#db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
        this.run(
          'INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)',
          file,
          new Date().toISOString(),
        );
      }
      return pending;
    });
  }

  close(): void {
    this.#statements.clear();
    if (this.#db.isOpen) this.#db.close();
  }
}
