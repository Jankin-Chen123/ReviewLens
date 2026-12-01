# ReviewLens 技术与项目架构

更新日期：2026年11月12日。状态：M0／M1／M2及M4核心功能已实现，M3覆盖完整分析，M5摘录式洞察与证据画像已接入；脱敏导出及M6标注／冻结／评分工具已建立，真实人工正式实验待完成。实测状态见[开发进度](progress.md)。

## 1. 目标和范围

面向1～2人的课程项目，采用本地运行方式。用户导入手机评论后，由 Pi 调度工具完成预处理、ATOS 提取、Embedding、聚类、可视化、产品洞察和用户画像。第一版先验证约120条 Mock 评论，并准备200条真实有效评论的人工评测。

用户已明确要求按计划持续开发，按 M0→M6 推进。网页采集后续实现为数据适配器；其输出复用导入契约。

## 2. 已选技术

| 层次 | 选择 | 职责与理由 |
|---|---|---|
| 运行环境 | Node.js 24 LTS、Python 3.12 | 前者运行 Pi 与接口，后者使用成熟的数据分析库；首个开发环境以 Windows 为准 |
| 包管理 | npm workspaces、Python uv | 一个仓库管理前后端和共享契约；分别提交 `package-lock.json`、`uv.lock` |
| Agent | `@earendil-works/pi-coding-agent` SDK、官方扩展机制、`@earendil-works/pi-ai` | 复用 Pi 完整会话、上下文、工具与模型接入；业务流程通过自定义工具扩展 |
| 后端 | TypeScript、Fastify | 导入、任务、查询、事件和导出接口，统一管理密钥和文件访问 |
| 前端 | React、TypeScript、Vite、Ant Design | 表格、表单、进度、证据抽屉和人工标注界面 |
| 图表 | Apache ECharts | 散点图、情感分布、机型比较与交互联动 |
| 契约 | Zod、JSON Schema；Python 使用 Pydantic | 以共享契约验证边界，Pi 工具参数由同源定义转换为 JSON Schema |
| 数据存储 | SQLite、`better-sqlite3`、显式 SQL 迁移 | 保存任务、评论、证据和标注；小规模本地项目容易备份和复现 |
| 分析计算 | Python、NumPy、scikit-learn | 向量检查与归一化、HDBSCAN、KMeans 对照、PCA 和统计 |
| 进度通知 | HTTP 查询 + SSE | 事件存入数据库；刷新、断线后可以重放 |
| 测试 | Vitest、pytest、Playwright | 分别覆盖 TypeScript、分析计算和关键页面流程 |
| 质量检查 | TypeScript strict、ESLint、Prettier、Ruff | 固定格式与边界类型检查 |

实际补丁版本已由锁文件记录；Pi 的 SDK、Agent Core、AI 等配套包使用相同的 1.5.2 发布版本。组件安装不代表其全部业务能力已完成，实际范围见进度记录。

### Pi 二次开发方式

选择“独立 ReviewLens 仓库 + Pi 完整 SDK + 业务扩展”。这是在 Pi 已有运行机制上开发业务能力，不从零实现 Agent，也不在首版整体搬入并维护 Pi 源码仓库。

| 能力 | 复用或新增 |
|---|---|
| 模型接入、工具调用循环、流式响应 | 复用 Pi AI 与 Pi Agent |
| 会话保存、上下文整理、恢复会话 | 复用 SDK 的 `AgentSession` 与 `SessionManager` |
| 扩展加载、工具注册、生命周期事件 | 复用 Pi 官方扩展机制 |
| 评论分类、ATOS、聚类、画像 | 新增 ReviewLens 工具和业务服务 |
| 评论批次检查点、评测和证据数据库 | 新增业务状态；它们不等同于 Pi 对话历史 |
| 评论分析 Web 页面 | 新增产品界面，订阅 Pi 与业务进度事件 |

