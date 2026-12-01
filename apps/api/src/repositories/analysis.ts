import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import {
  loadAnalysisResources,
  validationVersion,
} from '../services/analysis-resources.js';
import { runProductTitles } from '../services/product-titles.js';
import { recheckOpinion } from '../services/recheck-opinion.js';
import {
  classificationSchema,
  quadrupleSchema,
  reviewSchema,
  extractionVariantSchema,
  quadrupleListItemSchema,
  type QuadrupleQuery,
} from '@reviewlens/contracts';
import type {
  ModelCallRecord,
  ReviewAnalysis,
} from '../services/analyze-review.js';

export type RunRow = {
  run_id: string;
  dataset_id: string;
  scope: 'extraction' | 'clustering' | 'analysis';
  status:
    | 'queued'
    | 'running'
    | 'completed'
    | 'completed_with_issues'
    | 'failed'
    | 'cancelled'
    | 'interrupted';
  config_hash: string;
  config_json: string;
  idempotency_key: string;
  request_hash: string;
  created_at: string;
  updated_at: string;
  error_code: string | null;
  session_file: string | null;
  settled: number;
};
export function runById(db: Database.Database, runId: string) {
  return db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId) as
    RunRow | undefined;
}
export function datasetReviews(db: Database.Database, datasetId: string) {
  return (
    db
      .prepare(
        'SELECT payload_json FROM reviews WHERE dataset_id = ? ORDER BY rowid',
      )
      .all(datasetId) as { payload_json: string }[]
  ).map((row) => reviewSchema.parse(JSON.parse(row.payload_json)));
}
export function confirmOpinion(
  db: Database.Database,
  runId: string,
  quadId: string,
) {
  return db
    .transaction(() => {
      const row = db
        .prepare(
          `
      SELECT q.payload_json, a.status, a.reasons_json
      FROM quadruples q JOIN review_analyses a USING(run_id,review_id)
      WHERE q.run_id=? AND q.quadruple_id=?
    `,
        )
        .get(runId, quadId) as
        | {
            payload_json: string;
            status: ReviewAnalysis['status'];
            reasons_json: string;
          }
        | undefined;
      if (!row) return null;
      const quad = quadrupleSchema.parse(JSON.parse(row.payload_json));
      let status = row.status;
      let reasons = JSON.parse(row.reasons_json) as string[];
      if (quad.status === 'rejected') return 'rejected' as const;
      if (quad.status === 'needs_review') {
        quad.human_review = {
          confirmed_at: new Date().toISOString(),
          previous_reasons: quad.review_reasons,
        };
        quad.status = 'accepted';
        quad.review_reasons = [];
        db.prepare(
          "UPDATE quadruples SET status='accepted',payload_json=? WHERE run_id=? AND quadruple_id=?",
        ).run(JSON.stringify(quad), runId, quadId);
        const unresolved = db
          .prepare(
            "SELECT 1 FROM quadruples WHERE run_id=? AND review_id=? AND status!='accepted' LIMIT 1",
          )
          .get(runId, quad.review_id);
        if (
          !unresolved &&
          status === 'needs_review' &&
          reasons.includes('ATOS_REQUIRES_REVIEW')
        ) {
          reasons = reasons.filter((r) => r !== 'ATOS_REQUIRES_REVIEW');
          status = reasons.length ? 'needs_review' : 'accepted';
          db.prepare(
            'UPDATE review_analyses SET status=?,reasons_json=? WHERE run_id=? AND review_id=?',
          ).run(status, JSON.stringify(reasons), runId, quad.review_id);
        }
        const run = runById(db, runId)!;
        if (run.status === 'completed_with_issues') {
          const summary = runSummary(db, run);
          if (
            !summary.failed_count &&
            !summary.needs_review_count &&
            !summary.narrative_issue_count
          )
            db.prepare(
              "UPDATE runs SET status='completed',updated_at=? WHERE run_id=?",
            ).run(quad.human_review.confirmed_at, runId);
        }
      }
      return { quadruple: quad, status, reasons };
    })
    .immediate();
}
export function listQuadruples(
  db: Database.Database,
  runId: string,
  query: QuadrupleQuery,
) {
  const rows = db
    .prepare(
      'SELECT q.payload_json,a.status AS review_status FROM quadruples q JOIN review_analyses a ON a.run_id=q.run_id AND a.review_id=q.review_id JOIN runs n ON n.run_id=q.run_id JOIN reviews r ON r.dataset_id=n.dataset_id AND r.review_id=q.review_id WHERE q.run_id=? ORDER BY r.rowid,q.quadruple_id',
    )
    .all(runId) as { payload_json: string; review_status: string }[];
  const items = rows
    .map((row) =>
      quadrupleListItemSchema.parse({
        ...JSON.parse(row.payload_json),
        review_status: row.review_status,
      }),
    )
    .filter(
      (item) =>
        (!query.aspect ||
          (item.normalized_aspect ?? item.aspect ?? '__unknown__') ===
            query.aspect) &&
        (!query.target ||
          (item.normalized_target ?? item.target ?? '__unknown__') ===
            query.target) &&
        (!query.sentiment || item.sentiment === query.sentiment) &&
        (!query.status || item.status === query.status) &&
        (!query.review_status || item.review_status === query.review_status),
    );
  return {
    items: items.slice(
      (query.page - 1) * query.page_size,
      query.page * query.page_size,
    ),
    total: items.length,
    page: query.page,
    page_size: query.page_size,
  };
}
export function recordCall(db: Database.Database, call: ModelCallRecord) {
  db.prepare(
    'INSERT INTO model_calls (model_call_id, run_id, review_id, status, payload_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(model_call_id) DO UPDATE SET status=excluded.status, payload_json=excluded.payload_json',
  ).run(
    call.model_call_id,
    call.run_id,
    call.review_id,
    call.status,
    JSON.stringify(call),
  );
}
export function saveReviewAnalysis(
  db: Database.Database,
  runId: string,
  result: ReviewAnalysis,
) {
  db.transaction(() => {
    // A single checkpoint contains classification, raw output and resolved evidence.
    db.prepare(
      'INSERT INTO review_analyses (run_id, review_id, status, reasons_json, raw_extractions_json, context_review_ids_json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      runId,
      result.review_id,
      result.status,
      JSON.stringify(result.reasons),
      JSON.stringify(result.raw_extractions),
      JSON.stringify(result.context_review_ids),
    );
    if (result.classification) {
      const item = classificationSchema.parse(result.classification);
      db.prepare(
        'INSERT INTO classifications (run_id, review_id, status, payload_json) VALUES (?, ?, ?, ?)',
      ).run(runId, item.review_id, item.status, JSON.stringify(item));
    }
    const insert = db.prepare(
      'INSERT INTO quadruples (quadruple_id, run_id, review_id, status, payload_json) VALUES (?, ?, ?, ?, ?)',
    );
    const span = db.prepare(
      'INSERT INTO evidence_spans (quadruple_id, evidence_index, payload_json) VALUES (?, ?, ?)',
    );
    for (const raw of result.quadruples) {
      const item = quadrupleSchema.parse(raw);
      insert.run(
        item.quadruple_id,
        runId,
        item.review_id,
        item.status,
        JSON.stringify(item),
      );
      item.evidence.forEach((evidence, index) =>
        span.run(item.quadruple_id, index, JSON.stringify(evidence)),
      );
    }
  })();
}
export function runSummary(db: Database.Database, run: RunRow) {
  const config = JSON.parse(run.config_json) as {
    review_ids: string[];
    simulated: boolean;
    source_run_id?: string;
    extraction_variant?: string;
  };
  const stats = db
    .prepare(
      "SELECT COUNT(*) AS processed, SUM(status='accepted') AS accepted, SUM(status='needs_review') AS needs_review, SUM(status='failed') AS failed FROM review_analyses WHERE run_id = ?",
    )
    .get(run.run_id) as {
    processed: number;
    accepted: number | null;
    needs_review: number | null;
    failed: number | null;
  };
  const quads = db
    .prepare(
      "SELECT COUNT(*) AS total, SUM(status='accepted') AS accepted FROM quadruples WHERE run_id = ?",
    )
    .get(run.run_id) as { total: number; accepted: number | null };
  const calls = db
    .prepare('SELECT COUNT(*) AS total FROM model_calls WHERE run_id = ?')
    .get(run.run_id) as { total: number };
  const { effective } = db
    .prepare(
      "SELECT COUNT(*) AS effective FROM classifications WHERE run_id=? AND json_extract(payload_json,'$.is_effective')=1",
    )
    .get(run.run_id) as { effective: number };
  const dataset = db
    .prepare(
      'SELECT name, is_mock, (SELECT COUNT(*) FROM reviews WHERE dataset_id = d.dataset_id) AS review_count FROM datasets d WHERE dataset_id = ?',
    )
    .get(run.dataset_id) as {
    name: string;
    is_mock: number;
    review_count: number;
  };
  return {
    run_id: run.run_id,
    dataset_id: run.dataset_id,
    dataset_name: dataset.name,
    is_mock: Boolean(dataset.is_mock),
    simulated: config.simulated,
    scope: run.scope,
    extraction_variant: extractionVariantSchema.parse(
      config.extraction_variant ?? 'validated',
    ),
    source_run_id: config.source_run_id ?? null,
    analytics_id:
      (
        db
          .prepare(
            'SELECT analytics_id FROM analytics_results WHERE run_id=? ORDER BY created_at DESC LIMIT 1',
          )
          .get(run.run_id) as { analytics_id: string } | undefined
      )?.analytics_id ?? null,
    status: run.status,
    created_at: run.created_at,
    updated_at: run.updated_at,
    error_code: run.error_code,
    agent_settled: Boolean(run.settled),
    selected_count: config.review_ids.length,
    dataset_review_count: dataset.review_count,
    processed_count: stats.processed,
    accepted_count: stats.accepted ?? 0,
    needs_review_count: stats.needs_review ?? 0,
    failed_count: stats.failed ?? 0,
    effective_review_count: effective,
    quadruple_count: quads.total,
    accepted_quadruple_count: quads.accepted ?? 0,
    model_call_count: calls.total,
    narrative_call_count: (
      db
        .prepare(
          'SELECT COUNT(*) AS n FROM narrative_calls c JOIN narrative_units u ON u.narrative_id=c.narrative_id WHERE u.run_id=?',
        )
        .get(run.run_id) as { n: number }
    ).n,
    narrative_count: (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM narrative_units WHERE run_id=? AND status!='pending'",
        )
        .get(run.run_id) as { n: number }
    ).n,
    narrative_issue_count: (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM narrative_units WHERE run_id=? AND status IN ('needs_review','failed')",
        )
        .get(run.run_id) as { n: number }
    ).n,
    estimated_cost: null,
  };
}

