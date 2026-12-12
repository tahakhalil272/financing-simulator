import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "../config.js";

export type Database = DatabaseSync;

export function createDatabase(path = config.DATABASE_PATH): Database {
  const resolvedPath = path === ":memory:" ? path : isAbsolute(path) ? path : resolve(process.cwd(), path);
  if (resolvedPath !== ":memory:") mkdirSync(dirname(resolvedPath), { recursive: true });
  const db = new DatabaseSync(resolvedPath);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA journal_mode = WAL");
  runMigrations(db);
  return db;
}

export function runMigrations(db: Database, directory = resolve(process.cwd(), "migrations")): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const migrations = readdirSync(directory).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
  for (const migration of migrations) {
    const alreadyApplied = db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(migration);
    if (alreadyApplied) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(readFileSync(resolve(directory, migration), "utf8"));
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration, new Date().toISOString());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`Failed to apply migration ${migration}`, { cause: error });
    }
  }
}

export function inTransaction<T>(db: Database, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
