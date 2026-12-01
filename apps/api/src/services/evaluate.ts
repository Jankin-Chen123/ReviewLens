import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  classificationSchema,
  contentLabelSchema,
  evaluationSchema,
  extractionCandidateSchema,
  predictionPolicySchema,
  quadrupleSchema,
  type AnnotationAnswer,
  type Evaluation,
  type Quadruple,
  type Classification,
  type ExtractionVariant,
} from '@reviewlens/contracts';
import {
  datasetReviews,
  runById,
  runSummary,
} from '../repositories/analysis.js';
import { sha256 } from '../repositories/artifacts.js';
import {
  AnnotationError,
  annotationSet,
  annotationUnits,
  splitOverlap,
  whitespaceKey,
  type FrozenSnapshot,
} from './annotations.js';

// Capture the loaded module version once. Rebuilding files while a server is
// running must not attach the new on-disk hash to the old in-memory scorer.
const scorerHash = sha256(readFileSync(new URL(import.meta.url)));

type Opinion = Pick<
  AnnotationAnswer['quadruples'][number],
  | 'aspect'
  | 'target'
  | 'opinion'
  | 'sentiment'
  | 'normalized_aspect'
  | 'normalized_target'
>;
export function scoreCounts(tp: number, fp: number, fn: number) {
  const reasons: string[] = [];
  if (tp + fp === 0) reasons.push('NO_PREDICTED_POSITIVES');
  if (tp + fn === 0) reasons.push('NO_GOLD_POSITIVES');
  return {
    tp,
    fp,
    fn,
    precision: tp + fp ? tp / (tp + fp) : 0,
    recall: tp + fn ? tp / (tp + fn) : 0,
    f1: 2 * tp + fp + fn ? (2 * tp) / (2 * tp + fp + fn) : 0,
    meaningful: tp + fn > 0,
    reasons,
  };
}
export function matchOpinions(
  gold: Opinion[],
  predicted: Opinion[],
  normalized = false,
  taxonomy?: FrozenSnapshot['resources']['taxonomy'],
) {
  const key = (item: Opinion) => {
    const target = normalized
      ? (taxonomy?.target_aliases.find((alias) =>
          alias.aliases.includes(item.target ?? ''),
        )?.canonical ?? item.target)
      : item.target;
    // Canonical aspect labels are human-confirmed against the frozen vocabulary.
    const aspect = normalized
      ? taxonomy?.aspects.includes(item.normalized_aspect ?? '')
        ? item.normalized_aspect
        : null
      : item.aspect;
    return JSON.stringify([
      whitespaceKey(aspect),
      whitespaceKey(target),
      whitespaceKey(item.opinion),
      item.sentiment,
    ]);
  };
  const remaining = gold.map((item) => ({ item, key: key(item), used: false }));
  const falsePositives: Opinion[] = [];
  let tp = 0;
  for (const item of predicted) {
    const match = remaining.find(
      (candidate) => !candidate.used && candidate.key === key(item),
    );
    if (match) {
      match.used = true;
      tp++;
    } else falsePositives.push(item);
  }
  const falseNegatives = remaining
    .filter((item) => !item.used)
    .map((item) => item.item);
  return {
    score: scoreCounts(tp, falsePositives.length, falseNegatives.length),
    falsePositives,
    falseNegatives,
  };
}
export function evaluateRun(
  db: Database.Database,
  input: {
    freeze_id: string;
    run_id: string;
    idempotency_key: string;
    prediction_policy?: 'accepted_product' | 'raw_structured_unvalidated';
  },
  archive?: { predictions: string; result: Evaluation },
) {
  const policy = predictionPolicySchema.parse(
    input.prediction_policy ?? 'accepted_product',
  );
  const requestHash = sha256(
    JSON.stringify({
      freeze_id: input.freeze_id,
      run_id: input.run_id,
      scorer_version: 'atos-score-v2',
      prediction_policy: policy,
    }),
  );
  const prior = db
    .prepare(
      'SELECT request_hash,payload_json FROM evaluation_runs WHERE idempotency_key=?',
    )
    .get(input.idempotency_key) as
    { request_hash: string; payload_json: string } | undefined;
  if (prior && !archive) {
    if (prior.request_hash !== requestHash)
      throw new AnnotationError('EVALUATION_IDEMPOTENCY_CONFLICT');
    return {
      evaluation: evaluationSchema.parse(JSON.parse(prior.payload_json)),
      reused: true,
    };
  }
  const freeze = db
    .prepare(
      'SELECT sha256,payload_json,summary_json FROM annotation_freezes WHERE freeze_id=?',
    )
    .get(input.freeze_id) as
    { sha256: string; payload_json: string; summary_json: string } | undefined;
  if (!freeze) throw new AnnotationError('FREEZE_NOT_FOUND', 404);
  if (sha256(freeze.payload_json) !== freeze.sha256)
    throw new AnnotationError('FREEZE_HASH_MISMATCH');
  const snapshot = JSON.parse(freeze.payload_json) as FrozenSnapshot;
  const run = runById(db, input.run_id);
  if (!run) throw new AnnotationError('RUN_NOT_FOUND', 404);
  const variant: ExtractionVariant =
    archive?.result.extraction_variant ??
    runSummary(db, run).extraction_variant;
  if (policy === 'raw_structured_unvalidated' && variant === 'validated')
    throw new AnnotationError('RAW_BASELINE_VARIANT_REQUIRED');
  if (!archive && ['running', 'queued'].includes(run.status))
    throw new AnnotationError('EVALUATION_RUN_ACTIVE');
  if (run.dataset_id !== snapshot.dataset_id)
    throw new AnnotationError('EVALUATION_DATASET_MISMATCH');
  const current = datasetReviews(db, snapshot.dataset_id);
  const byId = new Map(current.map((review) => [review.review_id, review]));
  if (
    !archive &&
    snapshot.units.some(
      (item) =>
        sha256(
          JSON.stringify({
            focus: byId.get(item.focus.review_id),
            context: item.context.map((review) => byId.get(review.review_id)),
          }),
        ) !== item.source_hash,
    )
  )
    throw new AnnotationError('EVALUATION_SOURCE_CHANGED');
  const ids = new Set(snapshot.units.map((item) => item.focus.review_id));
  let analyses = new Map(
    (
      (archive
        ? []
        : db
            .prepare(
              'SELECT review_id,status FROM review_analyses WHERE run_id=?',
            )
            .all(run.run_id)) as { review_id: string; status: string }[]
    )
      .filter((row) => ids.has(row.review_id))
      .map((row) => [row.review_id, row.status]),
  );
  let quads = (
    (archive
      ? []
      : db
          .prepare(
            'SELECT payload_json FROM quadruples WHERE run_id=? ORDER BY quadruple_id',
          )
          .all(run.run_id)) as { payload_json: string }[]
  )
    .map((row) => quadrupleSchema.parse(JSON.parse(row.payload_json)))
    .filter((quad) => ids.has(quad.review_id));
  let classes = (
    (archive
      ? []
      : db
          .prepare(
            'SELECT payload_json FROM classifications WHERE run_id=? ORDER BY review_id',
          )
          .all(run.run_id)) as { payload_json: string }[]
  )
    .map((row) => classificationSchema.parse(JSON.parse(row.payload_json)))
    .filter((row) => ids.has(row.review_id));
  type RawAudit = {
    review_id: string;
    extractions: { model_call_id: string; output: unknown }[];
  };
  let rawAudits: RawAudit[] =
    !archive && policy === 'raw_structured_unvalidated'
      ? (
          db
            .prepare(
              'SELECT review_id,raw_extractions_json FROM review_analyses WHERE run_id=? ORDER BY review_id',
            )
            .all(run.run_id) as {
            review_id: string;
            raw_extractions_json: string;
          }[]
        )
          .filter((row) => ids.has(row.review_id))
          .map((row) => ({
            review_id: row.review_id,
            extractions: JSON.parse(
              row.raw_extractions_json,
            ) as RawAudit['extractions'],
          }))
      : [];
  if (archive) {
    if (
      sha256(archive.predictions) !== archive.result.prediction_hash ||
      freeze.sha256 !== archive.result.freeze_hash
    )
      throw new AnnotationError('EVALUATION_ARCHIVE_HASH_MISMATCH');
    const stored = JSON.parse(archive.predictions) as {
      reviews: [string, string][];
      quadruples: Quadruple[];
      classifications: Classification[];
      raw_extractions?: RawAudit[];
    };
    analyses = new Map(stored.reviews);
    quads = stored.quadruples.map((item) => quadrupleSchema.parse(item));
    classes = stored.classifications.map((item) =>
      classificationSchema.parse(item),
    );
    rawAudits = stored.raw_extractions ?? [];
  }
  const usable = quads.filter(
    (quad) =>
      quad.status === 'accepted' && analyses.get(quad.review_id) === 'accepted',
  );
  // Baselines are scored from the final structurally valid response, never promoted
  // to product evidence. An invalid final response contributes no rescued candidates.
  const rawPredictions = rawAudits.flatMap((row) => {
    const parsed = extractionCandidateSchema.safeParse(
      row.extractions.at(-1)?.output,
    );
    return parsed.success
      ? [{ review_id: row.review_id, quadruples: parsed.data.quadruples }]
      : [];
  });
  const scored: (Opinion & { review_id: string })[] =
    policy === 'accepted_product'
      ? usable
      : rawPredictions.flatMap((row) =>
          row.quadruples.map((quad) => ({ ...quad, review_id: row.review_id })),
        );
  const perReview = snapshot.units.map((item) => {
    const predicted = scored.filter(
      (quad) => quad.review_id === item.focus.review_id,
    );
    const gold = item.unit.answer!.quadruples;
    return {
      item,
      predicted,
      gold,
      status: analyses.get(item.focus.review_id) ?? 'unprocessed',
      strict: matchOpinions(gold, predicted),
      normalized: matchOpinions(
        gold,
        predicted,
        true,
        snapshot.resources.taxonomy,
      ),
    };
  });
  const sum = (rows: typeof perReview, kind: 'strict' | 'normalized') =>
    scoreCounts(
      ...((['tp', 'fp', 'fn'] as const).map((key) =>
        rows.reduce((total, row) => total + row[kind].score[key], 0),
      ) as [number, number, number]),
    );
  const known = classes.filter(
    (row) =>
      policy !== 'accepted_product' ||
      (row.status === 'accepted' && analyses.get(row.review_id) === 'accepted'),
  );
  const validity = { tp: 0, fp: 0, fn: 0 };
  let correct = 0;
  for (const row of perReview) {
    const predicted = known.find(
      (item) => item.review_id === row.item.focus.review_id,
    );
    const gold = row.item.unit.answer!;
    if (predicted?.is_effective === gold.is_effective) correct++;
    if (gold.is_effective) {
      if (predicted?.is_effective) validity.tp++;
      else validity.fn++;
    } else if (predicted?.is_effective) validity.fp++;
  }
  const labels = contentLabelSchema.options.map((label) => {
    let tp = 0,
      fp = 0,
      fn = 0;
    for (const row of perReview) {
      const predicted =
        known
          .find((item) => item.review_id === row.item.focus.review_id)
          ?.labels.includes(label) ?? false;
      const gold = row.item.unit.answer!.labels.includes(label);
      if (gold && predicted) tp++;
      else if (predicted) fp++;
      else if (gold) fn++;
    }
    return { label, score: scoreCounts(tp, fp, fn) };
  });
  const groupFilters: Record<
    string,
    (row: (typeof perReview)[number]) => boolean
  > = {
    context_dependent: (row) => row.gold.some((quad) => quad.context_dependent),
    sentence_only: (row) => !row.gold.some((quad) => quad.context_dependent),
    multiple_opinions: (row) => row.gold.length > 1,
    single_opinion: (row) => row.gold.length === 1,
    unknown_target: (row) => row.gold.some((quad) => quad.target === null),
  };
  const summary = runSummary(db, run);
  const frozenSummary = JSON.parse(freeze.summary_json) as {
    eligibility_reasons: string[];
  };
  const eligibility = [
    ...new Set([
      ...frozenSummary.eligibility_reasons,
      ...(summary.simulated ? ['SIMULATED_INFERENCE'] : []),
      ...splitOverlap(
        db,
        annotationSet(db, snapshot.set_id),
        current,
        annotationUnits(db, snapshot.set_id),
      ),
    ]),
  ];
  const predictionSnapshot = JSON.stringify({
    reviews: [...analyses],
    quadruples: quads,
    classifications: classes,
    raw_extractions: rawAudits,
  });
  const hash = sha256(predictionSnapshot);
  const total = snapshot.units.length;
  const result: Evaluation = evaluationSchema.parse({
    evaluation_id: randomUUID(),
    freeze_id: input.freeze_id,
    run_id: run.run_id,
    created_at: new Date().toISOString(),
    is_mock: snapshot.is_mock,
    simulated: summary.simulated,
    formal_eligible: eligibility.length === 0,
    eligibility_reasons: eligibility,
    scorer_version: 'atos-score-v2',
    prediction_policy: policy,
    extraction_variant: variant,
    scorer_hash: scorerHash,
    freeze_hash: freeze.sha256,
    prediction_hash: hash,
    strict: sum(perReview, 'strict'),
    normalized: sum(perReview, 'normalized'),
    coverage: {
      total_reviews: total,
      effective_reviews: perReview.filter(
        (row) => row.item.unit.answer!.is_effective,
      ).length,
      processed_reviews: analyses.size,
      accepted_reviews: perReview.filter((row) => row.status === 'accepted')
        .length,
      failed_reviews: perReview.filter((row) => row.status === 'failed').length,
      needs_review_reviews: perReview.filter(
        (row) => row.status === 'needs_review',
      ).length,
      unprocessed_reviews: perReview.filter(
        (row) => row.status === 'unprocessed',
      ).length,
      accepted_prediction_count: usable.length,
      withheld_prediction_count: quads.length - usable.length,
      scored_prediction_count: scored.length,
      scored_review_count:
        policy === 'accepted_product'
          ? perReview.filter((row) => row.status === 'accepted').length
          : rawPredictions.length,
      processing_rate: total ? analyses.size / total : 0,
      usable_output_rate: total
        ? perReview.filter((row) => row.status === 'accepted').length / total
        : 0,
    },
    classification: {
      validity: scoreCounts(validity.tp, validity.fp, validity.fn),
      correct_count: correct,
      missing_count: total - known.length,
      accuracy: total ? correct / total : 0,
      labels,
      macro_label_f1:
        labels.reduce((sum, row) => sum + row.score.f1, 0) / labels.length,
    },
    groups: Object.entries(groupFilters).map(([group, filter]) => {
      const rows = perReview.filter(filter);
      return { group, review_count: rows.length, strict: sum(rows, 'strict') };
    }),
    errors: perReview
      .filter(
        (row) =>
          row.strict.score.fp ||
          row.strict.score.fn ||
          row.status !== 'accepted',
      )
      .map((row) => ({
        review_id: row.item.focus.review_id,
        processing_status: row.status,
        gold_count: row.gold.length,
        prediction_count: row.predicted.length,
        strict: row.strict.score,
        normalized: row.normalized.score,
        false_positives: row.strict.falsePositives,
        false_negatives: row.strict.falseNegatives,
      })),
    provenance: {
      dataset_hash: snapshot.dataset_hash,
      guidelines_hash: snapshot.guidelines_hash,
      taxonomy_hash: snapshot.taxonomy_hash,
      run_config_hash: run.config_hash,
      prompt_versions: [
        ...new Set([
          ...quads.map((quad) => quad.prompt_version),
          ...classes.map((row) => row.prompt_version),
        ]),
      ],
      source_run_id: summary.source_run_id,
      text_models: [
        ...new Set([
          ...quads.flatMap((quad) => {
            const row = db
              .prepare(
                "SELECT json_extract(payload_json,'$.model') model FROM model_calls WHERE model_call_id=?",
              )
              .get(quad.model_call_id) as { model: string | null } | undefined;
            return row?.model ? [row.model] : [];
          }),
          ...((JSON.parse(run.config_json) as { model?: string }).model
            ? [(JSON.parse(run.config_json) as { model: string }).model]
            : []),
        ]),
      ],
      model_request_count: summary.model_call_count,
      run_status: run.status,
      run_scope: run.scope,
      matching:
        'one-to-one exact strings after Unicode whitespace collapse/trim; no semantic matching',
      prediction_policy:
        policy === 'accepted_product'
          ? 'accepted review checkpoints and accepted quadruples only; other reviews retain gold FN'
          : 'final schema-valid raw extraction per review regardless of evidence status; invalid/missing final output yields no predictions; all gold retained; classification uses schema-valid classification independent of consistency/product checkpoint',
      extraction_variant: variant,
      normalization:
        'frozen aspect vocabulary; raw target mapped by frozen aliases, otherwise raw identity',
      zero_denominator:
        'zero with reasons; no-gold extraction scores not meaningful',
      label_macro: 'all six fixed labels, absent labels zero',
      independence:
        'eligibility checks recorded source markers, split overlap, count and assisted flag; human annotation quality and independence are not proven',
      estimated_cost: null,
    },
  });
  if (archive) return { evaluation: result, reused: false };
  db.prepare(
    'INSERT INTO evaluation_runs(evaluation_id,freeze_id,run_id,idempotency_key,request_hash,predictions_json,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
  ).run(
    result.evaluation_id,
    input.freeze_id,
    run.run_id,
    input.idempotency_key,
    requestHash,
    predictionSnapshot,
    JSON.stringify(result),
    result.created_at,
  );
  return { evaluation: result, reused: false };
}

