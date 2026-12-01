import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { spaceFiltersSchema } from '@reviewlens/contracts';
import { opinionSpace, spaceNeighbors } from '../services/opinion-space.js';
import {
  exampleSpace,
  exampleDetail,
  exampleNeighbors,
} from '../services/space-example.js';

export function registerSpaceRoutes(
  app: FastifyInstance,
  db: Database.Database,
) {
  app.get('/api/examples/opinion-space', async (request, reply) => {
    const query = spaceFiltersSchema.strict().safeParse(request.query);
    return query.success
      ? { data: exampleSpace(query.data) }
      : reply.code(400).send({ error: { message: '筛选条件有误。' } });
  });
  app.get<{ Params: { point: string } }>(
    '/api/examples/opinion-space/:point/detail',
    async (request, reply) => {
      const data = exampleDetail(request.params.point);
      return data
        ? { data }
        : reply.code(404).send({ error: { message: '找不到这条示例观点。' } });
    },
  );
  app.get<{ Params: { point: string } }>(
    '/api/examples/opinion-space/:point/neighbors',
    async (request, reply) => {
      const query = spaceFiltersSchema.strict().safeParse(request.query);
      const data =
        query.success && exampleNeighbors(request.params.point, query.data);
      return data
        ? { data }
        : reply
            .code(404)
            .send({ error: { message: '该观点已不在当前筛选范围。' } });
    },
  );
  const querySchema = spaceFiltersSchema
    .extend({ analytics_id: z.string().min(1) })
    .strict();
  app.get<{ Params: { id: string } }>(
    '/api/runs/:id/space',
    async (request, reply) => {
      const query = querySchema.safeParse(request.query);
      if (!query.success)
        return reply
          .code(400)
          .send({ error: { message: '请重新选择分析记录。' } });
      const { analytics_id, ...filters } = query.data;
      const data = await opinionSpace(
        db,
        request.params.id,
        analytics_id,
        filters,
      );
      return data
        ? { data }
        : reply
            .code(404)
            .send({ error: { message: '这份分析记录暂无图表。' } });
    },
  );
  app.get<{ Params: { id: string; point: string } }>(
    '/api/runs/:id/space/:point/neighbors',
    async (request, reply) => {
      const query = querySchema.safeParse(request.query);
      if (!query.success)
        return reply
          .code(400)
          .send({ error: { message: '筛选条件有误，请重新选择。' } });
      const { analytics_id, ...filters } = query.data;
      const data = await spaceNeighbors(
        db,
        request.params.id,
        analytics_id,
        request.params.point,
        filters,
      );
      return data
        ? { data }
        : reply
            .code(404)
            .send({ error: { message: '该观点已不在当前筛选范围。' } });
    },
  );
}