第一版不直接实例化裸 Agent Core 来重写会话管理。也不把 Pi 的文件编辑、命令执行等编码工具直接开放给评论分析任务。SDK 会话只启用明确登记的业务工具；M0 必须验证实际启用工具清单。

选择依据：SDK／扩展能覆盖当前需求，保留独立仓库更便于课程交付和升级。直接 fork Pi 适合已经确认需要修改运行循环、会话格式或内部机制的情况。若出现此类缺口，先记录可复现案例，再在单独分支维护最小源码补丁，记录上游提交和许可证，使用同一套本地构建产物，避免混用本地源码和 registry 包。

官方扩展也可用于 Pi 终端中的调试入口，但第一版以本地 Web 页面为主，不要求用户在终端里浏览聚类图。

### 模型接入决策

按用户选择，LLM 与 Embedding 服务均可配置，不绑定供应商，不预设存在密钥或可用额度。

- 首个协议适配目标是兼容的 Chat Completions 工具调用和 `/embeddings`。
- 两类服务分别配置地址、模型、密钥、超时和批量上限；允许使用不同供应商。
- LLM 通过 Pi AI 的自定义 provider 接入。Embedding 通过独立客户端调用，不假设 Pi 提供 Embedding 能力。
- 编排、分类、提取、摘要初始共用一个已通过能力检查的 LLM；保留按任务覆盖模型的配置位置。
- 必须实测工具调用、多轮工具结果回传、JSON 解析和向量响应；“接口兼容”不能替代这些测试。
- 严格结构化输出仅在 provider 确认支持时启用，否则使用 JSON 提示、契约校验和有限修正。
- 无真实配置时允许导入、查看契约和运行模拟响应测试；真实分析任务显示“未配置”，不自动替换为规则或假向量。

## 3. 系统拓扑

```mermaid
flowchart TD
  U[本地浏览器] --> WEB[React 操作界面]
  WEB -->|HTTP 与 SSE| API[Fastify 接口]
  API --> JOB[任务管理与检查点]
  JOB --> PI[Pi SDK 会话与业务扩展]
  PI --> TOOLS[受约束的业务工具]
  TOOLS --> LLM[可配置 LLM 服务]
  TOOLS --> EMB[可配置 Embedding 服务]
  TOOLS --> PY[Python 分析子进程]
  API --> DB[(SQLite)]
  TOOLS --> DB
  TOOLS --> FILES[本地向量与导出文件]
  COL[未来采集适配器] -.统一评论格式.-> API
```

开发时启动前端开发服务和后端服务；Python 按分析阶段启动短生命周期子进程。构建后由 Fastify 提供前端静态文件，使用一个本地入口。

后端默认监听 `127.0.0.1`。第一版是本地单用户工具，不设计公网账号、多租户和服务器部署。

## 4. 仓库结构

以下为完整目录目标，目前已建立应用、共享契约、迁移、worker、测试及模拟数据的基础目录。

```text
ReviewLens/
├─ apps/
│  ├─ api/src/
│  │  ├─ agent/          # Pi 配置、工具注册、编排提示
│  │  │  └─ extensions/  # ReviewLens 业务工具与生命周期扩展
│  │  ├─ tools/          # 业务工具薄封装
│  │  ├─ services/       # 提取、模型接入、画像等业务逻辑
│  │  ├─ jobs/           # 状态、检查点、恢复与限额
│  │  ├─ routes/         # HTTP 和 SSE
│  │  ├─ repositories/   # SQLite 读写
│  │  └─ config/         # 环境配置、能力检查
│  └─ web/src/
│     ├─ pages/          # 数据、任务、观点、聚类、画像、标注评测
│     ├─ components/     # 证据抽屉、图表与共用控件
│     └─ api/            # 类型化接口客户端
├─ packages/contracts/   # Zod、类型、JSON Schema、枚举
├─ workers/analytics/    # Python 包、pyproject.toml、uv.lock、pytest
├─ db/migrations/       # 有序 SQL 迁移
├─ prompts/             # 版本化业务提示词和脱敏变更记录
├─ tests/               # 集成、跨语言契约、页面测试
├─ tests/fixtures/      # 少量固定的合成边界样例
├─ data/mock/           # 可公开的模拟评论
├─ data/local/          # 忽略提交：数据库、检查点、模型响应
├─ data/private/        # 忽略提交：真实评论、人工标注和评测集
├─ outputs/             # 忽略提交：导出和本地分析结果
└─ docs/                # 架构、契约、开发和评测手册
```

