import { z } from 'zod';

const embeddingResponseSchema = z.object({
  model: z.string().optional(),
  model_version: z.string().optional(),
  data: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      embedding: z.array(z.number().finite()).min(1),
    }),
  ),
});

export function validateEmbeddingResponse(
  payload: unknown,
  count: number,
  expectedDimension?: number,
) {
  const parsed = embeddingResponseSchema.safeParse(payload);
  if (!parsed.success || parsed.data.data.length !== count)
    throw new Error('EMBEDDING_INVALID_RESPONSE');
  const vectors: number[][] = new Array(count);
  let dimension = expectedDimension;
  for (const item of parsed.data.data) {
    if (item.index >= count || vectors[item.index])
      throw new Error('EMBEDDING_INVALID_INDICES');
    dimension ??= item.embedding.length;
    if (
      item.embedding.length !== dimension ||
      !item.embedding.some((value) => value !== 0)
    )
      throw new Error('EMBEDDING_INVALID_VECTOR');
    vectors[item.index] = item.embedding;
  }
  if (vectors.filter(Boolean).length !== count)
    throw new Error('EMBEDDING_MISSING_VECTOR');
  return {
    vectors,
    dimension: dimension!,
    reportedModel: parsed.data.model ?? 'unreported',
    reportedVersion: parsed.data.model_version ?? 'unreported',
  };
}

export async function requestEmbeddings(texts: string[], signal?: AbortSignal) {
  const batchSize = Number(process.env.EMBEDDING_BATCH_SIZE || 32);
  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize <= 0 ||
    !texts.length ||
    texts.length > batchSize
  )
    throw new Error('EMBEDDING_BATCH_LIMIT');
  if (
    !process.env.EMBEDDING_BASE_URL ||
    !process.env.EMBEDDING_MODEL ||
    !process.env.EMBEDDING_API_KEY
  )
    throw new Error('EMBEDDING_NOT_CONFIGURED');
  // The persisted checkpoint can hold more inputs than one provider request.
  const requestSize =
    process.env.EMBEDDING_MODEL === 'text-embedding-v4'
      ? Math.min(batchSize, 10)
      : batchSize;
  const first = await requestBatch(texts.slice(0, requestSize), signal);
  for (let offset = requestSize; offset < texts.length; offset += requestSize) {
    const batch = await requestBatch(
      texts.slice(offset, offset + requestSize),
      signal,
    );
    if (
      batch.dimension !== first.dimension ||
      batch.reportedModel !== first.reportedModel ||
      batch.reportedVersion !== first.reportedVersion
    )
      throw new Error('EMBEDDING_INCONSISTENT_BATCH');
    first.vectors.push(...batch.vectors);
  }
  return first;
}

async function requestBatch(texts: string[], signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(
    Number(process.env.MODEL_REQUEST_TIMEOUT_MS || 90000),
  );
  const response = await fetch(
    process.env.EMBEDDING_BASE_URL!.replace(/\/$/, '') + '/embeddings',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.EMBEDDING_API_KEY}`,
      },
      body: JSON.stringify({
        model: process.env.EMBEDDING_MODEL,
        input: texts,
        encoding_format: 'float',
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    },
  ).catch(() => {
    throw new Error('EMBEDDING_CONNECTION_FAILED');
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`EMBEDDING_HTTP_${response.status}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('EMBEDDING_INVALID_JSON');
  }
  return validateEmbeddingResponse(
    payload,
    texts.length,
    process.env.EMBEDDING_DIMENSION
      ? Number(process.env.EMBEDDING_DIMENSION)
      : undefined,
  );
}
