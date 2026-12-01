import {
  productExtractionInputSchema,
  type Quadruple,
} from '@reviewlens/contracts';
import type { ReviewAnalysis } from './analyze-review.js';
import type { AnalysisResources } from './analysis-resources.js';
import type { ReviewContext } from './review-context.js';
import { validateAtos } from './validate-atos.js';

// Resolved records omit invalid citations. Replay the corresponding raw
// candidate so that a previously discarded citation cannot vanish on replay.
export function recheckOpinion(
  quad: Quadruple,
  calls: ReviewAnalysis['raw_extractions'],
  context: ReviewContext,
  resources: AnalysisResources,
) {
  if (quad.human_review || quad.judgment_call_id) return quad;
  const call = calls.find((item) => item.model_call_id === quad.model_call_id);
  const output = productExtractionInputSchema.safeParse(call?.output);
  if (!output.success) return quad;
  const compact = (text: string | null) =>
    text?.replace(/(?<=\p{Script=Han})[ \t]+|[ \t]+(?=\p{Script=Han})/gu, '');
  const matches = output.data.quadruples.filter(
    (item) =>
      compact(item.opinion) === compact(quad.opinion) &&
      compact(item.target) === compact(quad.target) &&
      compact(item.aspect) === compact(quad.aspect) &&
      item.normalized_aspect === quad.normalized_aspect &&
      item.sentiment === quad.sentiment,
  );
  if (matches.length !== 1) return quad;
  const checked = validateAtos(matches[0]!, context, resources, {
    runId: quad.run_id,
    modelCallId: quad.model_call_id,
    promptVersion: quad.prompt_version,
    index: 0,
  });
  return { ...checked, quadruple_id: quad.quadruple_id };
}
