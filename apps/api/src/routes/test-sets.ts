import { z } from 'zod';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { answeredTestFileSchema, reviewSchema } from '@reviewlens/contracts';
import { runById, runSummary } from '../repositories/analysis.js';
import { sha256 } from '../repositories/artifacts.js';
import { insertDataset } from '../repositories/import-dataset.js';
import { scoreTestRun } from '../services/score-test-run.js';
import { previewReviews } from '../services/import-reviews.js';
import { RunManager, RunError } from '../services/run-manager.js';

type TestRow = {
  dataset_id: string;
  name: string;
  is_mock: number;
  review_count: number;
  answer_count: number;
  run_id: string | null;
};
const selectSets =
  'SELECT t.dataset_id,d.name,d.is_mock,t.review_count,t.answer_count,t.run_id FROM evaluation_test_sets t JOIN datasets d ON t.dataset_id=d.dataset_id';

export function registerTestSetRoutes(
  app: FastifyInstance,
  db: Database.Database,
  manager: RunManager,
) {
  const find = (id: string) =>
    db.prepare(selectSets + ' WHERE t.dataset_id=?').get(id) as
      TestRow | undefined;
  const summary = (row: TestRow) => ({
    dataset_id: row.dataset_id,
    name: row.name,
    is_mock: Boolean(row.is_mock),
    review_count: row.review_count,
    answer_count: row.answer_count,
  });
  const detail = (row: TestRow) => {
    const run = row.run_id ? runSummary(db, runById(db, row.run_id)!) : null;
    const report =
      run && ['completed', 'completed_with_issues'].includes(run.status)
        ? scoreTestRun(db, run.run_id)
        : null;
    return { ...summary(row), run, report };
  };
  const missing = {
    error: { code: 'TEST_SET_NOT_FOUND', message: '测试集不存在。' },
  };
  app.get('/api/test-sets', async () => ({
    data: {
      items: (
        db
          .prepare(selectSets + ' ORDER BY d.created_at DESC,t.rowid DESC')
          .all() as TestRow[]
      ).map(summary),
    },
  }));
  app.post(
    '/api/test-sets',
    { bodyLimit: 10 * 1024 * 1024 },
    async (req, reply) => {
      const parsed = answeredTestFileSchema.safeParse(req.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        return reply.code(422).send({
          error: {
            code: 'INVALID_TEST_SET',
            message:
              '测试集格式有误，请对照文件示例检查 ' +
              (issue.path.join('.') || '文件结构') +
              '。每条评论都需要 answer 数组。',
          },
        });
      }
      const { reviews, context_reviews = [], ...header } = parsed.data;
      const answers = reviews.map(({ review_id, answer }) => ({
        review_id,
        answer,
      }));
      const inputReview = reviewSchema.strip();
      const clean = [
        ...reviews.map((row) => inputReview.parse(row)),
        ...context_reviews,
      ];
      const preview = previewReviews(
        JSON.stringify({ ...header, reviews: clean }),
        'json',
      );
      if (preview.errors.length || preview.accepted_count !== clean.length) {
        return reply.code(422).send({
          error: {
            code: 'INVALID_TEST_REVIEWS',
            message:
              preview.errors[0]?.message ?? '测试集中的评论 ID 必须唯一。',
          },
        });
      }
      const hash = sha256(JSON.stringify([preview.source_hash, answers]));
      const existing = db
        .prepare(
          'SELECT dataset_id FROM evaluation_test_sets WHERE file_hash=?',
        )
        .get(hash) as { dataset_id: string } | undefined;
      if (existing) return { data: summary(find(existing.dataset_id)!) };
      const id = randomUUID();
      db.transaction(() => {
        insertDataset(db, id, preview, 'strict');
        db.prepare(
          'INSERT INTO evaluation_test_sets(dataset_id,file_hash,answers_json,review_count,answer_count) VALUES (?,?,?,?,?)',
        ).run(
          id,
          hash,
          JSON.stringify(answers),
          reviews.length,
          answers.reduce((n, v) => n + v.answer.length, 0),
        );
      })();
      return reply.code(201).send({ data: summary(find(id)!) });
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/test-sets/:id',
    async (req, reply) => {
      const row = find(req.params.id);
      return row ? { data: detail(row) } : reply.code(404).send(missing);
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/test-sets/:id/analyze',
    async (req, reply) => {
      const row = find(req.params.id);
      if (!row) return reply.code(404).send(missing);
      const input = z
        .strictObject({ restart_run_id: z.string().min(1).optional() })
        .safeParse(req.body ?? {});
      if (!input.success)
        return reply.code(400).send({
          error: {
            code: 'INVALID_TEST_ACTION',
            message: '评测请求格式有误。',
          },
        });
      const previous = row.run_id ? runById(db, row.run_id)! : undefined;
      const stopped =
        previous &&
        ['cancelled', 'interrupted', 'failed'].includes(previous.status);
      const restart = input.data.restart_run_id;
      if (restart && restart === row.run_id && !stopped)
        return reply.code(409).send({
          error: {
            code: 'TEST_RUN_ACTIVE',
            message: '当前任务状态已变化，请刷新评测。',
          },
        });
      try {
        if (!row.run_id || (restart && restart === row.run_id)) {
          const targets = db
            .prepare(
              "SELECT json_extract(value,'$.review_id') AS id FROM evaluation_test_sets, json_each(answers_json) WHERE dataset_id=? ORDER BY CAST(json_each.key AS INTEGER)",
            )
            .all(row.dataset_id) as { id: string }[];
          const { run } = manager.create({
            review_ids: targets.map((target) => target.id),
            dataset_id: row.dataset_id,
            scope: 'analysis',
            extraction_variant: 'validated',
            idempotency_key:
              'test-set:' + row.dataset_id + (restart ? ':' + restart : ''),
          });
          db.prepare(
            'UPDATE evaluation_test_sets SET run_id=?,report_json=NULL WHERE dataset_id=?',
          ).run(run.run_id, row.dataset_id);
        } else if (stopped && !restart) manager.resume(previous.run_id);
        return reply.code(202).send({ data: detail(find(row.dataset_id)!) });
      } catch (error) {
        if (error instanceof RunError)
          return reply.code(error.status).send({
            error: {
              code: error.code,
              message: '无法启动评测分析，请检查模型服务或当前任务状态。',
            },
          });
        throw error;
      }
    },
  );
}
