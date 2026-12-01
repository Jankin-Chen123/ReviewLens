// Adapted from ContentExtract's JdReviewAdapter, commit dbe1f21ea9c22a795bc7f28a700b887cafd39b81.
// Copyright (c) 2026 ContentExtract Developer. See the adjacent MIT LICENSE.
// Runs in the product page. Keep this function self-contained for Playwright serialization.
export function readReviewPage() {
  const root = document.querySelector(
    '#rateList .jdc-page-overlay, #rateList, .jdc-page-overlay',
  );
  if (!root) throw new Error('评价面板已关闭');
  const scrollers = root.querySelectorAll<HTMLElement>(
    '[class*="rateListContainer"], [class*="virtual-scroll"], [class*="scroll"]',
  );
  const container =
    Array.from(scrollers).find(
      (el) => el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1,
    ) ?? (root as HTMLElement);
  const reviews = [];
  for (const node of root.querySelectorAll<HTMLElement>(
    '.jdc-pc-rate-card, .comment-item, .J-comment-item',
  )) {
    const text = node.querySelector<HTMLElement>(
      '.jdc-pc-rate-card-main-desc, .jdc-pc-rate-main-desc, .comment-con, .comment-content',
    )?.innerText;
    if (!text?.trim()) continue;
    const time =
      node.querySelector<HTMLElement>(
        '.jdc-pc-rate-card-info .date, .comment-time',
      )?.innerText ?? '';
    const spec =
      node.querySelector<HTMLElement>(
        '.jdc-pc-rate-card-info .info, .jdc-pc-rate-card-sku, .comment-item-title',
      )?.innerText ?? '';
    const user =
      node.querySelector<HTMLElement>(
        '.jdc-pc-rate-card-nick, .user-info, .user-name',
      )?.innerText ?? '';
    const sourceId =
      node.getAttribute('data-comment-id') ||
      node.getAttribute('data-review-id');
    const key = sourceId || JSON.stringify([user, time, spec, text]);
    reviews.push({ key, sourceId, text, time, spec });
  }
  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const top = container.scrollTop;
  const step = Math.max(240, Math.floor(container.clientHeight * 0.8));
  container.scrollTop = Math.min(maxTop, top + step);
  container.dispatchEvent(new Event('scroll', { bubbles: true }));

  return { reviews, atBottom: top >= maxTop - 2 };
}

export async function collectReviewBatches(
  limit: number,
  read: () => Promise<ReturnType<typeof readReviewPage>>,
) {
  const reviews: ReturnType<typeof readReviewPage>['reviews'] = [];
  const seen = new Set<string>();
  let idleRounds = 0;
  const deadline = Date.now() + 120_000;
  for (;;) {
    const before = reviews.length;
    const batch = await read();
    for (const row of batch.reviews) {
      if (seen.has(row.key)) continue;
      seen.add(row.key);
      reviews.push(row);
      if (reviews.length === limit)
        return { reviews, reason: '已达到采集条数' };
    }
    idleRounds =
      before === reviews.length && batch.atBottom ? idleRounds + 1 : 0;
    if (idleRounds >= 8) return { reviews, reason: '页面未再加载新评论' };
    if (Date.now() >= deadline)
      return { reviews, reason: '已到单次采集时间上限' };
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
}
