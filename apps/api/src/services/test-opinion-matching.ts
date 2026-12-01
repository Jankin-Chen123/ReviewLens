import type { TestOpinion, TestMatchingRule } from '@reviewlens/contracts';
import { whitespaceKey } from './annotations.js';

const compact = (text: string | null) => text?.replace(/\s+/gu, '') || null;

export function matchTestOpinions<T extends TestOpinion>(
  gold: T[],
  predicted: T[],
  rule: TestMatchingRule,
) {
  const normalize = rule === 'diaasq-compact-v1' ? compact : whitespaceKey;
  const key = (item: TestOpinion) =>
    JSON.stringify([
      normalize(item.aspect),
      normalize(item.target),
      normalize(item.opinion),
      item.sentiment,
    ]);
  const remaining: (string | null)[] = gold.map(key);
  const falsePositives: T[] = [];
  let tp = 0;
  for (const prediction of predicted) {
    const index = remaining.indexOf(key(prediction));
    if (index === -1) falsePositives.push(prediction);
    else {
      remaining[index] = null;
      tp++;
    }
  }
  return {
    tp,
    fp: falsePositives.length,
    fn: remaining.filter(Boolean).length,
    false_positives: falsePositives,
    false_negatives: gold.filter((_, i) => remaining[i] !== null),
  };
}
