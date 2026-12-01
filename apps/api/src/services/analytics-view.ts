import type Database from 'better-sqlite3';
import {
  analyticsResultSchema,
  productModelLabel,
  quadrupleSchema,
  reviewSchema,
  type AnalyticsView,
} from '@reviewlens/contracts';
import { purchasedProduct } from './review-context.js';
import { runProductTitles } from './product-titles.js';
import { readArtifact } from '../repositories/artifacts.js';
type Point = AnalyticsView['points'][number];
function counts(points: Point[]) {
  return {
    opinion_count: points.length,
    review_count: new Set(points.map((point) => point.review_id)).size,
    user_count: new Set(
      points.flatMap((point) => (point.user_id ? [point.user_id] : [])),
    ).size,
    unknown_user_review_count: new Set(
      points.filter((point) => !point.user_id).map((point) => point.review_id),
    ).size,
  };
}
export function analyticsView(
  db: Database.Database,
  runId: string,
  filters: {
    aspect?: string;
    target?: string;
    sentiment?: 'positive' | 'negative' | 'neutral';
    cluster_id?: string;
    noise?: 'only' | 'exclude';
  } = {},
  analyticsId?: string,
) {
  const row = db
    .prepare(
      'SELECT * FROM analytics_results WHERE run_id=? AND (? IS NULL OR analytics_id=?) ORDER BY created_at DESC,analytics_id LIMIT 1',
    )
    .get(runId, analyticsId ?? null, analyticsId ?? null) as
    { analytics_id: string; result_artifact_id: string } | undefined;
  if (!row) return null;
  const result = analyticsResultSchema.parse(
    readArtifact(db, row.result_artifact_id).data,
  );
  const quads = (
    db
      .prepare(
        'SELECT q.payload_json,r.payload_json AS review_json FROM quadruples q JOIN runs n ON n.run_id=q.run_id JOIN reviews r ON r.dataset_id=n.dataset_id AND r.review_id=q.review_id WHERE q.run_id=?',
      )
      .all(runId) as { payload_json: string; review_json: string }[]
  ).map((item) => ({
    quad: quadrupleSchema.parse(JSON.parse(item.payload_json)),
    review: reviewSchema.parse(JSON.parse(item.review_json)),
  }));
  const products = runProductTitles(db, runId);
  const map = new Map(quads.map((item) => [item.quad.quadruple_id, item]));
  const all: Point[] = result.points.map((point) => {
    const item = map.get(point.quadruple_id);
    if (!item || item.quad.status !== 'accepted')
      throw new Error('ANALYTICS_EVIDENCE_SCOPE_MISMATCH');
    const product = products.get(item.review.target_hint ?? '');
    return {
      ...point,
      review_id: item.quad.review_id,
      user_id: item.review.user_id,
      aspect: item.quad.normalized_aspect ?? '未知功能',
      target:
        purchasedProduct(item.review, products)?.model ??
        (product
          ? null
          : (productModelLabel(item.review.target_hint) ??
            productModelLabel(
              item.quad.normalized_target ?? item.quad.target,
            ))),
      opinion: item.quad.opinion,
      sentiment: item.quad.sentiment,
      cluster_id:
        point.cluster_label !== null && point.cluster_label >= 0
          ? `${row.analytics_id}:cluster-${point.cluster_label}`
          : null,
    };
  });
  const points = all.filter(
    (point) =>
      (!filters.aspect || point.aspect === filters.aspect) &&
      (!filters.target || (point.target ?? '__unknown__') === filters.target) &&
      (!filters.sentiment || point.sentiment === filters.sentiment) &&
      (!filters.cluster_id || point.cluster_id === filters.cluster_id) &&
      (!filters.noise ||
        (filters.noise === 'only' ? point.is_noise : !point.is_noise)),
  );
  const labels = [
    ...new Set(
      all.flatMap((point) =>
        point.cluster_label !== null && point.cluster_label >= 0
          ? [point.cluster_label]
          : [],
      ),
    ),
  ].sort((a, b) => a - b);
  const aspectSentiment = new Map<
    string,
    { aspect: string; positive: number; negative: number; neutral: number }
  >();
  const targetSentiment = new Map<
    string,
    {
      target: string | null;
      positive: number;
      negative: number;
      neutral: number;
    }
  >();
  for (const point of points) {
    const aspect = aspectSentiment.get(point.aspect) ?? {
      aspect: point.aspect,
      positive: 0,
      negative: 0,
      neutral: 0,
    };
    aspect[point.sentiment]++;
    aspectSentiment.set(point.aspect, aspect);
    const targetKey = point.target ?? '__unknown__';
    const target = targetSentiment.get(targetKey) ?? {
      target: point.target,
      positive: 0,
      negative: 0,
      neutral: 0,
    };
    target[point.sentiment]++;
    targetSentiment.set(targetKey, target);
  }
  return {
    analytics_id: row.analytics_id,
    run_id: runId,
    result,
    total_counts: counts(all),
    filtered_counts: counts(points),
    facets: {
      has_unknown_target: all.some((point) => point.target === null),
      aspects: [...new Set(all.map((point) => point.aspect))].sort(),
      targets: [
        ...new Set(
          all.flatMap((point) => (point.target ? [point.target] : [])),
        ),
      ].sort(),
    },
    clusters: labels.map((label) => ({
      cluster_id: `${row.analytics_id}:cluster-${label}`,
      label,
      ...counts(points.filter((point) => point.cluster_label === label)),
    })),
    points,
    aspect_sentiment: [...aspectSentiment.values()].sort((a, b) =>
      a.aspect.localeCompare(b.aspect, 'zh'),
    ),
    target_sentiment: [...targetSentiment.values()].sort((a, b) =>
      (a.target ?? '').localeCompare(b.target ?? '', 'zh'),
    ),
  };
}
