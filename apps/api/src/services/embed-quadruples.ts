import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  analyticsInputSchema,
  embeddingManifestSchema,
  quadrupleSchema,
  type EmbeddingManifest,
  type EmbeddingTemplate,
  type Quadruple,
} from '@reviewlens/contracts';
import { getCapabilities } from '../config/environment.js';
import {
  readArtifact,
  sha256,
  writeArtifact,
} from '../repositories/artifacts.js';
import { requestEmbeddings } from './embedding-client.js';

type VectorResponse = Awaited<ReturnType<typeof requestEmbeddings>>;
export function embeddingText(quad: Quadruple, template: EmbeddingTemplate) {
  if (template === 'aspect-opinion-v1')
    return `功能：${quad.normalized_aspect ?? '未知'}；观点：${quad.opinion}`;
  return `功能：${quad.normalized_aspect ?? '未知'}；手机：${quad.normalized_target ?? quad.target ?? '未知'}；观点：${quad.opinion}；情感：${quad.sentiment}`;
}
const matrixSchema = z.array(z.array(z.number().finite()).min(1));
function validMatrix(value: unknown, count: number, dimension: number) {
  const matrix = matrixSchema.parse(value);
  if (
    matrix.length !== count ||
    matrix.some(
      (row) => row.length !== dimension || !row.some((item) => item !== 0),
    )
  )
    throw new Error('EMBEDDING_ARTIFACT_INVALID_VECTOR');
  return matrix;
}
export async function embedAcceptedQuadruples(
  db: Database.Database,
  runId: string,
  options: {
    template: EmbeddingTemplate;
    signal?: AbortSignal;
    request?: (
      texts: string[],
      signal?: AbortSignal,
    ) => Promise<VectorResponse>;
    onBatch?: (summary: {
      embedding_batch_id: string;
      count: number;
      reused: boolean;
    }) => void;
  } = { template: 'atos-v1' },
) {
  if (!db.prepare('SELECT run_id FROM runs WHERE run_id=?').get(runId))
    throw new Error('RUN_NOT_FOUND');
  const quads = (
    db
      .prepare(
        "SELECT q.payload_json FROM quadruples q JOIN runs n ON n.run_id=q.run_id JOIN reviews r ON r.dataset_id=n.dataset_id AND r.review_id=q.review_id WHERE q.run_id=? AND q.status='accepted' ORDER BY r.rowid,q.quadruple_id",
      )
      .all(runId) as { payload_json: string }[]
  ).map((row) => quadrupleSchema.parse(JSON.parse(row.payload_json)));
  const texts = quads.map((quad) => embeddingText(quad, options.template));
  const batchSize = Number(process.env.EMBEDDING_BATCH_SIZE || 32);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1)
    throw new Error('EMBEDDING_BATCH_LIMIT');
  const model =
    process.env.EMBEDDING_MODEL ??
    (options.request ? 'simulated-embedding' : '');
  if (
    quads.length &&
    !options.request &&
    getCapabilities().embedding.status !== 'unverified'
  )
    throw new Error('EMBEDDING_CONFIGURATION_INVALID');
  const configHash = sha256(
    JSON.stringify({
      version: 'embedding-store-v1',
      template: options.template,
      batch_size: batchSize,
      service: ['BASE_URL', 'MODEL', 'API_KEY', 'DIMENSION'].map(
        (key) => process.env[`EMBEDDING_${key}`] ?? '',
      ),
      bindings: quads.map((quad, index) => [quad.quadruple_id, texts[index]]),
    }),
  );
  const manifests: EmbeddingManifest[] = [];
  const vectors: number[][] = [];
  let dimension = process.env.EMBEDDING_DIMENSION
    ? Number(process.env.EMBEDDING_DIMENSION)
    : undefined;
  let reportedVersion: string | undefined;
  let reportedModel: string | undefined;
  const checkIdentity = (
    nextDimension: number,
    nextModel: string,
    nextVersion: string,
  ) => {
    if (dimension !== undefined && nextDimension !== dimension)
      throw new Error('EMBEDDING_DIMENSION_CHANGED');
    if (reportedVersion !== undefined && nextVersion !== reportedVersion)
      throw new Error('EMBEDDING_VERSION_CHANGED');
    if (reportedModel !== undefined && nextModel !== reportedModel)
      throw new Error('EMBEDDING_MODEL_CHANGED');
  };
  for (let offset = 0; offset < quads.length; offset += batchSize) {
    if (options.signal?.aborted) throw new Error('RUN_CANCELLED');
    const batchIndex = offset / batchSize;
    const inputs = texts.slice(offset, offset + batchSize);
    const ids = quads
      .slice(offset, offset + batchSize)
      .map((quad) => quad.quadruple_id);
    const inputHash = sha256(
      JSON.stringify({
        template_version: options.template,
        input_texts: inputs,
      }),
    );
    const existing = db
      .prepare(
        'SELECT manifest_json FROM embedding_batches WHERE run_id=? AND config_hash=? AND batch_index=?',
      )
      .get(runId, configHash, batchIndex) as
      { manifest_json: string } | undefined;
    let manifest: EmbeddingManifest;
    let matrix: number[][];
    let reused = false;
    if (existing) {
      manifest = embeddingManifestSchema.parse(
        JSON.parse(existing.manifest_json),
      );
      if (
        manifest.input_hash !== inputHash ||
        JSON.stringify(manifest.quadruple_ids) !== JSON.stringify(ids)
      )
        throw new Error('EMBEDDING_CHECKPOINT_MISMATCH');
      const artifact = readArtifact(db, manifest.artifact_id);
      if (artifact.sha256 !== manifest.file_hash)
        throw new Error('EMBEDDING_ARTIFACT_HASH_MISMATCH');
      matrix = validMatrix(artifact.data, inputs.length, manifest.dimension);
      reused = true;
    } else {
      const cacheKey = sha256(
        JSON.stringify({
          template: options.template,
          input_hash: inputHash,
          service: ['BASE_URL', 'MODEL', 'API_KEY', 'DIMENSION'].map(
            (key) => process.env[`EMBEDDING_${key}`] ?? '',
          ),
        }),
      );
      let cached = db
        .prepare('SELECT * FROM embedding_cache WHERE cache_key=?')
        .get(cacheKey) as
        | {
            artifact_id: string;
            dimension: number;
            model: string;
            reported_model: string;
            reported_version: string;
          }
        | undefined;
      let cachedInputs = inputs;
      if (!cached) {
        const canonical = JSON.stringify([...inputs].sort());
        const previous = db
          .prepare(
            'SELECT manifest_json FROM embedding_batches ORDER BY created_at',
          )
          .all() as { manifest_json: string }[];
        for (const row of previous) {
          const prior = embeddingManifestSchema.parse(
            JSON.parse(row.manifest_json),
          );
          if (
            prior.template_version !== options.template ||
            prior.input_texts.length !== inputs.length ||
            JSON.stringify([...prior.input_texts].sort()) !== canonical
          )
            continue;
          if (
            prior.input_hash !==
            sha256(
              JSON.stringify({
                template_version: options.template,
                input_texts: prior.input_texts,
              }),
            )
          )
            throw new Error('EMBEDDING_CACHE_BINDING_MISMATCH');
          const priorKey = sha256(
            JSON.stringify({
              template: options.template,
              input_hash: prior.input_hash,
              service: ['BASE_URL', 'MODEL', 'API_KEY', 'DIMENSION'].map(
                (key) => process.env[`EMBEDDING_${key}`] ?? '',
              ),
            }),
          );
          const match = db
            .prepare('SELECT * FROM embedding_cache WHERE cache_key=?')
            .get(priorKey) as typeof cached;
          if (match) {
            cached = match;
            cachedInputs = prior.input_texts;
            break;
          }
        }
      }
      let artifact: { artifact_id: string; sha256: string };
      let responseDimension: number;
      let responseModel: string;
      let responseVersion: string;
      if (cached) {
        const content = readArtifact(db, cached.artifact_id);
        const source = validMatrix(
          content.data,
          inputs.length,
          cached.dimension,
        );
        const positions = new Map<string, number[]>();
        for (const [index, text] of cachedInputs.entries()) {
          const entries = positions.get(text) ?? [];
          entries.push(index);
          positions.set(text, entries);
        }
        matrix = inputs.map((text) => {
          const index = positions.get(text)?.shift();
          if (index === undefined)
            throw new Error('EMBEDDING_CACHE_BINDING_MISMATCH');
          return source[index]!;
        });
        artifact = { artifact_id: cached.artifact_id, sha256: content.sha256 };
        responseDimension = cached.dimension;
        responseModel = cached.reported_model;
        responseVersion = cached.reported_version;
        reused = true;
        checkIdentity(responseDimension, responseModel, responseVersion);
        if (JSON.stringify(cachedInputs) !== JSON.stringify(inputs)) {
          artifact = writeArtifact(db, 'embedding_vectors', matrix);
          db.prepare(
            'INSERT INTO embedding_cache(cache_key,artifact_id,dimension,model,reported_model,reported_version,created_at) VALUES(?,?,?,?,?,?,?)',
          ).run(
            cacheKey,
            artifact.artifact_id,
            responseDimension,
            model,
            responseModel,
            responseVersion,
            new Date().toISOString(),
          );
        }
      } else {
        const response = await (options.request ?? requestEmbeddings)(
          inputs,
          options.signal,
        );
        if (options.signal?.aborted) throw new Error('RUN_CANCELLED');
        matrix = validMatrix(
          response.vectors,
          inputs.length,
          response.dimension,
        );
        responseDimension = response.dimension;
        responseModel = response.reportedModel;
        responseVersion = response.reportedVersion;
        checkIdentity(responseDimension, responseModel, responseVersion);
        artifact = writeArtifact(db, 'embedding_vectors', matrix);
        db.prepare(
          'INSERT INTO embedding_cache (cache_key,artifact_id,dimension,model,reported_model,reported_version,created_at) VALUES (?,?,?,?,?,?,?)',
        ).run(
          cacheKey,
          artifact.artifact_id,
          responseDimension,
          model,
          responseModel,
          responseVersion,
          new Date().toISOString(),
        );
      }
      manifest = embeddingManifestSchema.parse({
        schema_version: '1.0.0',
        embedding_batch_id: randomUUID(),
        run_id: runId,
        quadruple_ids: ids,
        input_texts: inputs,
        template_version: options.template,
        provider_id: 'reviewlens-embedding',
        model,
        reported_model: responseModel,
        reported_version: responseVersion,
        dimension: responseDimension,
        dtype: 'float64-json',
        normalized: false,
        input_hash: inputHash,
        file_hash: artifact.sha256,
        artifact_id: artifact.artifact_id,
      });
    }
    checkIdentity(
      manifest.dimension,
      manifest.reported_model,
      manifest.reported_version,
    );
    if (!existing)
      db.prepare(
        'INSERT INTO embedding_batches (embedding_batch_id,run_id,config_hash,batch_index,manifest_json,artifact_id,created_at) VALUES (?,?,?,?,?,?,?)',
      ).run(
        manifest.embedding_batch_id,
        runId,
        configHash,
        batchIndex,
        JSON.stringify(manifest),
        manifest.artifact_id,
        new Date().toISOString(),
      );
    dimension = manifest.dimension;
    reportedVersion = manifest.reported_version;
    reportedModel = manifest.reported_model;
    manifests.push(manifest);
    vectors.push(...matrix);
    options.onBatch?.({
      embedding_batch_id: manifest.embedding_batch_id,
      count: ids.length,
      reused,
    });
  }
  const input = analyticsInputSchema.parse({
    schema_version: '1.0.0',
    run_id: runId,
    embedding_batch_ids: manifests.map((item) => item.embedding_batch_id),
    quadruple_ids: quads.map((quad) => quad.quadruple_id),
    dimension: dimension ?? 0,
    vectors,
  });
  return { input, manifests, configHash };
}
