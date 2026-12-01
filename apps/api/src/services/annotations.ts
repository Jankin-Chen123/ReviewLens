import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  annotationUnitSchema,
  classificationCandidateSchema,
  quadrupleCandidateSchema,
  type AnnotationAnswer,
  type AnnotationSet,
  type AnnotationUnit,
  type Review,
  type SaveAnnotation,
} from '@reviewlens/contracts';
import { projectRoot } from '../config/environment.js';
import { datasetReviews } from '../repositories/analysis.js';
import { sha256 } from '../repositories/artifacts.js';
import {
  loadAnalysisResources,
  type AnalysisResources,
} from './analysis-resources.js';
import {
  buildReviewContext,
  normalizeReviewText,
  type ReviewContext,
} from './review-context.js';
import { validateAtos } from './validate-atos.js';

export class AnnotationError extends Error {
  constructor(
    public code: string,
    public status = 409,
    public details: string[] = [],
  ) {
    super(code);
  }
}
type SetRow = {
  set_id: string;
  dataset_id: string;
  name: string;
  purpose: 'development' | 'test';
  version: number;
  resources_json: string;
  guidelines_text: string;
  guidelines_hash: string;
  taxonomy_hash: string;
  created_at: string;
};
function setRow(db: Database.Database, id: string) {
  const row = db
    .prepare('SELECT * FROM annotation_sets WHERE set_id=?')
    .get(id) as SetRow | undefined;
  if (!row) throw new AnnotationError('ANNOTATION_SET_NOT_FOUND', 404);
  return row;
}
export function annotationSet(
  db: Database.Database,
  id: string,
): AnnotationSet {
  const row = setRow(db, id);
  const dataset = db
    .prepare('SELECT is_mock FROM datasets WHERE dataset_id=?')
    .get(row.dataset_id) as { is_mock: number };
  const counts = db
    .prepare(
      "SELECT COUNT(*) n,SUM(status='reviewed') reviewed FROM annotation_units WHERE set_id=?",
    )
    .get(id) as { n: number; reviewed: number | null };
  const freeze = db
    .prepare('SELECT summary_json FROM annotation_freezes WHERE set_id=?')
    .get(id) as { summary_json: string } | undefined;
  return {
    set_id: id,
    dataset_id: row.dataset_id,
    name: row.name,
    purpose: row.purpose,
    is_mock: !!dataset.is_mock,
    version: row.version,
    created_at: row.created_at,
    unit_count: counts.n,
    reviewed_count: counts.reviewed ?? 0,
    guidelines_hash: row.guidelines_hash,
    taxonomy_hash: row.taxonomy_hash,
    frozen: freeze ? JSON.parse(freeze.summary_json) : null,
  };
}
export function annotationUnits(db: Database.Database, setId: string) {
  setRow(db, setId);
  return (
    db
      .prepare(
        'SELECT payload_json FROM annotation_units WHERE set_id=? ORDER BY rowid',
      )
      .all(setId) as { payload_json: string }[]
  ).map((row) => annotationUnitSchema.parse(JSON.parse(row.payload_json)));
}
function getUnit(db: Database.Database, id: string) {
  const row = db
    .prepare('SELECT payload_json FROM annotation_units WHERE unit_id=?')
    .get(id) as { payload_json: string } | undefined;
  if (!row) throw new AnnotationError('ANNOTATION_NOT_FOUND', 404);
  return annotationUnitSchema.parse(JSON.parse(row.payload_json));
}
export function annotationDetail(db: Database.Database, id: string) {
  const unit = getUnit(db, id);
  const set = annotationSet(db, unit.set_id);
  const row = setRow(db, set.set_id);
  const reviews = datasetReviews(db, set.dataset_id);
  const focus = reviews.find((review) => review.review_id === unit.review_id);
  if (!focus) throw new AnnotationError('ANNOTATION_SOURCE_MISSING');
  const context = buildReviewContext(
    focus,
    new Map(reviews.map((review) => [review.review_id, review])),
  );
  const resources = JSON.parse(row.resources_json) as AnalysisResources;
  const pick = (review: Review) => ({
    review_id: review.review_id,
    user_id: review.user_id,
    text: review.text,
    target_hint: review.target_hint,
  });
  return {
    unit,
    set,
    focus: pick(focus),
    context: context.ancestors.map(pick),
    warnings: context.warnings,
    aspects: resources.taxonomy.aspects,
    targets: resources.taxonomy.target_aliases.map((alias) => alias.canonical),
  };
}
export function createAnnotationSet(
  db: Database.Database,
  input: {
    dataset_id: string;
    name: string;
    purpose: 'development' | 'test';
    review_ids?: string[];
    idempotency_key: string;
  },
) {
  const dataset = db
    .prepare('SELECT dataset_id FROM datasets WHERE dataset_id=?')
    .get(input.dataset_id);
  if (!dataset) throw new AnnotationError('DATASET_NOT_FOUND', 404);
  const all = datasetReviews(db, input.dataset_id);
  const chosen = new Set(
    input.review_ids ?? all.map((review) => review.review_id),
  );
  if (
    !chosen.size ||
    chosen.size !== (input.review_ids?.length ?? all.length) ||
    [...chosen].some((id) => !all.some((review) => review.review_id === id))
  )
    throw new AnnotationError('INVALID_ANNOTATION_SELECTION', 400);
  const reviews = all.filter((review) => chosen.has(review.review_id));
  const requestHash = sha256(
    JSON.stringify({
      ...input,
      review_ids: reviews.map((review) => review.review_id),
      idempotency_key: undefined,
    }),
  );
  const old = db
    .prepare(
      'SELECT set_id,request_hash FROM annotation_sets WHERE idempotency_key=?',
    )
    .get(input.idempotency_key) as
    { set_id: string; request_hash: string } | undefined;
  if (old) {
    if (old.request_hash !== requestHash)
      throw new AnnotationError('ANNOTATION_IDEMPOTENCY_CONFLICT');
    return { set: annotationSet(db, old.set_id), reused: true };
  }
  const id = randomUUID();
  const now = new Date().toISOString();
  const resources = loadAnalysisResources();
  const guidelines = readFileSync(
    join(projectRoot, 'docs/annotation-evaluation.md'),
    'utf8',
  );
  db.transaction(() => {
    db.prepare(
      'INSERT INTO annotation_sets(set_id,dataset_id,name,purpose,resources_json,guidelines_text,guidelines_hash,taxonomy_hash,idempotency_key,request_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      id,
      input.dataset_id,
      input.name,
      input.purpose,
      JSON.stringify(resources),
      guidelines,
      sha256(guidelines),
      sha256(JSON.stringify(resources.taxonomy)),
      input.idempotency_key,
      requestHash,
      now,
    );
    for (const review of reviews) {
      const unit: AnnotationUnit = {
        unit_id: randomUUID(),
        set_id: id,
        review_id: review.review_id,
        version: 0,
        status: 'draft',
        actor: null,
        reviewed_by: null,
        updated_at: now,
        notes: '',
        annotation_assisted: false,
        answer: null,
      };
      db.prepare(
        'INSERT INTO annotation_units(unit_id,set_id,review_id,payload_json) VALUES(?,?,?,?)',
      ).run(unit.unit_id, id, review.review_id, JSON.stringify(unit));
    }
  })();
  return { set: annotationSet(db, id), reused: false };
}
export const whitespaceKey = (value: string | null) =>
  value === null ? null : value.replace(/\s+/gu, ' ').trim();
