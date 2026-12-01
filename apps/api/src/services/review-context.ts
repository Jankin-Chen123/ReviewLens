import { createHash } from 'node:crypto';
import {
  identifiedModel,
  type ProductTitle,
  type Review,
} from '@reviewlens/contracts';

export function normalizeReviewText(text: string) {
  return text
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t ]+/g, ' ')
    .trim();
}
export function duplicateGroups(reviews: Review[]) {
  const grouped = new Map<string, string[]>();
  for (const review of reviews) {
    const text = normalizeReviewText(review.text);
    if (!text) continue;
    const ids = grouped.get(text) || [];
    ids.push(review.review_id);
    grouped.set(text, ids);
  }
  const result = new Map<string, string>();
  for (const [text, ids] of grouped)
    if (ids.length > 1) {
      const id = `dup-${createHash('sha256').update(text).digest('hex').slice(0, 20)}`;
      ids.forEach((reviewId) => result.set(reviewId, id));
    }
  return result;
}
export type ReviewContext = {
  productTitles?: ReadonlyMap<string, ProductTitle>;
  focus: Review;
  ancestors: Review[];
  warnings: string[];
};
export function buildReviewContext(
  focus: Review,
  all: ReadonlyMap<string, Review>,
  options: { maxDepth?: number; maxContextUnits?: number } = {},
): ReviewContext {
  const maxDepth = options.maxDepth ?? 5;
  const maxContextUnits = options.maxContextUnits ?? 6000;
  const ancestors: Review[] = [];
  const warnings: string[] = [];
  const visited = new Set([focus.review_id]);
  let child = focus;
  let units = 0;
  while (child.reply_to) {
    if (visited.has(child.reply_to)) {
      warnings.push('REPLY_CYCLE');
      break;
    }
    if (ancestors.length >= maxDepth) {
      warnings.push('CONTEXT_DEPTH_LIMIT');
      break;
    }
    const parent = all.get(child.reply_to);
    if (!parent) {
      warnings.push('CONTEXT_MISSING');
      break;
    }
    if (
      child.thread_id &&
      parent.thread_id &&
      child.thread_id !== parent.thread_id
    ) {
      warnings.push('CROSS_THREAD_CONTEXT_EXCLUDED');
      break;
    }
    if (units + parent.text.length > maxContextUnits) {
      warnings.push('CONTEXT_BUDGET_LIMIT');
      break;
    }
    ancestors.push(parent);
    visited.add(parent.review_id);
    units += parent.text.length;
    child = parent;
  }
  return { focus, ancestors, warnings };
}
export function productTitleInput(context: ReviewContext, review: Review) {
  const fields = context.productTitles?.get(review.target_hint ?? '');
  return (
    fields && {
      product_title_fields: fields,
      product_model: identifiedModel(fields),
    }
  );
}
export function modelReviewInput(context: ReviewContext) {
  const pick = (review: Review) => ({
    review_id: review.review_id,
    user_id: review.user_id,
    text: review.text,
    target_hint: review.target_hint,
    ...productTitleInput(context, review),
    created_at: review.created_at,
  });
  return {
    focus: pick(context.focus),
    ancestors: context.ancestors.map(pick),
    context_warnings: context.warnings,
  };
}
