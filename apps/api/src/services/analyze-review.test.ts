import { expect, it } from 'vitest';
import {
  fauxAssistantMessage,
  fauxProvider,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { reviewSchema } from '@reviewlens/contracts';
import { analyzeReview } from './analyze-review.js';
import { loadAnalysisResources } from './analysis-resources.js';
import type { JevClient } from './jev-decisions.js';

async function fixture() {
  const faux = fauxProvider({
    provider: 'reviewlens-offline-analysis',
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
  const focus = reviewSchema.parse({
    review_id: 'simulated-focus',
    text: '小米15拍照并不清晰，希望增加应用分身。',
  });
  const base = {
    runId: 'simulated-run',
    simulated: true,
    context: { focus, ancestors: [], warnings: [] },
    resources: loadAnalysisResources(),
    client: { runtime, model: faux.getModel() },
    wait: async () => {},
  };
  return { faux, base };
}
it('SIMULATED verifies a category against the exact buyer wording before reusing an opinion citation', async () => {
  const { base, faux } = await fixture();
  const focus = {
    ...base.context.focus,
    text: '一眼就看中了这个紫色，很女性。自拍模式也很好看。操作也很简单。',
  };
  const examples = [
    {
      opinion: '一眼就看中了这个紫色，很女性',
      aspect: null,
      normalized_aspect: '外观与设计',
      aspect_resolution: 'implicit',
    },
    {
      opinion: '自拍模式也很好看',
      aspect: '拍照',
      normalized_aspect: '拍照',
      aspect_resolution: 'explicit',
    },
    {
      opinion: '操作也很简单',
      aspect: null,
      normalized_aspect: '系统功能',
      aspect_resolution: 'implicit',
    },
  ];
  const output = JSON.stringify({
    reason: 'SIMULATED',
    quadruples: examples.map((q) => ({
      ...q,
      target: null,
      normalized_target: null,
      target_granularity: 'unknown',
      sentiment: 'positive',
      evidence: (q.aspect
        ? ['aspect', 'opinion', 'sentiment']
        : ['opinion', 'sentiment']
      ).map((field) => ({
        field,
        source: 'review_text',
        review_id: focus.review_id,
        quote: q.opinion,
      })),
    })),
  });
  faux.setResponses([
    fauxAssistantMessage(output),
    fauxAssistantMessage(output),
  ]);
  const jev: JevClient = async (p) => {
    if (p.questions.opinion_0) {
      examples.forEach((q, i) =>
        expect(p.questions['aspect_' + i]?.instructions).toContain(q.opinion),
      );
    }
    return {
      scores: Object.fromEntries(
        Object.keys(p.questions).map((k) => [
          k,
          k === 'experience' ||
          k.startsWith('opinion_') ||
          ['aspect_0', 'aspect_1'].includes(k)
            ? 0.96
            : 0.1,
        ]),
      ),
      usage: { input: 0, output: 0, total_tokens: 0 },
    };
  };
  const result = await analyzeReview({
    ...base,
    context: { ...base.context, focus },
    jev,
  });
  expect(result.quadruples).toHaveLength(3);
  for (const q of result.quadruples.slice(0, 2)) {
    expect(q).toMatchObject({
      status: 'accepted',
      aspect: null,
      aspect_resolution: 'implicit',
      review_reasons: [],
    });
    const refs = q.evidence.filter((e) => e.field === 'aspect');
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      quote: q.opinion,
      start: focus.text.indexOf(q.opinion),
      end: focus.text.indexOf(q.opinion) + q.opinion.length,
    });
  }
  expect(result.quadruples[2]).toMatchObject({
    status: 'needs_review',
    review_reasons: expect.arrayContaining(['ASPECT_QUOTE_INCONCLUSIVE']),
  });
});
const classification = {
  is_effective: true,
  labels: ['defect', 'request'],
  reason: 'SIMULATED: 不满意拍照并提出功能请求。',
};
const compatibilityOpinion = '很多软件不兼容或者无法下载最新版，功能受限';
const systemClause = '实话实说系统不咋地';
function systemCandidate(quote: string) {
  return {
    aspect: '系统',
    normalized_aspect: '系统功能',
    aspect_resolution: 'explicit',
    opinion: compatibilityOpinion,
    sentiment: 'negative',
    target: null,
    normalized_target: null,
    target_granularity: 'unknown',
    evidence: ['aspect', 'opinion', 'sentiment'].map((field) => ({
      field,
      source: 'review_text',
      review_id: 'simulated-focus',
      quote: field === 'aspect' ? quote : compatibilityOpinion,
    })),
  };
}
it('SIMULATED repairs only the aspect citation while keeping the verbatim opinion without a semantic verifier', async () => {
  const { base, faux } = await fixture();
  const citation = systemClause + '，' + compatibilityOpinion;
  const output = (quote: string) =>
    fauxAssistantMessage(
      JSON.stringify({
        reason: 'SIMULATED',
        quadruples: [systemCandidate(quote)],
      }),
    );
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify(classification)),
    output(compatibilityOpinion),
    output(citation),
  ]);
  const result = await analyzeReview({
    ...base,
    context: {
      ...base.context,
      focus: { ...base.context.focus, text: '手机还可以，' + citation },
    },
  });
  expect(result.calls.map((c) => c.prompt_version)).toEqual([
    'classify-v3',
    'extract-v3',
    'extract-v3+repair-v3',
  ]);
  expect(result.calls[2]?.visible_request.input).toContain(
    '0:ASPECT_RAW_UNSUPPORTED',
  );
  expect(result.quadruples).toHaveLength(1);
  expect(result.quadruples[0]).toMatchObject({
    status: 'accepted',
    aspect: '系统',
    opinion: compatibilityOpinion,
    aspect_resolution: 'explicit',
    evidence: expect.arrayContaining([
      expect.objectContaining({
        field: 'aspect',
        quote: citation,
        start: 6,
        end: 6 + citation.length,
      }),
    ]),
  });
});
it('SIMULATED Jev classifies multiple labels and checks each opinion against the author before publishing', async () => {
  const { base, faux } = await fixture();
  const paraphrase = quadruple('拍照', '拍得模糊', 'negative');
  paraphrase.evidence.forEach((e) => {
    if (e.field !== 'target') e.quote = '小米15拍照并不清晰';
  });
  const invented = quadruple('拍照', '一小时掉帧五次', 'negative');
  faux.setResponses([
    fauxAssistantMessage(
      JSON.stringify({
        quadruples: [paraphrase, invented],
        reason: 'SIMULATED',
      }),
    ),
  ]);
  const jev: JevClient = async (payload, _signal, observe) => {
    observe(200);
    const scores = Object.fromEntries(
      Object.keys(payload.questions).map((k) => [
        k,
        ['defect', 'request', 'opinion_0', 'aspect_0'].includes(k)
          ? 0.98
          : 0.02,
      ]),
    );
    return { scores, usage: { input: 10, output: 3, total_tokens: 13 } };
  };
  const result = await analyzeReview({ ...base, jev });
  expect(result.calls.map((c) => [c.stage, c.provider_id])).toEqual([
    ['classify', 'typesafe'],
    ['extract', base.client.model.provider],
    ['verify', 'typesafe'],
  ]);
  expect(result.classification?.labels).toEqual(['defect', 'request']);
  expect(result.quadruples[0]).toMatchObject({
    opinion: '小米15拍照并不清晰',
    status: 'accepted',
    judgment_call_id: result.calls[2]!.model_call_id,
  });
  expect(result.quadruples[1]?.review_reasons).toContain(
    'OPINION_UNSUPPORTED_BY_REVIEW',
  );
  expect(result.status).toBe('needs_review');
});

