import { z } from 'zod';

export const jdCategoryLabels = {
  positive: '好评',
  neutral: '中评',
  negative: '差评',
} as const;
export type JdCategory = keyof typeof jdCategoryLabels;

const count = z.number().int().min(0).max(200);
export const jdQuotasSchema = z
  .strictObject({ positive: count, neutral: count, negative: count })
  .refine((quotas) => {
    const total = quotas.positive + quotas.neutral + quotas.negative;
    return total >= 1 && total <= 200;
  }, '好评、中评和差评的合计须为 1 至 200 条');
export type JdCollectionPlan = number | z.infer<typeof jdQuotasSchema>;
