import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type FauxResponseFactory,
} from '@earendil-works/pi-ai';
import { reviewSchema } from '@reviewlens/contracts';
import { openDatabase } from '../repositories/database.js';
import {
  copyExtraction,
  runById,
  runSummary,
} from '../repositories/analysis.js';
import { RunManager } from './run-manager.js';
import Fastify from 'fastify';
import { registerRunRoutes } from '../routes/runs.js';
import { opinionSpace, spaceNeighbors } from './opinion-space.js';
import { analyticsView } from './analytics-view.js';
it('SIMULATED experiment runs: persisted variant controls context, idempotency, resume and source reuse', async () => {
  const f = await fixture();
  const app = Fastify();
  registerRunRoutes(app, f.db, f.manager);
  try {
    f.db
      .prepare(
        "UPDATE reviews SET payload_json=json_set(payload_json,'$.reply_to','r0') WHERE review_id='r1'",
      )
      .run();
    expect(() =>
      f.manager.create({
        dataset_id: 'd',
        idempotency_key: 'bad',
        scope: 'analysis',
        extraction_variant: 'focus_only',
      }),
    ).toThrow('EXPERIMENT_REQUIRES_EXTRACTION');
    const base = { dataset_id: 'd', idempotency_key: 'a' };
    for (const override of [
      { scope: 'extraction' },
      { scope: 'clustering' },
      { extraction_variant: 'focus_only' },
      { extraction_variant: 'context_direct' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/runs',
        payload: { ...base, ...override },
      });
      expect(response.statusCode).toBe(400);
    }
    const experiment = await app.inject({
      method: 'POST',
      url: '/api/benchmarks/runs',
      payload: { ...base, extraction_variant: 'focus_only' },
    });
    expect(experiment.statusCode).toBe(202);
    const created = experiment.json().data;
    f.setRun(created.run.run_id);
    await f.manager.idle();
    expect(runSummary(f.db, runById(f.db, created.run.run_id)!)).toMatchObject({
      extraction_variant: 'focus_only',
      status: 'completed',
    });
    const calls = f.db
      .prepare('SELECT payload_json FROM model_calls WHERE run_id=?')
      .all(created.run.run_id) as { payload_json: string }[];
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      const input = JSON.parse(
        JSON.parse(call.payload_json).visible_request.input,
      );
      expect(input.ancestors).toEqual([]);
    }
    expect(
      f.manager.create({
        scope: 'extraction',
        dataset_id: 'd',
        idempotency_key: 'a',
        extraction_variant: 'focus_only',
      }).reused,
    ).toBe(true);
    expect(() =>
      f.manager.create({
        scope: 'extraction',
        dataset_id: 'd',
        idempotency_key: 'a',
        extraction_variant: 'context_direct',
      }),
    ).toThrow('IDEMPOTENCY_CONFLICT');
    expect(() =>
      f.manager.create({
        dataset_id: 'd',
        idempotency_key: 'reuse-a',
        scope: 'clustering',
        source_run_id: created.run.run_id,
      }),
    ).toThrow('EXPERIMENT_SOURCE_NOT_REUSABLE');
    f.db
      .prepare(
        "UPDATE runs SET status='interrupted',config_json=json_set(config_json,'$.extraction_variant','context_direct') WHERE run_id=?",
      )
      .run(created.run.run_id);
    expect(() => f.manager.resume(created.run.run_id)).toThrow(
      'CHECKPOINT_CONFIG_CHANGED',
    );
    f.db
      .prepare(
        "UPDATE runs SET config_json=json_set(config_json,'$.extraction_variant','focus_only') WHERE run_id=?",
      )
      .run(created.run.run_id);
    f.reset();
    const before = f.businessCalls();
    f.manager.resume(created.run.run_id);
    await f.manager.idle();
    expect(f.businessCalls()).toBe(before);
    f.reset();
    const b = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'b',
      extraction_variant: 'context_direct',
    });
    f.setRun(b.run.run_id);
    await f.manager.idle();
    const child = f.db
      .prepare(
        "SELECT context_review_ids_json FROM review_analyses WHERE run_id=? AND review_id='r1'",
      )
      .get(b.run.run_id) as { context_review_ids_json: string };
    expect(JSON.parse(child.context_review_ids_json)).toEqual(['r0']);
  } finally {
    await app.close();
    await f.close();
  }
});

