import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  analyticsInputSchema,
  spaceProjectionSchema,
  type SpaceFilters,
  type SpacePoint,
} from '@reviewlens/contracts';
import { getLocalConfig } from '../config/environment.js';
import {
  controlledPath,
  readArtifact,
  sha256,
  writeArtifact,
} from '../repositories/artifacts.js';
import { analyticsView } from './analytics-view.js';
import { projectSpaceWithWorker } from './analytics-worker.js';

const pending = new WeakMap<
  Database.Database,
  Map<string, Promise<ReturnType<typeof spaceProjectionSchema.parse>>>
>();

function source(db: Database.Database, runId: string, analyticsId: string) {
  const row = db
    .prepare(
      'SELECT input_artifact_id FROM analytics_results WHERE run_id=? AND analytics_id=?',
    )
    .get(runId, analyticsId) as { input_artifact_id: string } | undefined;
  if (!row) throw new Error('SPACE_NOT_FOUND');
  const artifact = readArtifact(db, row.input_artifact_id);
  const input = analyticsInputSchema.parse(artifact.data);
  if (input.run_id !== runId) throw new Error('SPACE_INPUT_MISMATCH');
  return { ...artifact, input };
}

async function projection(
  db: Database.Database,
  runId: string,
  analyticsId: string,
) {
  const input = source(db, runId, analyticsId);
  const saved = db
    .prepare(
      'SELECT input_hash,projection_version,artifact_id FROM opinion_spaces WHERE analytics_id=?',
    )
    .get(analyticsId) as
    | { input_hash: string; projection_version: string; artifact_id: string }
    | undefined;
  if (
    saved &&
    saved.input_hash === input.sha256 &&
    saved.projection_version === 'pca-3d-v1'
  ) {
    try {
      const cached = spaceProjectionSchema.parse(
        readArtifact(db, saved.artifact_id).data,
      );
      if (
        JSON.stringify(cached.points.map((point) => point.quadruple_id)) ===
        JSON.stringify(input.input.quadruple_ids)
      )
        return cached;
    } catch {
      // The verified source vectors can rebuild a missing display artifact.
    }
  }
  const jobId = randomUUID();
  const outputDir = controlledPath(
    getLocalConfig().dataDir,
    `worker-jobs/${jobId}`,
  );
  mkdirSync(outputDir, { recursive: true });
  const response = await projectSpaceWithWorker({
    jobId,
    input: { path: input.path, sha256: input.sha256 },
    outputDir,
  });
  const expected = join(outputDir, 'space-result.json');
  if (response.artifact.path !== expected)
    throw new Error('SPACE_PATH_MISMATCH');
  const bytes = readFileSync(expected);
  if (sha256(bytes) !== response.artifact.sha256)
    throw new Error('SPACE_HASH_MISMATCH');
  const result = spaceProjectionSchema.parse(
    JSON.parse(bytes.toString('utf8')),
  );
  if (
    JSON.stringify(result.points.map((p) => p.quadruple_id)) !==
    JSON.stringify(input.input.quadruple_ids)
  )
    throw new Error('SPACE_BINDING_MISMATCH');
  const artifact = writeArtifact(db, 'opinion_space', result);
  db.prepare(
    'INSERT INTO opinion_spaces (analytics_id,input_hash,projection_version,artifact_id,created_at) VALUES (?,?,?,?,?) ON CONFLICT(analytics_id) DO UPDATE SET input_hash=excluded.input_hash,projection_version=excluded.projection_version,artifact_id=excluded.artifact_id,created_at=excluded.created_at',
  ).run(
    analyticsId,
    input.sha256,
    result.version,
    artifact.artifact_id,
    new Date().toISOString(),
  );
  return result;
}

export async function opinionSpace(
  db: Database.Database,
  runId: string,
  analyticsId: string,
  filters: SpaceFilters = {},
) {
  const view = analyticsView(db, runId, filters, analyticsId);
  if (!view) return null;
  try {
    let jobs = pending.get(db);
    if (!jobs) {
      jobs = new Map();
      pending.set(db, jobs);
    }
    let job = jobs.get(analyticsId);
    if (!job) {
      job = projection(db, runId, analyticsId);
      jobs.set(analyticsId, job);
      void job.finally(() => jobs.delete(analyticsId)).catch(() => {});
    }
    const projected = await job;
    if (
      JSON.stringify(projected.points.map((point) => point.quadruple_id)) !==
      JSON.stringify(view.result.points.map((point) => point.quadruple_id))
    )
      throw new Error('SPACE_BINDING_MISMATCH');
    const coordinates = new Map(
      projected.points.map((p) => [p.quadruple_id, p]),
    );
    const points = view.points.map((p) => {
      const coordinate = coordinates.get(p.quadruple_id);
      if (!coordinate) throw new Error('SPACE_BINDING_MISMATCH');
      return { ...p, ...coordinate };
    });
    return {
      analytics_id: analyticsId,
      available: true,
      message: null,
      points,
    };
  } catch {
    return {
      analytics_id: analyticsId,
      available: false,
      message: '暂时无法生成空间视图，已显示保存的平面结果。',
      points: view.points.map((p) => ({ ...p, z: 0 })),
    };
  }
}

export function nearestPoints(
  points: SpacePoint[],
  ids: string[],
  vectors: number[][],
  selected: string,
) {
  const normalized = vectors.map((vector) => {
    let scale = 0;
    for (const value of vector) scale = Math.max(scale, Math.abs(value));
    const values = vector.map((v) => v / scale);
    const norm = Math.sqrt(
      values.reduce((sum, value) => sum + value * value, 0),
    );
    return values.map((v) => v / norm);
  });
  const matrix = new Map(ids.map((id, index) => [id, normalized[index]!]));
  const focal = matrix.get(selected);
  if (!focal) throw new Error('SPACE_POINT_NOT_FOUND');
  return points
    .filter((p) => p.quadruple_id !== selected && matrix.has(p.quadruple_id))
    .map((point) => ({
      point,
      score: matrix
        .get(point.quadruple_id)!
        .reduce((sum, value, index) => sum + value * focal[index]!, 0),
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.point.quadruple_id.localeCompare(b.point.quadruple_id, 'en'),
    )
    .slice(0, 3)
    .map((row) => row.point);
}

export async function spaceNeighbors(
  db: Database.Database,
  runId: string,
  analyticsId: string,
  id: string,
  filters: SpaceFilters,
) {
  const space = await opinionSpace(db, runId, analyticsId, filters);
  if (!space || !space.points.some((p) => p.quadruple_id === id)) return null;
  if (!space.available) return { available: false, items: [] };
  try {
    const input = source(db, runId, analyticsId).input;
    return {
      available: true,
      items: nearestPoints(
        space.points,
        input.quadruple_ids,
        input.vectors,
        id,
      ),
    };
  } catch {
    return { available: false, items: [] };
  }
}
