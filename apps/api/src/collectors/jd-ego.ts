import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { z } from 'zod';
import { jdQuotasSchema, type JdCollectionPlan } from '@reviewlens/contracts';
import { projectRoot } from '../config/environment.js';

const run = promisify(execFile);
const response = z.union([
  z.object({ error: z.string() }),
  z.object({
    title: z.string().min(1),
    batch: z.object({
      reason: z.string(),
      reviews: z
        .array(
          z.object({
            key: z.string(),
            sourceId: z.string().nullable(),
            text: z.string(),
            time: z.string(),
            spec: z.string(),
            category: z.enum(['positive', 'neutral', 'negative']).optional(),
          }),
        )
        .max(200),
    }),
  }),
]);

export async function collectWithEgo(sku: string, plan: JdCollectionPlan) {
  if (
    !/^\d{1,20}$/.test(sku) ||
    !z.union([z.number().int().min(1).max(200), jdQuotasSchema]).safeParse(plan)
      .success
  )
    throw new Error('采集参数无效。');
  const directory = await mkdtemp(join(tmpdir(), 'reviewlens-jd-'));
  const resultFile = join(directory, 'result.json');
  try {
    const moduleUrl = pathToFileURL(
      join(projectRoot, 'scripts', 'jd-ego.mjs'),
    ).href;
    const script =
      'await (await import(' +
      JSON.stringify(moduleUrl) +
      ')).collect(' +
      [sku, plan, resultFile].map((value) => JSON.stringify(value)).join(',') +
      ')';
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|PROGRAMFILES|PROGRAMFILES\(X86\))$/i.test(
          key,
        ),
      ),
    );
    try {
      await run('ego-browser', ['nodejs', '-e', script], {
        env,
        windowsHide: true,
        timeout:
          typeof plan === 'number'
            ? 210_000
            : 90_000 + Object.values(plan).filter(Boolean).length * 135_000,
        maxBuffer: 256 * 1024,
        encoding: 'utf8',
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      const detail = String((error as { stderr?: string }).stderr ?? '');
      if (/permission|user now controls|user control/i.test(detail))
        throw new Error(
          '采集窗口正等待你处理浏览器提示。完成后，再点「开始采集」。',
        );
      throw new Error('本机 Ego 浏览器未完成采集。请检查京东采集窗口后重试。');
    }
    const json = await readFile(resultFile, 'utf8').catch(() => {
      throw new Error('本机浏览器没有返回评论，请检查采集窗口。');
    });
    const result = response.parse(JSON.parse(json));
    if ('error' in result) throw new Error(result.error);
    return result;
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}