依赖方向：前后端都可引用 `packages/contracts`；前端不能引用后端数据库和模型客户端；`tools` 调用 `services`，业务逻辑不反向依赖 Pi；Python 不直接修改 SQLite。

### Python 边界

后端使用参数数组启动固定 Python 模块，不执行模型生成的命令。输入是带 `schema_version` 的任务清单和受控目录内的向量文件，输出是校验后的 JSON 与结果文件。

标准输出只放一条协议结果，诊断日志写标准错误。后端检查退出码、超时、文件哈希、向量与观点顺序，再入库。Windows 下使用配置的解释器绝对路径或受控 `uv run --project`；不依赖终端是否激活了虚拟环境。

## 5. Agent 和业务流程

### 职责分配

| 业务工具 | 输入 | 持久化产出 |
|---|---|---|
| `inspect_dataset` | 数据集ID | 格式、数量、回复图和缺失字段摘要 |
| `preprocess_reviews` | 运行ID | 规范化文本、重复关系、分类与理由 |
| `extract_atos` | 运行ID、批次ID | 带原文证据的候选四元组 |
| `validate_atos` | 运行ID、批次ID | 通过项、修正项、待复核项 |
| `embed_quadruples` | 运行ID | 向量、输入文本、顺序和模型元数据 |
| `cluster_topics` | 运行ID | 高维主题、离群点、PCA坐标与统计 |
| `project_embeddings` | 运行ID | 核对并登记PCA展示产物 |
| `generate_narratives` | 运行ID | 分批保存本人／评论／群体／主题的摘录式结论与引用 |
| `validate_narratives` | 运行ID | 核对全部画像／洞察单元及复核数 |
| `export_run`（后续） | 运行ID | 数据、图表数据、报告及清单 |

工具返回给 Pi 的是数量、状态、问题摘要和产物ID。大量评论、向量和完整原始响应保存在工具侧，不反复塞进编排上下文。

### 执行约束

1. 数据导入与格式检查由程序完成；Pi 在数据集建立后开始调度。
2. 必需阶段由状态机约束。工具执行前的统一业务守卫检查前置产物、当前状态和预算；SDK 扩展事件提供拦截与展示，不能跳过校验直接生成画像。
3. 数据写入工具按顺序执行。批内独立模型请求可有限并发，默认3；首版最多运行一个分析任务。
4. 每条评论输出的观点必须属于该评论发言者。其他用户的上下文只用于解释对象和指代。
5. 无依据的型号和隐含功能保持未知，进入待复核队列。少量待复核项不阻塞其他有效数据，但不参加正式统计。
6. 主模型、向量服务、存储等关键失败终止相关阶段，不生成“已完成”的替代结论。
7. 完成状态由数据库中的必需产物决定，不以 Agent 回复“完成”作为依据。

SDK 会话的权威历史由 `SessionManager` 管理，不通过改写底层消息数组恢复会话。业务运行保存关联的 Pi 会话ID；原始会话文件在受控本地目录，运行清单和结果在 SQLite。前端可订阅 SDK 事件，但应等待 SDK 完全结束自动恢复／排队工作，再结合业务产物判定完成；锁定版本若提供 `agent_settled`，以该事件作为 SDK 静止信号，不把底层 `agent_end` 单独当作业务完成。

Pi 已有重试与上下文整理能力必须先复用。业务层仅处理评论级修正和阶段恢复，统一计算请求预算，避免 SDK 重试与业务重试嵌套放大调用。资源加载范围显式限定为项目维护的提示词和扩展，不加载评论中出现的指令或任意路径资源。

