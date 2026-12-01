import type Database from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  createEvaluationSchema,
  evaluationSchema,
} from '@reviewlens/contracts';
import {
  AnnotationError,
  annotationSet,
  annotationUnits,
  annotationDetail,
} from '../services/annotations.js';
import { evaluateRun, replayEvaluation } from '../services/evaluate.js';

const messages: Record<string, string> = {
  ANNOTATION_SET_NOT_FOUND: '标注集不存在',
  ANNOTATION_NOT_FOUND: '标注单元不存在',
  DATASET_NOT_FOUND: '数据集不存在',
  INVALID_ANNOTATION_SELECTION: '评论选取为空、重复或不属于该数据集',
  ANNOTATION_IDEMPOTENCY_CONFLICT: '请求标识已用于其他标注参数',
  ANNOTATION_FROZEN: '该标注集已冻结，请新建版本继续修订',
  ANNOTATION_VERSION_CONFLICT:
    '此单元已被更新；请先复制未保存内容，再重新载入最新版本',
  ANNOTATION_SET_VERSION_CONFLICT: '标注集版本已变化，请刷新后检查再冻结',
  ANNOTATION_REVIEW_INVALID: '标注尚未通过证据或分类检查，请查看问题列表',
  ANNOTATION_NOT_ALL_REVIEWED: '请先人工复核所有单元',
  ANNOTATION_SPLIT_OVERLAP:
    '开发集与测试集存在重复文本或同一讨论，请调整选取范围',
  EVALUATION_RUN_ACTIVE: '请等待分析任务停止后评分',
  EVALUATION_DATASET_MISMATCH: '预测任务与冻结标注不属于同一数据集',
  EVALUATION_SOURCE_CHANGED: '原文与冻结快照不一致，已拒绝评分',
  FREEZE_NOT_FOUND: '冻结快照不存在',
  FREEZE_HASH_MISMATCH: '冻结快照哈希不一致，已拒绝评分',
  EVALUATION_IDEMPOTENCY_CONFLICT: '评分请求标识已用于其他参数',
  RUN_NOT_FOUND: '任务不存在',
  RAW_BASELINE_VARIANT_REQUIRED:
    '原始基线评分只适用于A／B方案；C方案请对校验后的产品结果评分',
  EVALUATION_SCORER_CHANGED:
    '评分器代码已更新；历史分数仍可查看，复算需要当时的构建版本',
};
export function registerAnnotationRoutes(
  app: FastifyInstance,
  db: Database.Database,
) {
  const attempt = (
    request: FastifyRequest,
    reply: FastifyReply,
    work: () => unknown,
    status = 200,
  ) => {
    try {
      return reply.code(status).send({ data: work() });
    } catch (error) {
      const known = error instanceof AnnotationError;
      return reply.code(known ? error.status : 500).send({
        error: {
          code: known ? error.code : 'ANNOTATION_INTERNAL_ERROR',
          message: known
            ? (messages[error.code] ?? '标注或评测检查失败')
            : '无法完成标注或评测，请检查本地存储',
          details: known ? error.details : [],
          request_id: request.id,
        },
      });
    }
  };
  const parse = <T>(schema: z.ZodType<T>, value: unknown) => {
    const result = schema.safeParse(value);
    if (!result.success)
      throw new AnnotationError('INVALID_ANNOTATION_REQUEST', 400);
    return result.data;
  };
  const noQuery = (request: FastifyRequest) =>
    parse(z.strictObject({}), request.query);
  const paging = z.strictObject({
    page: z.coerce.number().int().positive().default(1),
    page_size: z.coerce.number().int().positive().max(200).default(20),
  });
  app.get('/api/annotation-sets', async (request, reply) =>
    attempt(request, reply, () => {
      noQuery(request);
      return {
        items: (
          db
            .prepare(
              'SELECT set_id FROM annotation_sets ORDER BY created_at DESC,rowid DESC LIMIT 200',
            )
            .all() as { set_id: string }[]
        ).map((row) => annotationSet(db, row.set_id)),
      };
    }),
  );
  app.get<{ Params: { id: string } }>(
    '/api/annotation-sets/:id',
    async (request, reply) =>
      attempt(request, reply, () => {
        noQuery(request);
        return annotationSet(db, request.params.id);
      }),
  );
  app.get<{ Params: { id: string } }>(
    '/api/annotation-sets/:id/units',
    async (request, reply) =>
      attempt(request, reply, () => {
        const { page, page_size } = parse(paging, request.query);
        const units = annotationUnits(db, request.params.id);
        return {
          items: units.slice((page - 1) * page_size, page * page_size),
          total: units.length,
          page,
          page_size,
        };
      }),
  );
  app.get<{ Params: { id: string } }>(
    '/api/annotations/:id',
    async (request, reply) =>
      attempt(request, reply, () => {
        noQuery(request);
        return annotationDetail(db, request.params.id);
      }),
  );
  app.get<{ Params: { id: string } }>(
    '/api/annotations/:id/revisions',
    async (request, reply) =>
      attempt(request, reply, () => {
        noQuery(request);
        annotationDetail(db, request.params.id);
        return {
          items: (
            db
              .prepare(
                'SELECT version,payload_json FROM annotation_revisions WHERE unit_id=? ORDER BY version DESC LIMIT 100',
              )
              .all(request.params.id) as {
              version: number;
              payload_json: string;
            }[]
          ).map((row) => ({
            version: row.version,
            annotation: JSON.parse(row.payload_json),
          })),
        };
      }),
  );
  app.post('/api/evaluations', async (request, reply) =>
    attempt(
      request,
      reply,
      () => {
        noQuery(request);
        return evaluateRun(db, parse(createEvaluationSchema, request.body));
      },
      201,
    ),
  );
  app.post<{ Params: { id: string } }>(
    '/api/evaluations/:id/replay',
    async (request, reply) =>
      attempt(request, reply, () => {
        noQuery(request);
        parse(z.strictObject({}), request.body ?? {});
        return replayEvaluation(db, request.params.id);
      }),
  );
  app.get('/api/evaluations', async (request, reply) =>
    attempt(request, reply, () => {
      noQuery(request);
      return {
        items: (
          db
            .prepare(
              'SELECT payload_json FROM evaluation_runs ORDER BY created_at DESC,rowid DESC LIMIT 50',
            )
            .all() as { payload_json: string }[]
        ).map((row) => evaluationSchema.parse(JSON.parse(row.payload_json))),
      };
    }),
  );
  app.get<{ Params: { id: string } }>(
    '/api/evaluations/:id',
    async (request, reply) =>
      attempt(request, reply, () => {
        noQuery(request);
        const row = db
          .prepare(
            'SELECT payload_json FROM evaluation_runs WHERE evaluation_id=?',
          )
          .get(request.params.id) as { payload_json: string } | undefined;
        if (!row) throw new AnnotationError('EVALUATION_NOT_FOUND', 404);
        return evaluationSchema.parse(JSON.parse(row.payload_json));
      }),
  );
}
