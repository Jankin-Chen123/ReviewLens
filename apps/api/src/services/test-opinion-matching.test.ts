import { expect, it } from 'vitest';
import { matchTestOpinions } from './test-opinion-matching.js';
it('removes DiaASQ segmentation whitespace for comparison only and consumes each reference once', () => {
  const gold = {
    aspect: null,
    target: '10u',
    opinion: '丝滑流畅',
    sentiment: 'positive' as const,
  };
  const predicted = { ...gold, target: '10 u', opinion: '丝\u3000滑 流畅' };
  expect(
    matchTestOpinions([gold], [predicted, predicted], 'diaasq-compact-v1'),
  ).toEqual({
    tp: 1,
    fp: 1,
    fn: 0,
    false_positives: [predicted],
    false_negatives: [],
  });
  expect(matchTestOpinions([gold], [predicted], 'strict-v1').tp).toBe(0);
  expect(
    matchTestOpinions(
      [gold],
      [{ ...predicted, opinion: '十分丝滑流畅' }],
      'diaasq-compact-v1',
    ).tp,
  ).toBe(0);
});