it('SIMULATED actual Pi full analysis: requires narrative checkpoints and persists evidence summaries without repeating extraction', async () => {
  const f = await fixture();
  let full: RunManager | undefined;
  try {
    const source = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'source',
    });
    f.setRun(source.run.run_id);
    await f.manager.idle();
    const business = f.businessCalls();
    full = new RunManager(f.db, {
      clientFactory: f.clientFactory,
      simulated: true,
      embeddingRequest: async (texts) => ({
        vectors: texts.map(() => [3, 4]),
        dimension: 2,
        reportedModel: 'simulated',
        reportedVersion: 'simulated-v1',
      }),
    });
    const created = full.create({
      dataset_id: 'd',
      scope: 'analysis',
      source_run_id: source.run.run_id,
      idempotency_key: 'full',
    });
    const names = [
      'inspect_dataset',
      'preprocess_reviews',
      'validate_atos',
      'embed_quadruples',
      'cluster_topics',
      'project_embeddings',
      'generate_narratives',
      'validate_narratives',
    ];
    let index = 0;
    const response: FauxResponseFactory = (context) => {
      const latest = context.messages
        .filter((message) => message.role === 'user')
        .at(-1);
      if (
        latest &&
        typeof latest.content === 'string' &&
        latest.content.startsWith('{')
      ) {
        const input = JSON.parse(latest.content) as {
          evidence: { quadruple_id: string; text: string }[];
        };
        const first = input.evidence[0]!;
        return fauxAssistantMessage(
          JSON.stringify({
            focus_aspects: ['拍照'],
            statements: [
              {
                kind: 'concern',
                fragments: [
                  { quadruple_id: first.quadruple_id, quote: first.text },
                ],
              },
            ],
          }),
        );
      }
      const name = names[index++];
      return name
        ? fauxAssistantMessage(
            fauxToolCall(name, { run_id: created.run.run_id }),
            { stopReason: 'toolUse' },
          )
        : fauxAssistantMessage('SIMULATED full analysis finished');
    };
    f.faux.setResponses(Array.from({ length: 25 }, () => response));
    await full.idle();
    expect(runSummary(f.db, runById(f.db, created.run.run_id)!)).toMatchObject({
      status: 'completed',
      scope: 'analysis',
      model_call_count: 0,
      narrative_count: 3,
      narrative_call_count: 3,
      narrative_issue_count: 0,
      agent_settled: true,
    });
    expect(f.businessCalls()).toBe(business);
    expect(
      (
        f.db
          .prepare(
            "SELECT COUNT(*) n FROM narrative_units WHERE run_id=? AND status='accepted'",
          )
          .get(created.run.run_id) as { n: number }
      ).n,
    ).toBe(3);
    // Simulate an older run stopped at the coordinator cap between narrative batches.
    const runId = created.run.run_id;
    const unit = f.db
      .prepare(
        'SELECT narrative_id FROM narrative_units WHERE run_id=? LIMIT 1',
      )
      .get(runId) as { narrative_id: string };
    f.db
      .prepare('DELETE FROM narrative_calls WHERE narrative_id=?')
      .run(unit.narrative_id);
    f.db
      .prepare('DELETE FROM narrative_units WHERE narrative_id=?')
      .run(unit.narrative_id);
    f.db
      .prepare(
        "UPDATE runs SET status='failed',error_code='COORDINATOR_BUDGET_EXHAUSTED' WHERE run_id=?",
      )
      .run(runId);
    const countCoordinator = () =>
      (
        f.db
          .prepare(
            "SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='coordinator_request'",
          )
          .get(runId) as { n: number }
      ).n;
    for (let i = countCoordinator(); i < 40; i++) {
      f.db
        .prepare(
          "INSERT INTO run_events(run_id,stage,type,created_at,payload_json) VALUES (?,'coordinate','coordinator_request',?,'{}')",
        )
        .run(runId, new Date().toISOString());
    }
    const beforeResume = f.faux.state.callCount;
    full.resume(runId);
    await full.idle();
    expect(countCoordinator()).toBe(40);
    expect(f.faux.state.callCount).toBe(beforeResume + 1);
    expect(runSummary(f.db, runById(f.db, runId)!)).toMatchObject({
      status: 'completed',
      narrative_count: 3,
      model_call_count: 0,
      narrative_issue_count: 0,
      agent_settled: true,
    });
  } finally {
    await full?.close();
    await f.close();
  }
});

it('SIMULATED all-irrelevant input, real Python: full analysis completes without extraction, embeddings or invented narratives', async () => {
  const f = await fixture();
  let full: RunManager | undefined;
  try {
    f.db
      .prepare(
        "UPDATE reviews SET payload_json=json_set(payload_json,'$.text','路过')",
      )
      .run();
    let classificationCalls = 0;
    let embeddingCalls = 0;
    full = new RunManager(f.db, {
      clientFactory: f.clientFactory,
      simulated: true,
      embeddingRequest: async () => {
        embeddingCalls++;
        throw new Error('UNEXPECTED_EMBEDDING_REQUEST');
      },
    });
    const created = full.create({
      dataset_id: 'd',
      scope: 'analysis',
      idempotency_key: 'all-irrelevant',
    });
    const runId = created.run.run_id;
    const names = [
      'inspect_dataset',
      'preprocess_reviews',
      'extract_atos',
      'validate_atos',
      'embed_quadruples',
      'cluster_topics',
      'project_embeddings',
      'generate_narratives',
      'validate_narratives',
    ];
    let index = 0;
    const response: FauxResponseFactory = (context) => {
      const content = context.messages
        .filter((message) => message.role === 'user')
        .at(-1)?.content;
      const text =
        typeof content === 'string'
          ? content
          : content
              ?.filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('\n');
      if (text?.startsWith('{')) {
        expect(JSON.stringify(context)).toContain('# classify-v3');
        classificationCalls++;
        return fauxAssistantMessage(
          JSON.stringify({
            is_effective: false,
            labels: ['irrelevant'],
            reason:
              'SIMULATED all-irrelevant classification, not a human label',
          }),
        );
      }
      const name = names[index++];
      return name
        ? fauxAssistantMessage(fauxToolCall(name, { run_id: runId }), {
            stopReason: 'toolUse',
          })
        : fauxAssistantMessage('SIMULATED empty analysis complete');
    };
    f.faux.setResponses(Array.from({ length: 25 }, () => response));
    await full.idle();
    expect(runSummary(f.db, runById(f.db, runId)!)).toMatchObject({
      status: 'completed',
      agent_settled: true,
      processed_count: 2,
      accepted_count: 2,
      effective_review_count: 0,
      quadruple_count: 0,
      model_call_count: 2,
      narrative_call_count: 0,
      narrative_issue_count: 0,
    });
    expect(classificationCalls).toBe(2);
    expect(embeddingCalls).toBe(0);
    const analytics = analyticsView(f.db, runId)!;
    expect(analytics.points).toEqual([]);
    expect(analytics.clusters).toEqual([]);
    expect(analytics.result.clustering_status).toBe('skipped');
    expect(analytics.result.metrics).toMatchObject({
      sample_count: 0,
      cluster_count: 0,
      silhouette: null,
    });
    expect(analytics.total_counts).toMatchObject({
      opinion_count: 0,
      review_count: 0,
      user_count: 0,
    });
    const units = f.db
      .prepare('SELECT status,payload_json FROM narrative_units WHERE run_id=?')
      .all(runId) as { status: string; payload_json: string }[];
    expect(units).toHaveLength(3);
    expect(units.every((unit) => unit.status === 'no_evidence')).toBe(true);
    for (const unit of units) {
      expect(JSON.parse(unit.payload_json)).toMatchObject({
        statements: [],
        scope_counts: { opinion_count: 0 },
        evidence_level: 'none',
        available_evidence_count: 0,
        provided_evidence_count: 0,
        model_call_id: null,
      });
    }
  } finally {
    await full?.close();
    await f.close();
  }
});

