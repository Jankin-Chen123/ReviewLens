import { createHash } from 'node:crypto';
import {
  isBoundary,
  withoutHanSpacing,
  locateQuote,
  alignedText,
  groundedValue,
  modelMatchesHint,
} from './evidence-text.js';
import { recoverGrounding, supportsCategory } from './opinion-grounding.js';
import type {
  EvidenceCandidate,
  Quadruple,
  QuadrupleCandidate,
  ResolvedEvidence,
  Review,
} from '@reviewlens/contracts';
import type { AnalysisResources } from './analysis-resources.js';
import { purchasedProduct, type ReviewContext } from './review-context.js';

function resolveEvidence(
  evidence: EvidenceCandidate,
  sources: Map<string, Review>,
  allowHanSpacing: boolean,
): { evidence?: ResolvedEvidence; reason?: string } {
  const review = sources.get(evidence.review_id);
  if (!review) return { reason: 'EVIDENCE_OUTSIDE_CONTEXT' };
  if (evidence.source === 'review_metadata') {
    const value =
      evidence.path === 'target_hint'
        ? review.target_hint
        : review.metadata.purchase_spec;
    return value === evidence.value
      ? { evidence }
      : { reason: 'METADATA_MISMATCH' };
  }
  const { text } = review;
  if (evidence.start !== undefined || evidence.end !== undefined) {
    const { start, end } = evidence;
    if (
      start === undefined ||
      end === undefined ||
      start >= end ||
      end > text.length ||
      !isBoundary(text, start) ||
      !isBoundary(text, end) ||
      text.slice(start, end) !== evidence.quote
    ) {
      if (
        !allowHanSpacing ||
        typeof locateQuote(text, evidence.quote, true) !== 'object'
      )
        return { reason: 'INVALID_EVIDENCE_OFFSETS' };
    } else return { evidence: { ...evidence, start, end } };
  }
  const span = locateQuote(text, evidence.quote, allowHanSpacing);
  if (span === 'missing') return { reason: 'EVIDENCE_QUOTE_MISSING' };
  if (span === 'ambiguous') return { reason: 'AMBIGUOUS_EVIDENCE_QUOTE' };
  const { start, end } = span;
  if (!isBoundary(text, start) || !isBoundary(text, end))
    return { reason: 'INVALID_EVIDENCE_OFFSETS' };
  return {
    evidence: { ...evidence, quote: text.slice(start, end), start, end },
  };
}

