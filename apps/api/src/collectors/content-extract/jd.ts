// Adapted from ContentExtract's JdReviewAdapter, commit dbe1f21ea9c22a795bc7f28a700b887cafd39b81.
// Copyright (c) 2026 ContentExtract Developer. See the adjacent MIT LICENSE.
import {
  jdCategoryLabels,
  type JdCategory,
  type JdCollectionPlan,
} from '@reviewlens/contracts';

// Both browser adapters serialize this function into JD's page.
export async function selectReviewCategory(label: string) {
  const panel = () =>
    document.querySelector(
      '#rateList .jdc-page-overlay, #rateList, .jdc-page-overlay',
    );
  const tag = () =>
    Array.from(
      panel()?.querySelectorAll<HTMLElement>('[class*="tag-name"]') ?? [],
    ).find(
      (el) => el.getClientRects().length && el.textContent?.trim() === label,
    )?.parentElement;
  const selected = (el: HTMLElement) =>
    el.className.includes('tag-active') ||
    el.getAttribute('aria-selected') === 'true';
  const visibleList = () => {
    const cards = panel()?.querySelectorAll<HTMLElement>(
      '.jdc-pc-rate-card, .comment-item, .J-comment-item',
    );
    const rows = Array.from(cards ?? [])
      .filter((el) => el.getClientRects().length)
      .map((el) => [
        el.getAttribute('data-comment-id') || el.getAttribute('data-review-id'),
        el
          .querySelector<HTMLElement>(
            '.jdc-pc-rate-card-main-desc, .jdc-pc-rate-main-desc, .comment-con, .comment-content',
          )
          ?.innerText.trim(),
      ])
      .filter(([, body]) => body);
    return rows.length ? JSON.stringify(rows) : '';
  };
  const control = tag();
  if (!control) return '页面未提供该分类';
  if (
    control.querySelector('[class*="tag-comment"]')?.textContent?.trim() === '0'
  )
    return '页面显示 0 条';
  if (selected(control)) return null;
  const previous = visibleList();
  control.click();
  let cleared = !previous;
  const deadline = Date.now() + 12_000;
  do {
    const current = visibleList();
    if (!current) cleared = true;
    const active = tag();
    if (
      active &&
      selected(active) &&
      current &&
      (cleared || current !== previous)
    )
      return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  return '未能确认分类列表已加载';
}

// Runs in the product page. Keep this function self-contained for Playwright serialization.
export async function readReviewPage({
  label,
  advance,
}: {
  label?: string;
  advance: boolean;
}) {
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
  // Only scroll when another batch is needed. A completed category must not start a pending load.
  if (advance) {
    container.scrollTop += Math.max(
      240,
      Math.floor(container.clientHeight * 0.8),
    );
    container.dispatchEvent(new Event('scroll', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
  if (
    label &&
    !Array.from(
      root.querySelectorAll<HTMLElement>(
        '[class*="tag-active"] [class*="tag-name"], [aria-selected="true"] [class*="tag-name"]',
      ),
    ).some(
      (el) => el.getClientRects().length && el.textContent?.trim() === label,
    )
  ) {
    return { reviews: [], atBottom: true, filterChanged: true };
  }
  const reviews = [];
  for (const node of root.querySelectorAll<HTMLElement>(
    '.jdc-pc-rate-card, .comment-item, .J-comment-item',
  )) {
    if (!node.getClientRects().length) continue;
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

  return { reviews, atBottom: top >= maxTop - 2, filterChanged: false };
}

async function collectReviewBatches(
  limit: number,
  read: (advance: boolean) => ReturnType<typeof readReviewPage>,
  seen: Set<string>,
) {
  const reviews: Awaited<ReturnType<typeof readReviewPage>>['reviews'] = [];
  let advance = false;
  let idleRounds = 0;
  const deadline = Date.now() + 120_000;
  for (;;) {
    const before = reviews.length;
    const batch = await read(advance);
    advance = true;
    if (batch.filterChanged) return { reviews, reason: '分类选中状态已改变' };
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
  }
}

type CollectedReview = Awaited<
  ReturnType<typeof readReviewPage>
>['reviews'][number] & {
  category?: JdCategory;
};
export async function collectJdBatches(
  plan: JdCollectionPlan,
  read: typeof readReviewPage,
  select: (label: string) => Promise<string | null>,
): Promise<{ reviews: CollectedReview[]; reason: string }> {
  const seen = new Set<string>();
  if (typeof plan === 'number')
    return collectReviewBatches(plan, (advance) => read({ advance }), seen);
  const reviews: CollectedReview[] = [];
  const notes: string[] = [];
  for (const category of Object.keys(jdCategoryLabels) as JdCategory[]) {
    const requested = plan[category];
    if (!requested) continue;
    const label = jdCategoryLabels[category];
    const issue = await select(label);
    const batch = issue
      ? { reviews: [], reason: issue }
      : await collectReviewBatches(
          requested,
          (advance) => read({ label, advance }),
          seen,
        );
    reviews.push(...batch.reviews.map((row) => ({ ...row, category })));
    const shortage =
      batch.reviews.length < requested ? '（' + batch.reason + '）' : '';
    notes.push(label + ' ' + batch.reviews.length + '/' + requested + shortage);
  }
  return { reviews, reason: notes.join('，') };
}
