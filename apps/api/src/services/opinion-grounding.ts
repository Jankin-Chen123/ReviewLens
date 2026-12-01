import type {
  QuadrupleCandidate,
  ProductTitle,
  ResolvedEvidence,
  Review,
} from '@reviewlens/contracts';
import {
  alignedText,
  groundedValue,
  isBoundary,
  locateQuote,
  modelMatchesHint,
  withoutHanSpacing,
} from './evidence-text.js';

import { purchasedProduct } from './review-context.js';

// Used to recover a missing link between a quotation and a category. A cue
// only counts inside the clause containing this opinion, not elsewhere in a review.
const cues: Record<string, RegExp> = {
  拍照: /拍照|随手拍|抓拍|拍得|张张糊|对焦|成片|镜头|成像|相机|照片|长焦|色彩还原/,
  夜景拍摄: /夜景|夜拍|暗光/,
  视频拍摄: /录像|录影|录视频|视频拍摄|防抖|^视频(?:确实|真的|很|真)/,
  续航: /续航|电池|毫安|mAh|电量|耗电|掉电|待机|一天一充|天.*没.*充电/i,
  充电: /充电|快充|充满|充得|充的快/,
  散热: /散热|发热|烫|温度/,
  屏幕显示: /屏幕|大屏|护眼|显示|亮度|刷新率|看剧.*清晰/,
  性能: /性能|流畅|顺滑|丝滑|卡顿|不卡|有点卡|卡死|(?:变|反应|明显比之前)慢|帧率|掉帧|响应|跑分|处理器|玩游戏/,
  系统功能: /系统|多开|分身|应用|功能|固件|MIUI|鸿蒙/i,
  消息通知: /通知|消息提醒|推送/,
  音频: /声音|音量|音质|扬声器|听筒|外放|铃声/,
  震动: /震动|振动|马达/,
  重量手感: /手感|重量|拿在手|握持|轻薄|压手|手酸|厚重|太重/,
  导航定位: /导航|定位|GPS/i,
  信号与网络: /信号|网络|网速|断网|wifi|连网/i,
  外观与设计:
    /外观|好看|耐看|美观|漂亮|丑|款式|颜色|设计|机身|背面|配色|抗摔|防水|颜值/,
  整体体验:
    /体验|不错|好用|方便|满意|喜欢|性价比|超值|质量|推荐|合适|好评|很棒|很好|挺好|难用|太差|糟糕|失望|垃圾|^好[!！。]?$/,
};
type TextSpan = Extract<ResolvedEvidence, { source: 'review_text' }>;

export function opinionClause(focus: Review, opinion: TextSpan): TextSpan {
  const before = focus.text
    .slice(0, opinion.start)
    .match(/[^，,。！？!?；;\n]*$/u)![0];
  const after = focus.text
    .slice(opinion.end)
    .match(/^[^，,。！？!?；;\n]*/u)![0];
  const start = opinion.start - before.length;
  const end = opinion.end + after.length;
  return { ...opinion, quote: focus.text.slice(start, end), start, end };
}

export function supportsCategory(category: string, quote: string) {
  const text = quote.replace(/\s+/gu, '');
  return (
    text.includes(category) ||
    (Object.hasOwn(cues, category) && cues[category]!.test(text))
  );
}

// Only flag unambiguous, literal polarity reversals on short evaluations.
export function contradictsPolarity(
  opinion: string,
  sentiment: QuadrupleCandidate['sentiment'],
) {
  const text = opinion.replace(/[\s!！。]+/gu, '');
  if (sentiment === 'negative')
    return /^(?:性能强劲|美观大方|性价比高|用起来很方便|很好用|很满意|很流畅|不卡顿|很喜欢|非常好)$/.test(
      text,
    );
  return (
    sentiment === 'positive' &&
    /^(?:不好用|很失望|很差|太差了?|很卡顿|非常糟糕|很不满意)$/.test(text)
  );
}

