import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getLocalConfig } from './config/environment.js';
import { capabilityCheckRequestSchema } from '@reviewlens/contracts';
import {
  checkModelCapabilities,
  getVerifiedCapabilities,
} from './services/capability-check.js';
import { openDatabase } from './repositories/database.js';
import { registerDatasetRoutes } from './routes/datasets.js';
import { registerRunRoutes } from './routes/runs.js';
import { RunManager } from './services/run-manager.js';
import { registerNarrativeRoutes } from './routes/narratives.js';
import { registerExportRoutes } from './routes/exports.js';
import { registerAnnotationRoutes } from './routes/annotations.js';
import { registerTestSetRoutes } from './routes/test-sets.js';
import { scoreTestRun } from './services/score-test-run.js';
import { registerSpaceRoutes } from './routes/opinion-space.js';

export async function createServer(
  options: {
    databasePath?: string;
    serveWeb?: boolean;
    runManagerOptions?: ConstructorParameters<typeof RunManager>[1];
  } = {},
) {
  const config = getLocalConfig();
  const db = openDatabase(
    options.databasePath || join(config.dataDir, 'reviewlens.sqlite'),
  );
  const app = Fastify({ logger: false, bodyLimit: 21 * 1024 * 1024 });
  const runs = new RunManager(db, options.runManagerOptions, (runId) => {
    try {
      scoreTestRun(db, runId);
    } catch (err) {
      app.log.error({ err, runId }, 'Unable to cache test score');
    }
  });
  app.addHook('onClose', async () => {
    await runs.close();
    db.close();
  });
  app.setErrorHandler((error, request, reply) => {
    const statusCode =
      error && typeof error === 'object' && 'statusCode' in error
        ? error.statusCode
        : undefined;
    const status =
      typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500
        ? statusCode
        : 500;
    reply.code(status).send({
      error: {
        code: status === 500 ? 'INTERNAL_ERROR' : 'INVALID_REQUEST',
        message:
          status === 500 ? '本地服务发生错误' : '请求格式或大小不符合要求',
        details: [],
        request_id: request.id,
      },
    });
  });
  app.get('/api/health', async () => {
    db.prepare('SELECT 1').get();
    return {
      data: { status: 'ok', storage: 'available', schema_version: '1.0.0' },
    };
  });
  app.get('/api/settings/capabilities', async () => ({
    data: getVerifiedCapabilities(),
  }));
  let checking = false;
  app.post('/api/settings/check', async (request, reply) => {
    const parsed = capabilityCheckRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success)
      return reply.code(400).send({
        error: {
          code: 'INVALID_INPUT',
          message: '模型检查参数错误',
          details: [],
          request_id: request.id,
        },
      });
    if (checking)
      return reply.code(409).send({
        error: {
          code: 'CHECK_IN_PROGRESS',
          message: '模型检查正在进行，请稍候',
          details: [],
          request_id: request.id,
        },
      });
    checking = true;
    try {
      await checkModelCapabilities(parsed.data.services);
      return { data: { capabilities: getVerifiedCapabilities() } };
    } finally {
      checking = false;
    }
  });
  registerDatasetRoutes(app, db);
  registerRunRoutes(app, db, runs);
  registerNarrativeRoutes(app, db);
  registerExportRoutes(app, db);
  registerAnnotationRoutes(app, db);
  registerTestSetRoutes(app, db, runs);
  registerSpaceRoutes(app, db);
  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({
      error: {
        code: 'NOT_FOUND',
        message: '接口不存在',
        details: [],
        request_id: request.id,
      },
    }),
  );
  if (options.serveWeb !== false && existsSync(config.webDir)) {
    await app.register(fastifyStatic, { root: config.webDir });
  }
  return app;
}
