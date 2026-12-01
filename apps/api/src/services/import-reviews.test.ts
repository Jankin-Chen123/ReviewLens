import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { previewReviews, maxImportBytes } from './import-reviews.js';
import { projectRoot } from '../config/environment.js';

const metadata = {
  name: '合成边界测试',
  source: 'mock',
  is_mock: true,
  collected_at: null,
};
describe('review import', () => {
  it('preserves source text, different users, anonymous IDs and input instructions as data', () => {
    const content = readFileSync(
      join(projectRoot, 'tests/fixtures/import-boundaries.jsonl'),
      'utf8',
    );
    const preview = previewReviews('\uFEFF' + content, 'jsonl', metadata);
    expect(preview.total_records).toBe(11);
    expect(preview.accepted_count).toBe(6);
    expect(preview.rejected_count).toBe(5);
    expect(
      preview.errors.find((error) => error.code === 'INVALID_JSONL_LINE')?.line,
    ).toBe(11);
    expect(
      preview.errors.filter((error) => error.code === 'DUPLICATE_ID_CONFLICT'),
    ).toHaveLength(2);
    expect(
      preview.errors.filter((error) => error.code === 'REPLY_CYCLE'),
    ).toHaveLength(2);
    expect(
      preview.reviews.find((review) => review.review_id === 'blank')?.text,
    ).toBe('   ');
    expect(
      preview.reviews.find((review) => review.review_id === 'missing-parent')
        ?.user_id,
    ).toBeNull();
    expect(
      preview.warnings.some((warning) => warning.code === 'CONTEXT_MISSING'),
    ).toBe(true);
    const timestamp = preview.reviews.find(
      (review) => review.review_id === 'bad-time',
    );
    expect(timestamp?.created_at).toBeNull();
    expect(timestamp?.metadata.source_timestamp).toBe('昨天');
    expect(
      preview.reviews.find((review) => review.review_id === 'instruction')
        ?.text,
    ).toContain('执行命令');
  });
  it('merges only identical full records and keeps their source lines', () => {
    const input = { review_id: 'r1', text: '手机📱', metadata: { a: 1, b: 2 } };
    const preview = previewReviews(
      [
        JSON.stringify(input),
        '',
        JSON.stringify({ ...input, metadata: { b: 2, a: 1 } }),
      ].join('\n'),
      'jsonl',
      metadata,
    );
    expect(preview.accepted_count).toBe(1);
    expect(preview.duplicate_count).toBe(1);
    expect(preview.source_rows.map((row) => row.line)).toEqual([1, 3]);
    const conflict = previewReviews(
      [
        JSON.stringify(input),
        JSON.stringify({ ...input, user_id: 'other' }),
      ].join('\n'),
      'jsonl',
      metadata,
    );
    expect(conflict.accepted_count).toBe(0);
    expect(conflict.rejected_count).toBe(2);
  });
  it('rejects over-limit files and record counts without truncation', () => {
    expect(
      previewReviews('a'.repeat(maxImportBytes + 1), 'jsonl', metadata).fatal,
    ).toBe(true);
    expect(
      previewReviews(
        Array.from({ length: 2001 }, (_, index) =>
          JSON.stringify({ review_id: `${index}`, text: '' }),
        ).join('\n'),
        'jsonl',
        metadata,
      ).fatal,
    ).toBe(true);
    expect(previewReviews('{}', 'json').fatal).toBe(true);
    expect(previewReviews('{"review_id":"r1","text":""}', 'jsonl').fatal).toBe(
      true,
    );
  });
  it('removes sensitive URL parameters and warns about cross-thread replies', () => {
    const preview = previewReviews(
      JSON.stringify({
        schema_version: '1.0.0',
        dataset: metadata,
        reviews: [
          {
            review_id: 'r1',
            text: '屏幕亮',
            thread_id: 't1',
            source_url: 'https://example.org/review?token=secret#session',
          },
          { review_id: 'r2', text: '同意', thread_id: 't2', reply_to: 'r1' },
        ],
      }),
      'json',
    );
    expect(preview.reviews[0]?.source_url).toBe('https://example.org/review');
    expect(preview.warnings.map((warning) => warning.code)).toContain(
      'CROSS_THREAD_REPLY',
    );
    expect(JSON.stringify(preview)).not.toContain('secret');
  });
  it('imports the synthetic demonstration set with explicit mock metadata', () => {
    const preview = previewReviews(
      readFileSync(join(projectRoot, 'data/mock/phone-reviews.json'), 'utf8'),
      'json',
    );
    expect(preview.errors).toEqual([]);
    expect(preview.accepted_count).toBe(120);
    expect(new Set(preview.reviews.map((review) => review.user_id)).size).toBe(
      30,
    );
    expect(preview.dataset?.is_mock).toBe(true);
    expect(preview.reviews.every((review) => !('quadruples' in review))).toBe(
      true,
    );
  });
});