export function replayEvaluation(db: Database.Database, id: string) {
  const row = db
    .prepare(
      'SELECT payload_json,predictions_json FROM evaluation_runs WHERE evaluation_id=?',
    )
    .get(id) as { payload_json: string; predictions_json: string } | undefined;
  if (!row) throw new AnnotationError('EVALUATION_NOT_FOUND', 404);
  const original = evaluationSchema.parse(JSON.parse(row.payload_json));
  if (scorerHash !== original.scorer_hash)
    throw new AnnotationError('EVALUATION_SCORER_CHANGED');
  const replay = evaluateRun(
    db,
    {
      freeze_id: original.freeze_id,
      run_id: original.run_id,
      idempotency_key: `replay-${id}`,
      prediction_policy: original.prediction_policy,
    },
    { predictions: row.predictions_json, result: original },
  ).evaluation;
  const fields = [
    'strict',
    'normalized',
    'coverage',
    'classification',
    'groups',
    'errors',
  ] as const;
  if (
    fields.some(
      (field) =>
        JSON.stringify(original[field]) !== JSON.stringify(replay[field]),
    )
  )
    throw new AnnotationError('EVALUATION_REPLAY_MISMATCH');
  return {
    evaluation_id: id,
    verified: true as const,
    scorer_hash: original.scorer_hash,
    prediction_hash: original.prediction_hash,
    freeze_hash: original.freeze_hash,
  };
}
