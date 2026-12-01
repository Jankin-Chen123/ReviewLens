import { productTitleSchema } from './product-model.js';
import { z } from 'zod';
import {
  analyticsParametersSchema,
  embeddingTemplateSchema,
} from './analytics.js';

export const contentLabelSchema = z.enum([
  'defect',
  'request',
  'experience',
  'advertisement',
  'invalid',
  'irrelevant',
]);
export const sentimentSchema = z.enum(['positive', 'negative', 'neutral']);
export const aspectResolutionSchema = z.enum([
  'explicit',
  'contextual',
  'implicit',
  'unknown',
]);
export const targetGranularitySchema = z.enum([
  'model',
  'series',
  'brand',
  'unknown',
]);
export const classificationCandidateSchema = z.strictObject({
  is_effective: z.boolean(),
  labels: z
    .array(contentLabelSchema)
    .min(1)
    .max(6)
    .refine(
      (labels) => new Set(labels).size === labels.length,
      'Duplicate labels',
    ),
  reason: z.string().trim().min(1).max(1200),
});
const fieldSchema = z.enum(['aspect', 'target', 'opinion', 'sentiment']);
const textEvidenceShape = {
  field: fieldSchema,
  source: z.literal('review_text'),
  review_id: z.string().min(1),
  quote: z.string().min(1).max(8000),
};
export const textEvidenceCandidateSchema = z.strictObject({
  ...textEvidenceShape,
  start: z.number().int().nonnegative().optional(),
  end: z.number().int().positive().optional(),
});
export const metadataEvidenceSchema = z.strictObject({
  field: z.literal('target'),
  source: z.literal('review_metadata'),
  review_id: z.string().min(1),
  path: z.enum(['target_hint', 'metadata.purchase_spec']),
  value: z.string().min(1),
});
export const evidenceCandidateSchema = z.discriminatedUnion('source', [
  textEvidenceCandidateSchema,
  metadataEvidenceSchema,
]);
export const resolvedEvidenceSchema = z.discriminatedUnion('source', [
  z.strictObject({
    ...textEvidenceShape,
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
  }),
  metadataEvidenceSchema,
]);
export const quadrupleCandidateSchema = z.strictObject({
  aspect: z.string().trim().min(1).nullable(),
  target: z.string().trim().min(1).nullable(),
  opinion: z.string().trim().min(1).max(8000),
  sentiment: sentimentSchema,
  normalized_aspect: z.string().trim().min(1).nullable(),
  normalized_target: z.string().trim().min(1).nullable(),
  aspect_resolution: aspectResolutionSchema,
  target_granularity: targetGranularitySchema,
  evidence: z.array(evidenceCandidateSchema).min(1).max(24),
});
export const extractionCandidateSchema = z.strictObject({
  quadruples: z.array(quadrupleCandidateSchema).max(20),
  reason: z.string().max(1200),
});
// A model may omit citation tags. Product validation must still ground every
// assertion it publishes against the original review.
export const productExtractionInputSchema = extractionCandidateSchema.extend({
  quadruples: z
    .array(
      quadrupleCandidateSchema.extend({
        normalized_target: z
          .string()
          .trim()
          .nullable()
          .overwrite((value) => value || null),
        evidence: z.array(evidenceCandidateSchema).max(24).default([]),
      }),
    )
    .max(20),
});
export const quadrupleSchema = quadrupleCandidateSchema
  .omit({ evidence: true })
  .extend({
    quadruple_id: z.string().min(1),
    run_id: z.string().min(1),
    review_id: z.string().min(1),
    evidence: z.array(resolvedEvidenceSchema),
    context_review_ids: z.array(z.string()),
    status: z.enum(['accepted', 'needs_review', 'rejected']),
    review_reasons: z.array(z.string()),
    human_review: z
      .object({
        confirmed_at: z.iso.datetime(),
        decision: z.enum(['accepted', 'rejected']).optional(),
        previous_reasons: z.array(z.string()),
      })
      .optional(),
    prompt_version: z.string(),
    model_call_id: z.string(),
    judgment_call_id: z.string().optional(),
  });
export const classificationSchema = classificationCandidateSchema.extend({
  run_id: z.string(),
  review_id: z.string(),
  normalized_text: z.string(),
  duplicate_group_id: z.string().nullable(),
  context_review_ids: z.array(z.string()),
  warnings: z.array(z.string()),
  status: z.enum(['accepted', 'needs_review', 'failed']),
  prompt_version: z.string(),
  model_call_id: z.string().nullable(),
});
export type ClassificationCandidate = z.infer<
  typeof classificationCandidateSchema