export function validateHumanAnswer(
  answer: AnnotationAnswer,
  context: ReviewContext,
  resources: AnalysisResources,
) {
  const issues: string[] = [];
  if (
    !classificationCandidateSchema.safeParse({
      is_effective: answer.is_effective,
      labels: answer.labels,
      reason: answer.reason,
    }).success
  )
    issues.push('CLASSIFICATION_INCOMPLETE');
  if (answer.is_effective !== answer.quadruples.length > 0)
    issues.push('EFFECTIVE_OPINION_COUNT_MISMATCH');
  if (
    answer.is_effective &&
    !answer.labels.some((label) =>
      ['experience', 'defect', 'request'].includes(label),
    )
  )
    issues.push('EFFECTIVE_LABEL_REQUIRED');
  if (
    !answer.is_effective &&
    answer.labels.some((label) =>
      ['experience', 'defect', 'request'].includes(label),
    )
  )
    issues.push('INEFFECTIVE_LABEL_CONFLICT');
  const keys = new Set<string>();
  answer.quadruples.forEach((opinion, index) => {
    const { context_dependent: dependent, ...raw } = opinion;
    const candidate = quadrupleCandidateSchema.safeParse(raw);
    if (!candidate.success) {
      issues.push(`OPINION_${index + 1}_INCOMPLETE`);
      return;
    }
    const checked = validateAtos(
      candidate.data,
      context,
      resources,
      {
        runId: 'human-annotation',
        modelCallId: 'human',
        index,
      },
      'annotation',
    );
    const reasons = checked.review_reasons.filter(
      (reason) =>
        !(
          reason === 'TARGET_ALIAS_UNRECOGNIZED' &&
          opinion.normalized_target === opinion.target &&
          opinion.target_granularity !== 'unknown'
        ),
    );
    issues.push(...reasons.map((reason) => `OPINION_${index + 1}_${reason}`));
    if (
      !dependent &&
      opinion.evidence.some(
        (evidence) => evidence.review_id !== context.focus.review_id,
      )
    )
      issues.push(`OPINION_${index + 1}_CONTEXT_FLAG_REQUIRED`);
    const key = JSON.stringify([
      whitespaceKey(opinion.aspect),
      whitespaceKey(opinion.target),
      whitespaceKey(opinion.opinion),
      opinion.sentiment,
    ]);
    if (keys.has(key)) issues.push(`OPINION_${index + 1}_DUPLICATE_GOLD`);
    keys.add(key);
  });
  return [...new Set(issues)];
}
export function saveAnnotation(
  db: Database.Database,
  id: string,
  input: SaveAnnotation,
) {
  return db.transaction(() => {
    const old = getUnit(db, id);
    const set = annotationSet(db, old.set_id);
    if (set.frozen) throw new AnnotationError('ANNOTATION_FROZEN');
    if (old.version !== input.expected_version)
      throw new AnnotationError('ANNOTATION_VERSION_CONFLICT');
    if (input.status === 'reviewed') {
      const row = setRow(db, set.set_id);
      const reviews = datasetReviews(db, set.dataset_id);
      const focus = reviews.find(
        (review) => review.review_id === old.review_id,
      )!;
      const issues = validateHumanAnswer(
        input.answer,
        buildReviewContext(
          focus,
          new Map(reviews.map((review) => [review.review_id, review])),
        ),
        JSON.parse(row.resources_json),
      );
      if (issues.length)
        throw new AnnotationError('ANNOTATION_REVIEW_INVALID', 422, issues);
    }
    const next: AnnotationUnit = {
      ...old,
      version: old.version + 1,
      status: input.status,
      actor: input.actor,
      reviewed_by: input.status === 'reviewed' ? input.actor : null,
      updated_at: new Date().toISOString(),
      notes: input.notes,
      annotation_assisted: old.annotation_assisted || input.annotation_assisted,
      answer:
        input.status === 'reviewed'
          ? {
              ...input.answer,
              quadruples: input.answer.quadruples.map((opinion) => ({
                ...opinion,
                aspect: opinion.aspect?.trim() ?? null,
                target: opinion.target?.trim() ?? null,
                opinion: opinion.opinion.trim(),
                normalized_aspect: opinion.normalized_aspect?.trim() ?? null,
                normalized_target: opinion.normalized_target?.trim() ?? null,
              })),
            }
          : input.answer,
    };
    db.prepare(
      'UPDATE annotation_units SET version=?,status=?,payload_json=? WHERE unit_id=?',
    ).run(next.version, next.status, JSON.stringify(next), id);
    db.prepare(
      'INSERT INTO annotation_revisions(unit_id,version,payload_json) VALUES(?,?,?)',
    ).run(id, next.version, JSON.stringify(next));
    db.prepare(
      'UPDATE annotation_sets SET version=version+1 WHERE set_id=?',
    ).run(set.set_id);
    return next;
  })();
}
export type FrozenSnapshot = {
  schema_version: 'annotation-freeze-v1';
  set_id: string;
  dataset_id: string;
  purpose: 'development' | 'test';
  is_mock: boolean;
  dataset_hash: string;
  guidelines_hash: string;
  guidelines_text: string;
  taxonomy_hash: string;
  resources: AnalysisResources;
  created_at: string;
  reviewer: string;
  units: {
    unit: AnnotationUnit;
    focus: Review;
    context: Review[];
    context_warnings: string[];
    source_hash: string;
  }[];
};
export function splitOverlap(
  db: Database.Database,
  set: AnnotationSet,
  reviews: Review[],
  units: AnnotationUnit[],
) {
  const issues = new Set<string>();
  const ids = new Set(units.map((unit) => unit.review_id));
  const texts = new Set(
    reviews
      .filter((review) => ids.has(review.review_id))
      .map((review) => normalizeReviewText(review.text))
      .filter(Boolean),
  );
  const users = new Set(
    reviews
      .filter((review) => ids.has(review.review_id))
      .flatMap((review) => (review.user_id ? [review.user_id] : [])),
  );
  // Connected replies and declared threads remain together, including unseen ancestors.
  const roots = new Map(
    reviews.map((review) => [review.review_id, review.review_id]),
  );
  const root = (id: string): string => {
    let value = id;
    while (roots.get(value) !== value) value = roots.get(value)!;
    return value;
  };
  const union = (a: string, b: string) => {
    if (roots.has(a) && roots.has(b)) roots.set(root(a), root(b));
  };
  const threads = new Map<string, string>();
  for (const review of reviews) {
    if (review.reply_to) union(review.review_id, review.reply_to);
    if (review.thread_id) {
      const prior = threads.get(review.thread_id);
      if (prior) union(prior, review.review_id);
      threads.set(review.thread_id, review.review_id);
    }
  }
  const components = new Set([...ids].map(root));
  const others = db
    .prepare(
      'SELECT set_id,dataset_id FROM annotation_sets WHERE purpose!=? AND set_id!=?',
    )
    .all(set.purpose, set.set_id) as { set_id: string; dataset_id: string }[];
  for (const other of others) {
    const otherIds = new Set(
      annotationUnits(db, other.set_id).map((unit) => unit.review_id),
    );
    const otherReviews = datasetReviews(db, other.dataset_id).filter((review) =>
      otherIds.has(review.review_id),
    );
    if (
      otherReviews.some((review) => texts.has(normalizeReviewText(review.text)))
    )
      issues.add('DUPLICATE_TEXT_ACROSS_SPLITS');
    if (other.dataset_id === set.dataset_id) {
      if (otherReviews.some((review) => components.has(root(review.review_id))))
        issues.add('THREAD_ACROSS_SPLITS');
      if (
        otherReviews.some(
          (review) => review.user_id !== null && users.has(review.user_id),
        )
      )
        issues.add('SHARED_USER_ACROSS_SPLITS');
    }
  }
  return [...issues];
}
export function freezeAnnotationSet(
  db: Database.Database,
  id: string,
  input: { expected_version: number; reviewer: string },
) {
  return db.transaction(() => {
    const set = annotationSet(db, id);
    if (set.frozen) return set.frozen;
    if (set.version !== input.expected_version)
      throw new AnnotationError('ANNOTATION_SET_VERSION_CONFLICT');
    const row = setRow(db, id);
    const units = annotationUnits(db, id);
    if (
      units.some(
        (unit) =>
          unit.status !== 'reviewed' || !unit.answer || !unit.reviewed_by,
      )
    )
      throw new AnnotationError('ANNOTATION_NOT_ALL_REVIEWED');
    const reviews = datasetReviews(db, set.dataset_id);
    const byId = new Map(reviews.map((review) => [review.review_id, review]));
    const resources = JSON.parse(row.resources_json) as AnalysisResources;
    const overlap = splitOverlap(db, set, reviews, units);
    if (overlap.some((issue) => issue !== 'SHARED_USER_ACROSS_SPLITS'))
      throw new AnnotationError('ANNOTATION_SPLIT_OVERLAP', 409, overlap);
    const snapshot: FrozenSnapshot = {
      schema_version: 'annotation-freeze-v1',
      set_id: id,
      dataset_id: set.dataset_id,
      purpose: set.purpose,
      is_mock: set.is_mock,
      dataset_hash: (
        db
          .prepare('SELECT source_hash FROM datasets WHERE dataset_id=?')
          .get(set.dataset_id) as { source_hash: string }
      ).source_hash,
      guidelines_hash: row.guidelines_hash,
      guidelines_text: row.guidelines_text,
      taxonomy_hash: row.taxonomy_hash,
      resources,
      created_at: new Date().toISOString(),
      reviewer: input.reviewer,
      units: units.map((unit) => {
        const focus = byId.get(unit.review_id);
        if (!focus) throw new AnnotationError('ANNOTATION_SOURCE_MISSING');
        const context = buildReviewContext(focus, byId);
        const issues = validateHumanAnswer(unit.answer!, context, resources);
        if (issues.length)
          throw new AnnotationError('ANNOTATION_REVIEW_INVALID', 422, issues);
        return {
          unit,
          focus,
          context: context.ancestors,
          context_warnings: context.warnings,
          source_hash: sha256(
            JSON.stringify({ focus, context: context.ancestors }),
          ),
        };
      }),
    };
    const eligibleReasons = [
      ...(set.is_mock ? ['SYNTHETIC_INPUT'] : []),
      ...(set.purpose !== 'test' ? ['DEVELOPMENT_SET'] : []),
      ...(units.filter((unit) => unit.answer!.is_effective).length < 200
        ? ['FEWER_THAN_200_EFFECTIVE_REVIEWS']
        : []),
      ...(units.some((unit) => unit.annotation_assisted)
        ? ['ASSISTED_ANNOTATION']
        : []),
      ...overlap,
    ];
    const payload = JSON.stringify(snapshot);
    const summary = {
      freeze_id: randomUUID(),
      sha256: sha256(payload),
      created_at: snapshot.created_at,
      effective_review_count: units.filter((unit) => unit.answer!.is_effective)
        .length,
      formal_eligible: eligibleReasons.length === 0,
      eligibility_reasons: eligibleReasons,
    };
    db.prepare(
      'INSERT INTO annotation_freezes(freeze_id,set_id,sha256,payload_json,summary_json,created_at) VALUES(?,?,?,?,?,?)',
    ).run(
      summary.freeze_id,
      id,
      summary.sha256,
      payload,
      JSON.stringify(summary),
      summary.created_at,
    );
    return summary;
  })();
}
