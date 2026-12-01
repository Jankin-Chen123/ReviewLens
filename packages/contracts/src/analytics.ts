import { z } from 'zod';

export const analyticsParametersSchema = z.strictObject({
  algorithm: z.enum(['hdbscan', 'kmeans']).default('hdbscan'),
  min_cluster_size: z.number().int().min(2).default(5),
  min_samples: z.number().int().positive().default(3),
  k: z.number().int().positive().default(2),
  seed: z.literal(42).default(42),
  minimum_samples: z.literal(10).default(10),
  silhouette_max_samples: z.literal(2000).default(2000),
});
export const embeddingTemplateSchema = z.enum(['atos-v1', 'aspect-opinion-v1']);
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const embeddingManifestSchema = z
  .strictObject({
    schema_version: z.literal('1.0.0'),
    embedding_batch_id: z.string().min(1),
    run_id: z.string().min(1),
    quadruple_ids: z.array(z.string().min(1)).min(1),
    input_texts: z.array(z.string().min(1)).min(1),
    template_version: embeddingTemplateSchema,
    provider_id: z.string().min(1),
    model: z.string().min(1),
    reported_model: z.string().min(1),
    reported_version: z.string().min(1),
    dimension: z.number().int().positive(),
    dtype: z.literal('float64-json'),
    normalized: z.literal(false),
    input_hash: hashSchema,
    file_hash: hashSchema,
    artifact_id: z.string().min(1),
  })
  .refine(
    (manifest) => manifest.quadruple_ids.length === manifest.input_texts.length,
    'Input binding mismatch',
  );
export const analyticsInputSchema = z
  .strictObject({
    schema_version: z.literal('1.0.0'),
    run_id: z.string().min(1),
    embedding_batch_ids: z.array(z.string()),
    quadruple_ids: z.array(z.string().min(1)),
    dimension: z.number().int().nonnegative(),
    vectors: z.array(z.array(z.number().finite())),
  })
  .superRefine((input, ctx) => {
    if (
      input.quadruple_ids.length !== input.vectors.length ||
      new Set(input.quadruple_ids).size !== input.quadruple_ids.length
    )
      ctx.addIssue({ code: 'custom', message: 'Invalid vector bindings' });
    if (
      input.vectors.some(
        (vector) =>
          vector.length !== input.dimension ||
          !vector.some((value) => value !== 0),
      )
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid vector dimensions or norm',
      });
  });
const fraction = z.number().finite().min(0).max(1).nullable();
export const analyticsResultSchema = z.strictObject({
  schema_version: z.literal('1.0.0'),
  analysis_version: z.literal('analytics-v1'),
  run_id: z.string(),
  embedding_batch_ids: z.array(z.string()),
  parameters: analyticsParametersSchema,
  implementation: z.strictObject({
    numpy: z.string(),
    scikit_learn: z.string(),
  }),
  input_dimension: z.number().int().nonnegative(),
  normalization: z.literal('l2-float64'),
  clustering_space: z.literal('normalized_high_dimension'),
  clustering_status: z.enum(['skipped', 'completed']),
  clustering_reason: z.string().nullable(),
  projection: z.strictObject({
    method: z.literal('pca'),
    version: z.literal('pca-v1'),
    explained_variance_ratio: z
      .tuple([z.number().finite(), z.number().finite()])
      .nullable(),
    reason: z.string().nullable(),
  }),
  metrics: z.strictObject({
    sample_count: z.number().int().nonnegative(),
    cluster_count: z.number().int().nonnegative(),
    clustered_count: z.number().int().nonnegative(),
    noise_count: z.number().int().nonnegative(),
    skipped_count: z.number().int().nonnegative(),
    cluster_coverage: fraction,
    noise_rate: fraction,
    silhouette: z.number().finite().min(-1).max(1).nullable(),
    silhouette_reason: z.string().nullable(),
    silhouette_sample_count: z.number().int().nonnegative(),
    silhouette_scope: z.literal('non_noise_members'),
  }),
  points: z.array(
    z.strictObject({
      quadruple_id: z.string().min(1),
      cluster_label: z.number().int().min(-1).nullable(),
      is_noise: z.boolean(),
      x: z.number().finite(),
      y: z.number().finite(),
    }),
  ),
  warnings: z.array(z.string()),
});
export type AnalyticsParameters = z.infer<typeof analyticsParametersSchema>;
export type AnalyticsInput = z.infer<typeof analyticsInputSchema>;
export type AnalyticsResult = z.infer<typeof analyticsResultSchema>;
export type EmbeddingManifest = z.infer<typeof embeddingManifestSchema>;
export type EmbeddingTemplate = z.infer<typeof embeddingTemplateSchema>;

const countSummarySchema = z.object({
  opinion_count: z.number(),
  review_count: z.number(),
  user_count: z.number(),
  unknown_user_review_count: z.number(),
});
export const analyticsViewSchema = z.object({
  analytics_id: z.string(),
  run_id: z.string(),
  result: analyticsResultSchema,
  total_counts: countSummarySchema,
  filtered_counts: countSummarySchema,
  facets: z.object({
    has_unknown_target: z.boolean().default(true),
    aspects: z.array(z.string()),
    targets: z.array(z.string()),
  }),
  clusters: z.array(
    countSummarySchema.extend({ cluster_id: z.string(), label: z.number() }),
  ),
  points: z.array(
    z.object({
      quadruple_id: z.string(),
      review_id: z.string(),
      user_id: z.string().nullable(),
      aspect: z.string(),
      target: z.string().nullable(),
      opinion: z.string(),
      sentiment: z.enum(['positive', 'negative', 'neutral']),
      cluster_id: z.string().nullable(),
      cluster_label: z.number().nullable(),
      is_noise: z.boolean(),
      x: z.number(),
      y: z.number(),
    }),
  ),
  aspect_sentiment: z.array(
    z.object({
      aspect: z.string(),
      positive: z.number(),
      negative: z.number(),
      neutral: z.number(),
    }),
  ),
  target_sentiment: z.array(
    z.object({
      target: z.string().nullable(),
      positive: z.number(),
      negative: z.number(),
      neutral: z.number(),
    }),
  ),
});
export type AnalyticsView = z.infer<typeof analyticsViewSchema>;