### 状态和恢复

运行状态：`queued → running → completed / partial / failed / cancelled`；服务重启后遗留的 `running` 转为 `interrupted`，由用户显式恢复。

阶段状态：`pending / running / succeeded / skipped / failed`。`skipped` 必须记录原因，如无有效观点时无法聚类。完成但仍有失败评论或未解决复核项的任务标为 `partial`，页面同时显示可用结果和覆盖率。

- 成功批次写入检查点；恢复时复用匹配输入、提示词、契约、模型和参数哈希的结果。
- 处理结果以运行ID和稳定业务ID幂等写入。导出文件先写临时文件，再原子重命名并登记。
- 提示词或源数据变化会使受影响阶段及下游失效，不能拼接不同配置的结果。
- 网络超时不能证明远端请求未执行；重试次数与潜在重复费用要可见，不承诺接口调用恰好一次。

默认每次请求90秒；网络重试最多2次，格式／证据修正最多1次，并共用每条评论最多4次分析请求的上限。401／403直接报配置错误；429遵循服务端等待提示；Agent 每次调度最多40轮，超过后停止并保留检查点。

## 6. 分析方案

### 分类和提取

确定性清理仅处理展示格式，不覆盖原文。分类使用多标签，另设 `is_effective`。新增 `experience` 保留正常正面／中性体验，与课程五类并列；类别映射在报告中解释。

按待分析评论沿回复链取必要祖先，上限5层和配置的上下文预算；按预算截断时记录警告。不把整帖自动当作同一人的观点。初期每个分析单元是一条焦点评论加其上下文，不将整个线程作为一条计数。

提取保留原文 ATOS 和规范化标签。功能词表、机型别名表、提示词都要版本化。规范化不修改原文证据和正式严格匹配成绩。

### Embedding

正式向量化对象是每个四元组。首版基线输入模板为“功能：{规范化Aspect}；手机：{有依据的Target或未知}；观点：{原文Opinion}；情感：{Sentiment}”，四个字段与原记录保持关联。

同时保留“功能＋观点”模板作为显式对照，将机型和情感作为筛选元数据，用于检查完整模板是否过度按机型或情感分组。模板选择在开发样例上检查，写入版本和运行参数；不能静默更换，也不把对照模板说成四个字段都参与了向量计算。

维度由服务配置并验证，建议起点为1024，但不假定所有模型支持。每批响应检查索引、数量、有限数值、非零范数和维度；保存原向量，计算时进行 L2 归一化。不同模型、版本或维度不得混入同一次聚类。

### 聚类和二维显示

- 默认使用 scikit-learn 的 HDBSCAN，在归一化的原始高维向量上使用欧氏距离。起始参数 `min_cluster_size=5`、`min_samples=3`，只在开发数据上调节并记录。
- `-1` 是离群点；非有限数值等异常标签应在输入验证时拒绝。不能把离群点解释为一个真实产品主题。
- 有效观点少于10条时跳过正式聚类，保留观点列表和功能统计。全离群或只有一个簇均是合法结果，不自动改参数直到图“好看”。
- KMeans 用作显式选择的对照实验，记录 K 和随机种子42；不作为静默兜底。
- 默认 PCA 二维投影，只用于展示，保留解释方差。点完全重合或矩阵退化时说明限制；视觉防重叠处理不能改变原始坐标或距离结论。
- UMAP 留作后续可选功能，首版不增加其依赖和调参工作。
- 聚类质量报告包含簇数量、覆盖率、离群率和人工抽查。仅在至少两个有效簇且样本条件满足时计算 silhouette，并说明排除了离群点。

### 洞察和画像

LLM 读取高维聚类成员、程序计算的统计和代表原文，生成带引用的说明；不单凭图片位置推断结论。每簇选取靠近中心的代表观点，并补充不同情感和机型，控制摘要输入预算。

