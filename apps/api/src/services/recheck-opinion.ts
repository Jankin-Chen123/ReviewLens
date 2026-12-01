import {
  productExtractionInputSchema,
  type Quadruple,
} from '@reviewlens/contracts';
import type { ReviewAnalysis } from './analyze-review.js';
import {
  opinionRepairVersion,
  opinionRepairSchema,
  type AnalysisResources,
} from './analysis-resources.js';
import type { ReviewContext } from './review-context.js';
import { validateAtos } from './validate-atos.js';

// Resolved records omit invalid citations. Replay the corresponding raw
// candidate so that a previously discarded citation cannot vanish on replay.
export function prepareArchivedOpinion(
  quad: Quadruple,
  calls: ReviewAnalysis['raw_extractions'],
  context: ReviewContext,
  resources: AnalysisResources,
) {
  if (quad.human_review) return quad;
  const call = calls.find((item) => item.model_call_id === quad.model_call_id);
  const schema =
    quad.prompt_version === opinionRepairVersion
      ? opinionRepairSchema
      : productExtractionInputSchema;
  const output = schema.safeParse(call?.output);

  const compact = (text: string | null) =>
    text?.replace(/(?<=\p{Script=Han})[ \t]+|[ \t]+(?=\p{Script=Han})/gu, '');
  const matches = output.data?.quadruples.filter(
    (item) =>
      compact(item.opinion) === compact(quad.opinion) &&
      compact(item.target) === compact(quad.target) &&
      compact(item.aspect) === compact(quad.aspect) &&
      item.normalized_aspect === quad.normalized_aspect &&
      item.sentiment === quad.sentiment,
  );
  const original = matches?.length === 1 ? matches[0]! : quad;
  const candidate = { ...original } as typeof original & {
    repair_index?: number;
  };
  delete candidate.repair_index;
  const checked = validateAtos(candidate, context, resources, {
    runId: quad.run_id,
    modelCallId: quad.model_call_id,
    promptVersion: quad.prompt_version,
    index: 0,
  });
  if (original === quad) {
    // Resolved archives may have discarded a bad source span. Keep these
    // issues when the original candidate cannot be recovered unambiguously.
    for (const reason of quad.review_reasons) {
      if (
        [
          'EVIDENCE_OUTSIDE_CONTEXT',
          'INVALID_EVIDENCE_OFFSETS',
          'EVIDENCE_QUOTE_MISSING',
          'AMBIGUOUS_EVIDENCE_QUOTE',
          'METADATA_MISMATCH',
        ].includes(reason) &&
        !checked.review_reasons.includes(reason)
      )
        checked.review_reasons.push(reason);
    }
  }
  if (quad.status === 'needs_review' && !checked.review_reasons.length)
    checked.review_reasons.push(...quad.review_reasons);
  return {
    ...checked,
    status: checked.review_reasons.length
      ? ('needs_review' as const)
      : checked.status,
    quadruple_id: quad.quadruple_id,
  };
}