it('SIMULATED Pi and Embedding, real Python: derived clustering reuses extraction and publishes every coordinate', async () => {
  const f = await fixture();
  let derived: RunManager | undefined;
  try {
    const source = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'source',
    });
    f.setRun(source.run.run_id);
    await f.manager.idle();
    const businessCalls = f.businessCalls();
    let embeddingCalls = 0;
    derived = new RunManager(f.db, {
      clientFactory: f.clientFactory,
      simulated: true,
      embeddingRequest: async (texts) => {
        embeddingCalls++;
        return {
          vectors: texts.map(() => [3, 4]),
          dimension: 2,
          reportedModel: 'simulated-embedding',
          reportedVersion: 'simulated-v1',
        };
      },
    });
    const created = derived.create({
      dataset_id: 'd',
      scope: 'clustering',
      source_run_id: source.run.run_id,
      idempotency_key: 'derived',
    });
    f.faux.setResponses([
      ...[
        'inspect_dataset',
        'preprocess_reviews',
        'validate_atos',
        'embed_quadruples',
        'cluster_topics',
        'project_embeddings',
      ].map((name) =>
        fauxAssistantMessage(
          fauxToolCall(name, { run_id: created.run.run_id }),
          { stopReason: 'toolUse' },
        ),
      ),
      fauxAssistantMessage('SIMULATED clustering complete'),
    ]);
    await derived.idle();
    expect(runSummary(f.db, runById(f.db, created.run.run_id)!)).toMatchObject({
      scope: 'clustering',
      status: 'completed',
      source_run_id: source.run.run_id,
      model_call_count: 0,
      accepted_quadruple_count: 2,
    });
    expect(f.businessCalls()).toBe(businessCalls);
    expect(embeddingCalls).toBe(1);
    const view = analyticsView(f.db, created.run.run_id)!;
    expect(view.result.clustering_status).toBe('skipped');
    expect(view.total_counts).toMatchObject({
      opinion_count: 2,
      review_count: 2,
      user_count: 0,
      unknown_user_review_count: 2,
    });
    expect(view.points).toHaveLength(2);
    const [space, repeated] = await Promise.all([
      opinionSpace(f.db, created.run.run_id, view.analytics_id),
      opinionSpace(f.db, created.run.run_id, view.analytics_id),
    ]);
    expect(space).toEqual(repeated);
    expect(space?.available).toBe(true);
    expect(
      space?.points.every(
        (point) => point.x === 0 && point.y === 0 && point.z === 0,
      ),
    ).toBe(true);
    expect(
      f.db
        .prepare(
          'SELECT COUNT(*) AS n FROM opinion_spaces WHERE analytics_id=?',
        )
        .get(view.analytics_id),
    ).toEqual({ n: 1 });
    const artifactCount = f.db
      .prepare('SELECT COUNT(*) AS n FROM artifacts')
      .get();
    expect(
      (await opinionSpace(f.db, created.run.run_id, view.analytics_id))?.points,
    ).toHaveLength(2);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual(
      artifactCount,
    );
    const neighbors = await spaceNeighbors(
      f.db,
      created.run.run_id,
      view.analytics_id,
      space!.points[0]!.quadruple_id,
      {},
    );
    expect(neighbors?.items.map((point) => point.quadruple_id)).toEqual([
      space!.points[1]!.quadruple_id,
    ]);
    expect(
      await opinionSpace(f.db, source.run.run_id, view.analytics_id),
    ).toBeNull();
    const record = f.db
      .prepare(
        'SELECT input_artifact_id,result_artifact_id FROM analytics_results WHERE analytics_id=?',
      )
      .get(view.analytics_id) as {
      input_artifact_id: string;
      result_artifact_id: string;
    };
    f.db
      .prepare('UPDATE opinion_spaces SET artifact_id=? WHERE analytics_id=?')
      .run(record.input_artifact_id, view.analytics_id);
    expect(
      (await opinionSpace(f.db, created.run.run_id, view.analytics_id))
        ?.available,
    ).toBe(true);
    expect(
      f.db
        .prepare(
          'SELECT COUNT(*) AS n FROM opinion_spaces WHERE analytics_id=?',
        )
        .get(view.analytics_id),
    ).toEqual({ n: 1 });
    f.db
      .prepare(
        'UPDATE analytics_results SET input_artifact_id=result_artifact_id WHERE analytics_id=?',
      )
      .run(view.analytics_id);
    expect(
      (await opinionSpace(f.db, created.run.run_id, view.analytics_id))
        ?.available,
    ).toBe(false);
    f.db
      .prepare(
        'UPDATE analytics_results SET input_artifact_id=? WHERE analytics_id=?',
      )
      .run(record.input_artifact_id, view.analytics_id);
    expect(f.businessCalls()).toBe(businessCalls);
    expect(embeddingCalls).toBe(1);

    const app = Fastify();
    registerRunRoutes(app, f.db, derived);
    try {
      const response = await app.inject({
        url: `/api/runs/${created.run.run_id}/clusters?sentiment=positive`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.filtered_counts.opinion_count).toBe(2);
      expect(
        (
          await app.inject({
            url: `/api/runs/${created.run.run_id}/clusters?sentiment=invalid`,
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (await app.inject({ url: `/api/runs/${source.run.run_id}/clusters` }))
          .statusCode,
      ).toBe(404);
    } finally {
      await app.close();
    }
    expect(
      analyticsView(f.db, created.run.run_id, { sentiment: 'negative' })!
        .filtered_counts.opinion_count,
    ).toBe(0);
  } finally {
    await derived?.close();
    await f.close();
  }
});

it('SIMULATED Pi: a failed embedding stage stops further requests without a paid retry loop', async () => {
  const f = await fixture();
  let derived: RunManager | undefined;
  try {
    const source = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'source',
    });
    f.setRun(source.run.run_id);
    await f.manager.idle();
    let calls = 0;
    derived = new RunManager(f.db, {
      clientFactory: f.clientFactory,
      simulated: true,
      embeddingRequest: async () => {
        calls++;
        throw new Error('EMBEDDING_HTTP_401');
      },
    });
    const created = derived.create({
      dataset_id: 'd',
      scope: 'clustering',
      source_run_id: source.run.run_id,
      idempotency_key: 'failed-embedding',
    });
    f.faux.setResponses(
      [
        'inspect_dataset',
        'preprocess_reviews',
        'validate_atos',
        'embed_quadruples',
        'embed_quadruples',
      ].map((name) =>
        fauxAssistantMessage(
          fauxToolCall(name, { run_id: created.run.run_id }),
          { stopReason: 'toolUse' },
        ),
      ),
    );
    await derived.idle();
    expect(runById(f.db, created.run.run_id)).toMatchObject({
      status: 'failed',
      error_code: 'EMBEDDING_HTTP_401',
    });
    expect(calls).toBe(1);
    expect(analyticsView(f.db, created.run.run_id)).toBeNull();
  } finally {
    await derived?.close();
    await f.close();
  }
});