function literalSpan(review: Review, field: TextSpan['field'], raw: string) {
  const span = locateQuote(review.text, raw, true);
  if (
    typeof span !== 'object' ||
    !isBoundary(review.text, span.start) ||
    !isBoundary(review.text, span.end)
  )
    return;
  return {
    field,
    source: 'review_text' as const,
    review_id: review.review_id,
    ...span,
    quote: review.text.slice(span.start, span.end),
  };
}

function checkAspect(
  candidate: QuadrupleCandidate,
  clause: TextSpan,
  span: TextSpan,
  evidence: ResolvedEvidence[],
  categories: string[],
  reasons: string[],
) {
  const raw = candidate.aspect;
  const localRaw = raw !== null && alignedText(clause.quote, raw) !== null;
  if (localRaw && !candidate.normalized_aspect && categories.includes(raw))
    candidate.normalized_aspect = raw;
  const name = candidate.normalized_aspect;
  const tagged = evidence.filter(
    (e) => e.field === 'aspect' && e.source === 'review_text',
  );
  const focal = tagged.filter((e) => e.review_id === span.review_id);
  // An overall assessment adds no specific hardware or software claim.
  const supported =
    name === '整体体验' || (name && supportsCategory(name, clause.quote));
  if (
    (supported && (!raw || localRaw || withoutHanSpacing(raw) === name)) ||
    (localRaw && !name)
  ) {
    const hasSource = localRaw
      ? groundedValue(focal, raw) !== null
      : focal.some(
          (e) =>
            e.source === 'review_text' &&
            e.start < clause.end &&
            e.end > clause.start &&
            (name === '整体体验' || (name && supportsCategory(name, e.quote))),
        );
    if (!hasSource) evidence.push({ ...clause, field: 'aspect' });
    candidate.aspect = localRaw ? raw : null;
    candidate.aspect_resolution = localRaw ? 'explicit' : 'implicit';
    return;
  }
  if (!name && !raw) {
    candidate.aspect_resolution = 'unknown';
    return;
  }
  if (!name || candidate.aspect_resolution === 'contextual') return;
  const contradicted =
    raw &&
    categories.includes(withoutHanSpacing(raw)) &&
    withoutHanSpacing(raw) !== name &&
    localRaw;
  const generic =
    /^(?:很|挺|非常|特别|太|还)?(?:好|差|不错|一般|满意|可以|行)[了啊呀!！。]?$/u.test(
      withoutHanSpacing(span.quote),
    );
  const anotherCategory = categories.some(
    (other) => other !== name && withoutHanSpacing(span.quote).includes(other),
  );
  if (
    contradicted ||
    (!raw &&
      (generic || anotherCategory) &&
      !tagged.some(
        (e) => e.source === 'review_text' && supportsCategory(name, e.quote),
      ))
  )
    reasons.push('ASPECT_CATEGORY_UNSUPPORTED');
}

