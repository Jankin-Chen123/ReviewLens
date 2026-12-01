import { collectWithEgo } from './jd-ego.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { z } from 'zod';
import { jdQuotasSchema, type JdCollectionPlan } from '@reviewlens/contracts';
import { getLocalConfig } from '../config/environment.js';
import {
  collectJdBatches,
  readReviewPage,
  selectReviewCategory,
} from './content-extract/jd.js';

export const jdCollectionInput = z
  .strictObject({
    product: z
      .string()
      .trim()
      .max(4096)
      .transform((value, ctx) => {
        const match =
          /^(?:https:\/\/item\.jd\.com\/(\d{1,20})\.html(?:[?#].*)?|(\d{1,20}))$/i.exec(
            value,
          );
        if (match) return (match[1] ?? match[2])!;
        ctx.addIssue({
          code: 'custom',
          message: '请输入京东电脑端商品链接或数字商品编号',
        });
        return z.NEVER;
      }),
    limit: z.number().int().min(1).max(200).optional(),
    quotas: jdQuotasSchema.optional(),
  })
  .refine(
    (input) => input.limit === undefined || input.quotas === undefined,
    '请选择总数或分类数量',
  );

export class JdCollectionError extends Error {}

async function checkJdAccess(page: Page) {
  if (
    new URL(page.url()).hostname === 'pc-frequent-pro.pf.jd.com' ||
    (await page.title()).includes('频控页')
  )
    throw new JdCollectionError(
      '京东暂时限制了本次访问，请等商品页恢复后再采集。',
    );
}

export async function readJdProduct(
  page: Page,
  sku: string,
  plan: JdCollectionPlan,
) {
  const url = 'https://item.jd.com/' + sku + '.html';
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await checkJdAccess(page);
  const panel = page
    .locator('#rateList .jdc-pc-rate-card, .jdc-page-overlay .comment-item')
    .first();
  if (!(await panel.isVisible())) {
    const open = page
      .getByText(/^(全部评价|全部评论)$/)
      .filter({ visible: true })
      .first();
    try {
      // JD can redirect after DOMContentLoaded. End the login wait promptly on a frequency-limit page.
      await Promise.race([
        open.click({ timeout: 90_000 }),
        page
          .waitForURL((url) => url.hostname === 'pc-frequent-pro.pf.jd.com', {
            timeout: 90_000,
            waitUntil: 'commit',
          })
          .then(() => checkJdAccess(page)),
      ]);
    } catch {
      await checkJdAccess(page);
      throw new JdCollectionError(
        '未能打开全部评价。请确认商品可访问，如京东提示登录或验证，请在采集窗口完成后重试。',
      );
    }
  }
  await panel.waitFor({ state: 'visible', timeout: 20_000 }).catch(async () => {
    await checkJdAccess(page);
    throw new JdCollectionError(
      '评价面板未显示评论，请检查登录状态或商品是否有公开评价。',
    );
  });
  const current = new URL(page.url());
  if (
    current.origin !== 'https://item.jd.com' ||
    current.pathname !== '/' + sku + '.html'
  )
    throw new JdCollectionError('页面已离开指定商品，采集已停止。');
  const title = (await page.title())
    .split('【行情')[0]!
    .replace(/\s*[-_]\s*京东(?:商城)?\s*$/u, '')
    .trim();
  const phoneCategory = await page
    .getByRole('link', { name: '手机', exact: true })
    .count();
  if (!phoneCategory && !title.includes('手机'))
    throw new JdCollectionError(
      '无法从商品页确认手机品类，请使用京东手机商品链接。',
    );
  const batch = await collectJdBatches(
    plan,
    (options) => page.evaluate(readReviewPage, options),
    (label) => page.evaluate(selectReviewCategory, label),
  );
  return buildCollection(sku, title, batch);
}

function buildCollection(
  sku: string,
  title: string,
  batch: Awaited<ReturnType<typeof collectJdBatches>>,
) {
  const url = 'https://item.jd.com/' + sku + '.html';
  if (!batch.reviews.length)
    throw new JdCollectionError('没有读取到买家评价正文。' + batch.reason);
  const reviews = batch.reviews.map(
    ({ key, sourceId, text, time, spec, category }) => {
      const id =
        sourceId || createHash('sha256').update(key).digest('hex').slice(0, 24);
      const fullDate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(time);
      return {
        review_id: 'jd-' + sku + '-' + id,
        text,
        user_id: null,
        target_hint: title,
        created_at: fullDate ? time.replace(' ', 'T') + '+08:00' : null,
        source_url: url,
        metadata: {
          page_sku: sku,
          ...(category && { jd_review_category: category }),
          purchase_spec: spec || null,
          source_timestamp: time || null,
          id_source: sourceId ? 'platform' : 'adapter',
        },
      };
    },
  );
  return {
    reason: batch.reason,
    file: {
      schema_version: '1.0.0',
      dataset: {
        name: '京东 · ' + title,
        source: 'jd',
        is_mock: false,
        collected_at: new Date().toISOString(),
      },
      reviews,
    },
  };
}

export async function collectJdProduct(sku: string, plan: JdCollectionPlan) {
  const profile = join(getLocalConfig().dataDir, 'jd-browser');
  const preferred = process.env.REVIEWLENS_JD_BROWSER;
  if (!preferred || preferred === 'ego') {
    const result = await collectWithEgo(sku, plan).catch((error) => {
      throw new JdCollectionError(error.message);
    });
    if (result) return buildCollection(sku, result.title, result.batch);
    if (preferred === 'ego')
      throw new JdCollectionError('未找到本机 Ego 浏览器。');
  }
  const channel = preferred || 'chrome';
  if (!['chrome', 'msedge', 'chromium'].includes(channel))
    throw new JdCollectionError(
      '京东采集浏览器配置无效，可选 Chrome、Edge 或 Chromium。',
    );
  const context = await chromium
    .launchPersistentContext(profile, {
      channel,
      headless: false,
      locale: 'zh-CN',
      acceptDownloads: false,
      timeout: 20_000,
    })
    .catch(() => {
      throw new JdCollectionError(
        '无法启动采集浏览器，请安装 Chrome 或将 REVIEWLENS_JD_BROWSER 设置为 msedge，并关闭占用采集目录的浏览器。',
      );
    });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    return await readJdProduct(page, sku, plan);
  } finally {
    await context.close();
  }
}
