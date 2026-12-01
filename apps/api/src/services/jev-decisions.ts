import { z } from 'zod';
import { type Quadruple } from '@reviewlens/contracts';
import { productTitleInput, type ReviewContext } from './review-context.js';

export const jevModel = 'jev-1.14.0';
export const jevVersion = 'jev-post-repair-v1';
type Question = {
  type: 'noul';
  instructions: string;
  criteria?: { true: string; false: string };
};
export type JevPayload = {
  model: string;
  state: object;
  questions: Record<string, Question>;
};
function state(context: ReviewContext) {
  const pick = (r: ReviewContext['focus']) => ({
    review_id: r.review_id,
    text: r.text,
    product_hint: r.target_hint,
    ...productTitleInput(context, r),
  });
  return {
    current_author_review: pick(context.focus),
    reply_context: context.ancestors.map(pick),
  };
}
function opinionQuotes(quad: Quadruple) {
  return quad.evidence.flatMap((e) =>
    e.field === 'opinion' &&
    e.source === 'review_text' &&
    e.review_id === quad.review_id
      ? [e.quote]
      : [],
  );
}

const aspectEvidenceIssues = new Set([
  'ASPECT_EVIDENCE_REQUIRED',
  'IMPLICIT_ASPECT_NOT_IN_FOCUS',
  'ASPECT_RAW_UNSUPPORTED',
  'EXPLICIT_ASPECT_NOT_IN_FOCUS',
  'IMPLICIT_ASPECT_MUST_HAVE_NULL_RAW',
]);

// A semantic decision can support a category, but cannot make its name a
// verbatim quotation. Ask about the exact opinion span, not adjacent opinions.
function aspectQuote(quad: Quadruple) {
  if (
    !quad.normalized_aspect ||
    !['explicit', 'implicit'].includes(quad.aspect_resolution) ||
    (quad.aspect !== null && quad.aspect !== quad.normalized_aspect) ||
    !quad.review_reasons.some((reason) => aspectEvidenceIssues.has(reason)) ||
    quad.review_reasons.some((reason) =>
      [
        'ASPECT_OUTSIDE_TAXONOMY',
        'EVIDENCE_OUTSIDE_CONTEXT',
        'INVALID_EVIDENCE_OFFSETS',
        'EVIDENCE_QUOTE_MISSING',
        'AMBIGUOUS_EVIDENCE_QUOTE',
      ].includes(reason),
    )
  )
    return;
  const citations = quad.evidence.filter((e) => e.field === 'opinion');
  const quote = citations[0];
  if (
    citations.length !== 1 ||
    quote?.source !== 'review_text' ||
    quote.review_id !== quad.review_id
  )
    return;
  const offset = quote.quote.indexOf(quad.opinion);
  if (offset < 0 || offset !== quote.quote.lastIndexOf(quad.opinion)) return;
  const start = quote.start + offset,
    end = start + quad.opinion.length;
  if (
    quad.evidence.some(
      (e) =>
        e.field === 'aspect' &&
        (e.source !== 'review_text' ||
          e.review_id !== quad.review_id ||
          e.end <= start ||
          e.start >= end),
    )
  )
    return;
  return {
    ...quote,
    field: 'aspect' as const,
    start,
    end,
    quote: quad.opinion,
  };
}

export function groundingPayload(
  context: ReviewContext,
  quads: Quadruple[],
): JevPayload {
  const aspectQuestions: Record<string, Question> = {};
  quads.forEach((quad, index) => {
    const cite = aspectQuote(quad);
    if (quad.normalized_aspect || quad.aspect)
      aspectQuestions['aspect_' + index] = {
        type: 'noul',
        instructions:
          '结合整条评论及引用，当前作者的这项评价是否支持给出的功能分类？' +
          JSON.stringify({
            观点: quad.opinion,
            原话: cite?.quote ?? opinionQuotes(quad),
            功能原词: quad.aspect,
            分类: quad.normalized_aspect ?? quad.aspect,
            功能引用: quad.evidence.filter((e) => e.field === 'aspect'),
          }),
        criteria: {
          true: '这段话具体描述了属于该分类的特征、使用行为或体验，分类名不必逐字出现。',
          false:
            '只有笼统褒贬、指代不明、分类不符，或误借不相关分句或商品卖点才能成立。',
        },
      };
  });
  return {
    model: jevModel,
    state: state(context),
    questions: {
      ...aspectQuestions,
      ...Object.fromEntries(
        quads.map((quad, index) => [
          'opinion_' + index,
          {
            type: 'noul',
            instructions:
              '结合当前作者的整条评论，引用的评价原句能否支持这项判断？' +
              JSON.stringify({
                待核对原因: quad.review_reasons,
                评价原句: opinionQuotes(quad),
                证据: quad.evidence,
                功能: quad.normalized_aspect ?? quad.aspect,
                对象: quad.normalized_target ?? quad.target,
                观点: quad.opinion,
                褒贬: { positive: '正面', negative: '负面', neutral: '中性' }[
                  quad.sentiment
                ],
              }),
            criteria: {
              true: '作者表达了相同意思，同义表达、反问和简短评价都成立。回复上文可以解释指代，买家未另指型号时默认评价当前所购商品，购买规格明确标了型号时优先于标题；颜色和容量不计入型号。',
              false:
                '判断添加了原话没有的具体事实、弄错功能或比较对象、遗漏否定或条件、颠倒褒贬，或者把其他人的观点当成作者的。',
            },
          },
        ]),
      ),
    },
  };
}