function applyPurchasedTarget(
  candidate: QuadrupleCandidate,
  focus: Review,
  clause: TextSpan,
  evidence: ResolvedEvidence[],
  titles?: ReadonlyMap<string, ProductTitle>,
) {
  const purchased = purchasedProduct(focus, titles);
  if (!purchased) return;
  const raw = candidate.target;
  const targetEvidence = evidence.filter((item) => item.field === 'target');
  // A comparison elsewhere in the review can coexist with a current-device opinion.
  const mentionsOtherDevice =
    /旧手机|旧机|上一[台部款]|以前的|之前的|原来的|另一[款台部]|那[款台部]|从前买过|之前用的|以前用的|上个手机|上一个手机|我朋友的|不如|比起|对比/u.test(
      clause.quote,
    );
  const namedDevice =
    /(?:[a-z][a-z\s-]*|华为|小米|荣耀|苹果|三星|一加|魅族|红米)\s*\d+(?!\s*(?:GB|TB))/iu.test(
      clause.quote,
    );
  const metadataOnly =
    targetEvidence.length > 0 &&
    targetEvidence.every(
      (e) => e.source === 'review_metadata' && e.review_id === focus.review_id,
    );
  const titleModel = titles?.get(focus.target_hint ?? '');
  const generic =
    raw &&
    (/^(?:这(?:一)?[款台部个]?(?:手机|机器|机子)?|本机|手机)$/u.test(raw) ||
      (titleModel?.brand &&
        [titleModel.brand, titleModel.brand + '手机'].includes(raw)));
  if (
    (!focus.reply_to || /这[款台部]手机|我买的/u.test(focus.text)) &&
    !mentionsOtherDevice &&
    !namedDevice &&
    !candidate.evidence.some(
      (e) => e.field === 'target' && e.review_id !== focus.review_id,
    ) &&
    (!raw ||
      generic ||
      (metadataOnly &&
        purchased.path === 'metadata.purchase_spec' &&
        !alignedText(focus.text, raw)))
  ) {
    for (const old of targetEvidence) evidence.splice(evidence.indexOf(old), 1);
    evidence.push({
      field: 'target',
      source: 'review_metadata',
      review_id: focus.review_id,
      path: purchased.path,
      value: purchased.value,
    });
    candidate.target = purchased.model;
    candidate.normalized_target = purchased.model;
    candidate.target_granularity = 'model';
  }
}

function recoverTarget(
  candidate: QuadrupleCandidate,
  focus: Review,
  evidence: ResolvedEvidence[],
  titles?: ReadonlyMap<string, ProductTitle>,
) {
  const raw = candidate.target;
  const existing = evidence.filter((e) => e.field === 'target');
  if (!raw || groundedValue(existing, raw, 'model', titles)) return;
  const span = literalSpan(focus, 'target', raw);
  const purchased = purchasedProduct(focus, titles);
  const hint = purchased?.value ?? focus.target_hint;
  let replacement: ResolvedEvidence | undefined;
  if (
    span &&
    !/[a-z\d]/i.test(
      (focus.text[span.start - 1] ?? '') + (focus.text[span.end] ?? ''),
    )
  )
    replacement = span;
  else if (hint && modelMatchesHint(raw, hint, titles))
    replacement = {
      field: 'target',
      source: 'review_metadata',
      review_id: focus.review_id,
      path: purchased?.path ?? 'target_hint',
      value: hint,
    };
  if (replacement) {
    for (const old of existing) evidence.splice(evidence.indexOf(old), 1);
    evidence.push(replacement);
  }
}

// A model may repeat a shared predicate for each item in a list. Keep the
// author's actual wording, including the predicate and intervening list items.
function listedOpinion(opinion: string, aspect: string | null, quote: string) {
  if (!aspect) return;
  const item = withoutHanSpacing(aspect);
  const claim = withoutHanSpacing(opinion);
  const predicate = /^(?:优点|缺点|优势|劣势|问题)(?:就是|是|有)/u.exec(
    claim,
  )?.[0];
  if (!predicate || claim !== predicate + item) return;
  const text = withoutHanSpacing(quote);
  const start = text.indexOf(predicate);
  if (start < 0 || text.indexOf(predicate, start + 1) >= 0) return;
  const tail = text
    .slice(start + predicate.length)
    .split(/[。；;！？!?\n]/u)[0]!;
  const list = tail.split(/[，,、]/u);
  const index = list.indexOf(item);
  if (
    index < 1 ||
    !list.slice(0, index + 1).every((s) => /^[\p{Script=Han}]{1,6}$/u.test(s))
  )
    return;
  const length = predicate.length + list.slice(0, index + 1).join('、').length;
  return alignedText(quote, text.slice(start, start + length));
}

// A model sometimes regularizes the word order of a question addressed to
// the reader. The evaluation preceding it must still match in its entirety.
function quotedReaderQuestion(opinion: string, quote: string) {
  const claim = withoutHanSpacing(opinion);
  const tail = /你([看听])不出来吗([?？]?)$/u.exec(claim);
  if (!tail || tail.index === 0) return;
  const sourceForm =
    claim.slice(0, tail.index) + `你${tail[1]}出不来吗${tail[2]}`;
  const span = locateQuote(quote, sourceForm, true);
  if (typeof span === 'object') return quote.slice(span.start, span.end);
}