it('SIMULATED: cancellation aborts in-flight inference and never saves a late successful checkpoint', async () => {
  const f = await fixture();
  try {
    const created = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'in-flight',
    });
    f.setRun(created.run.run_id);
    let started!: () => void;
    const firstRequest = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hold: FauxResponseFactory = async (_context, options) => {
      started();
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve();
        else
          options?.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
      return fauxAssistantMessage(
        '{"is_effective":false,"labels":["invalid"],"reason":"SIMULATED late"}',
      );
    };
    f.faux.setResponses(
      ['inspect_dataset', 'preprocess_reviews', 'extract_atos']
        .map((name) =>
          fauxAssistantMessage(
            fauxToolCall(name, { run_id: created.run.run_id }),
            { stopReason: 'toolUse' },
          ),
        )
        .concat([]),
    );
    f.faux.appendResponses([hold, hold]);
    await firstRequest;
    f.manager.cancel(created.run.run_id);
    await f.manager.idle();
    expect(runById(f.db, created.run.run_id)?.status).toBe('cancelled');
    expect(
      (
        f.db.prepare('SELECT COUNT(*) AS n FROM review_analyses').get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
    expect(
      (
        f.db.prepare('SELECT COUNT(*) AS n FROM model_calls').get() as {
          n: number;
        }
      ).n,
    ).toBeGreaterThan(0);
  } finally {
    await f.close();
  }
});
it('SIMULATED: persisted coordinator budget rejects request 41 before contacting the provider', async () => {
  const f = await fixture();
  try {
    const created = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'budget',
    });
    f.setRun(created.run.run_id);
    const insert = f.db.prepare(
      'INSERT INTO run_events (run_id,stage,type,created_at,payload_json) VALUES (?,?,?,?,?)',
    );
    for (let i = 0; i < 39; i++)
      insert.run(
        created.run.run_id,
        'coordinate',
        'coordinator_request',
        new Date().toISOString(),
        '{}',
      );
    await f.manager.idle();
    expect(f.faux.state.callCount).toBe(1);
    expect(runById(f.db, created.run.run_id)).toMatchObject({
      status: 'failed',
      error_code: 'COORDINATOR_BUDGET_EXHAUSTED',
    });
    expect(() => f.manager.resume(created.run.run_id)).toThrow(
      'COORDINATOR_BUDGET_EXHAUSTED',
    );
  } finally {
    await f.close();
  }
});

it('SIMULATED HTTP: result filters, evidence detail and SSE cursor replay preserve run scope', async () => {
  const f = await fixture();
  const app = Fastify();
  registerRunRoutes(app, f.db, f.manager);
  try {
    const created = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'http',
    });
    f.setRun(created.run.run_id);
    await f.manager.idle();
    const runId = created.run.run_id;
    const list = await app.inject(
      `/api/runs/${runId}/reviews?label=experience&page_size=1&page=2`,
    );
    expect(list.statusCode).toBe(200);
    expect(list.json().data.total).toBe(2);
    expect(list.json().data.items[0].review_id).toBe('r1');
    const detail = (await app.inject(`/api/runs/${runId}/reviews/r1`)).json()
      .data;
    expect(detail.focus.text).toBe('小米15拍照清晰');
    expect(detail.quadruples[0].evidence[0]).toMatchObject({
      review_id: 'r1',
      start: 0,
      end: 8,
    });
    expect(
      (
        await app.inject(`/api/runs/${runId}/reviews?status=needs_review`)
      ).json().data.total,
    ).toBe(0);
    expect(
      (await app.inject(`/api/runs/${runId}/reviews?label=bad`)).statusCode,
    ).toBe(400);
    expect((await app.inject('/api/runs/missing')).statusCode).toBe(404);
    const rows = f.db
      .prepare(
        'SELECT event_id FROM run_events WHERE run_id=? ORDER BY event_id LIMIT 2',
      )
      .all(runId) as { event_id: number }[];
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const stream = await fetch(`${address}/api/runs/${runId}/events`, {
      headers: { 'Last-Event-ID': String(rows[0]!.event_id) },
    });
    const reader = stream.body!.getReader();
    const chunk = await reader.read();
    const text = new TextDecoder().decode(chunk.value);
    expect(text).toContain(`id: ${rows[1]!.event_id}\n`);
    expect(text).not.toContain(`id: ${rows[0]!.event_id}\n`);
    await reader.cancel();
  } finally {
    await app.close();
    await f.close();
  }
});

