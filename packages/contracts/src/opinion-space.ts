import { z } from 'zod';
import { analyticsViewSchema } from './analytics.js';

export const spaceFiltersSchema = z.object({
  aspect: z.string().optional(),
  target: z.string().optional(),
  sentiment: z.enum(['positive', 'negative', 'neutral']).optional(),
  cluster_id: z.string().optional(),
  noise: z.enum(['only', 'exclude']).optional(),
});
export const spaceProjectionSchema = z.object({
  version: z.literal('pca-3d-v1'),
  points: z.array(
    z.object({
      quadruple_id: z.string().min(1),
      x: z.number().finite(),
      y: z.number().finite(),
      z: z.number().finite(),
    }),
  ),
});
export const spacePointSchema = analyticsViewSchema.shape.points.element.extend(
  {
    z: z.number().finite(),
  },
);
export const opinionSpaceSchema = z.object({
  analytics_id: z.string(),
  available: z.boolean(),
  message: z.string().nullable(),
  points: z.array(spacePointSchema),
});
export const spaceNeighborsSchema = z.object({
  available: z.boolean(),
  items: z.array(spacePointSchema).max(3),
});
export type SpacePoint = z.infer<typeof spacePointSchema>;
export type OpinionSpace = z.infer<typeof opinionSpaceSchema>;
export type SpaceFilters = z.infer<typeof spaceFiltersSchema>;
