import { expect, it } from 'vitest';
import { nearestPoints } from './opinion-space.js';
import {
  exampleDetail,
  exampleNeighbors,
  exampleSpace,
} from './space-example.js';

it('ranks raw-vector cosine similarity with stable ties and current filters', () => {
  const points = exampleSpace().points.slice(0, 4);
  const ids = points.map((point) => point.quadruple_id);
  const vectors = [
    [1, 0],
    [0, 1],
    [2, 0],
    [1, 0],
  ];
  expect(
    nearestPoints(points, ids, vectors, ids[0]!).map(
      (point) => point.quadruple_id,
    ),
  ).toEqual([ids[2], ids[3], ids[1]]);
  expect(
    nearestPoints(points.slice(0, 2), ids, vectors, ids[0]!).map(
      (point) => point.quadruple_id,
    ),
  ).toEqual([ids[1]]);
  expect(nearestPoints(points.slice(0, 1), ids, vectors, ids[0]!)).toEqual([]);
});

it('keeps the synthetic multi-opinion example bound to distinct source spans', () => {
  const points = exampleSpace().points.filter(
    (point) => point.review_id === 'demo-multiple-opinions',
  );
  expect(points).toHaveLength(2);
  const details = points.map((point) => exampleDetail(point.quadruple_id)!);
  expect(details[0]!.text).toBe(details[1]!.text);
  for (const [index, detail] of details.entries()) {
    const range = detail.highlights[0]!;
    expect(detail.text.slice(range.start, range.end)).toBe(
      points[index]!.opinion,
    );
  }
  const filtered = exampleNeighbors(points[0]!.quadruple_id, {
    aspect: '拍照',
  });
  expect(filtered!.items).toHaveLength(3);
  expect(filtered!.items.every((point) => point.aspect === '拍照')).toBe(true);
});
