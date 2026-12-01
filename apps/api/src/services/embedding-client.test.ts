import { expect, it, vi } from 'vitest';
import {
  requestEmbeddings,
  validateEmbeddingResponse,
} from './embedding-client.js';

it('restores response order by index and rejects missing, repeated, non-finite, zero and mismatched vectors', () => {
  expect(
    validateEmbeddingResponse(
      {
        data: [
          { index: 1, embedding: [3, 4] },
          { index: 0, embedding: [1, 2] },
        ],
      },
      2,
    ).vectors,
  ).toEqual([
    [1, 2],
    [3, 4],
  ]);
  const invalid = [
    { data: [{ index: 0, embedding: [1] }] },
    {
      data: [
        { index: 0, embedding: [1] },
        { index: 0, embedding: [2] },
      ],
    },
    {
      data: [
        { index: 0, embedding: [NaN] },
        { index: 1, embedding: [2] },
      ],
    },
    {
      data: [
        { index: 0, embedding: [0] },
        { index: 1, embedding: [2] },
      ],
    },
    {
      data: [
        { index: 0, embedding: [1, 2] },
        { index: 1, embedding: [2] },
      ],
    },
  ];
  for (const payload of invalid)
    expect(() => validateEmbeddingResponse(payload, 2)).toThrow();
  expect(() =>
    validateEmbeddingResponse(
      { data: [{ index: 0, embedding: [1, 2] }] },
      1,
      3,
    ),
  ).toThrow();
});

it('sends at most 10 text-embedding-v4 inputs per request and preserves checkpoint order', async () => {
  vi.stubEnv('EMBEDDING_MODEL', 'text-embedding-v4');
  vi.stubEnv('EMBEDDING_BASE_URL', 'https://example.invalid');
  vi.stubEnv('EMBEDDING_API_KEY', 'test');
  vi.stubEnv('EMBEDDING_BATCH_SIZE', '32');
  vi.stubEnv('EMBEDDING_DIMENSION', '1');
  const sizes: number[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const texts: string[] = JSON.parse(String(init.body)).input;
    sizes.push(texts.length);
    return Response.json({
      data: texts
        .map((text, index) => ({ index, embedding: [Number(text)] }))
        .reverse(),
    });
  });
  try {
    const texts = Array.from({ length: 32 }, (_, index) => String(index + 1));
    expect((await requestEmbeddings(texts)).vectors).toEqual(
      texts.map((value) => [Number(value)]),
    );
    expect(sizes).toEqual([10, 10, 10, 2]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