>;
export type Classification = z.infer<typeof classificationSchema>;
export type QuadrupleCandidate = z.infer<typeof quadrupleCandidateSchema>;
export type Quadruple = z.infer<typeof quadrupleSchema>;
export type EvidenceCandidate = z.infer<typeof evidenceCandidateSchema>;
export type ResolvedEvidence = z.infer<typeof resolvedEvidenceSchema>;

export const extractionVariantSchema = z.enum([
  'validated',
  'focus_only',
  'context_direct',
]);
export type ExtractionVariant = z.infer<typeof extractionVariantSchema>;
export const createRunSchema = z.strictObject({
  dataset_id: z.string().min(1),
  review_ids: z.array(z.string().min(1)).min(1).max(2000).optional(),
  idempotency_key: z.string().min(1).max(200),
  scope: z.literal('analysis').default('analysis'),
  extraction_variant: z.literal('validated').default('validated'),
  source_run_id: z.string().min(1).optional(),
  embedding_template: embeddingTemplateSchema.default('atos-v1'),
  analytics_parameters: analyticsParametersSchema.default(() =>
    analyticsParametersSchema.parse({}),
  ),
});
export const createBenchmarkRunSchema = createRunSchema
  .pick({ dataset_id: true, review_ids: true, idempotency_key: true })
  .extend({
    scope: z.literal('extraction').default('extraction'),
    extraction_variant: extractionVariantSchema,
  });

export const runSummarySchema = z.object({
  run_id: z.string(),
  dataset_id: z.string(),
  dataset_name: z.string(),
  is_mock: z.boolean(),
  simulated: z.boolean(),
  scope: z.enum(['extraction', 'clustering', 'analysis']),
  extraction_variant: extractionVariantSchema.default('validated'),
  source_run_id: z.string().nullable(),
  analytics_id: z.string().nullable(),
  status: z.enum([
    'queued',
    'running',
    'completed',
    'completed_with_issues',
    'failed',
    'cancelled',
    'interrupted',
  ]),
  created_at: z.string(),
  updated_at: z.string(),
  error_code: z.string().nullable(),
  agent_settled: z.boolean(),
  selected_count: z.number(),
  dataset_review_count: z.number(),
  processed_count: z.number(),
  accepted_count: z.number(),
  needs_review_count: z.number(),
  failed_count: z.number(),
  effective_review_count: z.number(),
  quadruple_count: z.number(),
  accepted_quadruple_count: z.number(),
  model_call_count: z.number(),
  narrative_call_count: z.number(),
  narrative_count: z.number(),
  narrative_issue_count: z.number(),
  estimated_cost: z.null(),
});
export const analysisItemSchema = z.object({
  review_id: z.string(),
  status: z.enum(['accepted', 'needs_review', 'failed']),
  reasons: z.array(z.string()),
  classification: classificationSchema.nullable(),
  quadruples: z.array(quadrupleSchema),
});
export const analysisDetailSchema = analysisItemSchema.extend({
  product_title_fields: productTitleSchema.optional(),
  focus: z.object({
    review_id: z.string(),
    user_id: z.string().nullable(),
    text: z.string(),
    target_hint: z.string().nullable(),
  }),
  context: z.array(
    z.object({
      review_id: z.string(),
      user_id: z.string().nullable(),
      text: z.string(),
      target_hint: z.string().nullable(),
    }),
  ),
});
export const quadrupleQuerySchema = z.strictObject({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(200).default(50),
  aspect: z.string().min(1).max(8000).optional(),
  target: z.string().min(1).max(8000).optional(),
  sentiment: sentimentSchema.optional(),
  status: quadrupleSchema.shape.status.optional(),
  review_status: analysisItemSchema.shape.status.optional(),
});
export const quadrupleListItemSchema = quadrupleSchema.extend({
  review_status: analysisItemSchema.shape.status,
});
export const quadrupleListSchema = z.strictObject({
  items: z.array(quadrupleListItemSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  page_size: z.number().int().positive().max(200),
});
export type QuadrupleQuery = z.infer<typeof quadrupleQuerySchema>;
export type RunSummary = z.infer<typeof runSummarySchema>;
export type AnalysisItem = z.infer<typeof analysisItemSchema>;
export type AnalysisDetail = z.infer<typeof analysisDetailSchema>;