export function recoverGrounding(
  input: QuadrupleCandidate,
  focus: Review,
  evidence: ResolvedEvidence[],
  categories: string[],
  reasons: string[],
  titles?: ReadonlyMap<string, ProductTitle>,
) {
  const candidate = { ...input };
  recoverTarget(candidate, focus, evidence, titles);
  const focal = evidence.filter(
    (e): e is TextSpan =>
      e.source === 'review_text' && e.review_id === focus.review_id,
  );
  const citesOther = (field: TextSpan['field']) =>
    input.evidence.some(
      (e) => e.field === field && e.review_id !== focus.review_id,
    );
  if (
    !focal.some(
      (e) => e.field === 'opinion' && alignedText(e.quote, candidate.opinion),
    )
  ) {
    for (const e of focal.filter((e) => e.field === 'opinion')) {
      const originalWording =
        quotedReaderQuestion(candidate.opinion, e.quote) ??
        listedOpinion(candidate.opinion, candidate.aspect, e.quote);
      if (originalWording) {
        candidate.opinion = originalWording;
        break;
      }
    }
  }
  const opinionCitation = focal.find(
    (e) =>
      e.field === 'opinion' && alignedText(e.quote, candidate.opinion) !== null,
  );
  const original = literalSpan(focus, 'opinion', candidate.opinion);
  // A short repeated opinion may already be located by this candidate's longer feature citation.
  const aspectCitations = focal.filter((e) => e.field === 'aspect');
  const cited =
    opinionCitation ??
    (!original && aspectCitations.length === 1
      ? aspectCitations[0]
      : undefined);
  const match = cited && locateQuote(cited.quote, candidate.opinion, true);
  const span =
    cited && typeof match === 'object'
      ? {
          ...cited,
          field: 'opinion' as const,
          start: cited.start + match.start,
          end: cited.start + match.end,
          quote: cited.quote.slice(match.start, match.end),
        }
      : original;
  if (!span || (!opinionCitation && citesOther('opinion'))) return candidate;
  if (!opinionCitation) evidence.push(span);
  if (
    !citesOther('sentiment') &&
    !focal.some(
      (e) =>
        e.field === 'sentiment' &&
        (alignedText(e.quote, candidate.opinion) !== null ||
          alignedText(candidate.opinion, e.quote) !== null),
    )
  )
    evidence.push({ ...span, field: 'sentiment' });
  const clause = opinionClause(focus, span);
  checkAspect(candidate, clause, span, evidence, categories, reasons);
  applyPurchasedTarget(candidate, focus, clause, evidence, titles);
  if (
    candidate.target &&
    evidence.some(
      (e) => e.field === 'target' && e.source === 'review_metadata',
    ) &&
    /^(?:我(?:的)?|这台|那台)?(?:旧手机|旧机|(?:以前|之前|上一部|上一台|上一个)(?:用的|的)?(?:手机|[a-z\d]|小米|苹果|华为|荣耀|三星))/iu.test(
      withoutHanSpacing(clause.quote),
    ) &&
    !alignedText(clause.quote, candidate.target)
  )
    reasons.push('TARGET_HINT_CONFLICTS_WITH_OPINION');
  if (contradictsPolarity(span.quote, candidate.sentiment))
    reasons.push('SENTIMENT_CONTRADICTS_OPINION');
  if (
    /^(?:好用|清晰|流畅|方便|好看|卡顿|满意|喜欢|强劲|推荐|耐用)/u.test(
      withoutHanSpacing(span.quote),
    ) &&
    /(?:不|没|未|并非|谈不上|算不上|不是|一点也不)\s*$/u.test(
      focus.text.slice(0, span.start),
    )
  )
    reasons.push('OPINION_OMITS_NEGATION');
  return candidate;
}
