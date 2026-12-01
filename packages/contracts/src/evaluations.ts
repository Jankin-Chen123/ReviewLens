import { z } from 'zod';
import { extractionVariantSchema } from './analysis.js';
export const predictionPolicySchema = z.enum([
  'accepted_product',
  'raw_structured_unvalidated',
]);
export const createEvaluationSchema = z.strictObject({
  freeze_id: z.string().min(1),
  run_id: z.string().min(1),
  idempotency_key: z.string().min(1).max(200),
  prediction_policy: predictionPolicySchema.default('accepted_product'),
});
export const scoreSchema = z.object({
  tp: z.number(),
  fp: z.number(),
  fn: z.number(),
  precision: z.number(),
  recall: z.number(),
  f1: z.number(),
  meaningful: z.boolean(),
  reasons: z.array(z.string()),
});
export const evaluationSchema = z.object({
  evaluation_id: z.string(),
  freeze_id: z.string(),
  run_id: z.string(),
  created_at: z.string(),
  is_mock: z.boolean(),
  simulated: z.boolean(),
  formal_eligible: z.boolean(),
  eligibility_reasons: z.array(z.string()),
  scorer_version: z.enum(['atos-score-v1', 'atos-score-v2']),
  extraction_variant: extractionVariantSchema.default('validated'),
  prediction_policy: predictionPolicySchema.default('accepted_product'),
  scorer_hash: z.string(),
  freeze_hash: z.string(),
  prediction_hash: z.string(),
  strict: scoreSchema,
  normalized: scoreSchema,
  coverage: z.object({
    total_reviews: z.number(),
    effective_reviews: z.number(),
    processed_reviews: z.number(),
    accepted_reviews: z.number(),
    failed_reviews: z.number(),
    needs_review_reviews: z.number(),
    unprocessed_reviews: z.number(),
    accepted_prediction_count: z.number(),
    withheld_prediction_count: z.number(),
    processing_rate: z.number(),
    usable_output_rate: z.number(),
    scored_prediction_count: z.number().optional(),
    scored_review_count: z.number().optional(),
  }),
  classification: z.object({
    validity: scoreSchema,
    correct_count: z.number(),
    missing_count: z.number(),
    accuracy: z.number(),
    labels: z.array(z.object({ label: z.string(), score: scoreSchema })),
    macro_label_f1: z.number(),
  }),
  groups: z.array(
    z.object({
      group: z.string(),
      review_count: z.number(),
      strict: scoreSchema,
    }),
  ),
  errors: z.array(
    z.object({
      review_id: z.string(),
      processing_status: z.string(),
      gold_count: z.number(),
      prediction_count: z.number(),
      strict: scoreSchema,
      normalized: scoreSchema,
      false_positives: z.array(z.unknown()),
      false_negatives: z.array(z.unknown()),
    }),
  ),
  provenance: z.record(z.string(), z.unknown()),
});
export type Evaluation = z.infer<typeof evaluationSchema>;
