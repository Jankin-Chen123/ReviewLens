# 开发手册逐项核对

核对日期：2026年11月12日。依据当前工作树、实际运行服务、已保存测试产物和[进度记录](progress.md)，逐项对应[开发手册](development-handbook.md)中的47个工作项。这里的“通过”限于注明的验证范围，不能代替真实人工质量评估或课程验收。

## M0 环境与 Pi

| 工作项 | 当前证据 | 未完成或适用边界 |
|---|---|---|
| M0-01 工作区 | 根package.json与apps／packages工作区；生产构建通过 | 未做另一台全新机器安装 |
| M0-02 Pi版本 | package-lock.json锁定Pi配套1.5.2；[SDK测试][SDK]实际使用安装包导出 | 不等于验证其他Pi版本 |
| M0-03 Python环境 | workers/analytics/pyproject.toml、uv.lock和本机.venv；[Python测试][PY] | 沿用进度中13项通过记录，本轮未改分析实现 |
| M0-04 SQLite／中文路径 | [数据库测试][DB]、[worker协议测试][PROTO]，中文路径与emoji往返；锁文件和README已保存 | Git提交未执行；新环境独立复现仍待交付时验证 |
| M0-05 SDK工具往返 | [SDK测试][SDK]断言toolResult和工具结束事件 | faux响应明确模拟 |
| M0-06 会话恢复／取消 | [SDK测试][SDK]实际保存并打开SessionManager、abort、agent_settled | 与业务检查点另行验证 |
| M0-07 工具和资源边界 | [SDK测试][SDK]验证工具allowlist、拒绝自动项目上下文／技能／外部扩展 | 只针对ReviewLens创建的受限会话 |
| M0-08 两类配置 | [环境测试][ENV]、[能力报告测试][CAP]；已有真实文本工具往返及两条1024维向量检查记录 | 未重新付费探测；配置变化后旧能力报告不表示当前可用 |

## M1 导入与原文

| 工作项 | 当前证据 | 未完成或适用边界 |
|---|---|---|
| M1-01 共享契约 | packages/contracts/src/index.ts导出Zod与JSON Schema；[契约测试][CONTRACT] | 版本1.0.0，后续格式变化需另行兼容 |
| M1-02 数据库／来源 | db/migrations与[数据库测试][DB]；导入仓储保存源哈希、来源位置 | 本机SQLite单用户 |
| M1-03 两阶段导入 | [导入测试][IMPORT]、[HTTP导入测试][IMPORTHTTP]和[E2E][E2E]实际上传／预检／确认 | 10MiB／2,000条为限制，未声称该规模吞吐 |
| M1-04 回复／缺失字段 | [导入测试][IMPORT]检查环、缺失父节点、用户／时间null；[上下文校验测试][ATOS] | 不推断缺失身份和历史时间 |
| M1-05 120条Mock | data/mock/phone-reviews.json与scripts/generate-mock.ts；此前浏览器核对120条及第2页 | Mock分布不代表真实市场 |
| M1-06 边界夹具 | tests/fixtures/import-boundaries.jsonl；[导入][IMPORT]／[证据][ATOS]测试包含emoji、重复、回复和伪指令 | 与人工标准答案分开 |
| M1-07 原文界面 | apps/web/src中的导入、数据集与评论界面；[E2E][E2E]和此前分页记录 | 首版从文件导入，采集后接 |

## M2 分类与 ATOS

| 工作项 | 当前证据 | 未完成或适用边界 |
|---|---|---|
| M2-01 派生清理／重复 | services/review-context.ts、[证据测试][ATOS]；原文保持不变 | 只标记重复关系，不删除他人同文记录 |
| M2-02 分类 | prompts/classify-v1.md、共享六标签契约、[分析测试][ANALYZE] | 包含一般experience；尚无真实分类质量成绩 |
| M2-03 受限祖先 | review-context.ts、[证据测试][ATOS]及[E2E][E2E]回复抽屉 | 最多5层／6,000个UTF-16单元，截断关系会告警 |
| M2-04 多观点 | prompts/extract-v1.md、[分析测试][ANALYZE]；已有3合成评论的真实4观点 | 真实输入的准确率未评测 |
| M2-05 证据／归属 | [证据测试][ATOS]覆盖UTF-16、原文位置、发言者、词表、元数据和未知值 | 可定位不证明语义正确 |
| M2-06 受限修正 | [分析测试][ANALYZE]、[运行测试][RUN]；原始候选、失败与调用审计保留 | 每评论4次上限，C最多一次共享修正；A／B无反馈修正 |
| M2-07 表／筛选／抽屉 | [HTTP运行测试][RUN]、[E2E][E2E]；独立quadruples接口已接入 | 观点status与review_status分开；图表使用通过校验的观点 |
| M2-08 冻结资源 | prompts中的版本化分类／提取／修正／编排提示及taxonomy-v1.json | 正式调参只使用开发数据 |

