import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  createExportSchema,
  exportSummarySchema,
  exportFileSchema,
} from '@reviewlens/contracts';
import { runById } from '../repositories/analysis.js';
import { readArtifactBytes } from '../repositories/artifacts.js';
import { createRunExport, ExportError } from '../services/export-run.js';

export function registerExportRoutes(
  app: FastifyInstance,
  db: Database.Database,
) {
  const emptyQuery = z.strictObject({});
  const problem = (requestId: string, code: string, message: string) => ({
    error: { code, message, details: [], request_id: requestId },
  });
  app.post<{ Params: { id: string } }>(
    '/api/runs/:id/exports',
    async (request, reply) => {
      const parsed = createExportSchema.safeParse(request.body);
      if (!parsed.success || !emptyQuery.safeParse(request.query).success)
        return reply
          .code(400)
          .send(problem(request.id, 'INVALID_EXPORT_REQUEST', '导出参数无效'));
      try {
        const result = createRunExport(db, request.params.id, parsed.data);
        return reply.code(result.reused ? 200 : 201).send({ data: result });
      } catch (error) {
        if (error instanceof ExportError)
          return reply.code(error.status).send(
            problem(
              request.id,
              error.code,
              {
                RUN_NOT_FOUND: '任务不存在',
                EXPORT_IDEMPOTENCY_CONFLICT:
                  '导出请求标识已用于其他参数，请重新创建导出',
                EXPORT_RUN_ACTIVE: '请等待任务停止后再导出',
                EXPORT_TOO_LARGE: '导出超过64 MiB限制，请缩小分析范围',
                EXPORT_SENSITIVE_OUTPUT: '导出中检测到本机敏感配置，未发布文件',
              }[error.code] ?? '导出未完成',
            ),
          );
        return reply
          .code(409)
          .send(
            problem(
              request.id,
              'EXPORT_UNAVAILABLE',
              '导出校验或文件写入失败，未发布新文件；请检查本地结果和存储',
            ),
          );
      }
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/runs/:id/exports',
    async (request, reply) => {
      if (!emptyQuery.safeParse(request.query).success)
        return reply
          .code(400)
          .send(problem(request.id, 'INVALID_EXPORT_REQUEST', '导出参数无效'));
      if (!runById(db, request.params.id))
        return reply
          .code(404)
          .send(problem(request.id, 'RUN_NOT_FOUND', '任务不存在'));
      const rows = db
        .prepare(
          'SELECT payload_json FROM exports WHERE run_id=? ORDER BY created_at DESC, rowid DESC LIMIT 50',
        )
        .all(request.params.id) as { payload_json: string }[];
      return {
        data: {
          items: rows.map((row) =>
            exportSummarySchema.parse(JSON.parse(row.payload_json)),
          ),
        },
      };
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/artifacts/:id',
    async (request, reply) => {
      if (!emptyQuery.safeParse(request.query).success)
        return reply
          .code(400)
          .send(
            problem(
              request.id,
              'INVALID_ARTIFACT_REQUEST',
              '下载只接受产物标识',
            ),
          );
      const row = db
        .prepare(
          'SELECT f.artifact_id,f.filename,f.mime_type,a.sha256,a.byte_size FROM export_files f JOIN artifacts a ON a.artifact_id=f.artifact_id WHERE f.artifact_id=?',
        )
        .get(request.params.id);
      if (!row)
        return reply
          .code(404)
          .send(problem(request.id, 'ARTIFACT_NOT_FOUND', '下载产物不存在'));
      try {
        const file = exportFileSchema.parse(row);
        const { content } = readArtifactBytes(db, file.artifact_id);
        return reply
          .header('Cache-Control', 'no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .header(
            'Content-Disposition',
            `attachment; filename="${file.filename}"`,
          )
          .type(file.mime_type)
          .send(content);
      } catch {
        return reply
          .code(409)
          .send(
            problem(
              request.id,
              'ARTIFACT_UNAVAILABLE',
              '文件缺失、损坏或路径异常，已拒绝下载；不会自动重新生成',
            ),
          );
      }
    },
  );
}
