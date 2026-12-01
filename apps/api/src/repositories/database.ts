import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { projectRoot } from '../config/environment.js';

export function openDatabase(filename: string) {
  if (filename !== ':memory:')
    mkdirSync(dirname(filename), { recursive: true });
  const db = new Database(filename);
  try {
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
    db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)',
    );
    const directory = join(projectRoot, 'db/migrations');
    for (const name of readdirSync(directory)
      .filter((entry) => entry.endsWith('.sql'))
      .sort()) {
      if (
        db
          .prepare('SELECT name FROM schema_migrations WHERE name = ?')
          .get(name)
      )
        continue;
      const sql = readFileSync(join(directory, name), 'utf8');
      const rebuild = sql.startsWith('-- rebuild_foreign_keys');
      if (rebuild) db.pragma('foreign_keys = OFF');
      try {
        db.transaction(() => {
          db.exec(sql);
          if ((db.pragma('foreign_key_check') as unknown[]).length)
            throw new Error('MIGRATION_FOREIGN_KEY_VIOLATION');
          db.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(
            name,
          );
        })();
      } finally {
        if (rebuild) db.pragma('foreign_keys = ON');
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
