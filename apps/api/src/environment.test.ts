import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getCapabilities } from './config/environment.js';
import { openDatabase } from './repositories/database.js';
import { createServer } from './server.js';
import { pingWorker } from './services/analytics-worker.js';

describe('M0 environment', () => {
  it('stores Chinese data under a Unicode path and reopens migrations safely', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ReviewLens 中文 '));
    try {
      const path = join(directory, 'test.sqlite');
      const db = openDatabase(path);
      db.prepare('INSERT INTO environment_checks VALUES (?, ?)').run(
        'check',
        '手机📱',
      );
      db.close();
      const reopened = openDatabase(path);
      expect(
        reopened.prepare('SELECT payload FROM environment_checks').get(),
      ).toEqual({ payload: '手机📱' });
      expect(reopened.pragma('foreign_keys', { simple: true })).toBe(1);
      reopened.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('returns missing configuration and never serializes secrets or URLs', () => {
    const capabilities = getCapabilities({
      LLM_API_KEY: 'secret',
      LLM_BASE_URL: 'https://user:password@example.org?token=private',
      EMBEDDING_BATCH_SIZE: '-1',
    });
    expect(capabilities.llm.status).toBe('invalid');
    expect(capabilities.embedding.invalid_fields).toContain(
      'EMBEDDING_BATCH_SIZE',
    );
    expect(JSON.stringify(capabilities)).not.toMatch(
      /secret|password|private|example/,
    );
    expect(getCapabilities({}).llm.status).toBe('not_configured');
  });
  it('reports local service and SQLite health without a model call', async () => {
    const app = await createServer({
      databasePath: ':memory:',
      serveWeb: false,
    });
    try {
      const response = await app.inject('/api/health');
      expect(response.statusCode).toBe(200);
      expect(response.json().data.storage).toBe('available');
      expect(
        (await app.inject('/api/settings/capabilities')).json().data.llm,
      ).toBeDefined();
    } finally {
      await app.close();
    }
  });
  it('round-trips Chinese and emoji through the real Python process', async () => {
    expect((await pingWorker('手机📱，续航不错')).result.text).toBe(
      '手机📱，续航不错',
    );
  });
});