/** Checks observable provenance and structure, not semantic truth. Raw candidates are retained by the caller. */
export function validateAtos(
  candidate: QuadrupleCandidate,
  context: ReviewContext,
  resources: AnalysisResources,
  identity: {
    runId: string;
    modelCallId: string;
    index: number;
    promptVersion?: string;
  },
  mode: 'model' | 'annotation' | 'baseline' = 'model',
): Quadruple {
  const reasons: string[] = [];
  const citationErrors: { item: EvidenceCandidate; reason: string }[] = [];
  const evidence: ResolvedEvidence[] = [];
  const sources = new Map(
    [context.focus, ...context.ancestors].map((review) => [
      review.review_id,
      review,
    ]),
  );
  for (const item of candidate.evidence) {
    const result = resolveEvidence(item, sources, mode !== 'annotation');
    if (result.evidence) evidence.push(result.evidence);
    if (result.reason) citationErrors.push({ item, reason: result.reason });
  }
  const byField = (field: ResolvedEvidence['field']) =>
    evidence.filter((item) => item.field === field);
  const focal = (field: ResolvedEvidence['field']) =>
    byField(field).filter(
      (item) =>
        item.source === 'review_text' &&
        item.review_id === context.focus.review_id,
    );
  const align = (text: string, raw: string) =>
    alignedText(text, raw, mode === 'annotation');
  const fromEvidence = (items: ResolvedEvidence[], raw: string | null) =>
    groundedValue(items, raw, mode, context.productTitles);
  if (mode === 'model') {
    candidate = recoverGrounding(
      candidate,
      context.focus,
      evidence,
      resources.taxonomy.aspects,
      reasons,
      context.productTitles,
    );
  }
  const unspecified =
    mode === 'model' &&
    candidate.aspect === null &&
    candidate.normalized_aspect === null;
  const aspectEvidence = byField('aspect');
  if (
    mode === 'model' &&
    candidate.aspect &&
    (['unknown', 'implicit'].includes(candidate.aspect_resolution) ||
      (candidate.aspect_resolution === 'contextual' &&
        !context.ancestors.length))
  ) {
    if (fromEvidence(focal('aspect'), candidate.aspect))
      candidate.aspect_resolution = 'explicit';
    else if (
      fromEvidence(
        aspectEvidence.filter((e) => e.review_id !== context.focus.review_id),
        candidate.aspect,
      )
    )
      candidate.aspect_resolution = 'contextual';
  }
  const aspectSources =
    candidate.aspect_resolution === 'explicit'
      ? focal('aspect')
      : candidate.aspect_resolution === 'contextual'
        ? aspectEvidence.filter(
            (item) =>
              item.source === 'review_text' &&
              item.review_id !== context.focus.review_id,
          )
        : aspectEvidence;
  const groundedAspect = fromEvidence(aspectSources, candidate.aspect);
  const groundedOpinion = fromEvidence(focal('opinion'), candidate.opinion);
  const groundedTarget = fromEvidence(byField('target'), candidate.target);
  if (groundedOpinion === null) reasons.push('OPINION_NOT_IN_FOCUS_EVIDENCE');
  if (
    !focal('sentiment').some(
      (item) =>
        item.source === 'review_text' &&
        (align(item.quote, candidate.opinion) !== null ||
          align(candidate.opinion, item.quote) !== null),
    )
  )
    reasons.push('SENTIMENT_NOT_IN_FOCUS_EVIDENCE');
  if (candidate.aspect_resolution === 'implicit' && !focal('aspect').length)
    reasons.push('IMPLICIT_ASPECT_NOT_IN_FOCUS');
  if (!aspectEvidence.length && !unspecified)
    reasons.push('ASPECT_EVIDENCE_REQUIRED');
  if (
    candidate.aspect !== null &&
    fromEvidence(aspectEvidence, candidate.aspect) === null
  )
    reasons.push('ASPECT_RAW_UNSUPPORTED');
  if (
    candidate.normalized_aspect !== null &&
    !resources.taxonomy.aspects.includes(candidate.normalized_aspect)
  )
    reasons.push('ASPECT_OUTSIDE_TAXONOMY');
  if (
    !unspecified &&
    ((candidate.normalized_aspect === null &&
      !(mode === 'model' && groundedAspect !== null)) ||
      candidate.aspect_resolution === 'unknown')
  )
    reasons.push('ASPECT_UNRESOLVED');
  if (candidate.aspect_resolution === 'implicit' && candidate.aspect !== null)
    reasons.push('IMPLICIT_ASPECT_MUST_HAVE_NULL_RAW');
  if (candidate.aspect_resolution === 'explicit' && groundedAspect === null)
    reasons.push('EXPLICIT_ASPECT_NOT_IN_FOCUS');
  if (
    candidate.aspect_resolution === 'contextual' &&
    groundedAspect === null &&
    !(
      mode === 'model' &&
      candidate.aspect === null &&
      candidate.normalized_aspect &&
      aspectSources.some(
        (e) =>
          e.source === 'review_text' &&
          supportsCategory(candidate.normalized_aspect!, e.quote),
      )
    )
  )
    reasons.push('CONTEXTUAL_ASPECT_NOT_IN_ANCESTOR');
  let normalizedTarget = candidate.normalized_target;
  let targetGranularity = candidate.target_granularity;
  if (candidate.target === null) {
    if (normalizedTarget !== null || targetGranularity !== 'unknown')
      reasons.push('UNKNOWN_TARGET_CONFLICT');
  } else {
    if (groundedTarget === null) reasons.push('TARGET_RAW_UNSUPPORTED');
    const exactAlias = resources.taxonomy.target_aliases.find((entry) =>
      entry.aliases.includes(candidate.target!),
    );
    if (mode !== 'annotation' && groundedTarget !== null) {
      const spacingMatches = resources.taxonomy.target_aliases.filter((entry) =>
        entry.aliases.some(
          (value) =>
            withoutHanSpacing(value) === withoutHanSpacing(groundedTarget),
        ),
      );
      const alias =
        exactAlias ??
        (spacingMatches.length === 1 ? spacingMatches[0] : undefined);
      const purchased = purchasedProduct(context.focus, context.productTitles);
      const metadataModel =
        mode === 'model' &&
        purchased &&
        modelMatchesHint(
          groundedTarget,
          purchased.value,
          context.productTitles,
        ) &&
        byField('target').some(
          (e) =>
            e.source === 'review_metadata' &&
            e.review_id === context.focus.review_id &&
            e.path === purchased.path,
        )
          ? purchased.model
          : null;
      normalizedTarget = alias?.canonical ?? metadataModel;
      targetGranularity =
        alias?.granularity ?? (metadataModel ? 'model' : 'unknown');
    } else if (exactAlias) {
      if (normalizedTarget !== exactAlias.canonical)
        reasons.push('TARGET_NORMALIZATION_CONFLICT');
      if (targetGranularity !== exactAlias.granularity)
        reasons.push('TARGET_GRANULARITY_CONFLICT');
    } else {
      if (normalizedTarget !== null && normalizedTarget !== candidate.target)
        reasons.push('TARGET_NORMALIZATION_UNSUPPORTED');
      reasons.push('TARGET_ALIAS_UNRECOGNIZED');
    }
  }
  for (const { item, reason } of citationErrors) {
    // A bad offset or copied quote can be discarded when the same claim has
    // been independently located in the same author's original text.
    const replaced =
      mode === 'model' &&
      item.source === 'review_text' &&
      item.review_id === context.focus.review_id &&
      [
        'INVALID_EVIDENCE_OFFSETS',
        'EVIDENCE_QUOTE_MISSING',
        'AMBIGUOUS_EVIDENCE_QUOTE',
      ].includes(reason) &&
      (focal(item.field).length > 0 ||
        (reason === 'AMBIGUOUS_EVIDENCE_QUOTE' &&
          item.field === 'target' &&
          groundedTarget !== null &&
          normalizedTarget !== null &&
          byField('target').some(
            (e) =>
              e.source === 'review_metadata' &&
              e.review_id === context.focus.review_id,
          )));
    if (!replaced) reasons.push(reason);
  }
  const unique = [...new Set(reasons)];
  const rejected =
    mode !== 'model' && unique.includes('OPINION_NOT_IN_FOCUS_EVIDENCE');
  return {
    ...candidate,
    aspect: groundedAspect ?? candidate.aspect,
    target: groundedTarget ?? candidate.target,
    opinion: groundedOpinion ?? candidate.opinion,
    normalized_target: normalizedTarget,
    target_granularity: targetGranularity,
    evidence,
    quadruple_id: `quad-${createHash('sha256')
      .update(
        JSON.stringify([
          identity.runId,
          context.focus.review_id,
          identity.index,
        ]),
      )
      .digest('hex')
      .slice(0, 24)}`,
    run_id: identity.runId,
    review_id: context.focus.review_id,
    context_review_ids: context.ancestors.map((review) => review.review_id),
    status: rejected ? 'rejected' : unique.length ? 'needs_review' : 'accepted',
    review_reasons: unique,
    prompt_version: identity.promptVersion ?? 'extract-v3',
    model_call_id: identity.modelCallId,
  };
}
