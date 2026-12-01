import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createServer } from '../server.js';
import { openDatabase } from '../repositories/database.js';

it('requires confirmation, enforces strict policy, persists provenance and handles reused/expired tokens', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ReviewLens 导入 '));
  const databasePath = join(directory, 'test.sqlite');
  const app = await createServer({ databasePath, serveWeb: false });
  try {
    const dataset = { name: '合成测试', source: 'mock', is_mock: true };
    const preview = await app.inject({
      method: 'POST',
      url: '/api/datasets/preview',
      payload: {
        format: 'jsonl',
        dataset,
        content:
          '{"review_id":"r1","text":"手机📱不错","reply_to":"absent"}\ninvalid',
      },
    });
    expect(preview.statusCode).toBe(200);
    const token = preview.json().data.preview_token;
    expect((await app.inject('/api/datasets')).json().data.total).toBe(0);
    const strict = await app.inject({
      method: 'POST',
      url: '/api/datasets',
      payload: { preview_token: token },
    });
    expect(strict.statusCode).toBe(422);
    const imported = await app.inject({
      method: 'POST',
      url: '/api/datasets',
      payload: { preview_token: token, policy: 'skip_invalid' },
    });
    expect(imported.statusCode).toBe(201);
    const id = imported.json().data.dataset_id;
    const repeated = await app.inject({
      method: 'POST',
      url: '/api/datasets',
      payload: { preview_token: token, policy: 'skip_invalid' },
    });
    expect(repeated.json().data.dataset_id).toBe(id);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/datasets',
          payload: { preview_token: token, policy: 'strict' },
        })
      ).statusCode,
    ).toBe(409);
    const reviews = (await app.inject(`/api/datasets/${id}/reviews`)).json()
      .data;
    expect(reviews.total).toBe(1);
    expect(reviews.items[0].text).toBe('手机📱不错');
    expect(reviews.items[0].import_warnings[0].code).toBe('CONTEXT_MISSING');
    expect(
      (await app.inject(`/api/datasets/${id}/reviews?page_size=201`))
        .statusCode,
    ).toBe(400);
    expect((await app.inject('/api/datasets/absent/reviews')).statusCode).toBe(
      404,
    );
    const db = openDatabase(databasePath);
    expect(
      (
        db.prepare('SELECT source_rows_json FROM reviews').get() as {
          source_rows_json: string;
        }
      ).source_rows_json,
    ).toContain('record_index');
    const report = (
      db.prepare('SELECT import_report_json FROM datasets').get() as {
        import_report_json: string;
      }
    ).import_report_json;
    expect(JSON.parse(report).rejected_count).toBe(1);
    db.prepare('UPDATE import_previews SET expires_at = 0').run();
    db.close();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/datasets',
          payload: { preview_token: token },
        })
      ).statusCode,
    ).toBe(410);
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
