import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { getLocalConfig } from '../config/environment.js';

export function sha256(content: string | Buffer) {
  return createHash('sha256').update(content).digest('hex');
}
export function controlledPath(base: string, path: string) {
  const target = resolve(base, path);
  const part = relative(resolve(base), target);
  if (
    part === '..' ||
    part.startsWith('../') ||
    part.startsWith('..\\') ||
    isAbsolute(part)
  )
    throw new Error('ARTIFACT_PATH_OUTSIDE_ROOT');
  return target;
}
export function writeArtifact(
  db: Database.Database,
  kind: string,
  value: unknown,
) {
  return writeBlobArtifact(
    db,
    kind,
    Buffer.from(JSON.stringify(value) + '\n', 'utf8'),
    'json',
  );
}
export function writeBlobArtifact(
  db: Database.Database,
  kind: string,
  content: Buffer,
  extension: 'json' | 'jsonl' | 'csv' | 'md' | 'zip',
) {
  if (content.length > 256 * 1024 * 1024) throw new Error('ARTIFACT_TOO_LARGE');
  const artifactId = randomUUID();
  const root = getLocalConfig().dataDir;
  const relativePath = `artifacts/${artifactId}.${extension}`;
  const path = controlledPath(root, relativePath);
  mkdirSync(join(root, 'artifacts'), { recursive: true });
  controlledPath(realpathSync(root), realpathSync(join(root, 'artifacts')));
  const temporary = controlledPath(root, `${relativePath}.tmp`);
  const hash = sha256(content);
  try {
    writeFileSync(temporary, content, { flag: 'wx' });
    renameSync(temporary, path);
    db.prepare(
      'INSERT INTO artifacts (artifact_id,kind,relative_path,sha256,byte_size,created_at) VALUES (?,?,?,?,?,?)',
    ).run(
      artifactId,
      kind,
      relativePath,
      hash,
      content.length,
      new Date().toISOString(),
    );
  } catch (error) {
    for (const file of [temporary, path])
      try {
        unlinkSync(file);
      } catch {
        // A failed cleanup leaves an unregistered private file, never a download.
      }
    throw error;
  }
  return {
    artifact_id: artifactId,
    path,
    sha256: hash,
    byte_size: content.length,
  };
}
export function readArtifactBytes(db: Database.Database, artifactId: string) {
  const row = db
    .prepare('SELECT * FROM artifacts WHERE artifact_id=?')
    .get(artifactId) as
    { relative_path: string; sha256: string; byte_size: number } | undefined;
  if (!row) throw new Error('ARTIFACT_NOT_FOUND');
  const root = getLocalConfig().dataDir;
  const path = controlledPath(root, row.relative_path);
  controlledPath(realpathSync(root), realpathSync(path));
  if (
    statSync(path).size !== row.byte_size ||
    row.byte_size > 256 * 1024 * 1024
  )
    throw new Error('ARTIFACT_SIZE_MISMATCH');
  const content = readFileSync(path);
  if (sha256(content) !== row.sha256) throw new Error('ARTIFACT_HASH_MISMATCH');
  return { content, path, sha256: row.sha256 };
}
export function readArtifact(db: Database.Database, artifactId: string) {
  const { content, path, sha256: hash } = readArtifactBytes(db, artifactId);
  let data: unknown;
  try {
    data = JSON.parse(content.toString('utf8'));
  } catch {
    throw new Error('ARTIFACT_INVALID_JSON');
  }
  return { data, path, sha256: hash };
}
