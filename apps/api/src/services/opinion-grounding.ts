import type {
  QuadrupleCandidate,
  ProductTitle,
  ResolvedEvidence,
  Review,
} from '@reviewlens/contracts';
import {
  alignedText,
  groundedValue,
  isBoundary,
  locateQuote,
  modelMatchesHint,
  withoutHanSpacing,
} from './evidence-text.js';

import { purchasedProduct } from './review-context.js';

type TextSpan = Extract<ResolvedEvidence, { source: 'review_text' }>;

export function opinionClause(focus: Review, opinion: TextSpan): TextSpan {
  const before = focus.text
    .slice(0, opinion.start)
    .match(/[^，,。！？!?；;\n]*$/u)![0];
  const after = focus.text
    .slice(opinion.end)
    .match(/^[^，,。！？!?；;\n]*/u)![0];
  const start = opinion.start - before.length;
  const end = opinion.end + after.length;
  return { ...opinion, quote: focus.text.slice(start, end), start, end };
}

function literalSpan(review: Review, field: TextSpan['field'], raw: string) {
  const span = locateQuote(review.text, raw, true);
  if (
    typeof span !== 'object' ||
    !isBoundary(review.text, span.start) ||
    !isBoundary(review.text, span.end)
  )
    return;
  return {
    field,
    source: 'review_text' as const,
    review_id: review.review_id,
    ...span,
    quote: review.text.slice(span.start, span.end),
  };
}

// Locate evidence for the extractor's proposed field. Jev decides whether the
// cited words actually support the category, including implicit categories.
function locateAspect(
  candidate: QuadrupleCandidate,
  clause: TextSpan,
  evidence: ResolvedEvidence[],
  categories: string[],
) {
  const raw = candidate.aspect;
  const localRaw = raw && alignedText(clause.quote, raw);
  if (localRaw) {
    if (!candidate.normalized_aspect && categories.includes(raw))
      candidate.normalized_aspect = raw;
    if (
      !groundedValue(
        evidence.filter(
          (e) => e.field === 'aspect' && e.review_id === clause.review_id,
        ),
        raw,
      )
    )
      evidence.push({ ...clause, field: 'aspect' });
    candidate.aspect_resolution = 'explicit';
  } else if (
    !raw &&
    candidate.normalized_aspect &&
    candidate.aspect_resolution !== 'contextual'
  ) {
    if (!evidence.some((e) => e.field === 'aspect'))
      evidence.push({ ...clause, field: 'aspect' });
    candidate.aspect_resolution = 'implicit';
  } else if (!raw && !candidate.normalized_aspect) {
    candidate.aspect_resolution = 'unknown';
  }
}

function applyPurchasedTarget(
  candidate: QuadrupleCandidate,
  focus: Review,
  clause: TextSpan,
  evidence: ResolvedEvidence[],
  titles?: ReadonlyMap<string, ProductTitle>,
) {
  const purchased = purchasedProduct(focus, titles);
  if (!purchased) return;
  const raw = candidate.target;
  const targetEvidence = evidence.filter((item) => item.field === 'target');
  // A comparison elsewhere in the review can coexist with a current-device opinion.
  const mentionsOtherDevice =
    /旧手机|旧机|上一[台部款]|以前的|之前的|原来的|另一[款台部]|那[款台部]|从前买过|之前用的|以前用的|上个手机|上一个手机|我朋友的|不如|比起|对比/u.test(
      clause.quote,
    );
  const namedDevice =
    /(?:[a-z][a-z\s-]*|华为|小米|荣耀|苹果|三星|一加|魅族|红米)\s*\d+(?!\s*(?:GB|TB))/iu.test(
      clause.quote,
    );
  const metadataOnly =
    targetEvidence.length > 0 &&
    targetEvidence.every(
      (e) => e.source === 'review_metadata' && e.review_id === focus.review_id,
    );
  const titleModel = titles?.get(focus.target_hint ?? '');
  const generic =
    raw &&
    (/^(?:这(?:一)?[款台部个]?(?:手机|机器|机子)?|本机|手机)$/u.test(raw) ||
      (titleModel?.brand &&
        [titleModel.brand, titleModel.brand + '手机'].includes(raw)));
  if (
    (!focus.reply_to || /这[款台部]手机|我买的/u.test(focus.text)) &&
    !mentionsOtherDevice &&
    !namedDevice &&
    !candidate.evidence.some(
      (e) => e.field === 'target' && e.review_id !== focus.review_id,
    ) &&
    (!raw ||
      generic ||
      (metadataOnly &&
        purchased.path === 'metadata.purchase_spec' &&
        !alignedText(focus.text, raw)))
  ) {
    for (const old of targetEvidence) evidence.splice(evidence.indexOf(old), 1);
    evidence.push({
      field: 'target',
      source: 'review_metadata',
      review_id: focus.review_id,
      path: purchased.path,
      value: purchased.value,
    });
    candidate.target = purchased.model;
    candidate.normalized_target = purchased.model;
    candidate.target_granularity = 'model';
  }
}

