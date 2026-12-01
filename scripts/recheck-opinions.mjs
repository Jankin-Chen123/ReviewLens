import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { getLocalConfig } from '../apps/api/dist/config/environment.js';
import { openDatabase } from '../apps/api/dist/repositories/database.js';
import {
  copyExtraction,
  datasetReviews,
  recordCall,
  runById,
  runSummary,
} from '../apps/api/dist/repositories/analysis.js';
import {
  loadAnalysisResources,
  validationVersion,
} from '../apps/api/dist/services/analysis-resources.js';

import {
  jevVersion,
  jevModel,
} from '../apps/api/dist/services/jev-decisions.js';
import {
  analyzeReview,
  decodeAnalysisJson,
} from '../apps/api/dist/services/analyze-review.js';
import { createTextModelRuntime } from '../apps/api/dist/services/model-runtime.js';
import { runProductTitles } from '../apps/api/dist/services/product-titles.js';
import { prepareArchivedOpinion } from '../apps/api/dist/services/recheck-opinion.js';

// Review the saved extraction and publish a separate snapshot atomically.
const sourceId = process.argv[2];
if (!sourceId) throw new Error('请提供要重新核对的历史任务 ID');
const db = openDatabase(join(getLocalConfig().dataDir, 'reviewlens.sqlite'));
try {
  const source = runById(db, sourceId);
  if (
    !source ||
    !['completed', 'completed_with_issues'].includes(source.status)
  )
    throw new Error('请选择已结束的分析任务');
  const config = JSON.parse(source.config_json);
  if ((config.extraction_variant ?? 'validated') !== 'validated')
    throw new Error('仅支持产品分析结果');
  const resources = loadAnalysisResources();
  const resourcesHash = resources.hash;
  const hash = createHash('sha256')
    .update(JSON.stringify([sourceId, resourcesHash, jevVersion, jevModel]))
    .digest('hex');
  const key = 'recheck-' + hash;
  const existing = () =>
    db.prepare('SELECT * FROM runs WHERE idempotency_key=?').get(key);
  const id = randomUUID();
  const verified = new Map();
  const calls = [];
  const corrections = new Map();
  let client;
  if (!existing()) {
    const reviews = new Map(
      datasetReviews(db, source.dataset_id).map((r) => [r.review_id, r]),
    );
    const productTitles = runProductTitles(db, sourceId);
    for (const row of db
      .prepare(
        'SELECT * FROM review_analyses WHERE run_id=? ORDER BY review_id',
      )
      .all(sourceId)) {
      const context = {
        focus: reviews.get(row.review_id),
        ancestors: JSON.parse(row.context_review_ids_json).map((k) =>
          reviews.get(k),
        ),
        warnings: [],
        productTitles,
      };
      const raw = JSON.parse(row.raw_extractions_json);
      const quads = db
        .prepare(
          'SELECT payload_json FROM quadruples WHERE run_id=? AND review_id=? ORDER BY quadruple_id',
        )
        .all(sourceId, row.review_id)
        .map((r) => JSON.parse(r.payload_json))
        .filter((q) => !q.human_review && q.status === 'needs_review')
        .map((q) => prepareArchivedOpinion(q, raw, context, resources));
      for (const q of quads) verified.set(q.quadruple_id, q);
      if (!quads.some((q) => q.status === 'needs_review')) continue;
      client ??= await createTextModelRuntime();
      const outcome = await analyzeReview({
        runId: id,
        context,
        resources,
        client,
        archivedOpinions: quads,
        previouslyRepaired: new Set(
          quads
            .filter((q) => {
              if (!q.prompt_version.endsWith('+repair-v3')) return false;
              const call = db
                .prepare(
                  'SELECT payload_json FROM model_calls WHERE model_call_id=?',
                )
                .get(q.model_call_id);
              if (!call) return false;
              const request = JSON.parse(
                JSON.parse(call.payload_json).visible_request.input,
              );
              if (
                !request.reported_issues?.some((reason) => /^\d+:/.test(reason))
              )
                return false;
              let previous;
              try {
                previous = decodeAnalysisJson(
                  request.previous_output,
                  'extract',
                ).quadruples;
              } catch {
                return false;
              }
              if (!Array.isArray(previous)) return false;
              return previous.some(
                (item, i) =>
                  item.opinion === q.opinion &&
                  request.reported_issues?.some((reason) =>
                    reason.startsWith(i + ':'),
                  ),
              );
            })
            .map((q) => q.quadruple_id),
        ),
      });
      for (const q of outcome.quadruples) verified.set(q.quadruple_id, q);
      calls.push(...outcome.calls);
      corrections.set(row.review_id, outcome);
    }
  }
  const result = db
    .transaction(() => {
      const saved = existing();
      if (saved) return runSummary(db, saved);
      const now = new Date().toISOString();
      const next = {
        ...config,
        decision_model: jevModel,
        decision_protocol: jevVersion,
        source_run_id: sourceId,
        validation_version: validationVersion,
        recheck_resources_hash: resourcesHash,
      };
      db.prepare(
        "INSERT INTO runs (run_id,dataset_id,scope,status,config_hash,config_json,idempotency_key,request_hash,created_at,updated_at,settled) VALUES (?,?,'extraction','completed',?,?,?,?,?,?,1)",
      ).run(
        id,
        source.dataset_id,
        hash,
        JSON.stringify(next),
        key,
        hash,
        now,
        now,
      );
      for (const call of calls) recordCall(db, call);
      copyExtraction(db, sourceId, id, config.review_ids, verified);
      for (const [reviewId, outcome] of corrections) {
        const row = db
          .prepare(
            'SELECT raw_extractions_json,reasons_json FROM review_analyses WHERE run_id=? AND review_id=?',
          )
          .get(id, reviewId);
        const reasons = [
          ...new Set([...JSON.parse(row.reasons_json), ...outcome.reasons]),
        ];
        db.prepare(
          'UPDATE review_analyses SET raw_extractions_json=?,reasons_json=? WHERE run_id=? AND review_id=?',
        ).run(
          JSON.stringify([
            ...JSON.parse(row.raw_extractions_json),
            ...outcome.raw_extractions,
          ]),
          JSON.stringify(reasons),
          id,
          reviewId,
        );
      }
      const summary = runSummary(db, runById(db, id));
      if (summary.needs_review_count || summary.failed_count)
        db.prepare(
          "UPDATE runs SET status='completed_with_issues' WHERE run_id=?",
        ).run(id);
      return runSummary(db, runById(db, id));
    })
    .immediate();
  console.log(
    JSON.stringify({
      run_id: result.run_id,
      source_run_id: sourceId,
      reviews: result.processed_count,
      pending_reviews: result.needs_review_count,
      accepted_opinions: result.accepted_quadruple_count,
      total_opinions: result.quadruple_count,
    }),
  );
} finally {
  db.close();
}
