import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import {
  classificationSchema,
  quadrupleSchema,
  reviewSchema,
  type AnnotationAnswer,
} from '@reviewlens/contracts';
import { openDatabase } from '../repositories/database.js';
import { saveReviewAnalysis } from '../repositories/analysis.js';
import { sha256 } from '../repositories/artifacts.js';
import { registerAnnotationRoutes } from '../routes/annotations.js';
import {
  AnnotationError,
  annotationDetail,
  annotationSet,
  annotationUnits,
  createAnnotationSet,
  freezeAnnotationSet,
  saveAnnotation,
} from './annotations.js';
import {
  evaluateRun,
  matchOpinions,
  replayEvaluation,
  scoreCounts,
} from './evaluate.js';
import { loadAnalysisResources } from './analysis-resources.js';
it('SIMULATED baseline scoring: raw duplicates count despite rejected evidence; malformed outputs stay FN; policy archived separately', () => {
  const f = fixture();
  try {
    const set = f.create();
    const reviewed = f.reviewAll(set.set_id);
    const frozen = freezeAnnotationSet(f.db, set.set_id, {
      expected_version: reviewed.version,
      reviewer: 'SIMULATED',
    });
    f.predict();
    f.db
      .prepare(
        "UPDATE runs SET config_json=json_set(config_json,'$.extraction_variant','focus_only') WHERE run_id='run'",
      )
      .run();
    f.db
      .prepare(
        "UPDATE review_analyses SET status='needs_review' WHERE review_id='r0'",
      )
      .run();
    const { context_dependent, ...raw } = f.answer(0).quadruples[0]!;
    void context_dependent;
    const audit = [
      {
        model_call_id: 'SIMULATED',
        output: { quadruples: [raw, raw], reason: 'SIMULATED raw duplicate' },
      },
    ];
    f.db
      .prepare(
        "UPDATE review_analyses SET raw_extractions_json=? WHERE review_id='r0'",
      )
      .run(JSON.stringify(audit));
    // Do not recover an earlier valid candidate if the final response is malformed.
    f.db
      .prepare(
        "UPDATE review_analyses SET raw_extractions_json=? WHERE review_id='r1'",
      )
      .run(
        JSON.stringify([
          ...audit,
          { model_call_id: 'bad', output: 'malformed' },
        ]),
      );
    const input = {
      freeze_id: frozen.freeze_id,
      run_id: 'run',
      idempotency_key: 'raw',
      prediction_policy: 'raw_structured_unvalidated' as const,
    };
    f.db
      .prepare(
        "UPDATE classifications SET status='needs_review',payload_json=json_set(payload_json,'$.status','needs_review','$.labels',json('[\"irrelevant\"]')) WHERE review_id='r0'",
      )
      .run();
    const result = evaluateRun(f.db, input).evaluation;
    expect(result).toMatchObject({
      scorer_version: 'atos-score-v2',
      extraction_variant: 'focus_only',
      prediction_policy: 'raw_structured_unvalidated',
      strict: { tp: 1, fp: 1, fn: 2 },
      coverage: {
        scored_prediction_count: 2,
        scored_review_count: 1,
        unprocessed_reviews: 1,
      },
    });
    const product = evaluateRun(f.db, {
      ...input,
      idempotency_key: 'product',
      prediction_policy: 'accepted_product',
    }).evaluation;
    expect(product.strict).toMatchObject({ tp: 0, fp: 0, fn: 3 });
    expect(result.classification.correct_count).toBe(2);
    expect(
      result.classification.labels.find((row) => row.label === 'irrelevant')
        ?.score.fp,
    ).toBe(1);
    expect(product.classification.correct_count).toBe(1);
    expect(() =>
      evaluateRun(f.db, { ...input, prediction_policy: 'accepted_product' }),
    ).toThrow('EVALUATION_IDEMPOTENCY_CONFLICT');
    f.db.prepare("UPDATE review_analyses SET raw_extractions_json='[]'").run();
    f.db.prepare("UPDATE quadruples SET payload_json='{}'").run();
    expect(replayEvaluation(f.db, result.evaluation_id).verified).toBe(true);
    f.db
      .prepare(
        "UPDATE runs SET config_json=json_set(config_json,'$.extraction_variant','validated') WHERE run_id='run'",
      )
      .run();
    expect(replayEvaluation(f.db, result.evaluation_id).verified).toBe(true);
    expect(() =>
      evaluateRun(f.db, { ...input, idempotency_key: 'wrong-variant' }),
    ).toThrow('RAW_BASELINE_VARIANT_REQUIRED');
  } finally {
    f.close();
  }
});

