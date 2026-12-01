import { z } from 'zod';

export const statementKindSchema = z.enum([
  'scenario',
  'concern',
  'satisfaction',
  'pain',
  'request',
]);
export const narrativeCandidateSchema = z.strictObject({
  focus_aspects: z.array(z.string().min(1)).max(8),
  statements: z
    .array(
      z.strictObject({
        kind: statementKindSchema,
        fragments: z
          .array(
            z.strictObject({
              quadruple_id: z.string().min(1),
              quote: z.string().min(1).max(600),
            }),
          )
          .min(1)
          .max(8),
      }),
    )
    .max(12),
});
export const narrativeCountsSchema = z.object({
  opinion_count: z.number().int().nonnegative(),
  review_count: z.number().int().nonnegative(),
  user_count: z.number().int().nonnegative(),
  unknown_user_review_count: z.number().int().nonnegative(),
  positive_count: z.number().int().nonnegative(),
  negative_count: z.number().int().nonnegative(),
  neutral_count: z.number().int().nonnegative(),
  request_opinion_count: z.number().int().nonnegative(),
});
export const narrativeResultSchema = z.object({
  narrative_id: z.string(),
  run_id: z.string(),
  dataset_id: z.string(),
  unit_key: z.string(),
  scope: z.enum(['user', 'comment', 'group', 'cluster']),
  user_id: z.string().nullable(),
  review_id: z.string().nullable(),
  cluster_id: z.string().nullable(),
  status: z.enum(['accepted', 'needs_review', 'failed', 'no_evidence']),
  reasons: z.array(z.string()),
  title: z.string(),
  review_count: z.number().int().nonnegative(),
  time_range: z.object({ start: z.string(), end: z.string() }).nullable(),
  unknown_time_review_count: z.number().int().nonnegative(),
  evidence_level: z.enum(['none', 'single_review', 'multiple_reviews']),
  scope_counts: narrativeCountsSchema,
  available_evidence_count: z.number().int().nonnegative(),
  provided_evidence_count: z.number().int().nonnegative(),
  sampling: z.enum(['all', 'representative_subset']),
  statements: z.array(
    z.object({
      statement_id: z.string(),
      kind: statementKindSchema,
      text: z.string(),
      evidence_quadruple_ids: z.array(z.string()),
      fragments: z.array(
        z.object({
          quadruple_id: z.string(),
          review_id: z.string(),
          user_id: z.string().nullable(),
          quote: z.string(),
          start: z.number().int().nonnegative(),
          end: z.number().int().positive(),
        }),
      ),
      support_counts: narrativeCountsSchema,
    }),
  ),
  prompt_version: z.literal('narrative-v1'),
  model_call_id: z.string().nullable(),
  created_at: z.string(),
});
export const narrativeListSchema = z.object({
  items: z.array(narrativeResultSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  page_size: z.number().int().positive(),
});
export type NarrativeCandidate = z.infer<typeof narrativeCandidateSchema>;
export type NarrativeResult = z.infer<typeof narrativeResultSchema>;

const audienceQuoteSchema = z.object({
  review_id: z.string(),
  quadruple_id: z.string(),
  quote: z.string(),
});
const mentionedTopicSchema = z.object({
  name: z.string(),
  review_count: z.number().int().positive(),
});
const audienceFeedbackSchema = z.array(
  z.object({
    kind: z.enum(['request', 'pain', 'satisfaction']),
    review_count: z.number().int().positive(),
    examples: z.array(audienceQuoteSchema),
  }),
);
export const audienceOverviewSchema = z.object({
  review_count: z.number().int().nonnegative(),
  topics: z.array(mentionedTopicSchema),
  scenes: z.array(
    z.object({
      name: z.string(),
      review_count: z.number().int().positive(),
      topics: z.array(mentionedTopicSchema),
      examples: z.array(audienceQuoteSchema),
      feedback: audienceFeedbackSchema.optional(),
    }),
  ),
  feedback: audienceFeedbackSchema,
});
export type AudienceOverview = z.infer<typeof audienceOverviewSchema>;
