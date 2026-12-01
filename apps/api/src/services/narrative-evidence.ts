import type Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  classificationSchema,
  narrativeCandidateSchema,
  quadrupleSchema,
  type NarrativeCandidate,
  type NarrativeResult,
  type Quadruple,
  type Review,
} from '@reviewlens/contracts';
import { datasetReviews, runById } from '../repositories/analysis.js';
import { sha256 } from '../repositories/artifacts.js';
import { projectRoot } from '../config/environment.js';
import { analyticsView } from './analytics-view.js';

export type NarrativeEvidence = {
  quad: Quadruple;
  review: Review;
  labels: string[];
};
export type NarrativeUnit = {
  unitKey: string;
  runId: string;
  datasetId: string;
  scope: NarrativeResult['scope'];
  userId: string | null;
  reviewId: string | null;
  clusterId: string | null;
  reviews: Review[];
  evidence: NarrativeEvidence[];
};
export function narrativeResources() {
  const system =
    readFileSync(join(projectRoot, 'prompts/narrative-v1.md'), 'utf8') +
    '\nJSON Schema:\n' +
    JSON.stringify(z.toJSONSchema(narrativeCandidateSchema));
  return { system, hash: sha256(system) };
}
export function narrativeCounts(items: NarrativeEvidence[]) {
  const reviews = new Map(
    items.map((item) => [item.review.review_id, item.review]),
  );
  return {
    opinion_count: items.length,
    review_count: reviews.size,
    user_count: new Set(
      [...reviews.values()].flatMap((review) =>
        review.user_id === null ? [] : [review.user_id],
      ),
    ).size,
    unknown_user_review_count: [...reviews.values()].filter(
      (review) => review.user_id === null,
    ).length,
    positive_count: items.filter((item) => item.quad.sentiment === 'positive')
      .length,
    negative_count: items.filter((item) => item.quad.sentiment === 'negative')
      .length,
    neutral_count: items.filter((item) => item.quad.sentiment === 'neutral')
      .length,
    request_opinion_count: items.filter((item) =>
      item.labels.includes('request'),
    ).length,
  };
}
export function loadNarrativeEvidence(db: Database.Database, runId: string) {
  const run = runById(db, runId);
  if (!run) throw new Error('RUN_NOT_FOUND');
  const config = JSON.parse(run.config_json) as { review_ids: string[] };
  const selected = new Set(config.review_ids);
  const reviews = datasetReviews(db, run.dataset_id).filter((review) =>
    selected.has(review.review_id),
  );
  const byReview = new Map(reviews.map((review) => [review.review_id, review]));
  const evidence = (
    db
      .prepare(
        "SELECT q.payload_json,c.payload_json AS classification_json FROM quadruples q JOIN reviews r ON r.dataset_id=? AND r.review_id=q.review_id LEFT JOIN classifications c ON c.run_id=q.run_id AND c.review_id=q.review_id WHERE q.run_id=? AND q.status='accepted' ORDER BY r.rowid,q.quadruple_id",
      )
      .all(run.dataset_id, runId) as {
      payload_json: string;
      classification_json: string | null;
    }[]
  ).map((row) => {
    const quad = quadrupleSchema.parse(JSON.parse(row.payload_json));
    const review = byReview.get(quad.review_id);
    if (!review || quad.run_id !== runId)
      throw new Error('NARRATIVE_EVIDENCE_OUTSIDE_RUN');
    return {
      quad,
      review,
      labels: row.classification_json
        ? classificationSchema.parse(JSON.parse(row.classification_json)).labels
        : [],
    };
  });
  return { run, reviews, evidence };
}
export function buildNarrativeUnits(db: Database.Database, runId: string) {
  const { run, reviews, evidence } = loadNarrativeEvidence(db, runId);
  const units: NarrativeUnit[] = [];
  const add = (
    scope: NarrativeResult['scope'],
    identity: string | null,
    scopeReviews: Review[],
    scopeEvidence: NarrativeEvidence[],
  ) =>
    units.push({
      unitKey: sha256(JSON.stringify([scope, identity])),
      runId,
      datasetId: run.dataset_id,
      scope,
      userId: scope === 'user' ? identity : null,
      reviewId: scope === 'comment' ? identity : null,
      clusterId: scope === 'cluster' ? identity : null,
      reviews: scopeReviews,
      evidence: scopeEvidence,
    });
  add('group', null, reviews, evidence);
  const users = new Map<string, Review[]>();
  for (const review of reviews) {
    if (review.user_id === null) {
      add(
        'comment',
        review.review_id,
        [review],
        evidence.filter((item) => item.quad.review_id === review.review_id),
      );
    } else {
      const rows = users.get(review.user_id) ?? [];
      rows.push(review);
      users.set(review.user_id, rows);
    }
  }
  for (const [user, rows] of users) {
    const ids = new Set(rows.map((row) => row.review_id));
    add(
      'user',
      user,
      rows,
      evidence.filter((item) => ids.has(item.quad.review_id)),
    );
  }
  const analytics = analyticsView(db, runId);
  for (const cluster of analytics?.clusters ?? []) {
    const ids = new Set(
      analytics!.points
        .filter((point) => point.cluster_id === cluster.cluster_id)
        .map((point) => point.quadruple_id),
    );
    const members = evidence.filter((item) => ids.has(item.quad.quadruple_id));
    const reviewIds = new Set(members.map((item) => item.review.review_id));
    add(
      'cluster',
      cluster.cluster_id,
      reviews.filter((review) => reviewIds.has(review.review_id)),
      members,
    );
  }
  return units;
}
export function sampleNarrativeEvidence(unit: NarrativeUnit) {
  const selected: NarrativeEvidence[] = [];
  const seen = new Set<string>();
  const signatures = new Set<string>();
  const render = (item: NarrativeEvidence) => ({
    quadruple_id: item.quad.quadruple_id,
    review_id: item.review.review_id,
    user_id: item.review.user_id,
    text: item.review.text,
    opinion: item.quad.opinion,
    normalized_aspect: item.quad.normalized_aspect,
    normalized_target: item.quad.normalized_target,
    sentiment: item.quad.sentiment,
    labels: item.labels,
  });
  let bytes = 0;
  const add = (item: NarrativeEvidence) => {
    if (seen.has(item.quad.quadruple_id) || selected.length >= 24) return;
    const size = Buffer.byteLength(JSON.stringify(render(item)), 'utf8');
    if (bytes + size > 48000) return;
    selected.push(item);
    seen.add(item.quad.quadruple_id);
    bytes += size;
  };
  for (const item of unit.evidence) {
    const signature = JSON.stringify([
      item.quad.normalized_aspect,
      item.quad.sentiment,
      item.labels.includes('request'),
    ]);
    if (!signatures.has(signature)) {
      add(item);
      signatures.add(signature);
    }
  }
  const reviews = new Set<string>();
  for (const item of unit.evidence) {
    if (!reviews.has(item.review.review_id)) {
      add(item);
      reviews.add(item.review.review_id);
    }
  }
  for (const item of unit.evidence) add(item);
  return {
    evidence: selected,
    input: {
      scope: unit.scope,
      scope_counts: narrativeCounts(unit.evidence),
      available_evidence_count: unit.evidence.length,
      provided_evidence_count: selected.length,
      sampling:
        selected.length === unit.evidence.length
          ? 'all'
          : 'representative_subset',
      evidence: selected.map(render),
    },
  };
}
export function narrativeBase(
  unit: NarrativeUnit,
  provided: number,
): NarrativeResult {
  const dated = unit.reviews
    .flatMap((review) => (review.created_at ? [review.created_at] : []))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const count = narrativeCounts(unit.evidence);
  return {
    narrative_id: `narrative-${sha256(JSON.stringify([unit.runId, unit.unitKey])).slice(0, 32)}`,
    run_id: unit.runId,
    dataset_id: unit.datasetId,
    unit_key: unit.unitKey,
    scope: unit.scope,
    user_id: unit.userId,
    review_id: unit.reviewId,
    cluster_id: unit.clusterId,
    status: 'no_evidence',
    reasons: [],
    title:
      unit.scope === 'user'
        ? '本人评论证据'
        : unit.scope === 'comment'
          ? '身份未知的评论摘要'
          : unit.scope === 'cluster'
            ? '主题成员证据'
            : '群体评论证据',
    review_count: unit.reviews.length,
    time_range: dated.length ? { start: dated[0]!, end: dated.at(-1)! } : null,
    unknown_time_review_count: unit.reviews.length - dated.length,
    evidence_level:
      count.review_count === 0
        ? 'none'
        : count.review_count === 1
          ? 'single_review'
          : 'multiple_reviews',
    scope_counts: count,
    available_evidence_count: unit.evidence.length,
    provided_evidence_count: provided,
    sampling:
      provided === unit.evidence.length ? 'all' : 'representative_subset',
    statements: [],
    prompt_version: 'narrative-v1',
    model_call_id: null,
    created_at: new Date().toISOString(),
  };
}
export function validateNarrative(
  candidate: NarrativeCandidate,
  unit: NarrativeUnit,
  provided: NarrativeEvidence[],
) {
  const providedIds = new Set(provided.map((item) => item.quad.quadruple_id));
  const map = new Map(
    unit.evidence
      .filter((item) => providedIds.has(item.quad.quadruple_id))
      .map((item) => [item.quad.quadruple_id, item]),
  );
  const errors: string[] = [];
  const statements: NarrativeResult['statements'] = [];
  const aspects = new Set(
    provided
      .map((item) => item.quad.normalized_aspect)
      .filter((value) => value !== null),
  );
  if (
    new Set(candidate.focus_aspects).size !== candidate.focus_aspects.length ||
    candidate.focus_aspects.some((value) => !aspects.has(value))
  )
    errors.push('NARRATIVE_ASPECT_OUTSIDE_EVIDENCE');
  const seenStatements = new Set<string>();
  for (const statement of candidate.statements) {
    const fragments: NarrativeResult['statements'][number]['fragments'] = [];
    const supports = new Map<string, NarrativeEvidence>();
    const seen = new Set<string>();
    for (const fragment of statement.fragments) {
      const item = map.get(fragment.quadruple_id);
      if (!item) {
        errors.push('NARRATIVE_REFERENCE_OUTSIDE_SCOPE');
        continue;
      }
      if (
        unit.scope === 'user' &&
        (item.review.user_id === null || item.review.user_id !== unit.userId)
      ) {
        errors.push('NARRATIVE_SPEAKER_MISMATCH');
        continue;
      }
      if (unit.scope === 'comment' && item.review.review_id !== unit.reviewId) {
        errors.push('NARRATIVE_COMMENT_MISMATCH');
        continue;
      }
      if (
        (statement.kind === 'satisfaction' &&
          item.quad.sentiment !== 'positive') ||
        (statement.kind === 'pain' && item.quad.sentiment !== 'negative') ||
        (statement.kind === 'request' && !item.labels.includes('request'))
      ) {
        errors.push('NARRATIVE_KIND_EVIDENCE_MISMATCH');
        continue;
      }
      const start = item.review.text.indexOf(fragment.quote);
      if (start < 0) {
        errors.push('NARRATIVE_QUOTE_NOT_IN_FOCAL_TEXT');
        continue;
      }
      if (start !== item.review.text.lastIndexOf(fragment.quote)) {
        errors.push('NARRATIVE_AMBIGUOUS_QUOTE');
        continue;
      }
      const end = start + fragment.quote.length;
      const high = (i: number) => {
        const c = item.review.text.charCodeAt(i);
        return c >= 0xd800 && c <= 0xdbff;
      };
      const low = (i: number) => {
        const c = item.review.text.charCodeAt(i);
        return c >= 0xdc00 && c <= 0xdfff;
      };
      if (
        !fragment.quote.trim() ||
        (low(start) && high(start - 1)) ||
        (high(end - 1) && low(end))
      ) {
        errors.push('NARRATIVE_INVALID_QUOTE_BOUNDARY');
        continue;
      }
      const key = JSON.stringify([fragment.quadruple_id, fragment.quote]);
      if (seen.has(key)) {
        errors.push('NARRATIVE_DUPLICATE_FRAGMENT');
        continue;
      }
      seen.add(key);
      supports.set(item.quad.quadruple_id, item);
      fragments.push({
        quadruple_id: item.quad.quadruple_id,
        review_id: item.review.review_id,
        user_id: item.review.user_id,
        quote: fragment.quote,
        start,
        end: start + fragment.quote.length,
      });
    }
    const signature = JSON.stringify([statement.kind, [...seen].sort()]);
    if (seenStatements.has(signature))
      errors.push('NARRATIVE_DUPLICATE_STATEMENT');
    seenStatements.add(signature);
    statements.push({
      statement_id: `statement-${sha256(JSON.stringify([unit.unitKey, signature])).slice(0, 24)}`,
      kind: statement.kind,
      text: [...new Set(fragments.map((item) => item.quote))].join('；'),
      evidence_quadruple_ids: [...supports.keys()],
      fragments,
      support_counts: narrativeCounts([...supports.values()]),
    });
  }
  return {
    errors: [...new Set(errors)],
    statements,
    titleAspects: candidate.focus_aspects.join('／'),
  };
}
