import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { spacePointSchema, type SpaceFilters } from '@reviewlens/contracts';
import { projectRoot } from '../config/environment.js';
import { nearestPoints } from './opinion-space.js';

const exampleSchema = z.object({
  is_mock: z.literal(true),
  vector_source: z.literal('synthetic-vectors-v1'),
  points: z.array(spacePointSchema),
  vectors: z.array(z.array(z.number().finite())),
  details: z.record(
    z.string(),
    z.object({
      text: z.string(),
      highlights: z.array(z.object({ start: z.number(), end: z.number() })),
      context: z.array(z.string()),
    }),
  ),
});
const example = exampleSchema.parse(
  JSON.parse(
    readFileSync(join(projectRoot, 'data/mock/opinion-space.json'), 'utf8'),
  ),
);
export function exampleSpace(filters: SpaceFilters = {}) {
  return {
    analytics_id: 'example',
    available: true,
    message: null,
    points: example.points.filter(
      (point) =>
        (!filters.aspect || point.aspect === filters.aspect) &&
        (!filters.target || point.target === filters.target) &&
        (!filters.sentiment || point.sentiment === filters.sentiment) &&
        (!filters.cluster_id || point.cluster_id === filters.cluster_id) &&
        filters.noise !== 'only',
    ),
  };
}
export function exampleDetail(id: string) {
  return example.details[id];
}
export function exampleNeighbors(id: string, filters: SpaceFilters) {
  const points = exampleSpace(filters).points;
  if (!points.some((point) => point.quadruple_id === id)) return null;
  return {
    available: true,
    items: nearestPoints(
      points,
      example.points.map((point) => point.quadruple_id),
      example.vectors,
      id,
    ),
  };
}