function recoverTarget(
  candidate: QuadrupleCandidate,
  focus: Review,
  evidence: ResolvedEvidence[],
  titles?: ReadonlyMap<string, ProductTitle>,
) {
  const raw = candidate.target;
  const existing = evidence.filter((e) => e.field === 'target');
  if (!raw || groundedValue(existing, raw, 'model', titles)) return;
  const span = literalSpan(focus, 'target', raw);
  const purchased = purchasedProduct(focus, titles);
  const hint = purchased?.value ?? focus.target_hint;
  let replacement: ResolvedEvidence | undefined;
  if (
    span &&
    !/[a-z\d]/i.test(
      (focus.text[span.start - 1] ?? '') + (focus.text[span.end] ?? ''),
    )
  )
    replacement = span;
  else if (hint && modelMatchesHint(raw, hint, titles))
    replacement = {
      field: 'target',
      source: 'review_metadata',
      review_id: focus.review_id,
      path: purchased?.path ?? 'target_hint',
      value: hint,
    };
  if (replacement) {
    for (const old of existing) evidence.splice(evidence.indexOf(old), 1);
    evidence.push(replacement);
  }
}

// A model may repeat a shared predicate for each item in a list. Keep the
// author's actual wording, including the predicate and intervening list items.
function listedOpinion(opinion: string, aspect: string | null, quote: string) {
  if (!aspect) return;
  const item = withoutHanSpacing(aspect);
  const claim = withoutHanSpacing(opinion);
  const predicate = /^(?:优点|缺点|优势|劣势|问题)(?:就是|是|有)/u.exec(
    claim,
  )?.[0];
  if (!predicate || claim !== predicate + item) return;
  const text = withoutHanSpacing(quote);
  const start = text.indexOf(predicate);
  if (start < 0 || text.indexOf(predicate, start + 1) >= 0) return;
  const tail = text
    .slice(start + predicate.length)
    .split(/[。；;！？!?\n]/u)[0]!;
  const list = tail.split(/[，,、]/u);
  const index = list.indexOf(item);
  if (
    index < 1 ||
    !list.slice(0, index + 1).every((s) => /^[\p{Script=Han}]{1,6}$/u.test(s))
  )
    return;
  const length = predicate.length + list.slice(0, index + 1).join('、').length;
  return alignedText(quote, text.slice(start, start + length));
}

// A model sometimes regularizes the word order of a question addressed to
// the reader. The evaluation preceding it must still match in its entirety.
function quotedReaderQuestion(opinion: string, quote: string) {
  const claim = withoutHanSpacing(opinion);
  const tail = /你([看听])不出来吗([?？]?)$/u.exec(claim);
  if (!tail || tail.index === 0) return;
  const sourceForm =
    claim.slice(0, tail.index) + `你${tail[1]}出不来吗${tail[2]}`;
  const span = locateQuote(quote, sourceForm, true);
  if (typeof span === 'object') return quote.slice(span.start, span.end);
}

export function recoverGrounding(
  input: QuadrupleCandidate,
  focus: Review,
  evidence: ResolvedEvidence[],
  categories: string[],
  titles?: ReadonlyMap<string, ProductTitle>,
) {
  const candidate = { ...input };
  recoverTarget(candidate, focus, evidence, titles);
  const focal = evidence.filter(
    (e): e is TextSpan =>
      e.source === 'review_text' && e.review_id === focus.review_id,
  );
  const citesOther = (field: TextSpan['field']) =>
    input.evidence.some(
      (e) => e.field === field && e.review_id !== focus.review_id,
    );
  if (
    !focal.some(
      (e) => e.field === 'opinion' && alignedText(e.quote, candidate.opinion),
    )
  ) {
    for (const e of focal.filter((e) => e.field === 'opinion')) {
      const originalWording =
        quotedReaderQuestion(candidate.opinion, e.quote) ??
        listedOpinion(candidate.opinion, candidate.aspect, e.quote);
      if (originalWording) {
        candidate.opinion = originalWording;
        break;
      }
    }
  }
  const opinionCitation = focal.find(
    (e) =>
      e.field === 'opinion' && alignedText(e.quote, candidate.opinion) !== null,
  );
  const original = literalSpan(focus, 'opinion', candidate.opinion);
  // A short repeated opinion may already be located by this candidate's longer feature citation.
  const aspectCitations = focal.filter((e) => e.field === 'aspect');
  const cited =
    opinionCitation ??
    (!original && aspectCitations.length === 1
      ? aspectCitations[0]
      : undefined);
  const match = cited && locateQuote(cited.quote, candidate.opinion, true);
  const span =
    cited && typeof match === 'object'
      ? {
          ...cited,
          field: 'opinion' as const,
          start: cited.start + match.start,
          end: cited.start + match.end,
          quote: cited.quote.slice(match.start, match.end),
        }
      : original;
  if (!span || (!opinionCitation && citesOther('opinion'))) return candidate;
  if (!opinionCitation) evidence.push(span);
  if (
    !citesOther('sentiment') &&
    !focal.some(
      (e) =>
        e.field === 'sentiment' &&
        (alignedText(e.quote, candidate.opinion) !== null ||
          alignedText(candidate.opinion, e.quote) !== null),
    )
  )
    evidence.push({ ...span, field: 'sentiment' });
  const clause = opinionClause(focus, span);
  locateAspect(candidate, clause, evidence, categories);
  applyPurchasedTarget(candidate, focus, clause, evidence, titles);
  return candidate;
}