export function applyGroundingDecision(
  quad: Quadruple,
  probability: number,
  callId: string,
  aspectProbability?: number,
): Quadruple {
  const reasons = new Set(quad.review_reasons);
  // A new decision supersedes a previous Jev score in an archived review.
  reasons.delete('JEV_OPINION_INCONCLUSIVE');
  reasons.delete('OPINION_UNSUPPORTED_BY_REVIEW');
  reasons.delete('ASPECT_QUOTE_INCONCLUSIVE');
  let opinion = quad.opinion;
  const evidence = [...quad.evidence];
  const citations = evidence.filter((e) => e.field === 'opinion');
  const quote = citations[0];
  if (probability < 0.3) {
    reasons.add('OPINION_UNSUPPORTED_BY_REVIEW');
  } else if (!(probability > 0.7)) {
    reasons.add('JEV_OPINION_INCONCLUSIVE');
  } else if (
    citations.length === 1 &&
    quote?.source === 'review_text' &&
    quote.review_id === quad.review_id
  ) {
    // Preserve the author's literal wording when Jev confirms a paraphrase.
    if (reasons.delete('OPINION_NOT_IN_FOCUS_EVIDENCE')) opinion = quote.quote;
    if (
      !evidence.some(
        (e) => e.field === 'sentiment' && e.review_id !== quad.review_id,
      ) &&
      reasons.delete('SENTIMENT_NOT_IN_FOCUS_EVIDENCE')
    ) {
      evidence.push({ ...quote, field: 'sentiment' });
    }
  }
  if (probability > 0.7) {
    reasons.delete('TARGET_HINT_CONFLICTS_WITH_OPINION');
    reasons.delete('SENTIMENT_CONTRADICTS_OPINION');
    reasons.delete('OPINION_OMITS_NEGATION');
    if (aspectProbability !== undefined && aspectProbability > 0.7)
      reasons.delete('ASPECT_CATEGORY_UNSUPPORTED');
  }
  const cite =
    aspectProbability !== undefined &&
    aspectProbability > 0.7 &&
    probability > 0.7
      ? aspectQuote(quad)
      : undefined;
  if (
    (quad.normalized_aspect || quad.aspect) &&
    !(aspectProbability !== undefined && aspectProbability > 0.7)
  )
    reasons.add('ASPECT_QUOTE_INCONCLUSIVE');
  if (cite) {
    for (const reason of aspectEvidenceIssues) reasons.delete(reason);
    if (
      !evidence.some(
        (e) =>
          e.field === 'aspect' &&
          e.source === 'review_text' &&
          e.review_id === cite.review_id &&
          e.start === cite.start &&
          e.end === cite.end,
      )
    )
      evidence.push(cite);
  }
  return {
    ...quad,
    ...(cite && { aspect: null, aspect_resolution: 'implicit' as const }),
    opinion,
    evidence,
    judgment_call_id: callId,
    review_reasons: [...reasons],
    status: reasons.size ? 'needs_review' : 'accepted',
  };
}

const responseSchema = z.object({
  model: z.literal(jevModel),
  answers: z.record(
    z.string(),
    z.object({ type: z.literal('noul'), noul: z.number().min(0).max(1) }),
  ),
  usage: z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
  }),
});
export type JevClient = (
  body: JevPayload,
  signal: AbortSignal,
  onResponse: (status: number, retryAfter?: string) => void,
) => Promise<{
  scores: Record<string, number>;
  usage: { input: number; output: number; total_tokens: number };
}>;
export const requestJev: JevClient = async (body, signal, onResponse) => {
  const key = process.env.TYPESAFE_API_KEY?.trim();
  if (!key) throw new Error('JEV_NOT_CONFIGURED');
  const response = await fetch('https://api.typesafe.ai/v1/systemone', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
    redirect: 'error',
  });
  onResponse(response.status, response.headers.get('retry-after') ?? undefined);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('MODEL_REQUEST_FAILED');
  }
  const parsed = responseSchema.safeParse(
    await response.json().catch(() => null),
  );
  if (
    !parsed.success ||
    Object.keys(body.questions).some(
      (k) => !Object.hasOwn(parsed.data.answers, k),
    ) ||
    Object.keys(body.questions).length !==
      Object.keys(parsed.data.answers).length
  )
    throw new Error('JEV_INVALID_RESPONSE');
  const { answers, usage } = parsed.data;
  return {
    scores: Object.fromEntries(
      Object.entries(answers).map(([k, v]) => [k, v.noul]),
    ),
    usage: {
      input: usage.input_tokens,
      output: usage.output_tokens,
      total_tokens: usage.input_tokens + usage.output_tokens,
    },
  };
};
