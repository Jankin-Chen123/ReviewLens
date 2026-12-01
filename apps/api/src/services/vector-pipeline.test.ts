import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  analyticsParametersSchema,
  quadrupleSchema,
  reviewSchema,
} from '@reviewlens/contracts';
import { openDatabase } from '../repositories/database.js';
import { saveReviewAnalysis } from '../repositories/analysis.js';
import { readArtifact } from '../repositories/artifacts.js';
import { embedAcceptedQuadruples } from './embed-quadruples.js';
import { computeAnalytics } from './compute-analytics.js';
import { workerEnvironment } from './analytics-worker.js';
import { analyticsView } from './analytics-view.js';

afterEach(() => vi.unstubAllEnvs());
function fixture(count = 5) {
  const directory = mkdtempSync(join(tmpdir(), 'ReviewLens 向量📱 '));
  vi.stubEnv('REVIEWLENS_DATA_DIR', directory);
  vi.stubEnv('EMBEDDING_BATCH_SIZE', '2');
  const db = openDatabase(join(directory, 'test.sqlite'));
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO datasets (dataset_id,name,source,is_mock,source_hash,import_policy,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run('d', 'SIMULATED vectors', 'mock', 1, 'source', 'strict', now);
  db.prepare(
    "INSERT INTO runs (run_id,dataset_id,scope,status,config_hash,config_json,idempotency_key,request_hash,created_at,updated_at) VALUES ('r','d','extraction','completed','hash','{}','key','hash',?,?)",
  ).run(now, now);
  for (let i = 0; i < count + 1; i++) {
    const reviewId = `review-${i}`;
    const text = `synthetic-${i}`;
    db.prepare(
      'INSERT INTO reviews (dataset_id,review_id,payload_json) VALUES (?,?,?)',
    ).run(
      'd',
      reviewId,
      JSON.stringify(
        reviewSchema.parse({
          review_id: reviewId,
          user_id: i % 3 ? `user-${i % 4}` : null,
          text,
        }),
      ),
    );
    const quad = quadrupleSchema.parse({
      quadruple_id: `quad-${i}`,
      run_id: 'r',
      review_id: reviewId,
      aspect: null,
      target: null,
      opinion: text,
      sentiment: 'positive',
      normalized_aspect: '散热',
      normalized_target: null,
      aspect_resolution: 'implicit',
      target_granularity: 'unknown',
      evidence: ['opinion', 'aspect', 'sentiment'].map((field) => ({
        field,
        source: 'review_text',
        review_id: reviewId,
        quote: text,
        start: 0,
        end: text.length,
      })),
      context_review_ids: [],
      status: i === count ? 'rejected' : 'accepted',
      review_reasons: i === count ? ['SIMULATED_REJECTED'] : [],
      prompt_version: 'simulated-v1',
      model_call_id: 'simulated',
    });
    saveReviewAnalysis(db, 'r', {
      review_id: reviewId,
      context_review_ids: [],
      classification: null,
      quadruples: [quad],
      raw_extractions: [],
      status: i === count ? 'needs_review' : 'accepted',
      reasons: [],
      calls: [],
    });
  }
  return {
    db,
    directory,
    close: () => {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
const fakeResponse = (texts: string[]) => ({
  vectors: texts.map(() => [3, 4]),
  dimension: 2,
  reportedModel: 'simulated-embedding',
  reportedVersion: 'simulated-v1',
});
it('SIMULATED embedding: accepted-only ordered manifests, raw vectors, template identity and checkpoint reuse', async () => {
  const f = fixture();
  let calls = 0;
  try {
    const request = async (texts: string[]) => {
      calls++;
      return fakeResponse(texts);
    };
    const first = await embedAcceptedQuadruples(f.db, 'r', {
      template: 'atos-v1',
      request,
    });
    expect(first.input.quadruple_ids).toEqual([
      'quad-0',
      'quad-1',
      'quad-2',
      'quad-3',
      'quad-4',
    ]);
    expect(calls).toBe(3);
    expect(first.manifests.map((item) => item.quadruple_ids.length)).toEqual([
      2, 2, 1,
    ]);
    expect(readArtifact(f.db, first.manifests[0]!.artifact_id).data).toEqual([
      [3, 4],
      [3, 4],
    ]);
    expect(first.manifests[0]).toMatchObject({
      normalized: false,
      reported_version: 'simulated-v1',
      dtype: 'float64-json',
    });
    const second = await embedAcceptedQuadruples(f.db, 'r', {
      template: 'atos-v1',
      request,
    });
    expect(calls).toBe(3);
    expect(second.input).toEqual(first.input);
    const other = await embedAcceptedQuadruples(f.db, 'r', {
      template: 'aspect-opinion-v1',
      request,
    });
    expect(calls).toBe(6);
    expect(other.configHash).not.toBe(first.configHash);
    expect(other.manifests[0]!.input_texts[0]).not.toContain('手机：');
  } finally {
    f.close();
  }
});
it('SIMULATED embedding: derived quadruple IDs may reorder a batch without another request or broken vector bindings', async () => {
  const f = fixture(2);
  try {
    const original = (
      f.db
        .prepare(
          "SELECT payload_json FROM quadruples WHERE quadruple_id IN ('quad-0','quad-1') ORDER BY quadruple_id",
        )
        .all() as { payload_json: string }[]
    ).map((row) => quadrupleSchema.parse(JSON.parse(row.payload_json)));
    const second = {
      ...original[1]!,
      review_id: 'review-0',
      evidence: original[1]!.evidence.map((item) => ({
        ...item,
        review_id: 'review-0',
      })),
    };
    f.db
      .prepare(
        "UPDATE quadruples SET review_id='review-0',payload_json=? WHERE quadruple_id='quad-1'",
      )
      .run(JSON.stringify(second));
    let calls = 0;
    const request = async (texts: string[]) => {
      calls++;
      return {
        ...fakeResponse(texts),
        vectors: texts.map((text) =>
          text.includes('synthetic-0') ? [1, 2] : [3, 4],
        ),
      };
    };
    await embedAcceptedQuadruples(f.db, 'r', { template: 'atos-v1', request });
    expect(calls).toBe(1);
    const now = new Date().toISOString();
    f.db
      .prepare(
        "INSERT INTO runs(run_id,dataset_id,scope,status,config_hash,config_json,idempotency_key,request_hash,created_at,updated_at) VALUES('derived','d','clustering','completed','hash','{}','derived','hash',?,?)",
      )
      .run(now, now);
    saveReviewAnalysis(f.db, 'derived', {
      review_id: 'review-0',
      context_review_ids: [],
      classification: null,
      status: 'accepted',
      reasons: [],
      calls: [],
      raw_extractions: [],
      quadruples: [
        { ...original[0]!, run_id: 'derived', quadruple_id: 'z-new-id' },
        { ...second, run_id: 'derived', quadruple_id: 'a-new-id' },
      ],
    });
    const result = await embedAcceptedQuadruples(f.db, 'derived', {
      template: 'atos-v1',
      request,
    });
    expect(calls).toBe(1);
    expect(result.input.quadruple_ids).toEqual(['a-new-id', 'z-new-id']);
    expect(result.input.vectors).toEqual([
      [3, 4],
      [1, 2],
    ]);
    expect(result.manifests[0]!.input_texts[0]).toContain('synthetic-1');
    expect(readArtifact(f.db, result.manifests[0]!.artifact_id).data).toEqual([
      [3, 4],
      [1, 2],
    ]);
  } finally {
    f.close();
  }
});
it('SIMULATED embedding: cancellation resumes after the saved batch; dimension drift never commits a bad checkpoint', async () => {
  const f = fixture();
  let calls = 0;
  try {
    const cancellation = new AbortController();
    const request = async (texts: string[]) => {
      calls++;
      return fakeResponse(texts);
    };
    await expect(
      embedAcceptedQuadruples(f.db, 'r', {
        template: 'atos-v1',
        signal: cancellation.signal,
        request,
        onBatch: () => cancellation.abort(),
      }),
    ).rejects.toThrow('RUN_CANCELLED');
    expect(calls).toBe(1);
    await embedAcceptedQuadruples(f.db, 'r', { template: 'atos-v1', request });
    expect(calls).toBe(3);
    let otherCalls = 0;
    await expect(
      embedAcceptedQuadruples(f.db, 'r', {
        template: 'aspect-opinion-v1',
        request: async (texts) => {
          otherCalls++;
          return otherCalls === 1
            ? fakeResponse(texts)
            : {
                ...fakeResponse(texts),
                dimension: 3,
                vectors: texts.map(() => [1, 2, 3]),
              };
        },
      }),
    ).rejects.toThrow('EMBEDDING_DIMENSION_CHANGED');
    const count = f.db
      .prepare('SELECT COUNT(*) AS n FROM embedding_batches')
      .get() as { n: number };
    expect(count.n).toBe(4);
  } finally {
    f.close();
  }
});
it('SIMULATED embedding: corrupted artifact fails visibly without replacing it with a paid request', async () => {
  const f = fixture(1);
  let calls = 0;
  try {
    const request = async (texts: string[]) => {
      calls++;
      return fakeResponse(texts);
    };
    const result = await embedAcceptedQuadruples(f.db, 'r', {
      template: 'atos-v1',
      request,
    });
    const artifact = readArtifact(f.db, result.manifests[0]!.artifact_id);
    writeFileSync(artifact.path, '[[0,0]]\n');
    await expect(
      embedAcceptedQuadruples(f.db, 'r', { template: 'atos-v1', request }),
    ).rejects.toThrow(/ARTIFACT_(SIZE|HASH)_MISMATCH/);
    expect(calls).toBe(1);
  } finally {
    f.close();
  }
});
it('SIMULATED vectors, real Python: high-dimensional clusters and coordinates persist by ID and reuse the hashed result', async () => {
  const f = fixture(24);
  try {
    const embedded = await embedAcceptedQuadruples(f.db, 'r', {
      template: 'atos-v1',
      request: async (texts) => ({
        vectors: texts.map((text) => {
          const index = Number(text.match(/synthetic-(\d+)/)![1]);
          return index < 12
            ? [1, 0, index / 10000, 0]
            : [0, 1, index / 10000, 0];
        }),
        dimension: 4,
        reportedModel: 'simulated-embedding',
        reportedVersion: 'simulated-v1',
      }),
    });
    const first = await computeAnalytics(
      f.db,
      embedded.input,
      analyticsParametersSchema.parse({}),
    );
    expect(first.result.metrics).toMatchObject({
      sample_count: 24,
      cluster_count: 2,
      noise_count: 0,
    });
    expect(first.result.points.map((point) => point.quadruple_id)).toEqual(
      embedded.input.quadruple_ids,
    );
    expect(
      (
        f.db.prepare('SELECT COUNT(*) AS n FROM cluster_members').get() as {
          n: number;
        }
      ).n,
    ).toBe(24);
    expect(
      (
        f.db.prepare('SELECT COUNT(*) AS n FROM clusters').get() as {
          n: number;
        }
      ).n,
    ).toBe(2);
    const second = await computeAnalytics(
      f.db,
      embedded.input,
      analyticsParametersSchema.parse({}),
    );
    expect(second.reused).toBe(true);
    expect(second.analytics_id).toBe(first.analytics_id);
    const view = analyticsView(f.db, 'r')!;
    expect(view.total_counts).toEqual({
      opinion_count: 24,
      review_count: 24,
      user_count: 4,
      unknown_user_review_count: 8,
    });
    expect(view.clusters).toHaveLength(2);
    const filtered = analyticsView(f.db, 'r', {
      cluster_id: view.clusters[0]!.cluster_id,
      sentiment: 'positive',
      noise: 'exclude',
    })!;
    expect(filtered.points).toHaveLength(12);
    expect(filtered.filtered_counts.review_count).toBe(12);
    expect(filtered.total_counts.opinion_count).toBe(24);
    expect(filtered.aspect_sentiment).toEqual([
      { aspect: '散热', positive: 12, negative: 0, neutral: 0 },
    ]);
    expect(analyticsView(f.db, 'r', { noise: 'only' })!.points).toEqual([]);
    expect(
      analyticsView(f.db, 'r', { target: '__unknown__' })!.points,
    ).toHaveLength(24);
    // The stored projection predates the chart grouping. Resolve the product
    // from its own review at read time, including points with no ATOS target.
    const hint = f.db.prepare(
      "UPDATE reviews SET payload_json=json_set(payload_json,'$.target_hint',?) WHERE dataset_id='d' AND review_id=?",
    );
    hint.run('vivo Y600Pro 8GB+128GB 浮光金 长续航手机', 'review-0');
    hint.run('VIVO y600PRO', 'review-1');
    hint.run('vivo Y600', 'review-2');
    const rawTarget = f.db.prepare(
      "UPDATE quadruples SET payload_json=json_set(payload_json,'$.target',?) WHERE quadruple_id=?",
    );
    rawTarget.run('这款手机', 'quad-1');
    rawTarget.run('另一台手机', 'quad-2');
    rawTarget.run('vivo Y600 Pro', 'quad-3');
    const productView = analyticsView(f.db, 'r', { target: 'vivo Y600 Pro' })!;
    expect(productView.facets).toMatchObject({
      targets: ['vivo Y600', 'vivo Y600 Pro'],
      has_unknown_target: true,
    });
    expect(productView.target_sentiment).toEqual([
      { target: 'vivo Y600 Pro', positive: 3, negative: 0, neutral: 0 },
    ]);
    expect(productView.filtered_counts.review_count).toBe(3);
    expect(
      analyticsView(f.db, 'r', { target: '__unknown__' })!.points,
    ).toHaveLength(20);
    expect(
      analyticsView(f.db, 'r', { aspect: '不存在' })!.filtered_counts
        .opinion_count,
    ).toBe(0);
    await expect(
      computeAnalytics(
        f.db,
        {
          ...embedded.input,
          quadruple_ids: embedded.input.quadruple_ids.map((id, index) =>
            index === 0 ? 'quad-24' : id,
          ),
        },
        analyticsParametersSchema.parse({}),
      ),
    ).rejects.toThrow('ANALYTICS_INPUT_OUTSIDE_ACCEPTED_SCOPE');
  } finally {
    f.close();
  }
});
it('Python process receives only required environment values, with no model keys or service addresses', () => {
  vi.stubEnv('LLM_API_KEY', 'SIMULATED_SECRET');
  vi.stubEnv('EMBEDDING_BASE_URL', 'https://private.invalid');
  expect(JSON.stringify(workerEnvironment())).not.toMatch(
    /SIMULATED_SECRET|private.invalid/,
  );
  expect(workerEnvironment().PYTHONUTF8).toBe('1');
});