it('SIMULATED HTTP: opinion filters preserve run scope, review status, unknowns and stable pages', async () => {
  const f = await fixture();
  const app = Fastify();
  registerRunRoutes(app, f.db, f.manager);
  try {
    const created = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'quads',
    });
    const runId = created.run.run_id;
    f.setRun(runId);
    await f.manager.idle();
    const original = (await app.inject(`/api/runs/${runId}/quadruples`)).json()
      .data;
    expect(original.total).toBe(2);
    expect(
      original.items.map((item: { review_id: string }) => item.review_id),
    ).toEqual(['r0', 'r1']);
    expect(original.items[0].evidence[0]).toMatchObject({
      review_id: 'r0',
      start: 0,
      end: 8,
    });
    const unknown = {
      ...original.items[1],
      aspect: null,
      normalized_aspect: null,
      target: null,
      normalized_target: null,
    };
    // A local accepted candidate can still belong to a review needing review.
    delete unknown.review_status;
    f.db
      .prepare('UPDATE quadruples SET payload_json=? WHERE quadruple_id=?')
      .run(JSON.stringify(unknown), unknown.quadruple_id);
    f.db
      .prepare(
        "UPDATE review_analyses SET status='needs_review' WHERE run_id=? AND review_id='r1'",
      )
      .run(runId);
    const rejected = {
      ...original.items[0],
      quadruple_id: 'zz-rejected',
      status: 'rejected',
      aspect: '照片',
      target: '米15',
      sentiment: 'negative',
      review_reasons: ['SIMULATED rejected evidence'],
    };
    delete rejected.review_status;
    f.db
      .prepare(
        'INSERT INTO quadruples (quadruple_id,run_id,review_id,status,payload_json) VALUES (?,?,?,?,?)',
      )
      .run(
        rejected.quadruple_id,
        runId,
        'r0',
        'rejected',
        JSON.stringify(rejected),
      );
    f.reset();
    const other = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'quads-other',
    });
    f.setRun(other.run.run_id);
    await f.manager.idle();
    const calls = f.businessCalls();
    const read = async (query = '') => {
      const reply = await app.inject(`/api/runs/${runId}/quadruples${query}`);
      expect(reply.statusCode).toBe(200);
      return reply.json().data;
    };
    const second = await read('?page_size=1&page=2');
    expect(second.total).toBe(3);
    expect(second.items[0].quadruple_id).toBe('zz-rejected');
    expect((await read('?page_size=1&page=3')).items[0].review_id).toBe('r1');
    expect((await read('?page=99')).items).toEqual([]);
    const selected = await read(
      `?${new URLSearchParams({ aspect: '拍照', target: '小米15', sentiment: 'negative', status: 'rejected' })}`,
    );
    expect(
      selected.items.map((item: { quadruple_id: string }) => item.quadruple_id),
    ).toEqual(['zz-rejected']);
    expect(
      (await read(`?${new URLSearchParams({ target: '米15' })}`)).total,
    ).toBe(0);
    const missing = await read(
      '?aspect=__unknown__&target=__unknown__&status=accepted&review_status=needs_review',
    );
    expect(missing.items).toHaveLength(1);
    expect(missing.items[0]).toMatchObject({
      review_id: 'r1',
      status: 'accepted',
      review_status: 'needs_review',
      target: null,
    });
    expect((await read('?review_status=accepted&status=accepted')).total).toBe(
      1,
    );
    expect(
      (await read()).items.every(
        (item: { run_id: string }) => item.run_id === runId,
      ),
    ).toBe(true);
    for (const query of [
      '?page=0',
      '?page_size=201',
      '?sentiment=bad',
      '?status=failed',
      '?aspect=',
      '?page=1&page=2',
      '?other=ignored',
      `?target=${encodeURIComponent("' OR 1=1 --")}&page=0`,
    ]) {
      expect(
        (await app.inject(`/api/runs/${runId}/quadruples${query}`)).statusCode,
      ).toBe(400);
    }
    expect((await app.inject('/api/runs/missing/quadruples')).statusCode).toBe(
      404,
    );
    expect(f.businessCalls()).toBe(calls);
  } finally {
    await app.close();
    await f.close();
  }
});

