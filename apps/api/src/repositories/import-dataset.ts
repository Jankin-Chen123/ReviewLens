import type Database from 'better-sqlite3';
import type { ImportPreview } from '@reviewlens/contracts';

// The caller commits the dataset and its import record in one transaction.
export function insertDataset(
  db: Database.Database,
  datasetId: string,
  preview: ImportPreview,
  policy: string,
) {
  const report = {
    total_records: preview.total_records,
    accepted_count: preview.accepted_count,
    rejected_count: preview.rejected_count,
    duplicate_count: preview.duplicate_count,
    errors: preview.errors,
    warnings: preview.warnings,
  };
  db.prepare(
    'INSERT INTO datasets (dataset_id, name, source, is_mock, collected_at, source_hash, import_policy, created_at, import_report_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    datasetId,
    preview.dataset!.name,
    preview.dataset!.source,
    Number(preview.dataset!.is_mock),
    preview.dataset!.collected_at,
    preview.source_hash,
    policy,
    new Date().toISOString(),
    JSON.stringify(report),
  );
  const insert = db.prepare(
    'INSERT INTO reviews (dataset_id, review_id, payload_json, import_warnings_json, source_rows_json) VALUES (?, ?, ?, ?, ?)',
  );
  for (const review of preview.reviews) {
    const warnings = preview.warnings.filter(
      (warning) => warning.review_id === review.review_id,
    );
    insert.run(
      datasetId,
      review.review_id,
      JSON.stringify(review),
      JSON.stringify(warnings),
      JSON.stringify(
        preview.source_rows.filter(
          (source) => source.review_id === review.review_id,
        ),
      ),
    );
  }
}