export function copyExtraction(
  db: Database.Database,
  sourceRunId: string,
  targetRunId: string,
  reviewIds: string[],
) {
  const source = runById(db, sourceRunId)!;
  const oldConfig = JSON.parse(source.config_json);
  db.prepare(
    'INSERT INTO run_product_titles (run_id,title,cache_key) SELECT ?,title,cache_key FROM run_product_titles WHERE run_id=?',
  ).run(targetRunId, sourceRunId);
  const productTitles = runProductTitles(db, targetRunId);
  const resources =
    oldConfig.validation_version !== validationVersion
      ? loadAnalysisResources()
      : null;
  const reviews = new Map(
    datasetReviews(db, source.dataset_id).map((r) => [r.review_id, r]),
  );
  for (const id of reviewIds) {
    const row = db
      .prepare('SELECT * FROM review_analyses WHERE run_id=? AND review_id=?')
      .get(sourceRunId, id) as
      | {
          status: ReviewAnalysis['status'];
          reasons_json: string;
          raw_extractions_json: string;
          context_review_ids_json: string;
        }
      | undefined;
    if (!row) throw new Error('SOURCE_EXTRACTION_INCOMPLETE');
    const classification = db
      .prepare(
        'SELECT payload_json FROM classifications WHERE run_id=? AND review_id=?',
      )
      .get(sourceRunId, id) as { payload_json: string } | undefined;
    const raw: ReviewAnalysis['raw_extractions'] = JSON.parse(
      row.raw_extractions_json,
    );
    const contextIds: string[] = JSON.parse(row.context_review_ids_json);
    const context = {
      productTitles,
      focus: reviews.get(id)!,
      ancestors: contextIds.map((key) => reviews.get(key)!),
      warnings: [],
    };
    const quads = (
      db
        .prepare(
          'SELECT payload_json FROM quadruples WHERE run_id=? AND review_id=? ORDER BY quadruple_id',
        )
        .all(sourceRunId, id) as { payload_json: string }[]
    ).map((item) => {
      const quad = quadrupleSchema.parse(JSON.parse(item.payload_json));
      return {
        ...(resources ? recheckOpinion(quad, raw, context, resources) : quad),
        run_id: targetRunId,
        quadruple_id: `quad-${createHash('sha256')
          .update(JSON.stringify([targetRunId, quad.quadruple_id]))
          .digest('hex')
          .slice(0, 24)}`,
      };
    });
    const reasons = (JSON.parse(row.reasons_json) as string[]).filter(
      (r) =>
        r !== 'ATOS_REQUIRES_REVIEW' &&
        r !== 'EFFECTIVE_WITHOUT_SUPPORTED_ATOS',
    );
    if (quads.some((q) => q.status !== 'accepted'))
      reasons.push('ATOS_REQUIRES_REVIEW');
    saveReviewAnalysis(db, targetRunId, {
      review_id: id,
      context_review_ids: contextIds,
      classification: classification
        ? {
            ...classificationSchema.parse(
              JSON.parse(classification.payload_json),
            ),
            run_id: targetRunId,
          }
        : null,
      quadruples: quads,
      status:
        row.status === 'failed'
          ? 'failed'
          : reasons.length
            ? 'needs_review'
            : 'accepted',
      reasons,
      raw_extractions: raw,
      calls: [],
    });
  }
}
