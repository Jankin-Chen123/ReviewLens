import { z } from 'zod';

const exportSchema = z.object({
  platform: z.literal('京东'),
  productId: z.string().regex(/^\d{1,20}$/),
  productTitle: z.string().trim().min(1),
  sourceUrl: z.url(),
  capturedAt: z.iso.datetime({ offset: true }),
  reviewCount: z.number().int().min(1).max(2000),
  reviews: z
    .array(
      z.object({
        content: z.string(),
        user: z.string(),
        time: z.string(),
        sku: z.string(),
        rating: z.number().nullable().optional(),
      }),
    )
    .min(1)
    .max(2000),
});

// ContentExtract v1.8.2 buildReviewJson(). Preserve the text delivered by the
// extension; its exporter may already have normalized whitespace on the page.
export async function normalizeContentExtractJson(
  content: string,
): Promise<string> {
  let value;
  try {
    value = JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch {
    return content;
  }
  if (value?.platform !== '京东' || value.schema_version !== undefined)
    return content;
  const result = exportSchema.safeParse(value);
  if (!result.success)
    throw new Error(
      '京东导出文件缺少商品或评论字段，或记录数超出 1～2,000 条。请在 ContentExtract 选择 JSON 单商品导出。',
    );
  const data = result.data;
  const url = new URL(data.sourceUrl);
  if (
    url.origin !== 'https://item.jd.com' ||
    url.pathname !== '/' + data.productId + '.html'
  )
    throw new Error('商品编号与京东电脑端商品链接不一致，请检查导出文件。');
  if (data.reviewCount !== data.reviews.length)
    throw new Error('文件标记的评论数量与实际记录数不一致，请重新导出。');
  const reviews = await Promise.all(
    data.reviews.map(async (row) => {
      const key = JSON.stringify([row.user, row.time, row.sku, row.content]);
      const hash = new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)),
      );
      const suffix = Array.from(hash.slice(0, 12), (v) =>
        v.toString(16).padStart(2, '0'),
      ).join('');
      const fullTime = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(row.time);
      return {
        review_id: 'jd-' + data.productId + '-' + suffix,
        user_id: null,
        text: row.content,
        target_hint: data.productTitle,
        created_at: fullTime ? row.time.replace(' ', 'T') + '+08:00' : null,
        source_url: url.origin + url.pathname,
        metadata: {
          page_sku: data.productId,
          purchase_spec: row.sku || null,
          source_timestamp: row.time || null,
          id_source: 'adapter',
          exporter: 'ContentExtract',
          rating: row.rating ?? null,
        },
      };
    }),
  );
  return JSON.stringify({
    schema_version: '1.0.0',
    dataset: {
      name: '京东 · ' + data.productTitle,
      source: 'jd',
      is_mock: false,
      collected_at: data.capturedAt,
    },
    reviews,
  });
}