## M3 任务、预算与恢复

| 工作项 | 当前证据 | 未完成或适用边界 |
|---|---|---|
| M3-01 正式Pi工具 | agent/review-session.ts、[运行测试][RUN]及[E2E][E2E]实际SDK循环 | 未另写Agent工具循环 |
| M3-02 前置／幂等／哈希 | [运行测试][RUN]检查提前结束、检查点、参数冲突、实验来源限制 | 当前进程仅一个业务运行 |
| M3-03 SSE／刷新 | [运行测试][RUN]实际HTTP读取与事件游标重放；此前浏览器历史读取 | 事件ID全库递增，分页不是一次返回全部历史 |
| M3-04 取消／重启／恢复 | [运行测试][RUN]实际重开数据库和Pi会话、跨12条批次只补剩余1条，取消不晚写 | 配置改变拒绝旧检查点；不承诺进程崩溃中的半次请求不计费 |
| M3-05 预算／并发 | [运行][RUN]及[分析][ANALYZE]测试，协调器第41次派发前拒绝，恢复累计 | 协调器40、评论4、画像单元3次请求；评论并发3 |
| M3-06 局部／关键／无效 | [运行测试][RUN]覆盖Embedding关键失败、评论失败／复核；新增全部irrelevant完整分析检查 | 全部无效也完成检查点，0提取／0Embedding／0画像调用；不生成虚构观点 |

## M4 向量、聚类与图表

| 工作项 | 当前证据 | 未完成或适用边界 |
|---|---|---|
| M4-01 独立Embedding | [Embedding客户端测试][EMBED]检查乱序索引、维度、数值和批量；已有真实1024维响应 | 不绑定文本模型供应商 |
| M4-02 顺序／哈希／缓存 | [向量流程测试][VECTOR]验证清单、模板、重排绑定、取消恢复、损坏拒绝与缓存复用 | 相同内容批次可重排复用，未实现任意跨批逐条拼接缓存 |
| M4-03 真实Python | [Python测试][PY]与[向量流程测试][VECTOR]实际高维HDBSCAN／L2／PCA | 3条E2E只验证PCA与聚类跳过，不能证明主题质量 |
| M4-04 算法退化 | [Python测试][PY]检查KMeans、单簇、相同向量、全离群、小样本与无效向量 | 无法计算的质量指标保持null并附原因 |
| M4-05 三类图表 | apps/web/src/pages/analytics-charts.tsx；[E2E][E2E]实际canvas与情感筛选 | 二维展示不证明高维语义聚类正确 |
| M4-06 图／观点／原文 | [运行测试][RUN]核对每个坐标ID与分母；此前散点点击及[E2E][E2E]原文抽屉 | 重合观点仍可通过列表逐条查看；未知用户不并为一个人 |

## M5 洞察、画像与导出

| 工作项 | 当前证据 | 未完成或适用边界 |
|---|---|---|
| M5-01 程序统计／证据 | services/narrative-evidence.ts、[画像测试][NARR]，范围与计数来自数据库 | 每单元至多24条／48,000 UTF-8字节完整证据记录；采样明示 |
| M5-02 主题／洞察引用 | prompts/narrative-v1.md、[画像测试][NARR]覆盖主题外引用与受限功能标题 | 采用模型选择／归并原话的摘录式基线；真实主题语义待人工抽查 |
| M5-03 本人画像 | [画像测试][NARR]验证跨人／父评论拒绝、单条证据、部分时间；已有真实3份本人单元 | 不推断年龄、职业、收入；真实语义仍待人工复核 |
| M5-04 未知身份／群体 | [画像测试][NARR]及[E2E][E2E]独立未知身份摘要；已有真实群体单元 | 身份未知按评论分开，不把所有null当一个用户 |
| M5-05 多格式／清单 | [导出测试][EXPORT]与[E2E][E2E]实际下载；独立Python核对ZIP CRC／SHA256及UTF-16证据 | 重编码和常见信息遮盖不是完全匿名；普通导出不含人工答案 |
| M5-06 原子／下载边界 | [导出测试][EXPORT]注入中途失败、哈希损坏、目录连接逃逸和CSV公式 | 断电可能有未登记私有文件，不能下载；ZIP上限64MiB |

## M6 人工标注、正式实验与交付

