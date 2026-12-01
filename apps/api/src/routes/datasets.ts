import { registerJdCollection } from './jd-collection.js';
import { insertDataset } from '../repositories/import-dataset.js';
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  datasetMetadataSchema,
  importRequestSchema,
  previewRequestSchema,
} from '@reviewlens/contracts';
import { previewReviews } from '../services/import-reviews.js';

type PreviewRow = {
  token: string;
  source_content: string;
  format: 'json' | 'jsonl';
  metadata_json: string | null;
  source_hash: string;
  expires_at: number;
  imported_dataset_id: string | null;
  imported_policy: string | null;
};
const pageSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(200).default(50),
});

export function registerDatasetRoutes(
  app: FastifyInstance,
  db: Database.Database,
) {
  const cleanup = setInterval(() => {
    db.prepare('DELETE FROM import_previews WHERE expires_at <= ?').run(
      Date.now(),
    );
  }, 60_000);
  cleanup.unref();
  app.addHook('onClose', async () => {
    clearInterval(cleanup);
  });
  app.post('/api/datasets/preview', async (request, reply) => {
    const parsed = previewRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: {
          code: 'INVALID_INPUT',
          message: '预检请求格式错误',
          details: [],
          request_id: request.id,
        },
      });
    return createPreview(parsed.data);
  });

  function createPreview(input: z.infer<typeof previewRequestSchema>) {
    const preview = previewReviews(input.content, input.format, input.dataset);
    const token = randomUUID();
    const expiresAt = Date.now() + 15 * 60 * 1000;
    db.transaction(() => {
      db.prepare('DELETE FROM import_previews WHERE expires_at <= ?').run(
        Date.now(),
      );
      // Local preview storage is bounded even if the page sends repeated requests.
      const count = db
        .prepare('SELECT COUNT(*) AS count FROM import_previews')
        .get() as { count: number };
      if (count.count >= 20)
        db.prepare(
          'DELETE FROM import_previews WHERE token = (SELECT token FROM import_previews ORDER BY expires_at LIMIT 1)',
        ).run();
      if (!preview.fatal)
        db.prepare(
          'INSERT INTO import_previews (token, source_content, format, metadata_json, source_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(
          token,
          input.content,
          input.format,
          input.dataset ? JSON.stringify(input.dataset) : null,
          preview.source_hash,
          expiresAt,
        );
    })();
    return {
      data: {
        ...preview,
        reviews: preview.reviews.slice(0, 50),
        preview_token: preview.fatal ? null : token,
        expires_at: preview.fatal ? null : new Date(expiresAt).toISOString(),
      },
    };
  }

  registerJdCollection(app, createPreview);

  app.post('/api/datasets', async (request, reply) => {
    const parsed = importRequestSchema.safeParse(request.body);
    const error = (
      status: number,
      code: string,
      message: string,
      details: unknown[] = [],
    ) =>
      reply
        .code(status)
        .send({ error: { code, message, details, request_id: request.id } });
    if (!parsed.success) return error(400, 'INVALID_INPUT', '导入请求格式错误');
    const input = parsed.data;
    const row = db
      .prepare('SELECT * FROM import_previews WHERE token = ?')
      .get(input.preview_token) as PreviewRow | undefined;
    if (!row || row.expires_at <= Date.now()) {
      if (row)
        db.prepare('DELETE FROM import_previews WHERE token = ?').run(
          row.token,
        );
      return error(410, 'PREVIEW_EXPIRED', '预览已过期，请重新选择文件');
    }
    if (row.imported_dataset_id) {
      if (row.imported_policy !== input.policy)
        return error(409, 'IMPORT_POLICY_CONFLICT', '该预览已按另一策略导入');
      return { data: { dataset_id: row.imported_dataset_id, reused: true } };
    }
    if (
      createHash('sha256').update(row.source_content, 'utf8').digest('hex') !==
      row.source_hash
    )
      return error(409, 'SOURCE_HASH_MISMATCH', '预览内容校验失败');
    const metadata = row.metadata_json
      ? datasetMetadataSchema.parse(JSON.parse(row.metadata_json))
      : undefined;
    const preview = previewReviews(row.source_content, row.format, metadata);
    if (preview.fatal || !preview.dataset || preview.accepted_count === 0)
      return error(
        422,
        'NO_VALID_REVIEWS',
        '没有可导入的有效格式记录',
        preview.errors,
      );
    if (preview.errors.length && input.policy === 'strict')
      return error(
        422,
        'IMPORT_HAS_ERRORS',
        '严格导入要求先解决全部错误，或明确选择跳过错误记录',
        preview.errors,
      );
    const datasetId = randomUUID();
    db.transaction(() => {
      insertDataset(db, datasetId, preview, input.policy);
      db.prepare(
        'UPDATE import_previews SET imported_dataset_id = ?, imported_policy = ? WHERE token = ?',
      ).run(datasetId, input.policy, row.token);
    })();
    return reply.code(201).send({
      data: {
        dataset_id: datasetId,
        imported_count: preview.accepted_count,
        rejected_count: preview.rejected_count,
        duplicate_count: preview.duplicate_count,
        reused: false,
      },
    });
  });

  app.get('/api/datasets', async (request, reply) => {
    const parsed = pageSchema.safeParse(request.query);
    if (!parsed.success)
      return reply.code(400).send({
        error: {
          code: 'INVALID_PAGINATION',
          message: '每页数量须为 1～200',
          details: [],
          request_id: request.id,
        },
      });
    const { page, page_size: size } = parsed.data;
    const items = db
      .prepare(
        `SELECT d.*,
          (SELECT COUNT(*) FROM reviews r WHERE r.dataset_id = d.dataset_id) AS review_count,
          (SELECT n.run_id FROM runs n WHERE n.dataset_id = d.dataset_id
            AND COALESCE(json_extract(n.config_json, '$.extraction_variant'), 'validated') = 'validated'
            AND n.status IN ('queued','running','completed','completed_with_issues')
            ORDER BY n.created_at DESC, n.run_id LIMIT 1) AS latest_run_id
          FROM datasets d ORDER BY d.created_at DESC, d.dataset_id LIMIT ? OFFSET ?`,
      )
      .all(size, (page - 1) * size) as { is_mock: number }[];
    const count = db
      .prepare('SELECT COUNT(*) AS total FROM datasets')
      .get() as { total: number };
    return {
      data: {
        items: items.map((item) => ({
          ...item,
          is_mock: Boolean(item.is_mock),
        })),
        total: count.total,
        page,
        page_size: size,
      },
    };
  });

  app.get<{ Params: { id: string } }>(
    '/api/datasets/:id/reviews',
    async (request, reply) => {
      const parsed = pageSchema.safeParse(request.query);
      if (!parsed.success)
        return reply.code(400).send({
          error: {
            code: 'INVALID_PAGINATION',
            message: '每页数量须为 1～200',
            details: [],
            request_id: request.id,
          },
        });
      const id = request.params.id;
      const dataset = db
        .prepare('SELECT dataset_id FROM datasets WHERE dataset_id = ?')
        .get(id);
      if (!dataset)
        return reply.code(404).send({
          error: {
            code: 'DATASET_NOT_FOUND',
            message: '数据集不存在',
            details: [],
            request_id: request.id,
          },
        });
      const { page, page_size: size } = parsed.data;
      const rows = db
        .prepare(
          'SELECT payload_json, import_warnings_json FROM reviews WHERE dataset_id = ? ORDER BY rowid LIMIT ? OFFSET ?',
        )
        .all(id, size, (page - 1) * size) as {
        payload_json: string;
        import_warnings_json: string;
      }[];
      const count = db
        .prepare('SELECT COUNT(*) AS total FROM reviews WHERE dataset_id = ?')
        .get(id) as { total: number };
      return {
        data: {
          items: rows.map((row) => ({
            ...JSON.parse(row.payload_json),
            import_warnings: JSON.parse(row.import_warnings_json),
          })),
          total: count.total,
          page,
          page_size: size,
        },
      };
    },
  );
}
