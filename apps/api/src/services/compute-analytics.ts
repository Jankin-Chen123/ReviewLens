import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  analyticsInputSchema,
  analyticsParametersSchema,
  analyticsResultSchema,
  type AnalyticsInput,
  type AnalyticsParameters,
  type AnalyticsResult,
} from '@reviewlens/contracts';
import { getLocalConfig, projectRoot } from '../config/environment.js';
import {
  controlledPath,
  readArtifact,
  sha256,
  writeArtifact,
} from '../repositories/artifacts.js';
import { analyzeWithWorker } from './analytics-worker.js';

export function analyticsProgramHash() {
  const files = [
    'workers/analytics/uv.lock',
    'workers/analytics/src/reviewlens_analytics/analysis.py',
    'workers/analytics/src/reviewlens_analytics/file_job.py',
    'workers/analytics/src/reviewlens_analytics/__main__.py',
  ];
  return sha256(
    JSON.stringify(
      files.map((file) => readFileSync(join(projectRoot, file), 'utf8')),
    ),
  );
}
function validateResult(
  result: AnalyticsResult,
  input: AnalyticsInput,
  parameters: AnalyticsParameters,
) {
  if (
    result.run_id !== input.run_id ||
    result.input_dimension !== input.dimension ||
    JSON.stringify(result.embedding_batch_ids) !==
      JSON.stringify(input.embedding_batch_ids) ||
    JSON.stringify(result.parameters) !== JSON.stringify(parameters) ||
    JSON.stringify(result.points.map((item) => item.quadruple_id)) !==
      JSON.stringify(input.quadruple_ids)
  )
    throw new Error('ANALYTICS_BINDING_MISMATCH');
  const clustered = result.points.filter(
    (item) => item.cluster_label !== null && item.cluster_label >= 0,
  );
  const noise = result.points.filter((item) => item.is_noise);
  const skipped = result.points.filter((item) => item.cluster_label === null);
  const clusters = new Set(clustered.map((item) => item.cluster_label));
  const metrics = result.metrics;
  if (
    result.points.some(
      (item) => item.is_noise !== (item.cluster_label === -1),
    ) ||
    metrics.sample_count !== input.quadruple_ids.length ||
    metrics.cluster_count !== clusters.size ||
    metrics.clustered_count !== clustered.length ||
    metrics.noise_count !== noise.length ||
    metrics.skipped_count !== skipped.length ||
    clustered.length + noise.length + skipped.length !== result.points.length
  )
    throw new Error('ANALYTICS_COUNT_MISMATCH');
  if (
    result.clustering_status === 'skipped'
      ? skipped.length !== result.points.length
      : skipped.length !== 0
  )
    throw new Error('ANALYTICS_STATE_MISMATCH');
}
export async function computeAnalytics(
  db: Database.Database,
  inputValue: AnalyticsInput,
  parameterValue: AnalyticsParameters,
  signal?: AbortSignal,
) {
  const input = analyticsInputSchema.parse(inputValue);
  const parameters = analyticsParametersSchema.parse(parameterValue);
  const accepted = (
    db
      .prepare(
        "SELECT quadruple_id FROM quadruples WHERE run_id=? AND status='accepted'",
      )
      .all(input.run_id) as { quadruple_id: string }[]
  ).map((row) => row.quadruple_id);
  if (
    input.quadruple_ids.length !== accepted.length ||
    input.quadruple_ids.some((id) => !accepted.includes(id))
  )
    throw new Error('ANALYTICS_INPUT_OUTSIDE_ACCEPTED_SCOPE');
  const configHash = sha256(
    JSON.stringify({
      input,
      parameters,
      program_hash: analyticsProgramHash(),
      python: process.env.PYTHON_EXECUTABLE ?? 'local-venv',
    }),
  );
  const existing = db
    .prepare('SELECT * FROM analytics_results WHERE run_id=? AND config_hash=?')
    .get(input.run_id, configHash) as
    { analytics_id: string; result_artifact_id: string } | undefined;
  if (existing) {
    const result = analyticsResultSchema.parse(
      readArtifact(db, existing.result_artifact_id).data,
    );
    validateResult(result, input, parameters);
    return { analytics_id: existing.analytics_id, result, reused: true };
  }
  if (signal?.aborted) throw new Error('RUN_CANCELLED');
  const inputArtifact = writeArtifact(db, 'analytics_input', input);
  const jobId = randomUUID();
  const outputDir = controlledPath(
    getLocalConfig().dataDir,
    `worker-jobs/${jobId}`,
  );
  mkdirSync(outputDir, { recursive: true });
  controlledPath(
    realpathSync(getLocalConfig().dataDir),
    realpathSync(outputDir),
  );
  const response = await analyzeWithWorker({
    jobId,
    input: { path: inputArtifact.path, sha256: inputArtifact.sha256 },
    outputDir,
    parameters,
    signal,
  });
  if (signal?.aborted) throw new Error('RUN_CANCELLED');
  const expected = join(outputDir, 'analytics-result.json');
  if (response.artifact.path !== expected)
    throw new Error('WORKER_ARTIFACT_PATH_MISMATCH');
  controlledPath(realpathSync(outputDir), realpathSync(expected));
  const content = readFileSync(expected);
  if (sha256(content) !== response.artifact.sha256)
    throw new Error('WORKER_ARTIFACT_HASH_MISMATCH');
  const result = analyticsResultSchema.parse(
    JSON.parse(content.toString('utf8')),
  );
  validateResult(result, input, parameters);
  const artifact = writeArtifact(db, 'analytics_result', result);
  const analyticsId = randomUUID();
  db.transaction(() => {
    db.prepare(
      'INSERT INTO analytics_results (analytics_id,run_id,config_hash,input_artifact_id,result_artifact_id,payload_json,created_at) VALUES (?,?,?,?,?,?,?)',
    ).run(
      analyticsId,
      input.run_id,
      configHash,
      inputArtifact.artifact_id,
      artifact.artifact_id,
      JSON.stringify(result),
      new Date().toISOString(),
    );
    const labels = [
      ...new Set(
        result.points.flatMap((point) =>
          point.cluster_label !== null && point.cluster_label >= 0
            ? [point.cluster_label]
            : [],
        ),
      ),
    ];
    for (const label of labels)
      db.prepare(
        'INSERT INTO clusters (analytics_id,cluster_id,label,member_count) VALUES (?,?,?,?)',
      ).run(
        analyticsId,
        `${analyticsId}:cluster-${label}`,
        label,
        result.points.filter((point) => point.cluster_label === label).length,
      );
    const member = db.prepare(
      'INSERT INTO cluster_members (analytics_id,quadruple_id,cluster_id,is_noise,x,y) VALUES (?,?,?,?,?,?)',
    );
    for (const point of result.points)
      member.run(
        analyticsId,
        point.quadruple_id,
        point.cluster_label !== null && point.cluster_label >= 0
          ? `${analyticsId}:cluster-${point.cluster_label}`
          : null,
        Number(point.is_noise),
        point.x,
        point.y,
      );
  })();
  return { analytics_id: analyticsId, result, reused: false };
}
