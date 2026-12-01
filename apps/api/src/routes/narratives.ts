import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { narrativeResultSchema } from '@reviewlens/contracts';
import { runById } from '../repositories/analysis.js';
import { loadNarrativeEvidence } from '../services/narrative-evidence.js';
import { audienceOverview } from '../services/audience-overview.js';

export function registerNarrativeRoutes(
  app: FastifyInstance,
  db: Database.Database,
) {
  app.get<{ Params: { id: string } }>(
    '/api/runs/:id/audience',
    async (request, reply) => {
      const run = runById(db, request.params.id);
      if (!run)
        return reply
          .code(404)
          .send({
            error: {
              code: 'RUN_NOT_FOUND',
              message: '任务不存在',
              details: [],
              request_id: request.id,
            },
          });
      if (
        (JSON.parse(run.config_json).extraction_variant ?? 'validated') !==
        'validated'
      )
        return reply
          .code(400)
          .send({
            error: {
              code: 'INVALID_PROFILE_SOURCE',
              message: '请选择已核对的产品分析',
              details: [],
              request_id: request.id,
            },
          });
      return {
        data: audienceOverview(loadNarrativeEvidence(db, run.run_id).evidence),
      };
    },
  );
  for (const resource of ['profiles', 'insights'] as const)
    app.get<{ Params: { id: string } }>(
      `/api/runs/:id/${resource}`,
      async (request, reply) => {
        const error = (code: string, message: string) => ({
          error: { code, message, details: [], request_id: request.id },
        });
        if (!runById(db, request.params.id))
          return reply.code(404).send(error('RUN_NOT_FOUND', '任务不存在'));
        const parsed = z
          .strictObject({
            page: z.coerce.number().int().positive().default(1),
            page_size: z.coerce.number().int().min(1).max(200).default(20),
            scope: z
              .enum(
                resource === 'profiles'
                  ? ['user', 'comment']
                  : ['group', 'cluster'],
              )
              .optional(),
            user_id: z.string().optional(),
            cluster_id: z.string().optional(),
          })
          .safeParse(request.query);
        if (!parsed.success)
          return reply
            .code(400)
            .send(error('INVALID_NARRATIVE_FILTER', '画像或洞察筛选条件无效'));
        const { page, page_size, scope, user_id, cluster_id } = parsed.data;
        const scopes =
          resource === 'profiles' ? ['user', 'comment'] : ['group', 'cluster'];
        const rows = db
          .prepare(
            "SELECT payload_json FROM narrative_units WHERE run_id=? AND status!='pending' AND scope IN (?,?) ORDER BY scope,unit_key",
          )
          .all(request.params.id, ...scopes) as { payload_json: string }[];
        const items = rows
          .map((row) =>
            narrativeResultSchema.parse(JSON.parse(row.payload_json)),
          )
          .filter(
            (item) =>
              (!scope || item.scope === scope) &&
              (!user_id || item.user_id === user_id) &&
              (!cluster_id || item.cluster_id === cluster_id),
          );
        return {
          data: {
            items: items.slice((page - 1) * page_size, page * page_size),
            total: items.length,
            page,
            page_size,
          },
        };
      },
    );
}
