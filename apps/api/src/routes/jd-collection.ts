import {
  collectJdProduct,
  jdCollectionInput,
  JdCollectionError,
} from '../collectors/jd.js';
import type { FastifyInstance } from 'fastify';
import type { previewResponseSchema } from '@reviewlens/contracts';
import type { z } from 'zod';

type Preview = { data: z.infer<typeof previewResponseSchema> };

export function registerJdCollection(
  app: FastifyInstance,
  previewFile: (input: {
    format: 'json';
    content: string;
  }) => Preview | Promise<Preview>,
) {
  let collecting = false;
  app.post('/api/datasets/collect/jd', async (request, reply) => {
    const parsed = jdCollectionInput.safeParse(request.body);
    const fail = (status: number, message: string) =>
      reply.code(status).send({
        error: {
          code: 'JD_COLLECTION_ERROR',
          message,
          details: [],
          request_id: request.id,
        },
      });
    if (!parsed.success)
      return fail(
        400,
        parsed.error.issues.some((issue) => issue.path[0] === 'product')
          ? '请输入京东电脑端商品链接或数字编号。'
          : '请选择一种采集方式，各项须为非负整数，合计须为 1 至 200 条。',
      );
    if (collecting) return fail(409, '已有京东采集正在进行，请稍后再试。');
    collecting = true;
    try {
      const { file, reason } = await collectJdProduct(
        parsed.data.product,
        parsed.data.quotas ?? parsed.data.limit ?? 40,
      );
      const preview = await previewFile({
        format: 'json',
        content: JSON.stringify(file),
      });
      return { data: { ...preview.data, collection_note: reason } };
    } catch (error) {
      return fail(
        422,
        error instanceof JdCollectionError
          ? error.message
          : '京东页面加载中断，请检查网络和采集窗口后重试。',
      );
    } finally {
      collecting = false;
    }
  });
}
