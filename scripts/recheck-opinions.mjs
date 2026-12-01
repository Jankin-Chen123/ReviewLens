import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { getLocalConfig } from '../apps/api/dist/config/environment.js';
import { openDatabase } from '../apps/api/dist/repositories/database.js';
import {
  copyExtraction,
  runById,
  runSummary,
} from '../apps/api/dist/repositories/analysis.js';
import {
  loadAnalysisResources,
  validationVersion,
} from '../apps/api/dist/services/analysis-resources.js';

// Create an extraction-only snapshot; graphs, narratives and scores are bound
// to the original run. Repeating the command reuses the same snapshot.
const sourceId = process.argv[2];
if (!sourceId) throw new Error('请提供要重新核对的历史任务 ID');
const db = openDatabase(join(getLocalConfig().dataDir, 'reviewlens.sqlite'));
try {
  const result = db
    .transaction(() => {
      const source = runById(db, sourceId);
      if (
        !source ||
        !['completed', 'completed_with_issues'].includes(source.status)
      )
        throw new Error('请选择已结束的分析任务');
      const config = JSON.parse(source.config_json);
      if ((config.extraction_variant ?? 'validated') !== 'validated')
        throw new Error('仅支持产品分析结果');
      const resourcesHash = loadAnalysisResources().hash;
      const hash = createHash('sha256')
        .update(JSON.stringify([sourceId, resourcesHash]))
        .digest('hex');
      const key = 'recheck-' + hash;
      const existing = db
        .prepare('SELECT * FROM runs WHERE idempotency_key=?')
        .get(key);
      if (existing) return runSummary(db, existing);
      const id = randomUUID();
      const now = new Date().toISOString();
      const next = {
        ...config,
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
      copyExtraction(db, sourceId, id, config.review_ids);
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
