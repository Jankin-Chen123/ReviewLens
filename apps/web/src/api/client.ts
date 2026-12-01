import { z } from 'zod';

const requestMessages: Record<string, string> = {
  MODEL_AUTH_REJECTED: '模型服务未接受请求，请检查本机服务配置。',
  MODEL_HTTP_402: '模型服务余额不足，补充后可继续。',
  LLM_CONFIGURATION_INVALID: '请先配置评论理解服务。',
  EMBEDDING_CONFIGURATION_INVALID: '请先配置相似观点分组服务。',
  INVALID_RUN_INPUT: '请检查所选数据集。',
  RUN_ALREADY_ACTIVE: '已有任务在运行，请等它结束后再开始。',
  EXPERIMENT_REQUIRES_EXTRACTION: '当前方式只支持提取观点。',
  EXPERIMENT_SOURCE_NOT_REUSABLE:
    '生成图表或画像，请使用已经核对原文的分析结果。',
  IDEMPOTENCY_CONFLICT: '分析选项已更改，请新建任务。',
  FREEZE_HASH_MISMATCH: '锁定的参考答案未能通过完整性检查，无法评分。',
};
export async function apiRequest<T>(
  path: string,
  schema: z.ZodType<T>,
  body?: unknown,
  options?: { method: 'PUT'; detailMessage: (reason: string) => string },
): Promise<T> {
  const response = await fetch(
    path,
    body === undefined
      ? undefined
      : {
          method: options?.method ?? 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  ).catch(() => {
    throw new Error('无法连接本地服务，请检查服务是否已启动。');
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('无法读取本地服务响应，请刷新后重试。');
  }
  if (!response.ok) {
    const problem = payload?.error;
    const message =
      typeof problem?.message === 'string' &&
      /\p{Script=Han}/u.test(problem.message) &&
      !/[A-Z][A-Z0-9]+_[A-Z0-9_]+/.test(problem.message)
        ? problem.message
        : '操作未完成，请检查所选内容后重试。';
    const details =
      options && Array.isArray(problem?.details)
        ? problem.details
            .filter((value: unknown) => typeof value === 'string')
            .map(options.detailMessage)
        : [];
    throw new Error(
      [requestMessages[problem?.code] ?? message, ...details].join('；'),
    );
  }
  const result = schema.safeParse(payload?.data);
  if (!result.success) throw new Error('收到的数据不完整，请刷新后重试。');
  return result.data;
}