图表同时显示评论数、观点数和独立用户数，分母各自明确。同一用户可贡献多个功能观点，不能把这些当作独立用户。结果仅代表本批数据，不推断总体市场比例。

个人画像按 `dataset_id + user_id` 汇总，包含场景、关注功能、满意点、痛点、需求、证据ID和时间范围。单条评论标为证据有限；缺少用户ID则只生成评论级摘要。群体画像是另一个汇总视图，不代替个人归属。

M5当前使用摘录式结论：模型只选择功能标签、陈述类型和焦点原文的连续片段，程序组合正文、主题标题、计数与时间。这样不接收自由生成人物属性或模型自报统计。个人、未知身份评论、群体、普通主题分别保存；引用仅可来自本scope内实际提供的已接受观点。单元至多24条、48,000 UTF-8字节内完整记录，超出时显示抽样范围；审计保留候选与修正，默认不把它们作为有效陈述。结构／引用校验不等于语义正确证明。数据库使用 `narrative_units`／`narrative_calls` 而非预想的单一profiles表。

## 7. 存储与公开范围

SQLite 开启外键、WAL 与合理的忙等待；迁移使用递增编号，单次短事务中完成元数据变更，不在事务里等待网络。

主要表：`datasets`、`reviews`、`runs`、`stage_batches`、`classifications`、`quadruples`、`evidence_spans`、`embedding_batches`、`clusters`、`cluster_members`、`profiles`、`run_events`、`model_calls`、`annotations`、`evaluation_runs`。所有分析结果归属运行ID，所有原文归属不可变数据集版本。

M4实际使用本地 JSON 数值矩阵保存原始向量（`dtype=float64-json`），配套清单记录观点ID顺序和SHA256，Python读取后转NumPy float64；这取代原计划的 `.npy`，便于Node侧直接核对文件与向量，不引入二进制格式依赖。SQLite保存索引与元数据，新增 `artifacts`、`embedding_cache`、`analytics_results`；profiles由narrative_units实现；人工标注由annotation_sets／units／revisions／freezes实现，evaluation_runs已建立。首版不引入向量数据库、Redis或独立队列服务。

真实评论、API 原始响应、标注答案、SQLite 数据库和导出默认保存在忽略提交的目录。公开仓库只提交合成样例、提示词模板、脱敏变更记录、代码和可公开文档。课程材料另行导出并由人工检查。

## 8. 架构决策记录

| 决策 | 选择 | 代价和处理 |
|---|---|---|
| ADR-001 Pi 二次开发 | 完整 SDK + 自定义工具／扩展，独立业务仓库 | 复用会话与上下文能力；业务检查点单独保存；内部缺口确认后再做最小源码补丁 |
| ADR-002 单仓库 | TypeScript 应用 + Python 分析 worker | 两套依赖锁；用单一 JSON 契约和固定子进程入口控制边界 |
| ADR-003 本地存储 | SQLite + 文件产物 | 限制首版并发；安装时验证 Windows 原生驱动 |
| ADR-004 模型接入 | 可配置 LLM 和 Embedding，独立客户端 | 逐个服务实测能力和请求参数；不承诺所有兼容端点即插即用 |
| ADR-005 分析算法 | HDBSCAN + PCA，KMeans 对照 | 密度聚类可能全离群；接受并展示该结果，人工检查含义 |
| ADR-006 用户界面 | React + Ant Design + ECharts | 优先可检查的数据表和证据联动，之后再优化视觉风格 |
| ADR-007 发布边界 | 本地单用户，爬虫后接 | 不在第一版承担公网鉴权、多租户和复杂部署工作 |
| ADR-008 M0 依赖与 SDK 适配 | Pi 1.5.2 的 `ModelRuntime`／工具名称 allowlist，Fastify static 10.1.10、Vitest 5.1.0、ESLint 10；统一覆盖 minimatch 11.0.3 | 当前发布接口取代旧示例的构造方式；修复已发现依赖公告，重新生成锁文件并验证构建、lint 和离线集成；不修改 Pi 源码 |
| ADR-009 M4 文件与展示 | 哈希JSON原向量、实际高维聚类＋PCA同次计算、Pi分别登记阶段 | Node直接验证原向量和绑定；文件体积较二进制大，输入限制256MiB；二维坐标仅展示，少于10条跳过正式聚类 |

