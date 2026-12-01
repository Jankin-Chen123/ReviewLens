# DiaASQ 中文外部基准

更新日期为2026年11月24日。ReviewLens 使用 DiaASQ 中文发布版作为评分参考。模型以推理方式处理焦点评论，参数固定，无训练或微调环节。预测请求只包含输入评论和各方案允许的上下文。评分读取单独保存的发布版答案。 [DiaASQ 论文](https://aclanthology.org/2023.findings-acl.849/)

## 取样与评分

原始验证文件含100段对话、748条话语。开发批次预留3段对话，外部基准从另外97段的726条候选话语选取。根据官方观点位置，将四元组归入表达观点的焦点话语。76条缺观点位置的官方四元组无法归属焦点。排除含项目未支持情感或跨话语观点边界的36条焦点话语后，374条话语含可评分的四元组。按固定种子的 SHA256 顺序选200条，覆盖87段对话和398个四元组。这个抽样范围评测有官方观点的评论，未测无效内容过滤能力。

评分在每个焦点评论内一对一匹配原始功能、对象、观点与情感。前三项只移除 Unicode 空白以适配发布版分词，缺项保留为空值。重复预测只能命中一次。失败或无可用输出的评论保留在参考分母。官方答案可能依赖完整讨论中的位置，ReviewLens 的上下文上限是五层祖先，因此结果只对应这个焦点评论协议。不同口径的论文成绩不能直接放在同一列比较。

| 方案 | ReviewLens 输入和输出口径 |
|---|---|
| A | 焦点评论，取最后一份能通过结构检查的最终输出 |
| B | 焦点评论及受限祖先，取最后一份能通过结构检查的最终输出 |
| C | 焦点评论及受限祖先，经过证据校验与一次共享修正后，只评已通过的产品结果 |

在 A／B 中，若最后一次输出不满足结构要求，该评论视为无预测。C 与 B 的差异包括证据筛选和有限修正。报告列出 TP、FP、FN、micro Precision、Recall、F1、完成数及逐条错误明细。数据文件留在本机私有目录内。

## 复算与运行

先完成 `npm run build`。为评测启动使用独立数据目录的本机服务。DeepSeek 接口若默认启用思考，设置 `LLM_THINKING_FORMAT=deepseek` 后启动服务。评测运行会调用已配置的实际文本模型。

```powershell
$root = 'data/private/diaasq-prepared-v1'
$out = "$root/published-benchmark-v1"
New-Item -ItemType Directory -Path $out
node scripts/diaasq-benchmark.mjs prepare data/private/diaasq-valid-zh.json "$root/test-candidates.json" "$out/reference.json" "$out/input.json"
node scripts/diaasq-benchmark.mjs run "$out/input.json" "$root/test-candidates.json" http://127.0.0.1:8790 $out
```

`input.json` 保存样本 ID 和输入哈希。`reference.json` 保存官方参考四元组，供评分。`run` 调用已有导入与任务 API，使用同一批样本串行运行 C、A、B，按配置给出稳定幂等键。结束后按每个 `run-*.json` 中的 ID 计算对应指标。预测和评分分别使用的只读数据源可由报告哈希核对。

```powershell
$db = 'data/local/published-benchmark/reviewlens.sqlite'
foreach ($scheme in 'validated', 'focus_only', 'context_direct') {
  $run = Get-Content "$out/run-$scheme.json" -Raw | ConvertFrom-Json
  node scripts/diaasq-benchmark.mjs score "$out/reference.json" $db $run.run_id "$out/score-$scheme.json"
}
```