it('SIMULATED JD analysis reuses the title and purchased variant and sends both to extraction', async () => {
  const f = await fixture();
  const app = Fastify();
  registerRunRoutes(app, f.db, f.manager);
  try {
    f.db.prepare("UPDATE datasets SET source='jd' WHERE dataset_id='d'").run();
    f.db
      .prepare(
        "UPDATE reviews SET payload_json=json_set(payload_json,'$.target_hint',?,'$.metadata.purchase_spec',?)",
      )
      .run('新品 小米15', '小米15 Pro 蓝色');
    for (const key of ['first', 'second']) {
      f.reset();
      const { run } = f.manager.create({
        dataset_id: 'd',
        scope: 'extraction',
        idempotency_key: key,
      });
      f.setRun(run.run_id);
      await f.manager.idle();
      expect(runById(f.db, run.run_id)?.status).toBe('completed');
      expect(f.titleCalls()).toBe(2);
      const detail = await app.inject(
        '/api/runs/' + run.run_id + '/reviews/r0',
      );
      expect(detail.json().data.product_title_fields).toMatchObject({
        brand: '小米',
        model: '15',
      });
      const calls = f.db
        .prepare('SELECT payload_json FROM model_calls WHERE run_id=?')
        .all(run.run_id) as { payload_json: string }[];
      expect(calls.length).toBeGreaterThan(0);
      for (const row of calls)
        expect(
          JSON.parse(JSON.parse(row.payload_json).visible_request.input).focus,
        ).toMatchObject({
          product_title_fields: { model: '15' },
          purchase_spec: '小米15 Pro 蓝色',
          product_model: '小米 15 Pro',
          product_model_source: 'metadata.purchase_spec',
        });
    }
  } finally {
    await app.close();
    await f.close();
  }
});
it('SIMULATED JD analysis rejects unsupported title attributes without caching them or starting comment calls', async () => {
  const f = await fixture();
  try {
    f.db.prepare("UPDATE datasets SET source='jd' WHERE dataset_id='d'").run();
    f.db
      .prepare(
        "UPDATE reviews SET payload_json=json_set(payload_json,'$.target_hint',?)",
      )
      .run('新品 小米15');
    f.faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify({
          brand: '小米',
          model: '15 Pro',
          chipset: null,
          ram: null,
          storage: null,
          color: null,
          operating_system: null,
          selling_points: [],
        }),
      ),
    ]);
    const { run } = f.manager.create({
      dataset_id: 'd',
      scope: 'extraction',
      idempotency_key: 'invalid-title',
    });
    await f.manager.idle();
    expect(runById(f.db, run.run_id)).toMatchObject({
      status: 'failed',
      error_code: 'PRODUCT_TITLE_INVALID_OUTPUT',
    });
    expect(
      f.db.prepare('SELECT count(*) n FROM product_title_profiles').get(),
    ).toEqual({ n: 0 });
    expect(f.db.prepare('SELECT count(*) n FROM model_calls').get()).toEqual({
      n: 0,
    });
  } finally {
    await f.close();
  }
});
it.each(['confirm', 'reject'] as const)(
  'records %s for pending opinions once and keeps independent review reasons',
  async (action) => {
    const f = await fixture();
    const app = Fastify();
    registerRunRoutes(app, f.db, f.manager);
    try {
      const { run } = f.manager.create({
        dataset_id: 'd',
        scope: 'extraction',
        idempotency_key: 'confirm-opinion',
      });
      const id = run.run_id;
      f.setRun(id);
      await f.manager.idle();
      const quads = f.db
        .prepare(
          'SELECT payload_json FROM quadruples WHERE run_id=? ORDER BY review_id',
        )
        .all(id) as { payload_json: string }[];
      const [first, other] = quads.map((q) => JSON.parse(q.payload_json));
      for (const q of [first, other]) {
        q.status = 'needs_review';
        q.review_reasons = ['TARGET_RAW_UNSUPPORTED'];
        f.db
          .prepare(
            'UPDATE quadruples SET status=?,payload_json=? WHERE quadruple_id=?',
          )
          .run(q.status, JSON.stringify(q), q.quadruple_id);
        const reasons =
          q === other
            ? ['CLASSIFICATION_LABEL_CONFLICT', 'ATOS_REQUIRES_REVIEW']
            : ['ATOS_REQUIRES_REVIEW'];
        f.db
          .prepare(
            "UPDATE review_analyses SET status='needs_review',reasons_json=? WHERE run_id=? AND review_id=?",
          )
          .run(JSON.stringify(reasons), id, q.review_id);
      }
      const extra = { ...first, quadruple_id: 'second-pending' };
      f.db
        .prepare('INSERT INTO quadruples VALUES (?,?,?,?,?)')
        .run(
          extra.quadruple_id,
          id,
          first.review_id,
          extra.status,
          JSON.stringify(extra),
        );
      const confirm = (quadId: string, runId = id) =>
        app.inject({
          method: 'POST',
          url: `/api/runs/${runId}/quadruples/${quadId}/confirm`,
          payload: {},
        });
      const decide = (quadId: string, runId = id) =>
        app.inject({
          method: 'POST',
          url: `/api/runs/${runId}/quadruples/${quadId}/${action}`,
          payload: {},
        });
      const decision = action === 'confirm' ? 'accepted' : 'rejected';
      expect(
        (await decide(first.quadruple_id, 'unrelated-run')).statusCode,
      ).toBe(404);
      const result = (await decide(first.quadruple_id)).json().data;
      expect(result).toMatchObject({
        status: 'needs_review',
        quadruple: {
          status: decision,
          review_reasons: [],
          evidence: first.evidence,
          human_review: {
            decision,
            previous_reasons: ['TARGET_RAW_UNSUPPORTED'],
          },
        },
      });
      expect((await decide(first.quadruple_id)).json().data).toEqual(result);
      const conflicting = await app.inject({
        method: 'POST',
        url: `/api/runs/${id}/quadruples/${first.quadruple_id}/${action === 'confirm' ? 'reject' : 'confirm'}`,
        payload: {},
      });
      expect(conflicting.statusCode).toBe(409);
      expect((await confirm(extra.quadruple_id)).json().data).toMatchObject({
        status: 'accepted',
        reasons: [],
      });
      expect((await decide(other.quadruple_id)).json().data).toMatchObject({
        status: 'needs_review',
        reasons: ['CLASSIFICATION_LABEL_CONFLICT'],
      });
      const summary = (await app.inject('/api/runs/' + id)).json().data;
      expect(summary).toMatchObject({
        accepted_quadruple_count: action === 'confirm' ? 3 : 1,
        needs_review_count: 1,
      });
      const detail = (
        await app.inject(`/api/runs/${id}/reviews/${first.review_id}`)
      ).json().data;
      expect(detail.status).toBe('accepted');
      expect(
        detail.quadruples.find(
          (q: { quadruple_id: string }) =>
            q.quadruple_id === first.quadruple_id,
        ),
      ).toMatchObject({
        status: decision,
        human_review: result.quadruple.human_review,
      });
      const pending = (
        await app.inject(`/api/runs/${id}/reviews?status=needs_review`)
      ).json().data;
      expect(
        pending.items.map((item: { review_id: string }) => item.review_id),
      ).toEqual([other.review_id]);
      const copiedId = `review-copy-${action}`;
      f.db
        .prepare(
          'INSERT INTO runs (run_id,dataset_id,scope,status,config_hash,config_json,idempotency_key,request_hash,created_at,updated_at) SELECT ?,dataset_id,scope,status,config_hash,config_json,?,request_hash,created_at,updated_at FROM runs WHERE run_id=?',
        )
        .run(copiedId, copiedId, id);
      copyExtraction(f.db, id, copiedId, [first.review_id]);
      const copied = (
        await app.inject(`/api/runs/${copiedId}/reviews/${first.review_id}`)
      ).json().data;
      expect(copied.status).toBe('accepted');
      expect(
        copied.quadruples.map((q: { status: string }) => q.status).sort(),
      ).toEqual([decision, 'accepted'].sort());
    } finally {
      await app.close();
      await f.close();
    }
  },
);
afterEach(() => vi.unstubAllEnvs());
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ReviewLens 任务 '));
  vi.stubEnv('REVIEWLENS_DATA_DIR', directory);
  const db = openDatabase(join(directory, 'test.sqlite'));
  db.prepare(
    'INSERT INTO datasets (dataset_id,name,source,is_mock,source_hash,import_policy,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(
    'd',
    'SIMULATED',
    'mock',
    1,
    'hash',
    'strict',
    new Date().toISOString(),
  );
  for (let index = 0; index < 2; index++)
    db.prepare(
      'INSERT INTO reviews (dataset_id,review_id,payload_json) VALUES (?,?,?)',
    ).run(
      'd',
      `r${index}`,
      JSON.stringify(
        reviewSchema.parse({ review_id: `r${index}`, text: '小米15拍照清晰' }),
      ),
    );
  const faux = fauxProvider({
    provider: 'reviewlens-simulated-runs',
    tokensPerSecond: 1000000,
  });
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  runtime.registerNativeProvider(faux.provider);
  const manager = new RunManager(db, {
    clientFactory: async () => ({ runtime, model: faux.getModel() }),
    simulated: true,
  });
  let runId = '';
  let coordinatorIndex = 0;
  let earlyEnd = false;
  let stopAfterBatch = false;
  let businessCalls = 0;
  let titleCalls = 0;
  const response: FauxResponseFactory = (context) => {
    const latest = context.messages
      .filter((message) => message.role === 'user')
      .at(-1);
    if (
      latest &&
      typeof latest.content === 'string' &&
      latest.content.startsWith('{')
    ) {
      if (Object.hasOwn(JSON.parse(latest.content), 'title')) {
        titleCalls++;
        return fauxAssistantMessage(
          JSON.stringify({
            brand: '小米',
            model: JSON.parse(latest.content).title.includes('15 Pro')
              ? '15 Pro'
              : '15',
            chipset: null,
            ram: null,
            storage: null,
            color: null,
            operating_system: null,
            selling_points: [],
          }),
        );
      }
      businessCalls++;
      const data = JSON.parse(latest.content) as {
        focus: { review_id: string };
      };
      if (JSON.stringify(context).includes('# classify-v3'))
        return fauxAssistantMessage(
          '{"is_effective":true,"labels":["experience"],"reason":"SIMULATED experience"}',
        );
      return fauxAssistantMessage(
        JSON.stringify({
          quadruples: [
            {
              aspect: '拍照',
              target: '小米15',
              opinion: '清晰',
              sentiment: 'positive',
              normalized_aspect: '拍照',
              normalized_target: '小米15',
              aspect_resolution: 'explicit',
              target_granularity: 'model',
              evidence: ['aspect', 'target', 'opinion', 'sentiment'].map(
                (field) => ({
                  field,
                  source: 'review_text',
                  review_id: data.focus.review_id,
                  quote: '小米15拍照清晰',
                }),
              ),
            },
          ],
          reason: 'SIMULATED',
        }),
      );
    }
    const names = [
      'inspect_dataset',
      'preprocess_reviews',
      'extract_atos',
      'validate_atos',
    ];
    const name = names[coordinatorIndex++];
    if (stopAfterBatch && name === 'validate_atos') {
      queueMicrotask(() => {
        void manager.close();
      });
      return fauxAssistantMessage(
        'SIMULATED process shutdown after persisted batch',
      );
    }
    if (earlyEnd && name === 'validate_atos')
      return fauxAssistantMessage('SIMULATED premature done');
    return name
      ? fauxAssistantMessage(fauxToolCall(name, { run_id: runId }), {
          stopReason: 'toolUse',
        })
      : fauxAssistantMessage('SIMULATED complete');
  };
  const reset = () => {
    coordinatorIndex = 0;
    faux.setResponses(Array.from({ length: 40 }, () => response));
  };
  reset();
  return {
    db,
    manager,
    faux,
    reset,
    clientFactory: async () => ({ runtime, model: faux.getModel() }),
    setStopAfterBatch: (value: boolean) => {
      stopAfterBatch = value;
    },
    setRun: (id: string) => {
      runId = id;
    },
    setEarly: (value: boolean) => {
      earlyEnd = value;
    },
    businessCalls: () => businessCalls,
    titleCalls: () => titleCalls,
    close: async () => {
      await manager.close();
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
it('SIMULATED: reopens database and Pi session after batch one; only the remaining review is inferred', async () => {
  const f = await fixture();
  let resumed: RunManager | undefined;
  let reopened: ReturnType<typeof openDatabase> | undefined;
  try {
    for (let index = 2; index < 13; index++)
      f.db
        .prepare(
          'INSERT INTO reviews (dataset_id,review_id,payload_json) VALUES (?,?,?)',
        )
        .run(
          'd',
          `r${index}`,
          JSON.stringify(
            reviewSchema.parse({
              review_id: `r${index}`,
              text: '小米15拍照清晰',
            }),
          ),
        );
    f.setStopAfterBatch(true);
    const created = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'restart-batch',
    });
    f.setRun(created.run.run_id);
    await f.manager.idle();
    expect(runSummary(f.db, runById(f.db, created.run.run_id)!)).toMatchObject({
      status: 'interrupted',
      processed_count: 12,
    });
    expect(f.businessCalls()).toBe(24);
    const filename = f.db.name;
    f.db.close();
    reopened = openDatabase(filename);
    resumed = new RunManager(reopened, {
      clientFactory: f.clientFactory,
      simulated: true,
    });
    f.setStopAfterBatch(false);
    f.reset();
    resumed.resume(created.run.run_id);
    await resumed.idle();
    expect(
      runSummary(reopened, runById(reopened, created.run.run_id)!),
    ).toMatchObject({
      status: 'completed',
      processed_count: 13,
      accepted_quadruple_count: 13,
      model_call_count: 26,
    });
    expect(f.businessCalls()).toBe(26);
    expect(
      (
        reopened
          .prepare(
            "SELECT COUNT(*) AS n FROM stage_batches WHERE status='completed'",
          )
          .get() as { n: number }
      ).n,
    ).toBe(2);
  } finally {
    await resumed?.close();
    reopened?.close();
    await f.close();
  }
});
it('SIMULATED actual Pi business tools: checks artifacts, checkpoints and idempotency before completion', async () => {
  const f = await fixture();
  try {
    const created = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'key',
    });
    f.setRun(created.run.run_id);
    expect(
      f.manager.create({
        scope: 'extraction',
        dataset_id: 'd',
        idempotency_key: 'key',
      }).reused,
    ).toBe(true);
    expect(() =>
      f.manager.create({
        scope: 'extraction',
        dataset_id: 'd',
        review_ids: ['r0'],
        idempotency_key: 'key',
      }),
    ).toThrow('IDEMPOTENCY_CONFLICT');
    expect(() =>
      f.manager.create({
        scope: 'extraction',
        dataset_id: 'd',
        idempotency_key: 'other',
      }),
    ).toThrow('RUN_ALREADY_ACTIVE');
    await f.manager.idle();
    const summary = runSummary(f.db, runById(f.db, created.run.run_id)!);
    expect(summary).toMatchObject({
      status: 'completed',
      processed_count: 2,
      accepted_quadruple_count: 2,
      model_call_count: 4,
      agent_settled: true,
      simulated: true,
    });
    expect(
      (
        f.db.prepare('SELECT COUNT(*) AS n FROM evidence_spans').get() as {
          n: number;
        }
      ).n,
    ).toBe(8);
    const events = f.db.prepare('SELECT type FROM run_events').all() as {
      type: string;
    }[];
    expect(events.some((event) => event.type === 'checkpoints_validated')).toBe(
      true,
    );
  } finally {
    await f.close();
  }
});
it('SIMULATED: cancel before the queued request dispatches; restart marks a live row interrupted', async () => {
  const f = await fixture();
  try {
    const created = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'cancel',
    });
    f.setRun(created.run.run_id);
    f.manager.cancel(created.run.run_id);
    await f.manager.idle();
    expect(runById(f.db, created.run.run_id)?.status).toBe('cancelled');
    expect(f.faux.state.callCount).toBe(0);
    f.db
      .prepare("UPDATE runs SET status='running' WHERE run_id=?")
      .run(created.run.run_id);
    const restarted = new RunManager(f.db, {
      clientFactory: async () => {
        throw new Error('SIMULATED_NO_REQUEST_EXPECTED');
      },
      simulated: true,
    });
    expect(runById(f.db, created.run.run_id)).toMatchObject({
      status: 'interrupted',
      error_code: 'PROCESS_RESTARTED',
    });
    await restarted.close();
  } finally {
    await f.close();
  }
});
it('SIMULATED: premature agent completion fails; resume reuses saved reviews; config changes reject checkpoints', async () => {
  const f = await fixture();
  try {
    f.setEarly(true);
    const created = f.manager.create({
      scope: 'extraction',
      dataset_id: 'd',
      idempotency_key: 'key',
    });
    f.setRun(created.run.run_id);
    await f.manager.idle();
    expect(runById(f.db, created.run.run_id)).toMatchObject({
      status: 'failed',
      error_code: 'AGENT_ENDED_BEFORE_ARTIFACTS',
    });
    const count = f.businessCalls();
    vi.stubEnv('LLM_MODEL', 'changed');
    expect(() => f.manager.resume(created.run.run_id)).toThrow(
      'CHECKPOINT_CONFIG_CHANGED',
    );
    vi.unstubAllEnvs();
    f.setEarly(false);
    f.reset();
    f.manager.resume(created.run.run_id);
    await f.manager.idle();
    expect(runById(f.db, created.run.run_id)?.status).toBe('completed');
    expect(f.businessCalls()).toBe(count);
  } finally {
    await f.close();
  }
});