afterEach(() => vi.unstubAllEnvs());
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ReviewLens 标注📱 '));
  vi.stubEnv('REVIEWLENS_DATA_DIR', directory);
  const db = openDatabase(join(directory, 'test.sqlite'));
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO datasets(dataset_id,name,source,is_mock,source_hash,import_policy,created_at) VALUES(?,?,?,?,?,?,?)',
  ).run(
    'd',
    'SIMULATED human annotation fixture',
    'mock',
    1,
    'source-hash',
    'strict',
    now,
  );
  const reviews = [
    '📱电池耐用',
    '电池耐用很久',
    '电池耐用两天',
    'SIMULATED 无关',
  ].map((text, i) =>
    reviewSchema.parse({
      review_id: `r${i}`,
      user_id: `synthetic-user-${i}`,
      text,
      metadata: { gold: 'PRIVATE_SOURCE_METADATA' },
    }),
  );
  for (const review of reviews)
    db.prepare(
      'INSERT INTO reviews(dataset_id,review_id,payload_json) VALUES(?,?,?)',
    ).run('d', review.review_id, JSON.stringify(review));
  const create = (
    purpose: 'development' | 'test' = 'development',
    reviewIds = reviews.map((review) => review.review_id),
  ) =>
    createAnnotationSet(db, {
      dataset_id: 'd',
      name: 'SIMULATED annotation test',
      purpose,
      review_ids: reviewIds,
      idempotency_key: `${purpose}-${reviewIds.join('-')}`,
    }).set;
  const answer = (index: number): AnnotationAnswer => ({
    is_effective: index !== 3,
    labels: [index === 3 ? 'irrelevant' : 'experience'],
    reason: 'SIMULATED manually constructed test answer, not human evaluation',
    quadruples:
      index === 3
        ? []
        : [
            {
              aspect: null,
              target: null,
              opinion: '电池耐用',
              sentiment: 'positive',
              normalized_aspect: '续航',
              normalized_target: null,
              aspect_resolution: 'implicit',
              target_granularity: 'unknown',
              context_dependent: false,
              evidence: (['aspect', 'opinion', 'sentiment'] as const).map(
                (field) => ({
                  field,
                  source: 'review_text',
                  review_id: `r${index}`,
                  quote: '电池耐用',
                  start: reviews[index]!.text.indexOf('电池耐用'),
                  end: reviews[index]!.text.indexOf('电池耐用') + 4,
                }),
              ),
            },
          ],
  });
  const reviewAll = (id: string) => {
    for (const unit of annotationUnits(db, id))
      saveAnnotation(db, unit.unit_id, {
        expected_version: unit.version,
        actor: 'SIMULATED test actor',
        status: 'reviewed',
        notes: 'OFFLINE fixture, not real annotation',
        annotation_assisted: false,
        answer: answer(Number(unit.review_id.slice(1))),
      });
    return annotationSet(db, id);
  };
  const predict = () => {
    db.prepare(
      "INSERT INTO runs(run_id,dataset_id,scope,status,config_hash,config_json,idempotency_key,request_hash,created_at,updated_at) VALUES('run','d','extraction','completed_with_issues','hash',?,'run-key','hash',?,?)",
    ).run(
      JSON.stringify({ review_ids: ['r0', 'r1', 'r3'], simulated: true }),
      now,
      now,
    );
    for (const i of [0, 1, 3]) {
      const a = answer(i);
      const { quadruples, ...classification } = a;
      const { context_dependent, ...raw } = quadruples[0] ?? {};
      void context_dependent;
      const status = i === 1 ? 'failed' : 'accepted';
      const quad =
        i === 0
          ? quadrupleSchema.parse({
              ...raw,
              quadruple_id: 'prediction-0',
              run_id: 'run',
              review_id: 'r0',
              context_review_ids: [],
              status: 'accepted',
              review_reasons: [],
              prompt_version: 'SIMULATED',
              model_call_id: 'SIMULATED',
            })
          : null;
      saveReviewAnalysis(db, 'run', {
        review_id: `r${i}`,
        context_review_ids: [],
        classification:
          i === 1
            ? null
            : classificationSchema.parse({
                ...classification,
                run_id: 'run',
                review_id: `r${i}`,
                normalized_text: reviews[i]!.text,
                duplicate_group_id: null,
                context_review_ids: [],
                warnings: [],
                status: 'accepted',
                prompt_version: 'SIMULATED',
                model_call_id: null,
              }),
        quadruples: quad
          ? [quad, { ...quad, quadruple_id: 'prediction-duplicate' }]
          : [],
        raw_extractions: [],
        status,
        reasons: [],
        calls: [],
      });
    }
  };
  return {
    db,
    directory,
    reviews,
    create,
    answer,
    reviewAll,
    predict,
    close: () => {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
it('SIMULATED manual drafts: optimistic versions preserve history; model assistance is sticky and default detail contains no prediction', () => {
  const f = fixture();
  try {
    const set = f.create();
    const unit = annotationUnits(f.db, set.set_id)[0]!;
    expect(annotationDetail(f.db, unit.unit_id).unit.answer).toBeNull();
    const input = {
      expected_version: 0,
      actor: 'SIMULATED actor',
      status: 'draft' as const,
      notes: 'draft',
      annotation_assisted: true,
      answer: { ...f.answer(0), reason: '', quadruples: [] },
    };
    const first = saveAnnotation(f.db, unit.unit_id, input);
    expect(first.version).toBe(1);
    expect(() => saveAnnotation(f.db, unit.unit_id, input)).toThrow(
      'ANNOTATION_VERSION_CONFLICT',
    );
    const second = saveAnnotation(f.db, unit.unit_id, {
      ...input,
      expected_version: 1,
      annotation_assisted: false,
    });
    expect(second.annotation_assisted).toBe(true);
    expect(
      f.db
        .prepare('SELECT COUNT(*) n FROM annotation_revisions WHERE unit_id=?')
        .get(unit.unit_id),
    ).toEqual({ n: 2 });
    expect(annotationSet(f.db, set.set_id).version).toBe(2);
    const same = f.create();
    expect(same.set_id).toBe(set.set_id);
    expect(() =>
      freezeAnnotationSet(f.db, set.set_id, {
        expected_version: 2,
        reviewer: 'SIMULATED reviewer',
      }),
    ).toThrow('ANNOTATION_NOT_ALL_REVIEWED');
  } finally {
    f.close();
  }
});
it('SIMULATED review boundaries: refuses invalid emoji offsets, foreign evidence, duplicate gold and effective/empty mismatches', () => {
  const f = fixture();
  try {
    const set = f.create();
    const unit = annotationUnits(f.db, set.set_id)[0]!;
    const base = {
      expected_version: 0,
      actor: 'SIMULATED',
      status: 'reviewed' as const,
      notes: '',
      annotation_assisted: false,
    };
    const bad = f.answer(0);
    bad.quadruples[0]!.evidence[0] = {
      field: 'aspect',
      source: 'review_text',
      review_id: 'r0',
      quote: '\udcf1',
      start: 1,
      end: 2,
    };
    try {
      saveAnnotation(f.db, unit.unit_id, { ...base, answer: bad });
      throw new Error('must reject');
    } catch (error) {
      expect(error).toBeInstanceOf(AnnotationError);
      expect((error as AnnotationError).details).toContain(
        'OPINION_1_INVALID_EVIDENCE_OFFSETS',
      );
    }
    const foreign = f.answer(0);
    foreign.quadruples[0]!.evidence = foreign.quadruples[0]!.evidence.map(
      (e) => ({ ...e, review_id: 'r1' }),
    );
    expect(() =>
      saveAnnotation(f.db, unit.unit_id, { ...base, answer: foreign }),
    ).toThrow('ANNOTATION_REVIEW_INVALID');
    const duplicate = f.answer(0);
    duplicate.quadruples.push(structuredClone(duplicate.quadruples[0]!));
    expect(() =>
      saveAnnotation(f.db, unit.unit_id, { ...base, answer: duplicate }),
    ).toThrow('ANNOTATION_REVIEW_INVALID');
    expect(() =>
      saveAnnotation(f.db, unit.unit_id, {
        ...base,
        answer: { ...f.answer(0), quadruples: [] },
      }),
    ).toThrow('ANNOTATION_REVIEW_INVALID');
    expect(annotationDetail(f.db, unit.unit_id).unit.version).toBe(0);
  } finally {
    f.close();
  }
});
it('SIMULATED freezes: version checks, complete evidence snapshot, immutable storage and API read-only after freezing', async () => {
  const f = fixture();
  const app = Fastify();
  registerAnnotationRoutes(app, f.db);
  try {
    const set = f.create('test');
    const updated = f.reviewAll(set.set_id);
    expect(() =>
      freezeAnnotationSet(f.db, set.set_id, {
        expected_version: 0,
        reviewer: 'SIMULATED',
      }),
    ).toThrow('ANNOTATION_SET_VERSION_CONFLICT');
    const frozen = freezeAnnotationSet(f.db, set.set_id, {
      expected_version: updated.version,
      reviewer: 'SIMULATED',
    });
    expect(frozen.formal_eligible).toBe(false);
    expect(frozen.eligibility_reasons).toEqual([
      'SYNTHETIC_INPUT',
      'FEWER_THAN_200_EFFECTIVE_REVIEWS',
    ]);
    expect(frozen.effective_review_count).toBe(3);
    const row = f.db
      .prepare('SELECT payload_json FROM annotation_freezes WHERE freeze_id=?')
      .get(frozen.freeze_id) as { payload_json: string };
    expect(sha256(row.payload_json)).toBe(frozen.sha256);
    expect(JSON.parse(row.payload_json).units).toHaveLength(4);
    expect(() =>
      f.db.prepare("UPDATE annotation_freezes SET payload_json='{}'").run(),
    ).toThrow('FROZEN_SNAPSHOT_IMMUTABLE');
    const unit = annotationUnits(f.db, set.set_id)[0]!;
    const response = await app.inject({
      method: 'PUT',
      url: `/api/annotations/${unit.unit_id}`,
      payload: {
        expected_version: unit.version,
        actor: 'SIMULATED',
        status: 'draft',
        notes: '',
        annotation_assisted: false,
        answer: f.answer(0),
      },
    });
    expect(response.statusCode).toBe(404);
    const detail = (await app.inject(`/api/annotations/${unit.unit_id}`)).json()
      .data;
    expect(detail.set.frozen.sha256).toBe(frozen.sha256);
    expect(JSON.stringify(detail)).not.toContain('PRIVATE_SOURCE_METADATA');
  } finally {
    await app.close();
    f.close();
  }
});
it('split isolation: connected replies and normalized duplicate texts cannot cross development/test freezes', () => {
  const f = fixture();
  try {
    const child = { ...f.reviews[1]!, reply_to: 'r0' };
    f.db
      .prepare("UPDATE reviews SET payload_json=? WHERE review_id='r1'")
      .run(JSON.stringify(child));
    const dev = f.create('development', ['r0']);
    f.create('test', ['r1']);
    const reviewed = f.reviewAll(dev.set_id);
    expect(() =>
      freezeAnnotationSet(f.db, dev.set_id, {
        expected_version: reviewed.version,
        reviewer: 'SIMULATED',
      }),
    ).toThrow('ANNOTATION_SPLIT_OVERLAP');
  } finally {
    f.close();
  }
  const g = fixture();
  try {
    g.db
      .prepare("UPDATE reviews SET payload_json=? WHERE review_id='r1'")
      .run(
        JSON.stringify({ ...g.reviews[1]!, text: g.reviews[0]!.text + '  ' }),
      );
    const dev = g.create('development', ['r0']);
    g.create('test', ['r1']);
    const reviewed = g.reviewAll(dev.set_id);
    expect(() =>
      freezeAnnotationSet(g.db, dev.set_id, {
        expected_version: reviewed.version,
        reviewer: 'SIMULATED',
      }),
    ).toThrow('ANNOTATION_SPLIT_OVERLAP');
  } finally {
    g.close();
  }
});
it('SIMULATED scoring: duplicate predictions add FP; failed/unselected reviews remain FN; saved snapshots replay after run changes', () => {
  const f = fixture();
  try {
    const set = f.create('test');
    const reviewed = f.reviewAll(set.set_id);
    const frozen = freezeAnnotationSet(f.db, set.set_id, {
      expected_version: reviewed.version,
      reviewer: 'SIMULATED',
    });
    f.predict();
    const input = {
      freeze_id: frozen.freeze_id,
      run_id: 'run',
      idempotency_key: 'score',
    };
    const result = evaluateRun(f.db, input);
    expect(result.evaluation.strict).toMatchObject({
      tp: 1,
      fp: 1,
      fn: 2,
      precision: 0.5,
      recall: 1 / 3,
      f1: 0.4,
    });
    expect(result.evaluation.coverage).toMatchObject({
      total_reviews: 4,
      effective_reviews: 3,
      processed_reviews: 3,
      accepted_reviews: 2,
      failed_reviews: 1,
      unprocessed_reviews: 1,
      processing_rate: 0.75,
    });
    expect(result.evaluation.classification).toMatchObject({
      correct_count: 2,
      missing_count: 2,
      accuracy: 0.5,
    });
    expect(result.evaluation.formal_eligible).toBe(false);
    expect(result.evaluation.eligibility_reasons).toContain(
      'SIMULATED_INFERENCE',
    );
    expect(evaluateRun(f.db, input)).toEqual({ ...result, reused: true });
    const recorded = f.db
      .prepare(
        'SELECT predictions_json FROM evaluation_runs WHERE evaluation_id=?',
      )
      .get(result.evaluation.evaluation_id) as { predictions_json: string };
    expect(sha256(recorded.predictions_json)).toBe(
      result.evaluation.prediction_hash,
    );
    f.db
      .prepare(
        "UPDATE review_analyses SET status='needs_review' WHERE review_id='r0'",
      )
      .run();
    expect(
      replayEvaluation(f.db, result.evaluation.evaluation_id).verified,
    ).toBe(true);
    const newer = evaluateRun(f.db, {
      ...input,
      idempotency_key: 'after-change',
    });
    expect(newer.evaluation.strict).toMatchObject({ tp: 0, fp: 0, fn: 3 });
    const changed = { ...f.reviews[0]!, text: 'changed original' };
    f.db
      .prepare("UPDATE reviews SET payload_json=? WHERE review_id='r0'")
      .run(JSON.stringify(changed));
    expect(() =>
      evaluateRun(f.db, { ...input, idempotency_key: 'changed-source' }),
    ).toThrow('EVALUATION_SOURCE_CHANGED');
    expect(
      replayEvaluation(f.db, result.evaluation.evaluation_id).verified,
    ).toBe(true);
  } finally {
    f.close();
  }
});
it('matching rules: strict raw strings, frozen alias normalization, one-to-one duplication and meaningful zero denominators', () => {
  const base = {
    aspect: null,
    target: '苹果15',
    opinion: '电池 耐用',
    sentiment: 'positive' as const,
    normalized_aspect: '续航',
    normalized_target: 'iPhone 15',
  };
  const predicted = {
    ...base,
    aspect: '电池',
    target: 'iPhone15',
    opinion: '电池\n耐用',
  };
  expect(matchOpinions([base], [predicted]).score).toMatchObject({
    tp: 0,
    fp: 1,
    fn: 1,
  });
  expect(
    matchOpinions(
      [base],
      [predicted, predicted],
      true,
      loadAnalysisResources().taxonomy,
    ).score,
  ).toMatchObject({ tp: 1, fp: 1, fn: 0 });
  expect(scoreCounts(0, 0, 0)).toMatchObject({
    precision: 0,
    recall: 0,
    f1: 0,
    meaningful: false,
    reasons: ['NO_PREDICTED_POSITIVES', 'NO_GOLD_POSITIVES'],
  });
});
