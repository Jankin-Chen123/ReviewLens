const eligibility: Record<string, string> = {
  SYNTHETIC_INPUT: '输入是合成评论',
  DEVELOPMENT_SET: '此标注集用于开发／试标',
  FEWER_THAN_200_EFFECTIVE_REVIEWS: '真实有效评论尚不足200条',
  ASSISTED_ANNOTATION: '包含参考模型或自动填写的标注',
  SIMULATED_INFERENCE: '预测使用模拟推理',
  SHARED_USER_ACROSS_SPLITS: '开发集与测试集仍有相同用户',
  THREAD_ACROSS_SPLITS: '开发集与测试集拆分了同一讨论',
  DUPLICATE_TEXT_ACROSS_SPLITS: '开发集与测试集存在重复原文',
};
export const eligibilityMessage = (code: string) =>
  eligibility[code] ?? (/^[A-Z_0-9]+$/.test(code) ? '请核对这条记录' : code);
const issues: Record<string, string> = {
  ATOS_REQUIRES_REVIEW: '有观点需要核对原文',
  EFFECTIVE_WITHOUT_SUPPORTED_ATOS: '评论包含体验，但尚未找到有原文依据的观点',
  CLASSIFICATION_LABEL_CONFLICT: '分类结果与所选标签不一致',
  MODEL_INVALID_STRUCTURE: '模型回答的格式无法读取',
  MODEL_OUTPUT_INCOMPLETE: '模型回答不完整',
  JEV_OPINION_INCONCLUSIVE: 'Jev 对这条观点的依据不够确定，请核对原文。',
  OPINION_UNSUPPORTED_BY_REVIEW:
    '原文没有支持这条观点的全部内容，请核对评价和对象。',
  JEV_INVALID_RESPONSE: '评论判断服务返回的结果不完整',
  JEV_NOT_CONFIGURED: '评论判断服务缺少配置',
  MODEL_REQUEST_FAILED: '模型服务未能返回结果',
  MODEL_TIMEOUT: '等待模型回答超时',
  MODEL_HTTP_402: '模型服务余额不足',
  FOCAL_TEXT_TOO_LONG: '评论过长',
  INPUT_BUDGET_EXCEEDED: '评论和上文超出本次处理上限',
  COMMENT_CALL_BUDGET_EXCEEDED: '本条评论已达到调用上限',
  CLASSIFICATION_INCOMPLETE: '请补全分类标签与理由',
  EFFECTIVE_OPINION_COUNT_MISMATCH:
    '有效评论需要至少一条观点；无效评论不应填写观点',
  EFFECTIVE_LABEL_REQUIRED: '有效评论请选择体验、缺陷或需求标签',
  INEFFECTIVE_LABEL_CONFLICT: '无效评论不能同时标为体验、缺陷或需求',
  INCOMPLETE: '请补全观点及证据',
  INVALID_EVIDENCE_OFFSETS: '证据位置与原文不一致，请重新选择完整片段',
  EVIDENCE_OUTSIDE_CONTEXT: '引用只能来自当前焦点评论或列出的上文',
  EVIDENCE_QUOTE_MISSING: '原文找不到该引用',
  AMBIGUOUS_EVIDENCE_QUOTE: '片段重复，请在原文中重新选择准确位置',
  OPINION_NOT_IN_FOCUS_EVIDENCE: '观点需要当前作者的原文证据',
  SENTIMENT_NOT_IN_FOCUS_EVIDENCE: '情感需要当前作者的观点证据',
  IMPLICIT_ASPECT_NOT_IN_FOCUS: '隐含功能需要当前评论的依据',
  ASPECT_EVIDENCE_REQUIRED: '请添加功能证据',
  ASPECT_RAW_UNSUPPORTED: '原文功能没有对应证据',
  ASPECT_OUTSIDE_TAXONOMY: '请选择此标注集词表中的规范功能',
  ASPECT_UNRESOLVED: '请确认功能类型和规范功能',
  IMPLICIT_ASPECT_MUST_HAVE_NULL_RAW: '未明说功能时，请将原文功能留空',
  EXPLICIT_ASPECT_NOT_IN_FOCUS: '正文明确功能应引用当前评论',
  CONTEXTUAL_ASPECT_NOT_IN_ANCESTOR: '上下文功能应引用对应的上文',
  UNKNOWN_TARGET_CONFLICT: '未知目标的规范机型应留空，粒度选未知',
  TARGET_RAW_UNSUPPORTED: '原文目标需要文本或商品提示证据',
  TARGET_NORMALIZATION_CONFLICT: '请按冻结机型别名表规范化目标',
  TARGET_GRANULARITY_CONFLICT: '目标粒度与机型词表不一致',
  TARGET_NORMALIZATION_UNSUPPORTED: '词表外目标请先保留原文值作为规范目标',
  TARGET_ALIAS_UNRECOGNIZED: '请人工确认该词表外目标的规范原文值和实际粒度',
  METADATA_MISMATCH: '商品提示引用与原始值不一致',
  CONTEXT_FLAG_REQUIRED: '引用上文时请标记依赖上下文',
  DUPLICATE_GOLD: '同一评论中不应重复填写相同标准观点',
};
export function annotationIssueMessage(code: string) {
  const match = code.match(/^OPINION_(\d+)_(.+)$/);
  return match
    ? `观点${match[1]}：${issues[match[2]!] ?? '请核对原文与所选字段'}`
    : (issues[code] ?? eligibilityMessage(code));
}
