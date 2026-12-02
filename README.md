<p align="center"><img src="product-assets/产品图标/ReviewLens-icon.png" alt="ReviewLens 图标" width="88"></p>

# ReviewLens · 手机用户评论分析

**用户心声汇成图，为产品改进指路。**

“这台手机白天拍人很好看，晚上拍孩子总是糊。”这条来自品牌故事的示例里，用户既肯定了日间人像，也指出了夜间抓拍的问题。ReviewLens 把两种体验分别记成观点。产品经理可以在图上找还有谁提过暗光抓拍，品牌团队也可以点回原话，看看用户在什么场景下会说一台手机“拍照好”。

[📕产品文档]([product-assets/使用流程展示.mp4](https://nankai.feishu.cn/wiki/RhMOwPMoGij3vOkR6QzcDWJZnxb)) 


![aH8Rf1wOb7dPmpPyJICcuvAwtxSDXdSn.webp](https://cdn.nodeimage.com/i/aH8Rf1wOb7dPmpPyJICcuvAwtxSDXdSn.webp)

## 从一条评论追到一组原话

1. **在评论库选一批反馈。** 导入 JSON／JSONL，或输入京东手机商品链接采集评价。想看看低分评价集中在哪些问题上，可以分别设置好评、中评、差评的采集数量。[查看评论库界面](product-assets/应用界面/评论库.png)
2. **在「观点与证据」拆开读。** 每个 ATOS 四元组记录功能（Aspect）、评价对象（Target）、具体看法（Opinion）和情感（Sentiment）。一条评论可以产生多条观点。点「查看原文」可核对引文、发言者与回复上文，也能查到哪些观点仍待复核。[查看观点明细](product-assets/应用界面/分析任务-观点与数据.png)
3. **在「图表」找相似体验。** 每个点代表一条观点。按主题着色可以看哪些体验聚在一起，切到情感着色可以看同一主题里的褒贬。旋转、缩放或选中一个点，即可读到对应原话并继续查看相似观点。[按主题查看](product-assets/应用界面/观点空间-按主题着色.png) · [按情感查看](product-assets/应用界面/观点空间-按情感着色.png)
4. **在「用户画像」核对使用场景。** 画像按评论证据整理场景、关注点和反馈，保留逐字引文。任务停止后可导出脱敏的观点数据、图表、摘要和版本清单，用于后续讨论。[查看用户画像](product-assets/应用界面/分析任务-用户画像.png)

![按主题着色的观点空间，可选中散点查看观点和原文](product-assets/应用界面/观点空间-按主题着色.png)

## 本地运行

需要 Node.js 24（含 npm）、Python 3.12 和 uv。在仓库根目录运行：

```sh
npm ci
uv sync --project workers/analytics --frozen
npm run build
npm start
```

打开 [本地工作台](http://127.0.0.1:8787)。开发模式使用 `npm run dev`，前端默认端口为 5173。

**先体验示例。** 打开「工具 → 体验示例」，可直接探索 48 条模拟观点，无需配置模型。要试用文件导入，在「评论库 → 导入评论」选择[手机评论示例](data/mock/phone-reviews.json)，点击「检查文件」，核对 120 条模拟评论后确认导入。单次导入上限为 2,000 条、10 MiB。

**分析自己的评论。** 将 [.env.example](.env.example) 复制为本机的 `.env`，分别填写 `LLM_*` 和 `EMBEDDING_*` 配置，重启服务。在「工具 → 模型服务」检查连接，再从数据集点「去分析」或在「分析任务 → 新建分析」选择数据集。检查模型服务和启动正式分析都会调用所配置的服务，费用取决于供应商。

**采集京东评价。** 在「评论库 → 采集京东评论」输入电脑端商品链接或商品编号。可按总数采集，也可按好、中、差评指定数量，填 0 跳过该类，合计 1～200 条。采集期间保持工作台打开，出现登录或验证提示时在采集窗口完成操作。完成后可对照实际采集数与目标数，并在评论的「来源信息」核对购买规格和原始日期。

<details>
<summary>采集浏览器与适配器来源</summary>

本机能运行 `ego-browser` 时使用 Ego 浏览器，否则使用 Playwright 和本机 Chrome。可设置 `REVIEWLENS_JD_BROWSER` 为 `ego`、`chrome` 或 `msedge`。评论库也可导入 ContentExtract 的京东单商品 JSON。评论弹窗定位、虚拟列表滚动和增量采集改编自 [ContentExtract 京东适配器](https://github.com/joshleeeeee/content-extract/blob/dbe1f21ea9c22a795bc7f28a700b887cafd39b81/extension/src/content/adapters/jd-review.ts)。[适配器许可证](apps/api/src/collectors/content-extract/LICENSE)

</details>

## 分析与证据

ReviewLens 是基于 [Pi Coding Agent SDK](https://github.com/earendil-works/pi) 的课程项目。Pi 管理模型调用、工具循环、会话和事件，Fastify 服务保存任务进度与检查点。React、Ant Design 和 ECharts 提供操作界面，SQLite 保存本地记录，Python 负责向量分析与图表坐标计算。[架构说明](docs/architecture.md)

| 环节 | 处理方式 |
| --- | --- |
| 提取与复核 | 提取模型结合焦点评论与回复上文生成 ATOS。程序初检引文、型号、功能和情感，只将待复核观点及原因送回模型修正一次。仍有疑点时交给 Jev 1.14 终审，可在本机配置 `TYPESAFE_API_KEY`。缺失原文证据或终审服务不可用时，相关观点保留待复核。 |
| 聚类与投影 | 通过校验的观点生成语义向量，由 HDBSCAN 在高维空间识别主题，再投影到图上。少于 10 条通过校验的观点时，保留投影与统计，跳过正式聚类。图表分别统计观点数、评论数与已知用户数。 |
| 画像与导出 | 画像引用可定位的原话，按证据区分个人和群体。支持导出 JSON／JSONL、CSV 及 ZIP。下载已有结果无需调用模型；对外分享前仍需检查自由文本中的姓名、地址等间接标识。 |

任务中断后可从检查点恢复。每条评论的初始分析最多 4 次请求，另为待复核观点预留 1 次定向修正和 1 次 Jev 终审。网络重试计入调用预算。数据集、Pi 会话与本机产物默认存放在忽略目录。输入格式、证据位置、筛选与导出字段见[数据与接口契约](docs/data-contracts.md)。

## 验证与质量评测

```sh
npm run typecheck
npm run lint
npm test
npm run test:analytics
npm run test:e2e
npm run test:e2e:jd
```

默认测试离线运行。端到端测试需要已安装的 Chrome 和上文的 Python 环境，使用模拟模型响应、独立数据库与临时端口，覆盖导入、完整分析、证据查看、图表、画像、导出和评分。京东采集另有离线测试。要单独验证真实服务，可运行 `npm run check:models -- --llm-only` 或 `npm run check:models -- --embedding-only`。

在「工具 → 质量评测」下载带答案的 JSON 示例。为每条评论填写 `answer` 数组，导入后点击「开始分析并评分」。评分器按评论对四元组做一对一严格匹配，报告精确率、召回率、F1、多提和漏提。课程外部基准固定了 200 条 DiaASQ 中文焦点评论，共 398 个参考四元组，正式 A／B／C 对照尚未完成。[基准与抽样口径](docs/diaasq-benchmark.md) · [评分与离线复算](docs/annotation-evaluation.md)

## 项目文档

- [开发手册](docs/development-handbook.md) · [开发进度](docs/progress.md) · [实现与验证清单](docs/verification-matrix.md)
- [数据准备](docs/data-preparation.md) · [课程验收清单](docs/acceptance-checklist.md) · [贡献约定](AGENTS.md)
- [品牌与产品素材](product-assets) · [答辩架构图解（HTML）](output/ReviewLens-答辩架构图解.html)
