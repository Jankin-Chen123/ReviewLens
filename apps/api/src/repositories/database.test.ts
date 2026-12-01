import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { projectRoot } from '../config/environment.js';
import { openDatabase } from './database.js';

it('scope migration preserves populated parent/child tables and reenables foreign keys', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ReviewLens 迁移 '));
  const filename = join(directory, 'test.sqlite');
  const previous = new Database(filename);
  previous.pragma('foreign_keys=ON');
  previous.exec('CREATE TABLE schema_migrations(name TEXT PRIMARY KEY)');
  const migrations = join(projectRoot, 'db/migrations');
  for (const name of readdirSync(migrations)
    .filter((name) => name.endsWith('.sql') && name < '006')
    .sort()) {
    previous.exec(readFileSync(join(migrations, name), 'utf8'));
    previous.prepare('INSERT INTO schema_migrations VALUES (?)').run(name);
  }
  previous.exec(
    "INSERT INTO datasets(dataset_id,name,source,is_mock,source_hash,import_policy,created_at) VALUES('d','SIMULATED','mock',1,'hash','strict','now'); INSERT INTO reviews(dataset_id,review_id,payload_json) VALUES('d','r','{}'); INSERT INTO runs(run_id,dataset_id,scope,status,config_hash,config_json,idempotency_key,request_hash,created_at,updated_at) VALUES('run','d','extraction','completed','hash','{}','key','hash','now','now'); INSERT INTO review_analyses(run_id,review_id,status,reasons_json,raw_extractions_json) VALUES('run','r','accepted','[]','[]'); INSERT INTO quadruples(quadruple_id,run_id,review_id,status,payload_json) VALUES('q','run','r','accepted','{}'); INSERT INTO evidence_spans VALUES('q',0,'{}'); INSERT INTO run_events(run_id,stage,type,created_at,payload_json) VALUES('run','test','test','now','{}');",
  );
  previous.close();
  try {
    const db = openDatabase(filename);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.prepare('SELECT run_id,scope FROM runs').get()).toEqual({
      run_id: 'run',
      scope: 'extraction',
    });
    expect(db.prepare('SELECT quadruple_id FROM quadruples').get()).toEqual({
      quadruple_id: 'q',
    });
    expect(() =>
      db.prepare('DELETE FROM runs WHERE run_id=?').run('run'),
    ).toThrow(/FOREIGN KEY/);
    db.exec(
      "INSERT INTO runs(run_id,dataset_id,scope,status,config_hash,config_json,idempotency_key,request_hash,created_at,updated_at) VALUES('cluster','d','clustering','queued','hash','{}','cluster','hash','now','now')",
    );
    db.close();
    const reopened = openDatabase(filename);
    expect(
      reopened.prepare('SELECT scope FROM runs WHERE run_id=?').get('cluster'),
    ).toEqual({ scope: 'clustering' });
    reopened.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
