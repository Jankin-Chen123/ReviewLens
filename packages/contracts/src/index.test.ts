import { describe, expect, it } from 'vitest';
import { reviewSchema } from './index.js';

describe('review boundary', () => {
  it('preserves raw whitespace and emoji without inventing identity or timestamps', () => {
    const review = reviewSchema.parse({
      review_id: 'r1',
      text: '  手机📱 很好\n',
    });
    expect(review.text).toBe('  手机📱 很好\n');
    expect(review.user_id).toBeNull();
    expect(review.created_at).toBeNull();
  });
  it('rejects non-string text and timestamps without a timezone', () => {
    expect(reviewSchema.safeParse({ review_id: 'r1', text: 123 }).success).toBe(
      false,
    );
    expect(
      reviewSchema.safeParse({
        review_id: 'r1',
        text: '',
        created_at: '2026-11-11T10:00:00',
      }).success,
    ).toBe(false);
  });
});
