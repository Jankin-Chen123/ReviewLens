import { z } from 'zod';
import {
  aspectResolutionSchema,
  contentLabelSchema,
  resolvedEvidenceSchema,
  sentimentSchema,
  targetGranularitySchema,
} from './analysis.js';
export const createAnnotationSetSchema = z.strictObject({
  dataset_id: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  purpose: z.enum(['development', 'test']),
  review_ids: z.array(z.string().min(1)).min(1).max(2000).optional(),
  idempotency_key: z.string().min(1).max(200),
});
// Drafts may be incomplete; review/freeze performs the stricter evidence checks.
export const annotationOpinionSchema = z.strictObject({
  aspect: z.string().max(8000).nullable(),
  target: z.string().max(8000).nullable(),
  opinion: z.string().max(8000),
  sentiment: sentimentSchema,
  normalized_aspect: z.string().max(200).nullable(),
  normalized_target: z.string().max(200).nullable(),
  aspect_resolution: aspectResolutionSchema,
  target_granularity: targetGranularitySchema,
  evidence: z.array(resolvedEvidenceSchema).max(24),
  context_dependent: z.boolean(),
});
export const annotationAnswerSchema = z.strictObject({
  is_effective: z.boolean(),
  labels: z.array(contentLabelSchema).max(6),
  reason: z.string().max(1200),
  quadruples: z.array(annotationOpinionSchema).max(20),
});
export const saveAnnotationSchema = z.strictObject({
  expected_version: z.number().int().nonnegative(),
  actor: z.string().trim().min(1).max(100),
  status: z.enum(['draft', 'discussion', 'reviewed']),
  notes: z.string().max(4000),
  annotation_assisted: z.boolean(),
  answer: annotationAnswerSchema,
});
export const annotationUnitSchema = z.object({
  unit_id: z.string(),
  set_id: z.string(),
  review_id: z.string(),
  version: z.number().int(),
  status: z.enum(['draft', 'discussion', 'reviewed']),
  actor: z.string().nullable(),
  reviewed_by: z.string().nullable(),
  updated_at: z.string(),
  notes: z.string(),
  annotation_assisted: z.boolean(),
  answer: annotationAnswerSchema.nullable(),
});
export const freezeSummarySchema = z.object({
  freeze_id: z.string(),
  sha256: z.string(),
  created_at: z.string(),
  effective_review_count: z.number(),
  formal_eligible: z.boolean(),
  eligibility_reasons: z.array(z.string()),
});
export const annotationSetSchema = z.object({
  set_id: z.string(),
  dataset_id: z.string(),
  name: z.string(),
  purpose: z.enum(['development', 'test']),
  is_mock: z.boolean(),
  version: z.number().int(),
  created_at: z.string(),
  unit_count: z.number(),
  reviewed_count: z.number(),
  guidelines_hash: z.string(),
  taxonomy_hash: z.string(),
  frozen: freezeSummarySchema.nullable(),
});
export const annotationSetListSchema = z.object({
  items: z.array(annotationSetSchema),
});
export const annotationUnitListSchema = z.object({
  items: z.array(annotationUnitSchema),
  total: z.number(),
  page: z.number(),
  page_size: z.number(),
});
export const annotationDetailSchema = z.object({
  unit: annotationUnitSchema,
  set: annotationSetSchema,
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
  warnings: z.array(z.string()),
  aspects: z.array(z.string()),
  targets: z.array(z.string()),
});
export type AnnotationAnswer = z.infer<typeof annotationAnswerSchema>;
export type AnnotationUnit = z.infer<typeof annotationUnitSchema>;
export type AnnotationSet = z.infer<typeof annotationSetSchema>;
export type AnnotationDetail = z.infer<typeof annotationDetailSchema>;
export type SaveAnnotation = z.infer<typeof saveAnnotationSchema>;
