import { runProductTitles } from '../services/product-titles.js';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  classificationSchema,
  createRunSchema,
  createBenchmarkRunSchema,
  quadrupleSchema,
  quadrupleQuerySchema,
} from '@reviewlens/contracts';
import {
  datasetReviews,
  reviewOpinion,
  listQuadruples,
  runById,
  runSummary,
} from '../repositories/analysis.js';
import { RunError, RunManager } from '../services/run-manager.js';
import { analyticsView } from '../services/analytics-view.js';

const querySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(200).default(50),
  status: z.enum(['accepted', 'needs_review', 'failed']).optional(),
  label: z
    .enum([
      'defect',
      'request',
      'experience',
      'advertisement',
      'invalid',
      'irrelevant',
    ])
    .optional(),
});
export function registerRunRoutes(
  app: FastifyInstance,
  db: Database.Database,
  manager: RunManager,
) {
  const streams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const close of streams) close();
  });
  app.get<{ Params: { id: string } }>(
    '/api/runs/:id/clusters',
    async (request, reply) => {
      if (!runById(db, request.params.id))
        return reply.code(404).send({
          error: {
            code: 'RUN_NOT_FOUND',
            message: '任务不存在',
            details: [],
            request_id: request.id,
          },
        });
      const filters = z
        .strictObject({
          aspect: z.string().optional(),
          target: z.string().optional(),
          sentiment: z.enum(['positive', 'negative', 'neutral']).optional(),
          cluster_id: z.string().optional(),
          noise: z.enum(['only', 'exclude']).optional(),
        })
        .safeParse(request.query);
      if (!filters.success)
        return reply.code(400).send({
          error: {
            code: 'INVALID_ANALYTICS_FILTER',
            message: '图表筛选条件无效',
            details: [],
            request_id: request.id,
          },
        });
      const result = analyticsView(db, request.params.id, filters.data);
      return result
        ? { data: result }
        : reply.code(404).send({
            error: {
              code: 'ANALYTICS_NOT_READY',
              message: '尚未产生向量分析结果',
              details: [],
              request_id: request.id,
            },
          });
    },
  );
  const error = (code: string, requestId: string) => ({
    error: {
      code,
      message:
        (
          {
            RUN_ALREADY_ACTIVE: '已有分析任务正在运行',
            OPINION_NOT_FOUND: '找不到这条观点。',
            OPINION_REJECTED: '这条观点已被拒绝，无法确认复核。',
            CHECKPOINT_CONFIG_CHANGED: '模型或提示词配置已变化，请创建新任务',
            IDEMPOTENCY_CONFLICT: '启动标识已用于其他参数',
            RUN_NOT_RESUMABLE: '当前任务状态不能恢复',
            JEV_NOT_CONFIGURED:
              '缺少 Jev 核对服务配置，请设置 TYPESAFE_API_KEY 后重启服务。',
            LLM_CONFIGURATION_INVALID: '文本大模型配置尚不完整',
            EXPERIMENT_REQUIRES_EXTRACTION: 'A／B基线仅支持独立观点提取任务',
            EXPERIMENT_SOURCE_NOT_REUSABLE:
              'A／B基线不能复用为图表或画像来源，请使用C方案',
          } as Record<string, string>
        )[code] ?? `操作未完成（${code}）`,
      details: [],
      request_id: requestId,
    },
  });
  for (const [path, schema] of [
    ['/api/runs', createRunSchema],
    ['/api/benchmarks/runs', createBenchmarkRunSchema],
  ] as const)
    app.post(path, async (request, reply) => {
      const parsed = schema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send(error('INVALID_RUN_INPUT', request.id));
      try {
        return reply.code(202).send({ data: manager.create(parsed.data) });
      } catch (cause) {
        if (cause instanceof RunError)
          return reply.code(cause.status).send(error(cause.code, request.id));
        throw cause;
      }
    });
  app.get('/api/runs', async (request, reply) => {
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success)
      return reply.code(400).send(error('INVALID_PAGINATION', request.id));
    const { page, page_size } = parsed.data;
    const rows = db
      .prepare(
        'SELECT run_id FROM runs ORDER BY created_at DESC, run_id LIMIT ? OFFSET ?',
      )
      .all(page_size, (page - 1) * page_size) as { run_id: string }[];
    const { total } = db
      .prepare('SELECT COUNT(*) AS total FROM runs')
      .get() as { total: number };
    return {
      data: {
        items: rows.map((row) => runSummary(db, runById(db, row.run_id)!)),
        total,
        page,
        page_size,
      },
    };
  });
  app.get<{ Params: { id: string } }>(
    '/api/runs/:id',
    async (request, reply) => {
      const run = runById(db, request.params.id);
      return run
        ? { data: runSummary(db, run) }
        : reply.code(404).send(error('RUN_NOT_FOUND', request.id));
    },
  );
  for (const action of ['cancel', 'resume'] as const)
    app.post<{ Params: { id: string } }>(
      `/api/runs/:id/${action}`,
      async (request, reply) => {
        try {
          return { data: manager[action](request.params.id) };
        } catch (cause) {
          if (cause instanceof RunError)
            return reply.code(cause.status).send(error(cause.code, request.id));
          throw cause;
        }
      },
    );
  app.get<{ Params: { id: string } }>(
    '/api/runs/:id/reviews',
    async (request, reply) => {
      if (!runById(db, request.params.id))
        return reply.code(404).send(error('RUN_NOT_FOUND', request.id));
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success)
        return reply.code(400).send(error('INVALID_FILTER', request.id));
      const { page, page_size, status, label } = parsed.data;
      const rows = db
        .prepare(
          'SELECT a.review_id,a.status,a.reasons_json,c.payload_json FROM review_analyses a JOIN runs n ON n.run_id=a.run_id JOIN reviews r ON r.dataset_id=n.dataset_id AND r.review_id=a.review_id LEFT JOIN classifications c ON a.run_id=c.run_id AND a.review_id=c.review_id WHERE a.run_id=? ORDER BY r.rowid',
        )
        .all(request.params.id) as {
        review_id: string;
        status: string;
        reasons_json: string;
        payload_json: string | null;
      }[];
      const items = rows
        .map((row) => ({
          review_id: row.review_id,
          status: row.status,
          reasons: JSON.parse(row.reasons_json),
          classification: row.payload_json
            ? classificationSchema.parse(JSON.parse(row.payload_json))
            : null,
        }))
        .filter(
          (row) =>
            (!status || status === row.status) &&
            (!label || row.classification?.labels.includes(label)),
        );
      return {
        data: {
          items: items
            .slice((page - 1) * page_size, page * page_size)
            .map((item) => ({
              ...item,
              quadruples: (
                db
                  .prepare(
                    'SELECT payload_json FROM quadruples WHERE run_id=? AND review_id=? ORDER BY quadruple_id',
                  )
                  .all(request.params.id, item.review_id) as {
                  payload_json: string;
                }[]
              ).map((row) =>
                quadrupleSchema.parse(JSON.parse(row.payload_json)),
              ),
            })),
          total: items.length,
          page,
          page_size,
        },
      };
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/runs/:id/quadruples',
    async (request, reply) => {
      if (!runById(db, request.params.id))
        return reply.code(404).send(error('RUN_NOT_FOUND', request.id));
      const parsed = quadrupleQuerySchema.safeParse(request.query);
      if (!parsed.success)
        return reply
          .code(400)
          .send(error('INVALID_QUADRUPLE_FILTER', request.id));
      return { data: listQuadruples(db, request.params.id, parsed.data) };
    },
  );
  for (const [action, decision] of [
    ['confirm', 'accepted'],
    ['reject', 'rejected'],
  ] as const)
    app.post<{ Params: { id: string; quadId: string } }>(
      `/api/runs/:id/quadruples/:quadId/${action}`,
      async (request, reply) => {
        const result = reviewOpinion(
          db,
          request.params.id,
          request.params.quadId,
          decision,
        );
        if (!result)
          return reply.code(404).send(error('OPINION_NOT_FOUND', request.id));
        if (typeof result === 'string')
          return reply
            .code(409)
            .send(error(`OPINION_${result.toUpperCase()}`, request.id));
        return { data: result };
      },
    );
  app.get<{ Params: { id: string; reviewId: string } }>(
    '/api/runs/:id/reviews/:reviewId',
    async (request, reply) => {
      const run = runById(db, request.params.id);
      if (!run) return reply.code(404).send(error('RUN_NOT_FOUND', request.id));
      const row = db
        .prepare('SELECT * FROM review_analyses WHERE run_id=? AND review_id=?')
        .get(run.run_id, request.params.reviewId) as
        | {
            status: string;
            reasons_json: string;
            context_review_ids_json: string;
          }
        | undefined;
      if (!row)
        return reply.code(404).send(error('ANALYSIS_NOT_FOUND', request.id));
      const classified = db
        .prepare(
          'SELECT payload_json FROM classifications WHERE run_id=? AND review_id=?',
        )
        .get(run.run_id, request.params.reviewId) as
        { payload_json: string } | undefined;
      const classification = classified
        ? classificationSchema.parse(JSON.parse(classified.payload_json))
        : null;
      const quadruples = (
        db
          .prepare(
            'SELECT payload_json FROM quadruples WHERE run_id=? AND review_id=? ORDER BY quadruple_id',
          )
          .all(run.run_id, request.params.reviewId) as {
          payload_json: string;
        }[]
      ).map((item) => quadrupleSchema.parse(JSON.parse(item.payload_json)));
      const reviews = datasetReviews(db, run.dataset_id);
      const focus = reviews.find(
        (review) => review.review_id === request.params.reviewId,
      )!;
      const contextIds = new Set<string>(
        row.context_review_ids_json !== '[]'
          ? JSON.parse(row.context_review_ids_json)
          : (classification?.context_review_ids ??
              quadruples.flatMap((item) => item.context_review_ids)),
      );
      return {
        data: {
          review_id: focus.review_id,
          status: row.status,
          reasons: JSON.parse(row.reasons_json),
          classification,
          quadruples,
          focus,
          product_title_fields: runProductTitles(db, run.run_id).get(
            focus.target_hint ?? '',
          ),
          context: reviews.filter((review) => contextIds.has(review.review_id)),
        },
      };
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/runs/:id/events',
    async (request, reply) => {
      if (!runById(db, request.params.id))
        return reply.code(404).send(error('RUN_NOT_FOUND', request.id));
      const cursor = z.coerce
        .number()
        .int()
        .nonnegative()
        .safeParse(
          (request.query as { after?: string }).after ??
            request.headers['last-event-id'] ??
            0,
        );
      if (!cursor.success)
        return reply.code(400).send(error('INVALID_EVENT_CURSOR', request.id));
      reply.hijack();
      const response = reply.raw;
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      let after = cursor.data;
      const send = () => {
        const rows = db
          .prepare(
            'SELECT * FROM run_events WHERE run_id=? AND event_id>? ORDER BY event_id LIMIT 200',
          )
          .all(request.params.id, after) as {
          event_id: number;
          run_id: string;
          stage: string;
          type: string;
          created_at: string;
          payload_json: string;
        }[];
        for (const row of rows) {
          response.write(
            `id: ${row.event_id}\ndata: ${JSON.stringify({ event_id: row.event_id, run_id: row.run_id, stage: row.stage, type: row.type, created_at: row.created_at, payload: JSON.parse(row.payload_json) })}\n\n`,
          );
          after = row.event_id;
        }
        response.write(': heartbeat\n\n');
      };
      send();
      const timer = setInterval(send, 1000);
      timer.unref();
      const cleanup = () => {
        clearInterval(timer);
        streams.delete(cleanup);
        if (!response.writableEnded) response.end();
      };
      streams.add(cleanup);
      response.on('close', cleanup);
      // Fastify tracks this response and closes it before closing the database.
    },
  );
}
