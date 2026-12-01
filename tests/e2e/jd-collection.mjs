// Offline product page. Exercise the built UI, collector, preview and database together.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../apps/api/dist/server.js';

const requireApi = createRequire(
  new URL('../../apps/api/package.json', import.meta.url),
);
const { chromium } = requireApi('playwright-core');
const directory = await mkdtemp(join(tmpdir(), 'reviewlens-jd-test-'));
process.env.REVIEWLENS_DATA_DIR = directory;
const channel = process.env.REVIEWLENS_E2E_CHANNEL || 'chrome';
process.env.REVIEWLENS_JD_BROWSER = channel;
const card = (text, spec) => `<article class="jdc-pc-rate-card">
  <div class="jdc-pc-rate-card-nick">匿名测试用户</div>
  <div class="jdc-pc-rate-card-info"><span class="date">11-26</span><span class="info">${spec}</span></div>
  <span class="jdc-pc-rate-card-main-desc">${text}</span><p>商家：模拟回复</p></article>`;
const first = card('模拟评论一', '黑色 8+128');
const second = card('模拟评论二', '蓝色 12+256');
const categoryHtml = `<meta charset="utf-8"><title>分类测试手机</title>
<section id="rateList"><div class="jdc-page-overlay"><div class="tags">
${['全部', '好评', '中评', '差评'].map((label, i) => `<button class="${i ? '' : 'tag-active'}"><span class="tag-name">${label}</span><span class="tag-comment">${i ? '8' : '99%好评'}</span></button>`).join('')}
</div><div class="rateListContainer">${first}${card('全部分类的旧评论', '')}</div></div></section>
<script>
const lists = ${JSON.stringify({
  好评: first + first + second,
  中评: card('模拟中评', ''),
  差评: card('模拟差评', '') + second,
})};
document.querySelector('.tags').onclick = (event) => {
  const tab = event.target.closest('button');
  document.querySelector('.tag-active').classList.remove('tag-active');
  tab.classList.add('tag-active');
  setTimeout(() => { document.querySelector('.rateListContainer').innerHTML = lists[tab.firstChild.textContent]; }, 250);
};
</script>`;
const html = `<meta charset="utf-8"><title>离线测试手机【行情】-京东</title>
<button onclick="document.querySelector('#rateList').hidden=false">全部评价</button>
<section id="rateList" hidden><div class="rateListContainer" style="height:100px;overflow:auto">
${first}${first}<div style="height:200px"></div></div></section>
<script>document.querySelector('.rateListContainer').addEventListener('scroll',function(){
this.insertAdjacentHTML('beforeend',${JSON.stringify(second)});},{once:true});</script>`;
const browser = await chromium.launch({ channel, headless: true });
const app = await createServer();
const base = await app.listen({ host: '127.0.0.1', port: 0 });
const productUrl = 'https://item.jd.com/12345.html';
try {
  // Substitute the JD origin only inside this isolated test process.
  chromium.launchPersistentContext = async () => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url === productUrl)
        return route.fulfill({
          contentType: 'text/html;charset=utf-8',
          body: html,
        });
      if (url === 'https://item.jd.com/12346.html')
        return route.fulfill({
          contentType: 'text/html;charset=utf-8',
          body: categoryHtml,
        });
      if (url === 'https://item.jd.com/999.html')
        return route.fulfill({
          contentType: 'text/html;charset=utf-8',
          body: '<title>PC频控页 -京东商城</title>',
        });
      if (url === 'https://item.jd.com/998.html')
        return route.fulfill({
          contentType: 'text/html',
          body: '<script>setTimeout(()=>location.replace("https://pc-frequent-pro.pf.jd.com/"), 80)</script>',
        });
      if (url === 'https://pc-frequent-pro.pf.jd.com/')
        return route.fulfill({
          contentType: 'text/html;charset=utf-8',
          body: '<title>PC频控页</title>',
        });
      return route.abort();
    });
    return context;
  };
  const page = await browser.newPage();
  await page.goto(base);
  await page.getByRole('button', { name: '评论库', exact: true }).click();
  await page.getByRole('button', { name: '采集京东评论', exact: true }).click();
  await page
    .getByLabel('京东手机商品链接或编号')
    .fill(productUrl + '?tracking=discard');
  await page.getByLabel('最多采集条数').fill('2');
  await page.getByRole('button', { name: '开始采集' }).click();
  await page.getByText('已采集并保存 2 条评论').waitFor();
  assert.equal((await app.inject('/api/datasets')).json().data.total, 1);
  const id = (await app.inject('/api/datasets')).json().data.items[0]
    .dataset_id;
  const rows = (await app.inject('/api/datasets/' + id + '/reviews')).json()
    .data.items;
  assert.deepEqual(
    rows.map((r) => r.text),
    ['模拟评论一', '模拟评论二'],
  );
  assert.deepEqual(
    rows.map((r) => r.metadata.purchase_spec),
    ['黑色 8+128', '蓝色 12+256'],
  );
  assert.ok(
    rows.every(
      (r) =>
        r.created_at === null &&
        r.user_id === null &&
        r.metadata.source_timestamp === '11-26' &&
        r.source_url === productUrl,
    ),
  );
  const post = (product) =>
    app.inject({
      method: 'POST',
      url: '/api/datasets/collect/jd',
      payload: { product },
    });
  assert.equal((await post('https://example.com/12345.html')).statusCode, 400);
  assert.match((await post('999')).json().error.message, /限制/);
  assert.equal((await app.inject('/api/datasets')).json().data.total, 1);
  assert.match((await post('998')).json().error.message, /限制/);
  await page.getByRole('button', { name: '采集京东评论', exact: true }).click();
  await page.getByLabel('京东手机商品链接或编号').fill('12346');
  await page.getByText('按好中差评', { exact: true }).click();
  await page.getByLabel('好评', { exact: true }).fill('2');
  await page.getByLabel('中评', { exact: true }).fill('0');
  await page.getByLabel('差评', { exact: true }).fill('200');
  const start = page.getByRole('button', { name: '开始采集' });
  assert.ok(await start.isDisabled());
  await page.getByLabel('差评', { exact: true }).fill('2');
  await start.click();
  await page.getByText('已采集并保存 3 条评论').waitFor();
  await page.getByText('好评 2/2，差评 1/2（页面未再加载新评论）').waitFor();
  const categorized = (await app.inject('/api/datasets'))
    .json()
    .data.items.find((row) => row.name.includes('分类测试手机'));
  const categorizedRows = (
    await app.inject('/api/datasets/' + categorized.dataset_id + '/reviews')
  ).json().data.items;
  assert.deepEqual(
    categorizedRows.map((r) => [r.text, r.metadata.jd_review_category]),
    [
      ['模拟评论一', 'positive'],
      ['模拟评论二', 'positive'],
      ['模拟差评', 'negative'],
    ],
  );
  const byCategory = (product, quotas, options) =>
    app.inject({
      method: 'POST',
      url: '/api/datasets/collect/jd',
      payload: { product, quotas, ...options },
    });
  const neutralOnly = { positive: 0, neutral: 1, negative: 0 };
  const neutral = (await byCategory('12346', neutralOnly)).json().data;
  assert.equal(neutral.collection_note, '中评 1/1');
  assert.equal(neutral.reviews[0].metadata.jd_review_category, 'neutral');
  const missing = await byCategory('12345', neutralOnly);
  assert.equal(missing.statusCode, 422);
  assert.match(missing.json().error.message, /中评 0\/1.*未提供/);
  for (const quotas of [
    { ...neutralOnly, neutral: 0 },
    { ...neutralOnly, positive: -1 },
    { ...neutralOnly, neutral: 0.5 },
    { ...neutralOnly, negative: 200 },
  ])
    assert.equal((await byCategory('12346', quotas)).statusCode, 400);
  assert.equal(
    (await byCategory('12346', neutralOnly, { limit: 40 })).statusCode,
    400,
  );
  const exported = {
    platform: '京东',
    productId: '12345',
    productTitle: '模拟手机',
    sourceUrl: productUrl + '?tracking=discard',
    capturedAt: '2026-11-26T00:00:00.000Z',
    reviewCount: 1,
    reviews: [
      {
        content: '来自扩展的模拟评论',
        user: '测试昵称',
        time: '11-25',
        sku: '金色 8+128',
        rating: 4,
        images: [],
      },
    ],
  };
  await page.getByRole('button', { name: '导入评论', exact: true }).click();
  await page.getByLabel('选择评论文件').setInputFiles({
    name: 'jd-export.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(exported)),
  });
  await page.getByRole('button', { name: '检查文件' }).click();
  await page
    .getByText('来自扩展的模拟评论', { exact: false })
    .first()
    .waitFor();
  await page.getByRole('button', { name: '确认导入 1 条' }).click();
  await page.getByText('已导入 1 条评论').waitFor();
  const datasets = (await app.inject('/api/datasets')).json().data;
  const newest = datasets.items.find((item) => item.name === '京东 · 模拟手机');
  const imported = (
    await app.inject('/api/datasets/' + newest.dataset_id + '/reviews')
  ).json().data.items[0];
  assert.equal(imported.text, exported.reviews[0].content);
  assert.equal(imported.metadata.purchase_spec, '金色 8+128');
  assert.equal(imported.source_url, productUrl);
  assert.equal(imported.user_id, null);
  console.log(
    'JD offline E2E passed: collect, scroll, deduplicate, preview, confirm, evidence, blocked and invalid inputs.',
  );
} finally {
  await app.close();
  await browser.close();
  await rm(directory, { recursive: true, force: true });
}