it('SIMULATED Jev decides night photography and polarity on the same located words, including uncertain verdicts', async () => {
  const { base, faux } = await fixture();
  const text = '晚上拍照灯光炫光比较大';
  const original = quadruple('拍照', text, 'negative');
  const input = {
    ...original,
    normalized_aspect: '夜景拍摄',
    target: null,
    normalized_target: null,
    target_granularity: 'unknown',
    evidence: original.evidence
      .filter((e) => e.field !== 'target')
      .map((e) => ({ ...e, quote: text })),
  };
  faux.setResponses([
    fauxAssistantMessage(
      JSON.stringify({
        reason: 'SIMULATED',
        quadruples: [
          input,
          { ...input, sentiment: 'positive' },
          { ...input, sentiment: 'neutral' },
        ],
      }),
    ),
  ]);
  const jev: JevClient = async (body) => ({
    scores: Object.fromEntries(
      Object.keys(body.questions).map((k) => [
        k,
        k === 'opinion_1'
          ? 0.05
          : k === 'opinion_2'
            ? 0.5
            : k === 'defect' || k.startsWith('aspect_') || k === 'opinion_0'
              ? 0.97
              : 0.02,
      ]),
    ),
    usage: { input: 0, output: 0, total_tokens: 0 },
  });
  const result = await analyzeReview({
    ...base,
    context: { ...base.context, focus: { ...base.context.focus, text } },
    jev,
  });
  expect(result.calls.map((c) => c.stage)).toEqual([
    'classify',
    'extract',
    'verify',
  ]);
  expect(result.quadruples.map((q) => q.review_reasons)).toEqual([
    [],
    ['OPINION_UNSUPPORTED_BY_REVIEW'],
    ['JEV_OPINION_INCONCLUSIVE'],
  ]);
  expect(result.quadruples.map((q) => q.status)).toEqual([
    'accepted',
    'needs_review',
    'needs_review',
  ]);
});
it('SIMULATED unavailable Jev verification never releases unchecked candidates', async () => {
  const { base, faux } = await fixture();
  faux.setResponses([
    fauxAssistantMessage(
      JSON.stringify({
        quadruples: [quadruple('拍照', '并不清晰', 'negative')],
        reason: 'SIMULATED',
      }),
    ),
  ]);
  const jev: JevClient = async (payload, _signal, observe) => {
    if (payload.questions.opinion_0) {
      observe(403);
      throw new Error('MODEL_REQUEST_FAILED');
    }
    observe(200);
    return {
      scores: {
        defect: 0.95,
        request: 0.1,
        experience: 0.1,
        invalid: 0.1,
        irrelevant: 0.1,
        advertisement: 0.1,
      },
      usage: { input: 1, output: 1, total_tokens: 2 },
    };
  };
  const result = await analyzeReview({ ...base, jev });
  expect(result).toMatchObject({
    status: 'failed',
    quadruples: [],
    reasons: ['MODEL_HTTP_403'],
  });
  expect(result.calls.at(-1)).toMatchObject({
    stage: 'verify',
    status: 'failed',
  });
});
it('accepts a grounded short review on the first extraction even when the model omits its citation list', async () => {
  const { faux, base } = await fixture();
  const focus = { ...base.context.focus, text: '性能强劲' };
  const input = {
    aspect: null,
    target: null,
    opinion: '性能强劲',
    sentiment: 'positive',
    normalized_aspect: '性能',
    normalized_target: null,
    aspect_resolution: 'unknown',
    target_granularity: 'unknown',
  };
  faux.setResponses([
    fauxAssistantMessage(
      JSON.stringify({ ...classification, labels: ['experience'] }),
    ),
    fauxAssistantMessage(
      JSON.stringify({ quadruples: [input], reason: 'SIMULATED' }),
    ),
  ]);
  const result = await analyzeReview({
    ...base,
    context: { ...base.context, focus },
  });
  expect(result.status).toBe('accepted');
  expect(result.calls).toHaveLength(2);
  expect(result.raw_extractions[0]?.output).toMatchObject({
    quadruples: [input],
  });
  expect(result.quadruples[0]?.evidence.map((e) => e.field).sort()).toEqual([
    'aspect',
    'opinion',
    'sentiment',
  ]);
});
it('SIMULATED A/B: focus context is removed only in A; neither baseline repairs malformed or unsupported outputs', async () => {
  for (const variant of ['focus_only', 'context_direct'] as const) {
    const { faux, base } = await fixture();
    const ancestor = reviewSchema.parse({
      review_id: 'parent',
      text: 'PRIVATE_ANCESTOR_TEXT',
    });
    const context = { ...base.context, ancestors: [ancestor] };
    const bad = quadruple('拍照', '父评论的观点', 'negative');
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify(classification)),
      fauxAssistantMessage(
        JSON.stringify({
          quadruples: [bad],
          reason: 'SIMULATED unsupported evidence',
        }),
      ),
    ]);
    const result = await analyzeReview({
      ...base,
      context,
      extractionVariant: variant,
    });
    expect(result.calls).toHaveLength(2);
    expect(result.raw_extractions).toHaveLength(1);
    expect(result.quadruples[0]?.status).toBe('rejected');
    expect(
      result.calls.every((call) => !call.prompt_version.includes('repair')),
    ).toBe(true);
    for (const call of result.calls)
      expect(call.visible_request.input.includes('PRIVATE_ANCESTOR_TEXT')).toBe(
        variant === 'context_direct',
      );
    expect(result.context_review_ids).toEqual(
      variant === 'focus_only' ? [] : ['parent'],
    );
    faux.setResponses([fauxAssistantMessage('malformed JSON')]);
    const malformedClass = await analyzeReview({
      ...base,
      context,
      extractionVariant: variant,
    });
    expect(malformedClass.calls).toHaveLength(1);
    expect(malformedClass.status).toBe('failed');
    faux.setResponses([
      fauxAssistantMessage(JSON.stringify(classification)),
      fauxAssistantMessage('malformed JSON'),
    ]);
    const malformedExtract = await analyzeReview({
      ...base,
      context,
      extractionVariant: variant,
    });
    expect(malformedExtract.calls).toHaveLength(2);
    expect(malformedExtract.status).toBe('failed');
    expect(malformedExtract.raw_extractions).toHaveLength(1);
  }
});
function quadruple(
  aspect: string,
  opinion: string,
  sentiment: 'negative' | 'neutral',
) {
  return {
    aspect,
    target: '小米15',
    opinion,
    sentiment,
    normalized_aspect: aspect === '拍照' ? '拍照' : '系统功能',
    normalized_target: '小米15',
    aspect_resolution: 'explicit',
    target_granularity: 'model',
    evidence: [
      ...(['aspect', 'opinion', 'sentiment', 'target'] as const).map(
        (field) => ({
          field,
          source: 'review_text',
          review_id: 'simulated-focus',
          quote: '小米15拍照并不清晰，希望增加应用分身。',
        }),
      ),
    ],
  };
}
it('SIMULATED actual Pi runtime: separates negative experience and neutral request with persisted call data', async () => {
  const { faux, base } = await fixture();
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify(classification)),
    fauxAssistantMessage(
      JSON.stringify({
        quadruples: [
          quadruple('拍照', '并不清晰', 'negative'),
          quadruple('应用分身', '希望增加应用分身', 'neutral'),
        ],
        reason: 'SIMULATED',
      }),
    ),
  ]);
  const result = await analyzeReview(base);
  expect(result.status).toBe('accepted');
  expect(result.quadruples.map((item) => item.sentiment)).toEqual([
    'negative',
    'neutral',
  ]);
  expect(result.calls).toHaveLength(2);
  expect(
    result.calls.every(
      (call) =>
        call.status === 'succeeded' &&
        call.estimated_cost === null &&
        call.request_hash.length === 64,
    ),
  ).toBe(true);
});
it('SIMULATED actual Pi runtime: permits only one correction, retaining original and corrected output', async () => {
  const { faux, base } = await fixture();
  const bad = quadruple('拍照', '父评论的观点', 'negative');
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify(classification)),
    fauxAssistantMessage(
      JSON.stringify({
        quadruples: [bad],
        reason: 'SIMULATED invalid attribution',
      }),
    ),
    fauxAssistantMessage(
      JSON.stringify({ quadruples: [bad], reason: 'SIMULATED still invalid' }),
    ),
  ]);
  const result = await analyzeReview(base);
  expect(result.status).toBe('needs_review');
  expect(result.quadruples[0]?.status).toBe('needs_review');
  expect(result.raw_extractions).toHaveLength(2);
  expect(result.calls).toHaveLength(3);
  expect(result.calls[2]?.prompt_version).toBe('extract-v3+repair-v3');
});
it('SIMULATED fenced JSON passes shape validation, keeps raw responses and consumes no repair call', async () => {
  const { faux, base } = await fixture();
  const fenced = (value: unknown) =>
    '```json\n' + JSON.stringify(value) + '\n```';
  faux.setResponses([
    fauxAssistantMessage(fenced(classification)),
    fauxAssistantMessage(
      fenced({
        quadruples: [quadruple('拍照', '并不清晰', 'negative')],
        reason: null,
      }),
    ),
  ]);
  const result = await analyzeReview(base);
  expect(result.status).toBe('accepted');
  expect(result.calls).toHaveLength(2);
  expect(result.calls[1]?.output_text).toMatch(/^```json/);
  expect(result.raw_extractions[0]?.output).toMatchObject({ reason: '' });
  faux.setResponses([
    fauxAssistantMessage('Here is the answer:\n' + fenced(classification)),
  ]);
  const invalid = await analyzeReview({
    ...base,
    extractionVariant: 'focus_only',
  });
  expect(invalid.reasons).toEqual(['MODEL_INVALID_STRUCTURE']);
});

it('SIMULATED an empty repair retains both the grounded original and the candidate requiring review', async () => {
  const { faux, base } = await fixture();
  const good = quadruple('拍照', '并不清晰', 'negative');
  const bad = quadruple('拍照', '父评论的观点', 'negative');
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify(classification)),
    fauxAssistantMessage(
      JSON.stringify({ quadruples: [good, bad], reason: 'first' }),
    ),
    fauxAssistantMessage(
      JSON.stringify({ quadruples: [], reason: 'empty revision' }),
    ),
  ]);
  const result = await analyzeReview(base);
  expect(result.status).toBe('needs_review');
  expect(result.reasons).toEqual(['ATOS_REQUIRES_REVIEW']);
  expect(result.quadruples.map((quad) => quad.status)).toEqual([
    'accepted',
    'needs_review',
  ]);
  expect(result.quadruples[0]?.model_call_id).toBe(
    result.calls[1]?.model_call_id,
  );
  expect(result.raw_extractions).toHaveLength(2);

  const corrected = quadruple('应用分身', '希望增加应用分身', 'neutral');
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify(classification)),
    fauxAssistantMessage(
      JSON.stringify({ quadruples: [good, bad], reason: 'first' }),
    ),
    fauxAssistantMessage(
      JSON.stringify({ quadruples: [good, corrected], reason: 'fixed' }),
    ),
  ]);
  const repaired = await analyzeReview(base);
  expect(repaired.status).toBe('accepted');
  expect(repaired.quadruples.map((quad) => quad.model_call_id)).toEqual([
    repaired.calls[1]?.model_call_id,
    repaired.calls[2]?.model_call_id,
  ]);
});

it('SIMULATED C checks an empty effective extraction once and treats provider 402 as terminal', async () => {
  const { faux, base } = await fixture();
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify(classification)),
    fauxAssistantMessage(
      JSON.stringify({ quadruples: [], reason: 'initially empty' }),
    ),
    fauxAssistantMessage(
      JSON.stringify({
        quadruples: [quadruple('拍照', '并不清晰', 'negative')],
        reason: 'found',
      }),
    ),
  ]);
  const repaired = await analyzeReview(base);
  expect(repaired.status).toBe('accepted');
  expect(repaired.calls[2]?.visible_request.input).toContain(
    'CHECK_EMPTY_EXTRACTION_AFTER_EFFECTIVE_CLASSIFICATION',
  );

  faux.setResponses([
    fauxAssistantMessage('', {
      stopReason: 'error',
      errorMessage: '402: Insufficient Balance',
    }),
  ]);
  const unavailable = await analyzeReview(base);
  expect(unavailable.calls).toHaveLength(1);
  expect(unavailable.reasons).toEqual(['MODEL_HTTP_402']);
});
it('SIMULATED: network retries and correction share four calls; auth errors are terminal', async () => {
  const { faux, base } = await fixture();
  const network = () =>
    fauxAssistantMessage('', {
      stopReason: 'error',
      errorMessage: 'HTTP 503 private provider diagnostics',
    });
  faux.setResponses([
    network(),
    network(),
    fauxAssistantMessage(JSON.stringify(classification)),
    fauxAssistantMessage('malformed JSON'),
  ]);
  const result = await analyzeReview(base);
  expect(result.status).toBe('failed');
  expect(result.calls).toHaveLength(4);
  expect(result.reasons).toContain('MODEL_INVALID_STRUCTURE');
  expect(JSON.stringify(result.calls)).not.toContain(
    'private provider diagnostics',
  );
  faux.setResponses([
    fauxAssistantMessage('', {
      stopReason: 'error',
      errorMessage: '401 private credentials',
    }),
  ]);
  const auth = await analyzeReview(base);
  expect(auth.calls).toHaveLength(1);
  expect(auth.reasons).toContain('MODEL_HTTP_401');
});
it('SIMULATED: failed JSON repair, missing ATOS, whitespace and oversized text remain visible', async () => {
  const { faux, base } = await fixture();
  faux.setResponses([
    fauxAssistantMessage('oops'),
    fauxAssistantMessage('oops again'),
  ]);
  expect((await analyzeReview(base)).reasons).toContain(
    'MODEL_INVALID_STRUCTURE',
  );
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify(classification)),
    fauxAssistantMessage('{"quadruples":[],"reason":"总体评价，无功能"}'),
  ]);
  expect(await analyzeReview(base)).toMatchObject({
    status: 'accepted',
    quadruples: [],
    reasons: [],
  });
  const whitespace = await analyzeReview({
    ...base,
    context: {
      ...base.context,
      focus: { ...base.context.focus, text: ' \n ' },
    },
  });
  expect(whitespace.calls).toHaveLength(0);
  expect(whitespace.classification?.labels).toEqual(['invalid']);
  const tooLong = await analyzeReview({
    ...base,
    context: {
      ...base.context,
      focus: { ...base.context.focus, text: '长'.repeat(8001) },
    },
  });
  expect(tooLong.calls).toHaveLength(0);
  expect(tooLong.reasons).toContain('FOCAL_TEXT_TOO_LONG');
});
it('SIMULATED: resumed unfinished comments retain the original four-request ceiling', async () => {
  const { base } = await fixture();
  const exhausted = Array.from({ length: 4 }, (_, index) => ({
    model_call_id: `prior-${index}`,
    run_id: 'simulated-run',
    review_id: base.context.focus.review_id,
    stage: 'classify' as const,
    prompt_version: 'classify-v1',
    resources_hash: base.resources.hash,
    model: base.client.model.id,
    provider_id: base.client.model.provider,
    attempt: index + 1,
    request_hash: 'hash',
    visible_request: { system: 'SIMULATED', input: 'SIMULATED' },
    output_text: '',
    started_at: new Date().toISOString(),
    elapsed_ms: 1,
    usage: null,
    status: 'failed' as const,
    error_code: 'MODEL_TIMEOUT',
    http_status: null,
    estimated_cost: null,
  }));
  const result = await analyzeReview({ ...base, previousCalls: exhausted });
  expect(result.calls).toHaveLength(0);
  expect(result.reasons).toContain('COMMENT_CALL_BUDGET_EXCEEDED');
});

it('SIMULATED: a negative classification flag with a defect label is repaired before an unknown-model opinion is extracted', async () => {
  const { faux, base } = await fixture();
  const text = '夜间拍照并不清晰。';
  base.context.focus.text = text;
  const candidate = {
    ...quadruple('拍照', '并不清晰', 'negative'),
    target: null,
    normalized_target: null,
    target_granularity: 'unknown',
    evidence: ['aspect', 'opinion', 'sentiment'].map((field) => ({
      field,
      source: 'review_text',
      review_id: base.context.focus.review_id,
      quote: text,
    })),
  };
  const conflicting = {
    labels: ['defect'],
    is_effective: false,
    reason: 'SIMULATED: unknown model',
  };
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify(conflicting)),
    fauxAssistantMessage(
      JSON.stringify({ ...conflicting, is_effective: true }),
    ),
    fauxAssistantMessage(
      JSON.stringify({ quadruples: [candidate], reason: 'SIMULATED' }),
    ),
  ]);
  const result = await analyzeReview(base);
  expect(result.status).toBe('accepted');
  expect(result.calls[1]?.visible_request.input).toContain(
    'CLASSIFICATION_LABEL_CONFLICT',
  );
  expect(result.quadruples[0]).toMatchObject({
    target: null,
    opinion: '并不清晰',
    evidence: expect.arrayContaining([
      expect.objectContaining({ field: 'opinion', quote: text }),
    ]),
  });
  faux.setResponses([
    fauxAssistantMessage(JSON.stringify(conflicting)),
    fauxAssistantMessage(JSON.stringify(conflicting)),
    fauxAssistantMessage(
      JSON.stringify({ quadruples: [candidate], reason: 'SIMULATED' }),
    ),
  ]);
  const unresolved = await analyzeReview(base);
  expect(unresolved.status).toBe('needs_review');
  expect(unresolved.reasons).toContain('CLASSIFICATION_LABEL_CONFLICT');
  expect(unresolved.quadruples).toHaveLength(1);
});
