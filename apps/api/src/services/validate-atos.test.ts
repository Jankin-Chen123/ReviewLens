import { describe, expect, it } from 'vitest';
import { reviewSchema, type QuadrupleCandidate } from '@reviewlens/contracts';
import { loadAnalysisResources } from './analysis-resources.js';
import {
  buildReviewContext,
  duplicateGroups,
  normalizeReviewText,
} from './review-context.js';
import { validateAtos } from './validate-atos.js';

const resources = loadAnalysisResources();
const parent = reviewSchema.parse({
  review_id: 'parent',
  user_id: 'other',
  text: '小米15续航太差',
  thread_id: 't',
});
const focus = reviewSchema.parse({
  review_id: 'focus',
  user_id: 'me',
  text: '😀拍照并不清晰，拍照并不清晰',
  target_hint: '小米15',
  reply_to: 'parent',
  thread_id: 't',
});
const context = buildReviewContext(
  focus,
  new Map([[parent.review_id, parent]]),
);
const identity = {
  runId: 'offline-simulated-run',
  modelCallId: 'simulated-call',
  index: 0,
};
const candidate = (): QuadrupleCandidate => ({
  aspect: '拍照',
  target: '小米15',
  opinion: '并不清晰',
  sentiment: 'negative',
  normalized_aspect: '拍照',
  normalized_target: '小米15',
  aspect_resolution: 'explicit',
  target_granularity: 'model',
  evidence: [
    {
      field: 'aspect',
      source: 'review_text',
      review_id: 'focus',
      quote: '😀拍照并不清晰',
    },
    {
      field: 'opinion',
      source: 'review_text',
      review_id: 'focus',
      quote: '😀拍照并不清晰',
    },
    {
      field: 'sentiment',
      source: 'review_text',
      review_id: 'focus',
      quote: '😀拍照并不清晰',
    },
    {
      field: 'target',
      source: 'review_metadata',
      review_id: 'focus',
      path: 'target_hint',
      value: '小米15',
    },
  ],
});
describe('offline simulated ATOS provenance', () => {
  it('resolves unique evidence in original UTF-16 text, retaining negation and raw candidate', () => {
    const input = candidate();
    const result = validateAtos(input, context, resources, identity);
    expect(result.status).toBe('accepted');
    expect(result.evidence[0]).toMatchObject({ start: 0, end: 8 });
    expect(result.opinion).toBe('并不清晰');
    expect(input.evidence[0]).not.toHaveProperty('start');
    expect(validateAtos(input, context, resources, identity).quadruple_id).toBe(
      result.quadruple_id,
    );
  });
  it('rejects parent-only opinions even with identical speaker ID', () => {
    const input = candidate();
    input.opinion = '太差';
    input.evidence = input.evidence.map((item) =>
      item.field === 'opinion'
        ? {
            field: 'opinion',
            source: 'review_text',
            review_id: 'parent',
            quote: '太差',
          }
        : item,
    );
    const result = validateAtos(
      input,
      { ...context, ancestors: [{ ...parent, user_id: focus.user_id }] },
      resources,
      identity,
    );
    expect(result.status).toBe('needs_review');
    expect(result.review_reasons).toContain('OPINION_NOT_IN_FOCUS_EVIDENCE');
  });
  it('requires disambiguation and rejects invalid offsets or surrogate splits', () => {
    const input = candidate();
    input.evidence[1] = {
      field: 'opinion',
      source: 'review_text',
      review_id: 'focus',
      quote: '并不清晰',
    };
    const recoveredOpinion = validateAtos(input, context, resources, identity);
    expect(recoveredOpinion.status).toBe('accepted');
    expect(recoveredOpinion.evidence).toContainEqual({
      ...input.evidence[1],
      start: 4,
      end: 8,
    });
    expect(
      validateAtos(
        { ...input, evidence: [input.evidence[1]] },
        context,
        resources,
        identity,
      ).review_reasons,
    ).toContain('AMBIGUOUS_EVIDENCE_QUOTE');
    input.evidence[1] = {
      field: 'opinion',
      source: 'review_text',
      review_id: 'focus',
      quote: '并不清晰',
      start: 4,
      end: 8,
    };
    expect(validateAtos(input, context, resources, identity).status).toBe(
      'accepted',
    );
    input.evidence[0] = {
      field: 'aspect',
      source: 'review_text',
      review_id: 'focus',
      quote: '\ude00',
      start: 1,
      end: 2,
    };
    const recovered = validateAtos(input, context, resources, identity);
    expect(recovered.status).toBe('accepted');
    expect(
      recovered.evidence.some(
        (e) => e.source === 'review_text' && e.quote === '\ude00',
      ),
    ).toBe(false);
    expect(
      validateAtos(input, context, resources, identity, 'annotation')
        .review_reasons,
    ).toContain('INVALID_EVIDENCE_OFFSETS');
  });
  it('does not invent a model from a brand or accept mismatched metadata / unseen sources', () => {
    const input = candidate();
    input.target = '小米';
    input.normalized_target = '小米15';
    input.evidence[3] = {
      field: 'target',
      source: 'review_metadata',
      review_id: 'focus',
      path: 'target_hint',
      value: '小米',
    };
    input.evidence.push({
      field: 'aspect',
      source: 'review_text',
      review_id: 'neighbor',
      quote: '拍照',
    });
    const result = validateAtos(input, context, resources, identity);
    expect(result.status).toBe('needs_review');
    expect(result.review_reasons).toEqual(
      expect.arrayContaining([
        'METADATA_MISMATCH',
        'EVIDENCE_OUTSIDE_CONTEXT',
        'TARGET_NORMALIZATION_CONFLICT',
        'TARGET_GRANULARITY_CONFLICT',
      ]),
    );
  });
  it('allows supported implicit aspects and legitimate unknown targets', () => {
    const input = candidate();
    input.aspect = null;
    input.aspect_resolution = 'implicit';
    input.target = null;
    input.normalized_target = null;
    input.target_granularity = 'unknown';
    expect(validateAtos(input, context, resources, identity).status).toBe(
      'accepted',
    );
    input.normalized_aspect = 'invented';
    expect(
      validateAtos(input, context, resources, identity).review_reasons,
    ).toContain('ASPECT_OUTSIDE_TAXONOMY');
  });
  it('maps unique spaced Han quotes to exact UTF-16 evidence and retains an out-of-vocabulary target', () => {
    const text = '😀华 为 Mate 30 充 电 巨 快';
    const input = candidate();
    input.aspect = '充电';
    input.target = '华为 Mate 30';
    input.opinion = '巨快';
    input.normalized_aspect = '充电';
    input.normalized_target = '小米15';
    input.evidence = [
      {
        field: 'aspect',
        source: 'review_text',
        review_id: 'focus',
        quote: '充电',
      },
      {
        field: 'opinion',
        source: 'review_text',
        review_id: 'focus',
        quote: '巨快',
      },
      {
        field: 'sentiment',
        source: 'review_text',
        review_id: 'focus',
        quote: '巨快',
      },
      {
        field: 'target',
        source: 'review_text',
        review_id: 'focus',
        quote: '华为 Mate 30',
      },
    ];
    const local = { ...context, focus: { ...focus, text } };
    const result = validateAtos(input, local, resources, identity);
    expect(result).toMatchObject({
      status: 'accepted',
      target: '华 为 Mate 30',
      aspect: '充 电',
      opinion: '巨 快',
      normalized_target: null,
      target_granularity: 'unknown',
    });
    for (const evidence of result.evidence) {
      if (evidence.source !== 'review_text')
        throw new Error('expected original text');
      expect(text.slice(evidence.start, evidence.end)).toBe(evidence.quote);
    }
    expect(result.evidence[3]).toMatchObject({ start: 2 });
    expect(
      validateAtos(input, local, resources, identity, 'annotation').status,
    ).toBe('rejected');
    const repeated = {
      ...local,
      focus: { ...local.focus, text: text + '，巨 快' },
    };
    expect(
      validateAtos(input, repeated, resources, identity).review_reasons,
    ).toContain('AMBIGUOUS_EVIDENCE_QUOTE');
    input.evidence[3] = {
      field: 'target',
      source: 'review_text',
      review_id: 'focus',
      quote: '华为 Mate30',
    };
    expect(validateAtos(input, local, resources, identity)).toMatchObject({
      status: 'accepted',
      target: '华 为 Mate 30',
    });
  });
});
describe('product evidence recovery', () => {
  const check = (
    text: string,
    changes: Partial<QuadrupleCandidate> = {},
    title = 'vivo Y600Pro 8GB+128GB 浮光金',
  ) =>
    validateAtos(
      {
        ...candidate(),
        aspect: null,
        normalized_aspect: '性能',
        aspect_resolution: 'unknown',
        target: null,
        normalized_target: null,
        target_granularity: 'unknown',
        sentiment: 'positive',
        opinion: text,
        evidence: [],
        ...changes,
      },
      {
        focus: reviewSchema.parse({
          review_id: 'focus',
          text,
          target_hint: title,
        }),
        ancestors: [],
        warnings: [],
      },
      resources,
      identity,
    );
  const mateTitle =
    'HUAWEI Mate 80 麒麟9020 12GB+512GB曜石黑 第二代红枫影像 鸿蒙AI 超可靠玄武架构 鸿蒙系统华为手机';
  it('uses the model-extracted identity for unfamiliar title formats and respects an unresolved title', () => {
    const title = '极夜限定 | 新芯片 | 星河 X9 Pro | 旗舰机';
    const fields: import('@reviewlens/contracts').ProductTitle = {
      brand: '星河',
      model: 'X9 Pro',
      chipset: '新芯片',
      ram: null,
      storage: null,
      color: null,
      operating_system: null,
      selling_points: ['旗舰机'],
    };
    const ctx = {
      ...context,
      focus: { ...focus, target_hint: title },
      productTitles: new Map([[title, fields]]),
    };
    const input = candidate();
    input.target = '星河 X9 Pro';
    input.evidence[3] = {
      field: 'target',
      source: 'review_metadata',
      review_id: 'focus',
      path: 'target_hint',
      value: title,
    };
    const validate = () => validateAtos(input, ctx, resources, identity);
    expect(validate()).toMatchObject({
      status: 'accepted',
      normalized_target: '星河 X9 Pro',
      target_granularity: 'model',
    });
    input.target = '星河 X9';
    expect(validate().review_reasons).toContain('TARGET_RAW_UNSUPPORTED');
    ctx.productTitles.set(title, { ...fields, model: null });
    input.target = title;
    expect(validate().review_reasons).toContain('TARGET_RAW_UNSUPPORTED');
  });
  it('defaults an implicit current phone to the purchased variant with verifiable metadata', () => {
    const title = 'HUAWEI Pura 80 丝绒白',
      spec = 'HUAWEI Pura 80 Pro 丝绒绿 12GB+1TB';
    const fields = {
      brand: 'HUAWEI',
      model: 'HUAWEI Pura 80',
      color: null,
      ram: null,
      storage: null,
      operating_system: null,
      chipset: null,
      selling_points: [],
    };
    const titles = new Map([
      [title, fields],
      [spec, { ...fields, model: 'HUAWEI Pura 80 Pro' }],
    ]);
    const review = reviewSchema.parse({
      review_id: 'focus',
      text: '这款手机的丝绒质感显得很高级',
      target_hint: title,
      metadata: { purchase_spec: spec },
    });
    const ctx = {
      focus: review,
      ancestors: [],
      warnings: [],
      productTitles: titles,
    };
    const input: QuadrupleCandidate = {
      ...candidate(),
      aspect: null,
      normalized_aspect: '整体体验',
      aspect_resolution: 'implicit',
      target: null,
      normalized_target: null,
      target_granularity: 'unknown',
      opinion: '显得很高级',
      sentiment: 'positive',
      evidence: [],
    };
    const check = () => validateAtos(input, ctx, resources, identity);
    expect(check()).toMatchObject({
      status: 'accepted',
      target: 'HUAWEI Pura 80 Pro',
      normalized_target: 'HUAWEI Pura 80 Pro',
      evidence: expect.arrayContaining([
        expect.objectContaining({
          source: 'review_metadata',
          path: 'metadata.purchase_spec',
          value: spec,
        }),
      ]),
    });
    review.metadata.purchase_spec = '丝绒绿 12GB+1TB';
    expect(check()).toMatchObject({
      target: fields.model,
      evidence: expect.arrayContaining([
        expect.objectContaining({ path: 'target_hint', value: title }),
      ]),
    });
    review.text = '之前的 Mate 30 显得很高级';
    expect(check().target).toBeNull();
    input.target = 'Mate 30';
    input.evidence = [
      {
        field: 'target',
        source: 'review_text',
        review_id: 'focus',
        quote: review.text,
      },
    ];
    expect(check()).toMatchObject({ target: 'Mate 30' });
  });
  it('grounds the complete model in the original JD title, including distinct model editions', () => {
    for (const suffix of ['', ' Pro', ' Pro Max']) {
      const target = 'HUAWEI Mate 80' + suffix;
      const title = mateTitle.replace('Mate 80', 'Mate 80' + suffix);
      const result = check('使用很流畅', { target }, title);
      expect(result.status).toBe('accepted');
      expect(result.evidence).toContainEqual({
        field: 'target',
        source: 'review_metadata',
        review_id: 'focus',
        path: 'target_hint',
        value: title,
      });
      const wrong = suffix ? 'HUAWEI Mate 80' : 'HUAWEI Mate 80 Pro';
      expect(
        check('使用很流畅', { target: wrong }, title).review_reasons,
      ).toContain('TARGET_RAW_UNSUPPORTED');
    }
  });
  it('uses the current author when its citation names the feature and no ancestor was supplied', () => {
    const text = '网络不好，游戏延迟高';
    expect(
      check(text, {
        aspect: '网络',
        normalized_aspect: '信号与网络',
        aspect_resolution: 'contextual',
        opinion: '游戏延迟高',
        evidence: [
          {
            field: 'aspect',
            source: 'review_text',
            review_id: 'focus',
            quote: text,
          },
        ],
      }),
    ).toMatchObject({ status: 'accepted', aspect_resolution: 'explicit' });
  });
  it.each([
    ['性能强劲', '性能'],
    ['美观大方', '外观与设计'],
    ['性价比高', '整体体验'],
    ['用起来很方便', '整体体验'],
  ])(
    'recovers the original span without duplicate model annotations for %s',
    (text, name) => {
      const result = check(text, {
        normalized_aspect: name,
        target: 'vivo Y600 Pro',
      });
      expect(result.status).toBe('accepted');
      expect(result.evidence.map((e) => e.field).sort()).toEqual([
        'aspect',
        'opinion',
        'sentiment',
        'target',
      ]);
      for (const e of result.evidence)
        if (e.source === 'review_text')
          expect(text.slice(e.start, e.end)).toBe(e.quote);
      expect(result.evidence.find((e) => e.field === 'target')).toMatchObject({
        source: 'review_metadata',
        value: 'vivo Y600Pro 8GB+128GB 浮光金',
      });
    },
  );
  it('retains unresolved quotation and target evidence for review', () => {
    expect(
      check('性能强劲', { opinion: '充电只用十分钟' }).review_reasons,
    ).toContain('OPINION_NOT_IN_FOCUS_EVIDENCE');
    expect(
      check('性能强劲', { target: 'vivo Y600 Ultra' }).review_reasons,
    ).toContain('TARGET_RAW_UNSUPPORTED');
    expect(check('包装不错', { normalized_aspect: null })).toMatchObject({
      status: 'accepted',
      normalized_aspect: null,
    });
  });
  it('restores the quoted reader question only when the evaluation also matches', () => {
    const quote = '11 Pro 夜 枭 砍 成 什 么 样 了 你 看 出 不 来 吗';
    const result = (opinion: string) =>
      check(quote, {
        opinion,
        normalized_aspect: null,
        sentiment: 'negative',
        evidence: [
          {
            field: 'opinion',
            source: 'review_text',
            review_id: 'focus',
            quote,
          },
        ],
      });
    expect(result('砍成什么样了你看不出来吗')).toMatchObject({
      status: 'accepted',
      opinion: '砍 成 什 么 样 了 你 看 出 不 来 吗',
    });
    expect(result('提升了很多你看不出来吗').status).toBe('needs_review');
    expect(result('砍成什么样了你看得出来吗').status).toBe('needs_review');
  });
  it('grounds shared list predicates without extending them to another sentence', () => {
    const checkList = (text: string) =>
      check(text, {
        aspect: '性能',
        normalized_aspect: '性能',
        opinion: '优点是性能',
        evidence: [
          {
            field: 'opinion',
            source: 'review_text',
            review_id: 'focus',
            quote: text,
          },
        ],
      });
    expect(checkList('优点是屏幕、性能、价格')).toMatchObject({
      status: 'accepted',
      opinion: '优点是屏幕、性能',
    });
    expect(checkList('优点是屏幕。性能很差').status).toBe('needs_review');
  });
});
describe('review preprocessing', () => {
  it('keeps original text and speaker records while deriving normalized duplicate groups', () => {
    const a = reviewSchema.parse({
      review_id: 'a',
      user_id: 'one',
      text: '  e\u0301\r\n手机\t好 ',
    });
    const b = { ...a, review_id: 'b', user_id: 'two', text: 'é\n手机 好' };
    expect(normalizeReviewText(a.text)).toBe(b.text);
    expect(duplicateGroups([a, b]).get('a')).toBe(
      duplicateGroups([a, b]).get('b'),
    );
    expect(a.text).toContain('\r\n');
  });
  it('excludes unavailable, cross-thread, cyclic and over-budget context without truncation', () => {
    expect(buildReviewContext(focus, new Map()).warnings).toContain(
      'CONTEXT_MISSING',
    );
    expect(
      buildReviewContext(
        focus,
        new Map([['parent', { ...parent, thread_id: 'other' }]]),
      ).ancestors,
    ).toEqual([]);
    expect(
      buildReviewContext(focus, new Map([['parent', parent]]), {
        maxContextUnits: 1,
      }).warnings,
    ).toContain('CONTEXT_BUDGET_LIMIT');
    expect(
      buildReviewContext(
        focus,
        new Map([['parent', { ...parent, reply_to: 'focus' }]]),
      ).warnings,
    ).toContain('REPLY_CYCLE');
  });
});
