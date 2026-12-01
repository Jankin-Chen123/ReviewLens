import type Database from 'better-sqlite3';
import {
  testOpinionSchema,
  type TestOpinion,
  type TestMatchingRule,
  type TestSetDetail,
} from '@reviewlens/contracts';
import { matchTestOpinions } from './test-opinion-matching.js';
import { scoreCounts } from './evaluate.js';

type Answer = { review_id: string; answer: TestOpinion[] };

function compare(
  db: Database.Database,
  datasetId: string,
  runId: string,
  answers: Answer[],
  rule: TestMatchingRule,
) {
  const reviews = db
    .prepare(
      'SELECT r.review_id,r.payload_json,a.status FROM reviews r LEFT JOIN review_analyses a ON a.review_id=r.review_id AND a.run_id=? WHERE r.dataset_id=?',
    )
    .all(runId, datasetId) as {
    review_id: string;
    payload_json: string;
    status: string | null;
  }[];
  const byId = new Map(reviews.map((row) => [row.review_id, row]));
  const predictions = new Map<string, TestOpinion[]>();
  for (const row of db
    .prepare(
      "SELECT q.review_id,q.payload_json FROM quadruples q JOIN review_analyses a ON a.run_id=q.run_id AND a.review_id=q.review_id WHERE q.run_id=? AND q.status='accepted' AND a.status='accepted' ORDER BY q.quadruple_id",
    )
    .all(runId) as { review_id: string; payload_json: string }[]) {
    const { aspect, target, opinion, sentiment } = JSON.parse(row.payload_json);
    const list = predictions.get(row.review_id) ?? [];
    list.push(testOpinionSchema.parse({ aspect, target, opinion, sentiment }));
    predictions.set(row.review_id, list);
  }
  let tp = 0,
    fp = 0,
    fn = 0;
  const differences = [];
  for (const { review_id, answer } of answers) {
    const review = byId.get(review_id)!;
    const result = matchTestOpinions(
      answer,
      predictions.get(review_id) ?? [],
      rule,
    );
    tp += result.tp;
    fp += result.fp;
    fn += result.fn;
    if (result.fp || result.fn || review.status !== 'accepted') {
      differences.push({
        review_id,
        text: JSON.parse(review.payload_json).text,
        status: review.status ?? 'unprocessed',
        missed: result.false_negatives,
        extra: result.false_positives,
      });
    }
  }
  return { matching_rule: rule, score: scoreCounts(tp, fp, fn), differences };
}

// Called when product analysis finishes. A read can also recover a score after a restart.
export function scoreTestRun(
  db: Database.Database,
  runId: string,
): TestSetDetail['report'] {
  const saved = db
    .prepare(
      'SELECT t.dataset_id,t.report_json,d.source FROM evaluation_test_sets t JOIN datasets d ON t.dataset_id=d.dataset_id WHERE t.run_id=?',
    )
    .get(runId) as
    | { dataset_id: string; source: string; report_json: string | null }
    | undefined;
  if (!saved) return null;
  const rule =
    saved.source === 'diaasq-zh-valid' ? 'diaasq-compact-v1' : 'strict-v1';
  if (saved.report_json) {
    const cached = JSON.parse(saved.report_json);
    if ((cached.matching_rule ?? 'strict-v1') === rule) return cached;
  }
  const reference = db
    .prepare('SELECT answers_json FROM evaluation_test_sets WHERE dataset_id=?')
    .get(saved.dataset_id) as { answers_json: string };
  const report = compare(
    db,
    saved.dataset_id,
    runId,
    JSON.parse(reference.answers_json),
    rule,
  );
  db.prepare(
    'UPDATE evaluation_test_sets SET report_json=? WHERE run_id=?',
  ).run(JSON.stringify(report), runId);
  return report;
}
