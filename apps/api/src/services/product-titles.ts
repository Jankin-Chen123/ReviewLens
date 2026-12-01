import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { productTitleSchema, type ProductTitle } from '@reviewlens/contracts';
import { z } from 'zod';
import type { ModelClient } from './analyze-review.js';

export function runProductTitles(db: Database.Database, runId: string) {
  const rows = db
    .prepare(
      'SELECT p.title, p.fields_json FROM run_product_titles r JOIN product_title_profiles p USING(cache_key) WHERE r.run_id=?',
    )
    .all(runId) as { title: string; fields_json: string }[];
  return new Map(
    rows.map((r) => [
      r.title,
      productTitleSchema.parse(JSON.parse(r.fields_json)),
    ]),
  );
}

export async function resolveProductTitle(
  db: Database.Database,
  runId: string,
  title: string,
  client: ModelClient,
  prompt: string,
  signal: AbortSignal,
  timeoutMs: number,
  simulated: boolean,
) {
  signal.throwIfAborted();
  const system =
    prompt + '\n' + JSON.stringify(z.toJSONSchema(productTitleSchema));
  const hash = (value: string) =>
    createHash('sha256').update(value).digest('hex');
  const promptHash = hash(system);
  const cacheKey = hash(
    JSON.stringify([
      title,
      client.model.id,
      client.model.provider,
      client.model.baseUrl,
      simulated,
      promptHash,
    ]),
  );
  const cached = db
    .prepare('SELECT fields_json FROM product_title_profiles WHERE cache_key=?')
    .get(cacheKey) as { fields_json: string } | undefined;
  let fields: ProductTitle;
  if (cached) fields = productTitleSchema.parse(JSON.parse(cached.fields_json));
  else {
    const input = JSON.stringify({ title });
    if (
      Buffer.byteLength(system + input, 'utf8') +
        client.model.maxTokens +
        1024 >
      client.model.contextWindow
    )
      throw new Error('PRODUCT_TITLE_INPUT_TOO_LONG');
    const response = await client.runtime
      .completeSimple(
        client.model,
        {
          systemPrompt: system,
          messages: [{ role: 'user', content: input, timestamp: Date.now() }],
        },
        {
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          timeoutMs,
          maxRetries: 0,
        },
      )
      .catch(() => {
        throw new Error('PRODUCT_TITLE_MODEL_FAILED');
      });
    if (response.stopReason !== 'stop')
      throw new Error('PRODUCT_TITLE_MODEL_FAILED');
    const text = response.content
      .flatMap((p) => (p.type === 'text' ? [p.text] : []))
      .join('\n')
      .trim();
    const json = text.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i)?.[1] ?? text;
    try {
      fields = productTitleSchema.parse(JSON.parse(json));
      for (const value of Object.values(fields).flat())
        if (value !== null && !title.includes(value)) throw new Error();
    } catch {
      throw new Error('PRODUCT_TITLE_INVALID_OUTPUT');
    }
  }
  signal.throwIfAborted();
  return db
    .transaction(() => {
      db.prepare(
        'INSERT OR IGNORE INTO product_title_profiles VALUES (?,?,?,?,?)',
      ).run(
        cacheKey,
        title,
        client.model.id,
        promptHash,
        JSON.stringify(fields),
      );
      db.prepare('INSERT OR IGNORE INTO run_product_titles VALUES (?,?,?)').run(
        runId,
        title,
        cacheKey,
      );
      const row = db
        .prepare(
          'SELECT fields_json FROM run_product_titles JOIN product_title_profiles USING(cache_key) WHERE run_id=? AND run_product_titles.title=?',
        )
        .get(runId, title) as { fields_json: string };
      return productTitleSchema.parse(JSON.parse(row.fields_json));
    })
    .immediate();
}
