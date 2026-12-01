import type { AnalysisItem, Quadruple } from '@reviewlens/contracts';
import { annotationIssueMessage } from './annotation-messages';

export function opinionReviewMessage(
  quad: Quadruple,
  productTitle?: string | null,
) {
  const category = quad.normalized_aspect ?? quad.aspect;
  const citedTitle = quad.evidence.find(
    (e) =>
      e.source === 'review_metadata' &&
      e.path === 'target_hint' &&
      e.field === 'target' &&
      e.review_id === quad.review_id,
  );
  const title =
    productTitle ??
    (citedTitle?.source === 'review_metadata' ? citedTitle.value : null);
  const missingAspect = quad.review_reasons.includes(
    'ASPECT_EVIDENCE_REQUIRED',
  );
  const missingSource = category
    ? `功能分类“${category}”仍缺少已核实的原文依据`
    : '模型没有标出能说明这条观点在评价什么的原文';
  const messages: Record<string, string> = {
    ASPECT_QUOTE_INCONCLUSIVE: `Jev 对“${quad.opinion}”归入“${category}”的依据给出了较低的支持度`,
    SENTIMENT_CONTRADICTS_OPINION: '模型给出的褒贬方向与作者的原话相反',
    OPINION_OMITS_NEGATION:
      '模型截取观点时漏掉了前面的否定词，可能把意思读反了',
    ASPECT_CATEGORY_UNSUPPORTED: `模型选了“${category}”，但从这句原话看不出作者在评价这项功能`,
    TARGET_HINT_CONFLICTS_WITH_OPINION:
      '这句话在说另一部手机，模型却引用了当前商品的机型',
    ASPECT_EVIDENCE_REQUIRED: missingSource,
    EXPLICIT_ASPECT_NOT_IN_FOCUS: missingAspect
      ? missingSource
      : '模型说作者直接提到了这项功能，但它引用的这段评论对不上',
    IMPLICIT_ASPECT_NOT_IN_FOCUS: missingAspect
      ? missingSource
      : '模型从话里推断了功能，但引用的依据没有来自这条评论',
    CONTEXTUAL_ASPECT_NOT_IN_ANCESTOR: missingAspect
      ? missingSource
      : '模型用上文判断了功能，但引用的上文对不上',
    ASPECT_RAW_UNSUPPORTED: missingAspect
      ? missingSource
      : `功能原词“${quad.aspect}”与引用的原话对不上，请核对具体用词和分类`,
    ASPECT_UNRESOLVED: !quad.normalized_aspect
      ? '模型还没确定这条观点在评价哪项功能'
      : missingAspect
        ? missingSource
        : `模型选了“${category}”，但没说明是从哪里判断出来的`,
    ASPECT_OUTSIDE_TAXONOMY: '模型给出的功能名称不在本项目的分类里',
    IMPLICIT_ASPECT_MUST_HAVE_NULL_RAW:
      '模型说功能是推断出来的，却又把功能名称记成了作者的原话',
    INVALID_EVIDENCE_OFFSETS: '模型标记的位置与引用的文字对不上',
    EVIDENCE_OUTSIDE_CONTEXT: '模型引用了这条评论和回复上文以外的内容',
    EVIDENCE_QUOTE_MISSING: '在对应的评论中找不到模型引用的这段话',
    AMBIGUOUS_EVIDENCE_QUOTE: '同一句话出现了多次，无法确定模型引用的是哪一处',
    OPINION_NOT_IN_FOCUS_EVIDENCE:
      '提取的观点与引用的原话未能逐字对应，请核对意思是否一致',
    SENTIMENT_NOT_IN_FOCUS_EVIDENCE: '标为情感依据的原话与这条观点对不上',
    METADATA_MISMATCH: '模型引用的商品信息与这条评论保存的机型提示对不上',
    TARGET_RAW_UNSUPPORTED: title
      ? `已取得商品标题“${title}”。本次核对未能根据标题或引用的原话确认评价对象“${quad.target}”`
      : `引用的证据未能确认评价对象“${quad.target}”，请查看评论原文`,
    TARGET_ALIAS_UNRECOGNIZED: '系统无法用已知的机型名称核对这个称呼',
    TARGET_NORMALIZATION_UNSUPPORTED:
      '模型改写了机型名称，系统找不到能对应的别名',
    TARGET_NORMALIZATION_CONFLICT: '模型给出的机型名称与已知别名对不上',
    TARGET_GRANULARITY_CONFLICT:
      '模型对品牌、系列或具体型号的判断与机型表对不上',
    UNKNOWN_TARGET_CONFLICT: '模型同时给出了“对象未知”和具体的对象信息',
  };
  return [
    ...new Set(
      quad.review_reasons
        .filter(
          (code) =>
            !(
              quad.review_reasons.includes('ASPECT_QUOTE_INCONCLUSIVE') &&
              [
                'ASPECT_EVIDENCE_REQUIRED',
                'IMPLICIT_ASPECT_NOT_IN_FOCUS',
                'ASPECT_RAW_UNSUPPORTED',
                'EXPLICIT_ASPECT_NOT_IN_FOCUS',
                'IMPLICIT_ASPECT_MUST_HAVE_NULL_RAW',
              ].includes(code)
            ) &&
            !(
              quad.review_reasons.includes('OPINION_UNSUPPORTED_BY_REVIEW') &&
              [
                'OPINION_NOT_IN_FOCUS_EVIDENCE',
                'SENTIMENT_NOT_IN_FOCUS_EVIDENCE',
              ].includes(code)
            ) &&
            !(
              code === 'SENTIMENT_NOT_IN_FOCUS_EVIDENCE' &&
              quad.review_reasons.includes('OPINION_NOT_IN_FOCUS_EVIDENCE')
            ) &&
            !(
              code === 'TARGET_ALIAS_UNRECOGNIZED' &&
              quad.review_reasons.includes('TARGET_RAW_UNSUPPORTED')
            ) &&
            !(
              code === 'EXPLICIT_ASPECT_NOT_IN_FOCUS' &&
              quad.review_reasons.includes('ASPECT_RAW_UNSUPPORTED')
            ),
        )
        .map((code) => messages[code] ?? annotationIssueMessage(code)),
    ),
  ].join('。');
}

export function commentReviewMessage(item: AnalysisItem) {
  const messages = item.reasons.map((code) => {
    if (code === 'ATOS_REQUIRES_REVIEW') {
      const count = item.quadruples.filter(
        (q) => q.status !== 'accepted',
      ).length;
      return `共 ${item.quadruples.length} 条观点，其中 ${count} 条没通过核对。打开对应观点可看原因`;
    }
    if (code === 'EFFECTIVE_WITHOUT_SUPPORTED_ATOS')
      return '模型判断作者写了使用体验，却没有提取出具体观点';
    if (code === 'CLASSIFICATION_LABEL_CONFLICT')
      return '模型对这条评论是否包含使用体验、问题或需求，给出了相互矛盾的判断';
    return annotationIssueMessage(code);
  });
  return messages.join('。') || '可打开原文核对';
}
