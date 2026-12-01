import { z } from 'zod';
import { quadrupleCandidateSchema, runSummarySchema } from './analysis.js';
import { scoreSchema } from './evaluations.js';
export * from './analysis.js';
export * from './analytics.js';
export * from './narratives.js';
export * from './exports.js';
export * from './annotations.js';
export * from './evaluations.js';
export * from './opinion-space.js';
export * from './product-model.js';
export * from './jd-collection.js';

export const schemaVersion = '1.0.0' as const;
export const environmentToolInputSchema = z.strictObject({
  run_id: z.string().min(1),
});
export const environmentToolJsonSchema = z.toJSONSchema(
  environmentToolInputSchema,
);
const idSchema = z.string().min(1);
const timestampSchema = z.iso.datetime({ offset: true }).nullable();

export const datasetMetadataSchema = z.strictObject({
  name: z.string().trim().min(1),
  source: z.string().trim().min(1),
  is_mock: z.boolean(),
  collected_at: timestampSchema.default(null),
});

export const reviewSchema = z.strictObject({
  review_id: idSchema,
  user_id: idSchema.nullable().default(null),
  text: z.string(),
  target_hint: z.string().nullable().default(null),
  created_at: timestampSchema.default(null),
  reply_to: idSchema.nullable().default(null),
  thread_id: idSchema.nullable().default(null),
  source_url: z.url().nullable().default(null),
  metadata: z.record(z.string(), z.json()).default({}),
});

export const reviewFileSchema = z.strictObject({
  schema_version: z.literal(schemaVersion),
  dataset: datasetMetadataSchema,
  reviews: z.array(reviewSchema).min(1).max(2000),
});

export const testOpinionSchema = quadrupleCandidateSchema.pick({
  aspect: true,
  target: true,
  opinion: true,
  sentiment: true,
});
export const answeredTestFileSchema = reviewFileSchema.extend({
  context_reviews: z.array(reviewSchema).max(2000).optional(),
  reviews: z
    .array(reviewSchema.extend({ answer: z.array(testOpinionSchema) }))
    .min(1)
    .max(2000),
});
export const testSetSummarySchema = z.object({
  dataset_id: z.string(),
  name: z.string(),
  review_count: z.number(),
  answer_count: z.number(),
  is_mock: z.boolean(),
});
const testMatchingRuleSchema = z.enum(['strict-v1', 'diaasq-compact-v1']);
export type TestMatchingRule = z.infer<typeof testMatchingRuleSchema>;
export const testScoreSchema = z.object({
  matching_rule: testMatchingRuleSchema.default('strict-v1'),
  score: scoreSchema,
  differences: z.array(
    z.object({
      review_id: z.string(),
      text: z.string(),
      status: z.string(),
      missed: z.array(testOpinionSchema),
      extra: z.array(testOpinionSchema),
    }),
  ),
});
export const testSetDetailSchema = testSetSummarySchema.extend({
  run: runSummarySchema.nullable(),
  report: testScoreSchema.nullable(),
});
export type TestSetDetail = z.infer<typeof testSetDetailSchema>;
export type TestOpinion = z.infer<typeof testOpinionSchema>;

export const capabilitySchema = z.object({
  status: z.enum([
    'not_configured',
    'invalid',
    'unverified',
    'available',
    'failed',
  ]),
  missing_fields: z.array(z.string()),
  invalid_fields: z.array(z.string()),
  checked_at: z.string().nullable().optional(),
  error_code: z.string().nullable().optional(),
});
export const capabilityCheckRequestSchema = z.strictObject({
  services: z
    .array(z.enum(['llm', 'embedding']))
    .min(1)
    .max(2)
    .default(['llm', 'embedding']),
});
export const capabilitiesSchema = z.object({
  llm: capabilitySchema,
  embedding: capabilitySchema,
});
export type Review = z.infer<typeof reviewSchema>;
export type DatasetMetadata = z.infer<typeof datasetMetadataSchema>;
export type Capabilities = z.infer<typeof capabilitiesSchema>;

export const previewRequestSchema = z.strictObject({
  format: z.enum(['json', 'jsonl']),
  content: z.string(),
  dataset: datasetMetadataSchema.optional(),
});
export const importRequestSchema = z.strictObject({
  preview_token: idSchema,
  policy: z.enum(['strict', 'skip_invalid']).default('strict'),
});
export const importIssueSchema = z.object({
  line: z.number().int().positive().nullable(),
  record_index: z.number().int().positive().nullable(),
  review_id: idSchema.nullable(),
  code: z.string(),
  message: z.string(),
});
export const importPreviewSchema = z.object({
  source_hash: z.string(),
  dataset: datasetMetadataSchema.nullable(),
  total_records: z.number().int(),
  accepted_count: z.number().int(),
  rejected_count: z.number().int(),
  duplicate_count: z.number().int(),
  errors: z.array(importIssueSchema),
  warnings: z.array(importIssueSchema),
  fatal: z.boolean(),
  source_rows: z.array(
    z.object({
      review_id: idSchema,
      line: z.number().int().nullable(),
      record_index: z.number().int(),
    }),
  ),
  reviews: z.array(reviewSchema),
});
export const previewResponseSchema = importPreviewSchema.extend({
  preview_token: idSchema.nullable(),
  expires_at: z.string().nullable(),
});
export const datasetSummarySchema = datasetMetadataSchema.extend({
  dataset_id: idSchema,
  latest_run_id: idSchema.nullish(),
  source_hash: z.string(),
  import_policy: z.string(),
  created_at: z.string(),
  review_count: z.number(),
  import_report_json: z.string(),
});
export const datasetListSchema = z.object({
  items: z.array(datasetSummarySchema),
  total: z.number(),
  page: z.number(),
  page_size: z.number(),
});
export const reviewListSchema = z.object({
  items: z.array(
    reviewSchema.extend({ import_warnings: z.array(importIssueSchema) }),
  ),
  total: z.number(),
  page: z.number(),
  page_size: z.number(),
});
export type ImportPreview = z.infer<typeof importPreviewSchema>;
export type ImportIssue = z.infer<typeof importIssueSchema>;

export const contractJsonSchema = z.toJSONSchema(reviewFileSchema);