| 工作项 | 当前证据 | 未完成或适用边界 |
|---|---|---|
| M6-01 标注／复核／冻结 | [标注测试][ANN]及[E2E][E2E]实际空白草稿、v1／v2、辅助标记、冻结、冲突及不可变快照 | 自动化填写是合成＋辅助，不能计作人工答案 |
| M6-02 约20条真实试标 | 本机工作台已导入22条DiaASQ开发话语，实际建立并核对20个空白开发标注单元。 [数据准备](data-preparation.md) | **未完成**。待人工试标、分歧记录和规则修订 |
| M6-03 200条人工有效数据 | 已预留97段与开发侧隔离的对话，共726条候选话语。冻结及隔离检查可用 | **未完成**。待筛选并人工标注复核至少200条有效焦点评论 |
| M6-04 评分／错误 | [评分测试][ANN]及[E2E][E2E]检查严格／规范化一对一、FP／FN、分类／分组／覆盖与快照复算 | 失败／未选取仍留分母；没有真实成绩，评分代码哈希变化不可冒充原版复算 |
| M6-05 正式A／B／C | [分析][ANALYZE]／[运行][RUN]／[评分][ANN]测试验证三组配置、原始与产品口径；同冻结集表格已建立 | **软件已接入，正式实验未完成**：需要先完成真实开发集，再冻结真实测试集 |
| M6-06 人工质量／材料 | [标注评测手册](annotation-evaluation.md)规定支持／不支持／无法判断；[课程清单](acceptance-checklist.md)明确报告结构 | **未完成**：缺真实聚类／画像人工抽查、正式结果表和案例；正式报告与最终PPT尚未制作 |

## 命令、运行与交付证据

- `npm run build`：最近在公开 `npm run test:e2e` 中通过，包含三个工作区的构建和类型门槛。上游Zod注释及大bundle提示仍在，构建成功。
- `npm test`：本轮完整70项通过（15个文件），新增全部无效流程检查实际执行Python；测试条数不是模型质量成绩。
- `npm run test:analytics`：13项Python通过的记录见progress；当前worker实现未改，本轮新增检查仍实际运行Python。
- `npm run lint`、`npm run format:check`：本轮通过。
- `npm run test:e2e`：完整页面／真实Pi工具与Python／模拟模型输出；最新报告位于本机忽略目录 `output/playwright/e2e-1794421561777-df10306a/report.json`，包含12文件及16处UTF-16引用校验、0浏览器错误／0外部请求和390px截图。
- `npm ci`、`uv sync --project workers/analytics --frozen`、`npm run mock:generate`、`npm run typecheck`：已建立且此前执行过，记录在progress；本轮没有为了审计重新安装依赖或覆盖Mock。
- `npm run check:models`：已有真实文本／向量能力记录，本轮不重复付费；`npm run evaluate`已有归档复算记录，普通读接口不触发评分或推理。
- `npm start`：本轮重启至最新构建，8787健康检查通过，新观点接口实际返回200；重启前后任务／数据集／评分历史逐项相同，仍3份已完成业务任务。7次提取相关业务请求、4次画像请求未增加。只读核对保存于本机忽略目录 `.cache/runtime-before-restart.json` 与 `.cache/runtime-after-restart.json`。
- Git、公开打包和课程最终提交尚未执行。锁文件和变更均在工作树；隐私检查、来源许可及最终材料内部核对仍是交付门槛。

## 当前完成判断

软件链路、独立标注和评分工具已有可检查证据；**整个项目尚未完成**。后续关键依赖是用户提供的真实输入及来源、真实人工试标和200条复核数据，随后才能开展正式对照、语义抽查和课程最终材料。文件采集适配按当前手册继续后接，不能擅自扩大为现场抓取。

[SDK]: ../apps/api/src/agent/review-session.test.ts
[DB]: ../apps/api/src/repositories/database.test.ts
[PROTO]: ../workers/analytics/tests/test_protocol.py
[PY]: ../workers/analytics/tests/test_analysis.py
[ENV]: ../apps/api/src/environment.test.ts
[CAP]: ../apps/api/src/services/capability-check.test.ts
[CONTRACT]: ../packages/contracts/src/index.test.ts
[IMPORT]: ../apps/api/src/services/import-reviews.test.ts
[IMPORTHTTP]: ../apps/api/src/routes/datasets.test.ts
[ATOS]: ../apps/api/src/services/validate-atos.test.ts
[ANALYZE]: ../apps/api/src/services/analyze-review.test.ts
[RUN]: ../apps/api/src/services/run-manager.test.ts
[EMBED]: ../apps/api/src/services/embedding-client.test.ts
[VECTOR]: ../apps/api/src/services/vector-pipeline.test.ts
[NARR]: ../apps/api/src/services/narratives.test.ts
[EXPORT]: ../apps/api/src/services/export-run.test.ts
[ANN]: ../apps/api/src/services/annotations.test.ts
[E2E]: ../tests/e2e/workflow.cjs