若 M0 出现安装或版本兼容问题，先记录实际错误、替代方案与影响，再修改本表和锁文件；不能边开发边无记录地更换技术。

## 9. 官方依据

- [Pi Agent Core](https://github.com/earendil-works/pi/tree/main/packages/agent)：Agent、工具、生命周期事件和控制钩子。
- [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)：完整会话、持久化与应用集成。
- [Pi 扩展机制](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)：工具、命令和生命周期扩展。
- [Pi AI](https://github.com/earendil-works/pi/tree/main/packages/ai)：自定义 provider 与协议兼容配置。官方示例随版本变化，以锁定版本的文档为准。
- [Node.js 发布计划](https://nodejs.org/en/about/previous-releases)：选择受支持的 LTS 运行环境。
- [Fastify LTS 政策](https://github.com/fastify/fastify/blob/main/docs/Reference/LTS.md)：框架与 Node 版本的兼容依据。
- [better-sqlite3](https://github.com/WiseLibs/better-sqlite3)：事务、WAL 和平台安装说明。
- [scikit-learn HDBSCAN](https://scikit-learn.org/stable/modules/generated/sklearn.cluster.HDBSCAN.html)、[PCA](https://scikit-learn.org/stable/modules/generated/sklearn.decomposition.PCA.html)：参数、标签及投影语义。

具体实现步骤见[开发手册](development-handbook.md)，字段定义见[数据契约](data-contracts.md)，人工评测见[标注与评测手册](annotation-evaluation.md)。


### M5导出实现补充

导出由本地确定性服务处理，不经过模型；迁移008使用exports／export_files登记一次完整快照。文件原子重命名、哈希和SQLite事务共同约束可下载集合，断电孤立文件保持私有。下载只读取已登记导出文件，并再次检查真实路径与哈希；不暴露通用内部产物。标准ZIP使用STORE、CRC32、UTF-8名称，最大64 MiB。导出标识重编码、联系方式遮盖，保持UTF-16证据位置；该处理不是完整匿名化。当前源码指纹与历史运行版本明确区分，细节见数据契约和进度。


### M6独立标注与确定性评分

人工标注使用单独接口和页面，不接入Pi业务工具。标注集创建时保存规范和词表；草稿、复核、冻结以及不可变修订与原始数据分别保存。冻结快照通过SQLite触发器保护，内容SHA256覆盖实际输入、上下文与答案。开发／测试讨论连通及重复文本隔离在冻结检查；评分再次评估当前隔离状态。

评分改由TypeScript确定性服务执行，复用共享契约、UTF-16和证据校验，不向Python或模型传答案。Python只做向量数值分析；原规划worker评分操作仍不提供。每次评分保存完整预测快照和原冻结哈希；CLI直接复用构建后的同一评分模块，复算要求相同评分器哈希并比较严格／规范化、覆盖、分类、分组与错误。普通分析导出不读取标注或评分表。本地单用户边界不因此变成多用户鉴权系统。

A／B／C消融复用同一分析器与提示／契约：A屏蔽祖先，A／B关闭反馈修正，C保留一次共享修正。产品证据检查始终执行；A／B原始候选只在独立评分器中读取，不升级为已校验证据。实验方案保存在运行配置，参与非默认恢复／幂等指纹；基线不能作为下游来源，避免复制后丢失方法身份。atos-score-v2归档原始／产品预测及评分对象，复算跳过当前预测表，历史v1保留但不同模块字节不跨版本冒充复算。无新增数据库迁移或依赖。
