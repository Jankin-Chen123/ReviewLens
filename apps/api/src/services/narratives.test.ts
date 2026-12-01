import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  fauxProvider,
  fauxAssistantMessage,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from '@earendil-works/pi-ai';
import Fastify from 'fastify';
import {
  classificationSchema,
  narrativeCandidateSchema,
  quadrupleSchema,
  reviewSchema,
  type NarrativeCandidate,
  type Quadruple,
} from '@reviewlens/contracts';
import { openDatabase } from '../repositories/database.js';
import { saveReviewAnalysis } from '../repositories/analysis.js';
import {
  buildNarrativeUnits,
  narrativeBase,
  sampleNarrativeEvidence,
  validateNarrative,
} from './narrative-evidence.js';
import {
  generatePendingNarratives,
  generateNarrativeUnit,
  narrativeProgress,
} from './generate-narratives.js';
import { audienceOverview } from './audience-overview.js';
import { registerNarrativeRoutes } from '../routes/narratives.js';

afterEach(() => vi.unstubAllEnvs());
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ReviewLens 画像📱 '));
  vi.stubEnv('REVIEWLENS_DATA_DIR', directory);
  const db = openDatabase(join(directory, 'test.sqlite'));
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO datasets(dataset_id,name,source,is_mock,source_hash,import_policy,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run('d', 'SIMULATED narrative evidence', 'mock', 1, 'hash', 'strict', now);
  db.prepare(
    "INSERT INTO runs(run_id,dataset_id,scope,status,config_hash,config_json,idempotency_key,request_hash,created_at,updated_at) VALUES('r','d','analysis','completed','hash',?,'key','hash',?,?)",
  ).run(
    JSON.stringify({
      review_ids: ['r0', 'r1', 'r2', 'r3', 'r4'],
      simulated: true,
    }),
    now,
    now,
  );
  const originals = [
    {
      user: 'A',
      text: '每天通勤用小米15，拍照清晰。',
      opinion: '拍照清晰',
      aspect: '拍照',
      sentiment: 'positive',
      labels: ['experience'],
      time: '2026-11-01T00:00:00Z',
    },
    {
      user: 'A',
      text: '小米15玩游戏发烫。',
      opinion: '玩游戏发烫',
      aspect: '散热',
      sentiment: 'negative',
      labels: ['defect'],
      time: null,
    },
    {
      user: 'B',
      text: '希望增加应用分身。',
      opinion: '希望增加应用分身',
      aspect: '系统功能',
      sentiment: 'neutral',
      labels: ['request'],
      time: null,
    },
    {
      user: null,
      text: '电池耐用📱。',
      opinion: '电池耐用',
      aspect: '续航',
      sentiment: 'positive',
      labels: ['experience'],
      time: null,
    },
    {
      user: null,
      text: 'SIMULATED 广告',
      opinion: '',
      aspect: '续航',
      sentiment: 'neutral',
      labels: ['advertisement'],
      time: null,
    },
  ];
  for (const [i, item] of originals.entries()) {
    const id = `r${i}`;
    const review = reviewSchema.parse({
      review_id: id,
      user_id: item.user,
      text: item.text,
      created_at: item.time,
      reply_to: i === 2 ? 'r1' : null,
      thread_id: i === 1 || i === 2 ? 'thread' : null,
    });
    db.prepare(
      'INSERT INTO reviews(dataset_id,review_id,payload_json) VALUES(?,?,?)',
    ).run('d', id, JSON.stringify(review));
    const quad = quadrupleSchema.parse({
      quadruple_id: `q${i}`,
      run_id: 'r',
      review_id: id,
      aspect: null,
      target: null,
      opinion: item.opinion || 'SIMULATED',
      sentiment: item.sentiment,
      normalized_aspect: item.aspect,
      normalized_target: null,
      aspect_resolution: 'implicit',
      target_granularity: 'unknown',
      evidence: [
        {
          field: 'opinion',
          source: 'review_text',
          review_id: id,
          quote: item.opinion || 'SIMULATED',
          start: item.text.indexOf(item.opinion || 'SIMULATED'),
          end:
            item.text.indexOf(item.opinion || 'SIMULATED') +
            (item.opinion || 'SIMULATED').length,
        },
      ],
      context_review_ids: i === 2 ? ['r1'] : [],
      status: 'accepted',
      review_reasons: [],
      prompt_version: 'simulated-v1',
      model_call_id: 'simulated',
    });
    saveReviewAnalysis(db, 'r', {
      review_id: id,
      context_review_ids: i === 2 ? ['r1'] : [],
      classification: classificationSchema.parse({
        run_id: 'r',
        review_id: id,
        is_effective: !!item.opinion,
        labels: item.labels,
        reason: 'SIMULATED',
        normalized_text: item.text,
        duplicate_group_id: null,
        context_review_ids: [],
        warnings: [],
        status: 'accepted',
        prompt_version: 'simulated-v1',
        model_call_id: null,
      }),
      quadruples: item.opinion ? [quad] : [],
      status: 'accepted',
      reasons: [],
      raw_extractions: [],
      calls: [],
    });
  }
  const faux = fauxProvider({
    provider: 'reviewlens-simulated-narratives',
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
  const client = { runtime, model: faux.getModel() };
  const units = buildNarrativeUnits(db, 'r');
  return {
    db,
    units,
    faux,
    client,
    close: () => {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
const candidate = (
  kind: 'concern' | 'scenario' | 'satisfaction' | 'pain' | 'request',
  id: string,
  quote: string,
): NarrativeCandidate => ({
  focus_aspects: [],
  statements: [{ kind, fragments: [{ quadruple_id: id, quote }] }],
});

it('SIMULATED evidence: isolates speakers and unknown identities; counts, limited evidence and partial dates come from the selected original reviews', async () => {
  const f = await fixture();
  try {
    expect(f.units).toHaveLength(5);
    const user = f.units.find((unit) => unit.userId === 'A')!;
    expect(user.evidence.map((item) => item.quad.quadruple_id)).toEqual([
      'q0',
      'q1',
    ]);
    const base = narrativeBase(user, 2);
    expect(base.scope_counts).toMatchObject({
      opinion_count: 2,
      review_count: 2,
      user_count: 1,
      negative_count: 1,
      positive_count: 1,
    });
    expect(base.review_count).toBe(2);
    expect(base.time_range).toEqual({
      start: '2026-11-01T00:00:00Z',
      end: '2026-11-01T00:00:00Z',
    });
    expect(base.unknown_time_review_count).toBe(1);
    expect(base.evidence_level).toBe('multiple_reviews');
    const unknown = f.units.filter((unit) => unit.scope === 'comment');
    expect(unknown.map((unit) => unit.reviewId)).toEqual(['r3', 'r4']);
    expect(narrativeBase(unknown[0]!, 1)).toMatchObject({
      time_range: null,
      evidence_level: 'single_review',
      user_id: null,
    });
    expect(narrativeBase(unknown[1]!, 0).evidence_level).toBe('none');
    const group = f.units.find((unit) => unit.scope === 'group')!;
    expect(narrativeBase(group, 4).scope_counts).toMatchObject({
      opinion_count: 4,
      review_count: 4,
      user_count: 2,
      unknown_user_review_count: 1,
      request_opinion_count: 1,
    });
  } finally {
    f.close();
  }
});
it('SIMULATED candidates: rejects foreign users, parent-only quotes, invented demographics, invalid kinds and unsupported title aspects', async () => {
  const f = await fixture();
  try {
    const user = f.units.find((unit) => unit.userId === 'B')!;
    const evidence = sampleNarrativeEvidence(user).evidence;
    expect(
      validateNarrative(candidate('pain', 'q1', '玩游戏发烫'), user, evidence)
        .errors,
    ).toContain('NARRATIVE_REFERENCE_OUTSIDE_SCOPE');
    expect(
      validateNarrative(
        candidate('concern', 'q2', '玩游戏发烫'),
        user,
        evidence,
      ).errors,
    ).toContain('NARRATIVE_QUOTE_NOT_IN_FOCAL_TEXT');
    expect(
      validateNarrative(
        candidate('scenario', 'q2', '高收入的学生'),
        user,
        evidence,
      ).errors,
    ).toContain('NARRATIVE_QUOTE_NOT_IN_FOCAL_TEXT');
    expect(
      validateNarrative(
        candidate('satisfaction', 'q2', '希望增加应用分身'),
        user,
        evidence,
      ).errors,
    ).toContain('NARRATIVE_KIND_EVIDENCE_MISMATCH');
    expect(
      validateNarrative(
        {
          ...candidate('request', 'q2', '希望增加应用分身'),
          focus_aspects: ['年龄'],
        },
        user,
        evidence,
      ).errors,
    ).toContain('NARRATIVE_ASPECT_OUTSIDE_EVIDENCE');
    expect(
      narrativeCandidateSchema.safeParse({
        ...candidate('concern', 'q2', '希望增加应用分身'),
        biography: '学生',
      }).success,
    ).toBe(false);
    const valid = validateNarrative(
      candidate('request', 'q2', '希望增加应用分身'),
      user,
      evidence,
    );
    expect(valid.errors).toEqual([]);
    expect(valid.statements[0]).toMatchObject({
      text: '希望增加应用分身',
      support_counts: { opinion_count: 1, review_count: 1, user_count: 1 },
    });
    const fragment = valid.statements[0]!.fragments[0]!;
    expect(evidence[0]!.review.text.slice(fragment.start, fragment.end)).toBe(
      fragment.quote,
    );
  } finally {
    f.close();
  }
});
it('SIMULATED quote boundaries: rejects split emoji, ambiguous repeated fragments and references outside a topic', async () => {
  const f = await fixture();
  try {
    const unit = f.units.find((unit) => unit.reviewId === 'r3')!;
    const sampled = sampleNarrativeEvidence(unit).evidence;
    expect(
      validateNarrative(candidate('concern', 'q3', '\ud83d'), unit, sampled)
        .errors,
    ).toContain('NARRATIVE_INVALID_QUOTE_BOUNDARY');
    const topic = {
      ...unit,
      scope: 'cluster' as const,
      clusterId: 'simulated-cluster',
      reviewId: null,
    };
    expect(
      validateNarrative(candidate('concern', 'q0', '拍照清晰'), topic, sampled)
        .errors,
    ).toContain('NARRATIVE_REFERENCE_OUTSIDE_SCOPE');
    const item = sampled[0]!;
    const repeated = {
      ...unit,
      evidence: [
        { ...item, review: { ...item.review, text: '电池耐用，电池耐用。' } },
      ],
    };
    expect(
      validateNarrative(
        candidate('concern', 'q3', '电池耐用'),
        repeated,
        repeated.evidence,
      ).errors,
    ).toContain('NARRATIVE_AMBIGUOUS_QUOTE');
  } finally {
    f.close();
  }
});
it('SIMULATED large profile: selects a bounded whole-text subset with explicit coverage and no silent clipping', async () => {
  const f = await fixture();
  try {
    const user = f.units.find((unit) => unit.userId === 'A')!;
    const original = user.evidence[0]!;
    const expanded = {
      ...user,
      evidence: Array.from({ length: 50 }, (_, i) => ({
        ...original,
        quad: { ...original.quad, quadruple_id: `expanded-${i}` },
        review: {
          ...original.review,
          review_id: `expanded-${i}`,
          text: original.review.text + '原文'.repeat(200),
        },
      })),
    };
    const sampled = sampleNarrativeEvidence(expanded);
    expect(sampled.evidence.length).toBeLessThanOrEqual(24);
    expect(sampled.input).toMatchObject({
      available_evidence_count: 50,
      sampling: 'representative_subset',
    });
    expect(
      sampled.input.evidence.every(
        (item) => item.text === expanded.evidence[0]!.review.text,
      ),
    ).toBe(true);
    expect(
      narrativeBase(expanded, sampled.evidence.length).scope_counts
        .opinion_count,
    ).toBe(50);
  } finally {
    f.close();
  }
});
it('SIMULATED actual Pi runtime: repairs one invalid quote, retains audit records and reuses the complete unit', async () => {
  const f = await fixture();
  try {
    const unit = f.units.find((unit) => unit.userId === 'B')!;
    f.faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify(candidate('request', 'q2', '不存在')),
      ),
      fauxAssistantMessage(
        JSON.stringify(candidate('request', 'q2', '希望增加应用分身')),
      ),
    ]);
    const first = await generateNarrativeUnit(f.db, unit, { client: f.client });
    expect(first.result.status).toBe('accepted');
    expect(first.result.statements[0]!.text).toBe('希望增加应用分身');
    expect(f.faux.state.callCount).toBe(2);
    const calls = f.db
      .prepare('SELECT payload_json FROM narrative_calls ORDER BY attempt')
      .all() as { payload_json: string }[];
    expect(calls.map((row) => JSON.parse(row.payload_json).repair)).toEqual([
      false,
      true,
    ]);
    expect(JSON.parse(calls[0]!.payload_json)).toMatchObject({
      output_text: expect.stringContaining('不存在'),
      estimated_cost: null,
    });
    expect(
      (await generateNarrativeUnit(f.db, unit, { client: f.client })).reused,
    ).toBe(true);
    expect(f.faux.state.callCount).toBe(2);
  } finally {
    f.close();
  }
});
it('SIMULATED: sends the exact invalid field back and uses the remaining request for a second format repair', async () => {
  const f = await fixture();
  try {
    const unit = f.units.find((unit) => unit.userId === 'B')!;
    const valid = JSON.stringify(
      candidate('request', 'q2', '希望增加应用分身'),
    );
    const invalid = valid.replace('"quadruple_id"', '"quaduple_id"');
    f.faux.setResponses(
      [invalid, invalid, valid].map((text) => fauxAssistantMessage(text)),
    );
    const { result } = await generateNarrativeUnit(f.db, unit, {
      client: f.client,
    });
    expect(result.status).toBe('accepted');
    const calls = f.db
      .prepare('SELECT payload_json FROM narrative_calls ORDER BY attempt')
      .all() as { payload_json: string }[];
    expect(calls).toHaveLength(3);
    for (const row of calls.slice(1)) {
      const input = JSON.parse(
        JSON.parse(row.payload_json).visible_request.input,
      );
      expect(input.previous_output).toBe(invalid);
      expect(input.field_errors.join(' ')).toContain(
        'statements.0.fragments.0.quadruple_id',
      );
      expect(input.field_errors.join(' ')).toContain('quaduple_id');
    }
  } finally {
    f.close();
  }
});
it('SIMULATED actual Pi runtime: repeated unsupported claims become review items; no-evidence units make no requests', async () => {
  const f = await fixture();
  try {
    const unit = f.units.find((unit) => unit.userId === 'A')!;
    const bad = fauxAssistantMessage(
      JSON.stringify(candidate('concern', 'q2', '希望增加应用分身')),
    );
    f.faux.setResponses([bad, bad]);
    const result = await generateNarrativeUnit(f.db, unit, {
      client: f.client,
    });
    expect(result.result.status).toBe('needs_review');
    expect(result.result.statements).toEqual([]);
    expect(result.result.reasons).toContain(
      'NARRATIVE_REFERENCE_OUTSIDE_SCOPE',
    );
    expect(f.faux.state.callCount).toBe(2);
    const empty = await generateNarrativeUnit(
      f.db,
      f.units.find((unit) => unit.reviewId === 'r4')!,
      { client: f.client },
    );
    expect(empty.result.status).toBe('no_evidence');
    expect(f.faux.state.callCount).toBe(2);
  } finally {
    f.close();
  }
});
it('SIMULATED runtime: cancellation leaves a pending unit and paid attempts remain in the resumed budget', async () => {
  const f = await fixture();
  try {
    const unit = f.units.find((unit) => unit.userId === 'B')!;
    const controller = new AbortController();
    f.faux.setResponses([
      () => {
        controller.abort();
        return fauxAssistantMessage(
          JSON.stringify(candidate('request', 'q2', '希望增加应用分身')),
        );
      },
    ]);
    await expect(
      generateNarrativeUnit(f.db, unit, {
        client: f.client,
        signal: controller.signal,
      }),
    ).rejects.toThrow('RUN_CANCELLED');
    expect(
      f.db.prepare('SELECT status,payload_json FROM narrative_units').get(),
    ).toMatchObject({ status: 'pending', payload_json: null });
    f.faux.setResponses([
      fauxAssistantMessage(
        JSON.stringify(candidate('request', 'q2', '希望增加应用分身')),
      ),
    ]);
    const resumed = await generateNarrativeUnit(f.db, unit, {
      client: f.client,
    });
    expect(resumed.result.status).toBe('accepted');
    expect(
      (
        f.db.prepare('SELECT COUNT(*) n FROM narrative_calls').get() as {
          n: number;
        }
      ).n,
    ).toBe(2);
  } finally {
    f.close();
  }
});
it('SIMULATED auth rejection: resumptions share a strict three-request budget and never create a mock profile', async () => {
  const f = await fixture();
  try {
    const unit = f.units.find((unit) => unit.userId === 'B')!;
    f.faux.setResponses(
      Array.from({ length: 4 }, () =>
        fauxAssistantMessage('', {
          stopReason: 'error',
          errorMessage: 'HTTP 401',
        }),
      ),
    );
    for (let i = 0; i < 3; i++)
      await expect(
        generateNarrativeUnit(f.db, unit, { client: f.client }),
      ).rejects.toThrow('NARRATIVE_MODEL_AUTH_REJECTED');
    const result = await generateNarrativeUnit(f.db, unit, {
      client: f.client,
    });
    expect(result.result).toMatchObject({
      status: 'failed',
      statements: [],
      reasons: ['NARRATIVE_REQUEST_BUDGET_EXHAUSTED'],
    });
    expect(f.faux.state.callCount).toBe(3);
  } finally {
    f.close();
  }
});
it('SIMULATED unit checkpoints and HTTP: completes all scopes, filters users and keeps failed/unknown units visible', async () => {
  const f = await fixture();
  const app = Fastify();
  try {
    f.faux.setResponses(
      Array.from({ length: 12 }, () => (context) => {
        const message = context.messages
          .filter((item) => item.role === 'user')
          .at(-1)!;
        const input = JSON.parse(message.content as string) as {
          evidence: { quadruple_id: string; text: string }[];
        };
        const item = input.evidence[0]!;
        return fauxAssistantMessage(
          JSON.stringify(candidate('concern', item.quadruple_id, item.text)),
        );
      }),
    );
    const progress = await generatePendingNarratives(f.db, 'r', {
      client: f.client,
    });
    expect(progress).toMatchObject({
      unit_count: 5,
      processed_count: 5,
      remaining_count: 0,
      issue_count: 0,
    });
    expect(f.faux.state.callCount).toBe(4);
    expect(narrativeProgress(f.db, 'r').remaining_count).toBe(0);
    registerNarrativeRoutes(app, f.db);
    const response = await app.inject({
      url: '/api/runs/r/profiles?user_id=A',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.total).toBe(1);
    expect(response.json().data.items[0].user_id).toBe('A');
    expect(
      (await app.inject({ url: '/api/runs/r/profiles?scope=comment' })).json()
        .data.total,
    ).toBe(2);
    expect(
      (await app.inject({ url: '/api/runs/r/insights' })).json().data.total,
    ).toBe(1);
    expect(
      (await app.inject({ url: '/api/runs/r/insights?scope=user' })).statusCode,
    ).toBe(400);
  } finally {
    await app.close();
    f.close();
  }
});

it('counts distinct focal reviews for scenarios and keeps general praise separate from requests', async () => {
  const f = await fixture();
  try {
    const evidence = f.units.find((unit) => unit.scope === 'group')!.evidence;
    const source = evidence[0]!;
    const withText = (id: string, text: string) => ({
      ...source,
      review: { ...source.review, review_id: id, text, user_id: null },
      quad: {
        ...source.quad,
        review_id: id,
        quadruple_id: id + '-q',
        evidence: [],
      },
    });
    const gift = withText('gift', '给妈妈买的，屏幕很清晰。');
    const other = withText('other', '买给父母一人一台。');
    const negated = withText('negative', '不是给妈妈买的，自己用。');
    const hypothetical = withText('maybe', '如果给妈妈买手机，我会再等等。');
    const praise = { ...source, labels: ['request', 'experience'] };
    const single = audienceOverview([gift, gift, negated, hypothetical]);
    expect(single.scenes).toEqual([]);
    const result = audienceOverview([
      gift,
      gift,
      other,
      negated,
      hypothetical,
      praise,
      ...evidence,
    ]);
    expect(result.scenes).toHaveLength(1);
    expect(result.scenes[0]).toMatchObject({
      name: '给长辈选手机',
      review_count: 2,
    });
    expect(result.scenes[0]!.examples.map((ref) => ref.review_id)).toEqual([
      'gift',
      'other',
    ]);
    expect(
      result.feedback
        .find((row) => row.kind === 'request')
        ?.examples.map((ref) => ref.review_id),
    ).toEqual(['r2']);
  } finally {
    f.close();
  }
});

it('groups feedback by the matching scene sentences and counts each review once per kind', async () => {
  const f = await fixture();
  try {
    const source = f.units.find((unit) => unit.scope === 'group')!.evidence[0]!;
    const opinion = (
      reviewId: string,
      text: string,
      quote: string,
      sentiment: Quadruple['sentiment'],
      labels = ['experience'],
    ) => {
      const start = text.indexOf(quote);
      return {
        review: { ...source.review, review_id: reviewId, text },
        labels,
        quad: {
          ...source.quad,
          review_id: reviewId,
          quadruple_id: reviewId + '-' + start,
          opinion: quote,
          sentiment,
          evidence: [
            {
              field: 'opinion' as const,
              source: 'review_text' as const,
              review_id: reviewId,
              quote,
              start,
              end: start + quote.length,
            },
          ],
        },
      };
    };
    const game = '手机偏重。玩游戏画面很流畅，操作灵敏。打游戏时，发热明显。';
    const mixed = '屏幕偏黄。玩游戏不卡，屏幕偏黄。看剧画面很清楚。';
    const video = '刷视频很顺滑，希望增加护眼模式。';
    const result = audienceOverview([
      opinion('game', game, '操作灵敏', 'positive'),
      opinion('game', game, '画面很流畅', 'positive'),
      opinion('game', game, '发热明显', 'negative'),
      opinion('game', game, '手机偏重', 'negative'),
      opinion('mixed', mixed, '屏幕偏黄', 'negative'),
      opinion('mixed', mixed, '不卡', 'positive'),
      opinion('mixed', mixed, '画面很清楚', 'positive'),
      opinion('video', video, '很顺滑', 'positive'),
      opinion('video', video, '希望增加护眼模式', 'neutral', ['request']),
    ]);
    const games = result.scenes.find(({ name }) => name === '用手机玩游戏')!;
    const videos = result.scenes.find(({ name }) => name === '看剧和刷视频')!;
    expect(
      games.feedback!.map(({ kind, review_count }) => [kind, review_count]),
    ).toEqual([
      ['pain', 1],
      ['satisfaction', 2],
    ]);
    expect(games.feedback?.[0]?.examples).toEqual([
      {
        review_id: 'game',
        quadruple_id: 'game-' + game.indexOf('发热明显'),
        quote: '发热明显',
      },
    ]);
    expect(games.feedback?.[1]?.examples[0]?.quote).toBe('玩游戏画面很流畅');
    expect(videos.feedback).toMatchObject([
      {
        kind: 'request',
        review_count: 1,
        examples: [{ quote: '希望增加护眼模式' }],
      },
      {
        kind: 'satisfaction',
        review_count: 2,
        examples: [
          { review_id: 'mixed', quote: '看剧画面很清楚' },
          { review_id: 'video' },
        ],
      },
    ]);
    expect(
      result.feedback.find(({ kind }) => kind === 'pain')?.review_count,
    ).toBe(2);
  } finally {
    f.close();
  }
});
