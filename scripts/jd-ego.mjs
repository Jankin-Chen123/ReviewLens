import { writeFileSync } from 'node:fs';
// Executed by the installed Ego browser's Node SDK, independently of Codex.
import {
  readReviewPage,
  collectJdBatches,
  selectReviewCategory,
} from '../apps/api/src/collectors/content-extract/jd.ts';

export async function collect(sku, plan, resultFile) {
  const url = 'https://item.jd.com/' + sku + '.html';
  const name = 'ReviewLens 采集京东商品 ' + sku;
  const report = (payload) =>
    writeFileSync(resultFile, JSON.stringify(payload), { mode: 0o600 });
  let task;
  try {
    const existing = (await listTaskSpaces()).find((s) => s.name === name);
    if (existing?.ownership === 'agentDelegatedToUser') {
      task = await takeOverTaskSpace(existing.id);
    } else if (existing?.ownership === 'user') {
      report({
        error:
          '该采集窗口已交由你控制，请关闭这个 ReviewLens 采集空间后重新开始。',
      });
      return;
    } else {
      task = await taskSpace(existing?.id ?? name);
    }
    const page = (await task.pages())[0] ?? (await task.adopt(task.userPage()));
    const initial = await page.url();
    if (!existing || initial === 'about:blank') await page.goto(url);
    const state = await page.evaluate(() => ({
      host: location.hostname,
      path: location.pathname,
      title: document.title,
      login: !!document.querySelector('input[type="password"]'),
    }));
    if (state.host.includes('pf.jd.com') || state.title.includes('频控页')) {
      await task.finish({ keep: [] });
      report({ error: '京东暂时限制了本次访问，请等商品页恢复后再采集。' });
      return;
    }
    if (state.login || /登录|验证/.test(state.title)) {
      await task.handOff();
      report({
        error:
          '请在打开的京东采集窗口完成登录或验证，回到商品页后再点「开始采集」。',
      });
      return;
    }
    if (state.host !== 'item.jd.com' || state.path !== '/' + sku + '.html') {
      throw new Error('product');
    }
    const cards =
      '#rateList .jdc-pc-rate-card, .jdc-page-overlay .comment-item';
    if (!(await page.evaluate((s) => !!document.querySelector(s), cards))) {
      await page
        .waitForSelector('text="全部评价"', {
          state: 'visible',
          timeout: 15000,
        })
        .catch(async () => {
          await page.waitForSelector('text="全部评论"', {
            state: 'visible',
            timeout: 3000,
          });
        });
      const label = await page.evaluate(() =>
        Array.from(document.querySelectorAll('div, button, a, span')).some(
          (el) =>
            el.children.length === 0 && el.innerText?.trim() === '全部评价',
        )
          ? '全部评价'
          : '全部评论',
      );
      await page.click('text="' + label + '"');
    }
    await page.waitForSelector(cards, { state: 'visible', timeout: 18000 });
    const product = await page.evaluate(() => ({
      url: location.origin + location.pathname,
      title: document.title.split('【行情')[0].trim(),
      phone: Array.from(document.querySelectorAll('a')).some(
        (a) => a.innerText?.trim() === '手机',
      ),
    }));
    if (
      product.url !== url ||
      (!product.phone && !product.title.includes('手机'))
    )
      throw new Error('product');
    const batch = await collectJdBatches(
      plan,
      (options) => page.evaluate(readReviewPage, options),
      (label) => page.evaluate(selectReviewCategory, label),
    );
    await task.finish({ keep: [] });
    report({ title: product.title, batch });
  } catch (error) {
    const message = String(error?.message ?? '');
    if (
      /permission|user control|user now controls|human verification|browser-owned|delegated/i.test(
        message,
      )
    ) {
      report({
        error:
          '请在已打开的京东采集窗口处理浏览器提示，然后回到 ReviewLens 再点「开始采集」。',
      });
      return;
    }
    report({
      error:
        message === 'product'
          ? '页面与所选京东手机商品不符。'
          : '读取京东评价失败，请检查采集窗口是否显示商品评价、登录或验证提示。',
    });
  }
}
