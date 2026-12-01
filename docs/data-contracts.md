# ReviewLens 数据与接口契约

版本：`1.0.0`。状态：评论输入、导入、环境、提取／聚类／完整分析任务、洞察和证据画像接口已建立；导出、独立标注／冻结／评分和归档复算接口已建立，正式真实人工实验尚未完成。本文中的 JSON 是格式示例，不是实际运行结果。Zod 与 JSON Schema 来源为 `packages/contracts/src/index.ts`、`analysis.ts`、`analytics.ts`、`narratives.ts`、`exports.ts`、`annotations.ts`、`evaluations.ts`。

## 1. 通用约定

- JSON／JSONL 使用 UTF-8；导入时允许并去除文件开头的 BOM。
- 字段使用 `snake_case`，ID 使用非空字符串；前端类型可通过共享契约转换。
- 时间使用带时区的 ISO 8601 字符串。未知值为 `null`，不默认填当前时间。
- `schema_version` 表示数据结构版本，与提示词版本、程序版本分开。
- 原文 `text` 不覆盖；清理后的 `normalized_text` 是派生字段。
- 原文位置使用 **JavaScript UTF-16 代码单元下标**，区间为 `[start, end)`；`text.slice(start, end)` 必须等于 `quote`。Python 端如需操作位置，必须显式转换，不可直接沿用 Python 字符索引。
- 分析结果带 `run_id`；同一数据集可存在多次不同配置的运行。
- 数据集、结果和引用使用显式外键，不依赖数组下标长期关联。

## 2. 评论输入

### JSON 文件

```json
{
  "schema_version": "1.0.0",
  "dataset": {
    "name": "模拟手机评论",
    "source": "mock",
    "is_mock": true,
    "collected_at": null
  },
  "reviews": [
    {
      "review_id": "mock-001",
      "user_id": "mock-user-01",
      "text": "小米15拍照很清晰，但是玩游戏后明显发烫。",
      "target_hint": "小米15",
      "created_at": "2026-11-01T10:00:00+08:00",
      "reply_to": null,
      "thread_id": "mock-thread-01",
      "source_url": null,
      "metadata": {}
    }
  ]
}
```

| 字段 | 规则 |
|---|---|
| `dataset.name` | 必填，展示名称 |
| `dataset.source` | 必填，如 `mock`、`manual_import`、未来的网站适配器标识 |
| `dataset.is_mock` | 必填布尔值；一个数据集不混放模拟与真实评论 |
| `dataset.collected_at` | 可空，采集时间，不等于评论发表时间 |
| `review_id` | 必填，在数据集内唯一；使用外部评论ID或适配器稳定ID |
| `text` | 必填字符串；空白内容允许导入，交预处理标无效；非字符串拒绝 |
| `user_id` | 可空；必须是匿名标识，不上传原始账号联系方式 |
| `target_hint` | 可空，商品／页面提示的机型，不保证当前观点指向它 |
| `created_at` | 可空，评论时间；无法解析时保留 `metadata.source_timestamp` 并告警 |
| `reply_to` | 可空，数据集内父评论ID |
| `thread_id` | 可空，仅用于组织上下文，不代表用户身份 |
| `source_url` | 可空，去除访问令牌等敏感参数的来源地址 |
| `metadata` | 可选 JSON 对象，仅保留分析需要的来源信息 |

JSONL 每个非空行是一条上述 Review，数据集名称、版本和 `is_mock` 由导入表单指定；不设置特殊“标题行”。空行忽略，解析失败报告行号。JSON 文件首版仅支持上述封装对象；其他格式经显式适配器转换。

京东商品的原始标题保存在 `target_hint`。日常评论分析按标题调用文本模型，提取品牌、完整型号、芯片、运行内存、存储容量、颜色、操作系统和卖点。字段值来自标题原文，未确定的值为空。结果按标题、模型服务和提示版本复用，随任务保存。查看观点证据时可展开商品标题拆解。`purchase_spec` 是买家实际购买的规格，和商品标题中的配置分别保存。买家没有在正文写出型号时，ATOS 默认指向该商品。购买规格明确写出型号时采用该型号，规格仅包含颜色或容量时采用标题型号。比较句按每条观点实际评价的对象归属。

### 导入策略

1. 先预检，再由用户确认有效记录范围。严格导入默认遇到格式错误不建立数据集；允许跳过错误行的选项必须显示拒绝记录和数量。
2. 同一 `review_id`、同一完整内容重复出现，合并为一次导入并记录原行号；同ID内容冲突则拒绝，不能静默覆盖。
3. 不同用户的相同文本保留；同一用户在不同时间重复表达也不直接删除。文本重复仅设置 `duplicate_group_id`，用于统计检查。
4. 缺失父评论设置 `context_missing`；不自动联网补全。回复环拒绝，跨线程关系告警待检查。
5. 不同数据集相同 `user_id` 不自动合并。跨批身份映射属于后续独立功能。
6. 源数据内容哈希和导入策略写入数据集版本；原文改变后创建新版本。

建议首版文件上限10 MiB、2,000条评论；实际限制在 M0／M1 测试后确认。超限明确拒绝，不静默截断。

## 3. 预处理与分类结果

每条评论输出：

| 字段 | 含义 |
|---|---|
| `review_id`、`run_id` | 归属 |
| `normalized_text` | 供分类使用的清理文本，原文仍保留 |
| `is_effective` | 是否具有可用于本任务的产品体验或需求 |
| `labels` | 多标签列表 |
| `reason` | 简短、可检查的分类依据 |
| `duplicate_group_id` | 文本重复组，可空 |
| `context_review_ids` | 本次实际使用的上下文ID |
| `warnings` | 缺失上下文、文本超限等问题 |
| `status` | `accepted`、`needs_review` 或 `failed` |

标签枚举：

| 值 | 显示名称 | 判断原则 |
|---|---|---|
| `defect` | 问题反馈 | 用户描述问题或不满意体验，不代表已验证技术故障 |
| `request` | 功能请求 | 明确希望新增、修改或改善的功能 |
| `experience` | 使用体验 | 有效正面、中性或其他明确体验，补充课程五类的覆盖空缺 |
| `advertisement` | 广告 | 推广、引流内容 |
| `invalid` | 无效 | 无可解释信息、纯占位等 |
| `irrelevant` | 无关 | 与所研究手机及其使用体验无关 |

“包含广告且有真实体验”可同时标记，并只提取有证据的体验片段。`is_effective` 依据有效片段判断，不能简单由出现一个广告标签决定整条丢弃。“好评”缺乏功能信息时可保留整体情感，但不强行生成 ATOS。

## 4. ATOS 四元组

### 字段

| 字段 | 规则 |
|---|---|
| `quadruple_id` | 后端生成稳定ID，写入前分配 |
| `run_id`、`review_id` | 运行与焦点评论归属 |
| `aspect` | 原文明示的功能表达，可空 |
| `target` | 有依据的手机型号／品牌／系列原文，可空；记录粒度 |
| `opinion` | 必填，来自焦点评论的意见／建议原文片段 |
| `sentiment` | `positive`、`negative`、`neutral` |
| `normalized_aspect` | 规范化功能标签，可空 |
| `normalized_target` | 机型别名归一结果，可空；不补造缺失型号 |
| `target_granularity` | `model`、`series`、`brand`、`unknown` |
| `aspect_resolution` | `explicit`、`contextual`、`implicit`、`unknown` |
| `evidence` | 字段证据数组 |
| `context_review_ids` | 实际使用的祖先评论，不包括无关相邻评论 |
| `status` | `accepted`、`needs_review`、`rejected` |
| `review_reasons` | 待复核／拒绝原因数组 |
| `prompt_version`、`model_call_id` | 提示词与调用记录 |

`user_id` 从关联的焦点评论读取，不允许 LLM 任意指定。模型输出不包含最终ID和“已通过”状态，这些由后端生成与判定。

### 证据格式

文本证据示例：

```json
{
  "field": "opinion",
  "source": "review_text",
  "review_id": "mock-001",
  "start": 6,
  "end": 9,
  "quote": "很清晰"
}
```

此例下标对应前文的 `mock-001` 原文。`field` 为 `aspect`、`target`、`opinion` 或 `sentiment`。同一证据可分别引用以支持观点及情感，但不能据此增加统计数量。

机型来自商品提示时，使用 `source=review_metadata`、`review_id`、对应字段路径（商品标题 `target_hint`、购买规格 `metadata.purchase_spec`）和该字段的完整原值，不伪造文本位置。引用上下文时，证据ID必须属于本次记录的上下文范围。

模型优先返回原文 `quote` 与来源ID；后端搜索并补齐位置。多个相同片段无法唯一定位时，要求更明确证据或进入复核，不能随意选一个位置。

从提取 v2 开始，模型省略位置、逐字匹配失败时，允许忽略汉字相邻的空格和制表符进行唯一匹配。保存的 `quote` 和 UTF-16 位置仍来自原文。显式提供的位置仍需逐字核对。人工答案沿用原有原文匹配规则。

### 核心校验

- `opinion` 至少有一段焦点评论证据；不能只提取父评论中他人的意见。
- 一条评论的多个观点分别形成四元组，情感逐观点标注。
- 单纯愿望不自动标负面；情感按明确语义判定，详见标注手册。
- `aspect` 原文缺失但功能有明确语义时，原文值为 `null`，`normalized_aspect` 可填写并标记 `implicit`，证据必须能支持该解释；有歧义则复核。
- Target 只有品牌依据时保留品牌粒度，不能扩展成具体机型。`target_hint` 与比较句冲突时以真实指向为准。
- 模型返回带原文证据、词表未收录的目标时，保留原文 `target`，将 `normalized_target` 留空、粒度记为 `unknown`。词表内目标按确认的别名归一，缺乏原文依据的目标仍进复核。
- 空、含糊或无证据的提取不能进入正式聚类。允许保留其待复核记录。

日常分析会先回查作者原话。观点、情感与功能可以共用同一句原文；唯一可定位的原话、同分句中的功能词及商品标题里的完整机型可用于补齐模型漏标的依据。单纯缺少功能分类时可保留空值。程序先校验提取结果，仅把待复核观点和问题原因退回提取模型修正一次。仍然待复核的观点交给 Jev 判断，已通过的观点不参与终审。Jev 请求失败时相关观点保留待复核，调用记录保存失败原因。原始模型回答独立留存。历史任务可在构建后运行 `node --env-file-if-exists=.env scripts/recheck-opinions.mjs <run_id>`，生成可继续完整分析的观点记录；旧图表、画像与已归档评分仍对应生成它们的那次任务。
- 校验通过表示结构与证据关联可检查，不表示已证明语义判断正确；真实正确率由人工评测给出。

## 5. 向量、聚类与投影

### Embedding 清单

必须包含 `embedding_batch_id`、`run_id`、`quadruple_ids` 的有序列表、`input_texts` 或其可追溯文件、`template_version`、`provider_id`、`model`、供应商返回的版本标识（若有）、`dimension`、`dtype`、`normalized`、`input_hash`、`file_hash` 和本地产物ID。

接口响应根据 `index` 恢复输入顺序；索引重复、缺失、数量不符、维度不一致或非有限值均拒绝该批。上游未提供版本时记录 `unreported`，不编造。

### 聚类与坐标

- `cluster_id` 在运行内唯一，记录算法、完整参数、输入向量批次和成员观点ID。
- 结果单独存 `is_noise`；前端不将 `-1` 当普通主题计数。
- 每条坐标保存 `quadruple_id`、`x`、`y`、`projection_method` 和投影版本；展示顺序不影响归属。
- `member_count`、`review_count`、`user_count` 分开计算。未知用户不计作一个共享用户。
- 主题名称由成员观点生成，代表观点与结论证据ID必须属于该簇。
- 无法计算的指标为 `null` 并附原因，不能使用0代替。

## 6. 洞察和画像

每个洞察包含 `claim`、`scope`、`evidence_quadruple_ids`、程序计算的分子／分母，以及支持范围说明。数值由程序生成，模型只解释，不接受模型自行给出的统计作为事实。

个人画像包含 `profile_id`、`run_id`、`dataset_id`、`user_id`、`time_range`、`review_count`、`evidence_level` 和若干陈述。每条陈述包含 `kind`（场景／关注／满意点／痛点／需求）、`text`、证据观点ID。`evidence_level` 使用 `single_review` 或 `multiple_reviews` 等可解释标签，不把模型自评概率当校准置信度。

画像证据必须来自本人评论的观点。群体画像另有 `group_id` 和独立用户数；不能覆盖个人画像。评论没有时间时 `time_range` 为空，并显示“时间未知”。

M5当前实体为 `narrative_id`，scope为 `user|comment|group|cluster`，使用可空 `user_id`／`review_id`／`cluster_id` 和不可变unit_key区分范围。群体是独立group单元。结果包含 `status=accepted|needs_review|failed|no_evidence`、reasons、程序标题、review_count、time_range、unknown_time_review_count、evidence_level、scope_counts、available_evidence_count、provided_evidence_count、sampling和statements。

候选只接受 `{focus_aspects:string[],statements:[{kind:"scenario"|"concern"|"satisfaction"|"pain"|"request",fragments:[{quadruple_id,quote}]}]}`，不接受自由撰写的身份介绍或统计字段。功能标题标签必须来自所提供的成员观点；每段quote必须唯一、逐字出现在该观点焦点评论中，不能拆开UTF-16代理对。个人只能引用本人，评论摘要只能引用自身，主题只能引用本簇。满意点／痛点分别要求正面／负面观点，需求要求评论含request标签；这些条件不能替代人工语义复核。

正文 `text` 由程序组合原话，fragments由程序补齐review_id／user_id／start／end；`evidence_quadruple_ids`和support_counts记录该陈述实际引用覆盖，scope_counts为整个单元的观点／评论／已知用户等数量。两者均由程序计算，引用覆盖不视为问题发生率。known时间不足时time_range为null或部分已知范围，另列未知数量；evidence_level按有效证据评论数区分none／single_review／multiple_reviews。每个模型输入至多24条、48,000 UTF-8字节内完整记录，抽样时保存 `sampling=representative_subset` 及实际提供数，不截断原文。没有接受观点的单元保存no_evidence，不调用模型。

## 7. API 基线

以下接口已建立：health、settings/capabilities、settings/check、数据集预检／确认／列表／评论分页、三类范围 runs 创建／列表／状态／取消／恢复／事件、评论结果、quadruples、clusters、profiles及insights，以及导出／下载和独立标注／评测接口。成功响应使用 `data`，错误使用 `error.code`、`message`、`details` 和 `request_id`；错误不得泄露密钥。

| 方法与路径 | 用途 |
|---|---|
| `GET /api/health` | 检查本地服务和存储状态，不自动调用付费模型 |
| `POST /api/datasets/preview` | 预检上传文件，返回错误行、数量和预览令牌 |
| `POST /api/datasets/collect/jd` | 提交 `product`（商品链接或编号），可选 `limit`（默认 40）或 `quotas: {positive, neutral, negative}`。分类数量均为非负整数，合计 1～200 条。返回预检结果与 `collection_note`，分类结果的 `metadata.jd_review_category` 保存对应来源标签键。 |
| `POST /api/datasets` | 使用预览令牌及确认的导入策略建立数据集 |
| `GET /api/datasets` | 分页读取已导入数据集、模拟标记及评论数 |
| `GET /api/datasets/:id/reviews` | 分页读取评论和上下文 |
| `POST /api/runs` | 基于数据集和参数创建任务，返回202及运行ID |
| `GET /api/runs/:id` | 获取状态、覆盖率、各阶段摘要 |
| `GET /api/runs` | 分页读取历史提取任务 |
| `GET /api/runs/:id/reviews` | 分页读取分类／四元组，支持处理状态和分类标签筛选 |
| `GET /api/runs/:id/reviews/:reviewId` | 焦点原文、本次实际上下文、分类与证据四元组 |
| `GET /api/runs/:id/events` | SSE；使用 `Last-Event-ID` 或 `after` 重放 |
| `POST /api/runs/:id/cancel` | 取消任务并中止正在进行的可取消请求 |
| `POST /api/runs/:id/resume` | 校验配置与检查点后恢复；冲突返回409 |
| `GET /api/runs/:id/quadruples` | 按功能、型号、情感和复核状态筛选 |
| `GET /api/runs/:id/clusters` | 获取成员索引、统计和坐标 |
| `GET /api/runs/:id/profiles` | 查询有证据的用户画像 |
| `GET /api/runs/:id/insights` | 群体概览或普通主题的证据洞察 |
| `POST /api/runs/:id/exports` | 同步生成完整导出快照，返回受控产物ID |
| `GET /api/runs/:id/exports` | 最近50份已登记导出历史 |
| `GET /api/artifacts/:id` | 下载已登记产物，不接受任意文件路径 |
| `PUT /api/annotations/:unit_id` | 保存人工标注，使用版本号防覆盖 |
| `POST /api/evaluations` | 对冻结的测试集和指定预测运行评分 |
| `GET /api/evaluations/:id` | 获取指标、覆盖率和错误明细 |
| `GET /api/settings/capabilities` | 返回已配置能力，不返回密钥 |
| `POST /api/settings/check` | 用户启动小规模真实接口检查，明确会产生调用 |

上传预览文件使用短期受控令牌，过期后删除；导入时核对文件哈希。POST 创建任务支持幂等键：同键同参数返回原任务，同键不同参数返回409。

M1 当前传输格式：`POST /api/datasets/preview` 的 JSON 请求为 `{format: "json"|"jsonl", content: "UTF-8文件解码文本", dataset?: {...}}`。JSONL 必须提供 `dataset`，结构版本固定为1.0.0。服务检查内容 UTF-8 字节数（10 MiB）及记录数（2,000）；HTTP JSON 包装另有21 MiB上限。响应包含 `preview_token`、15分钟有效期、接受／拒绝／合并数量、错误与提醒、前50条预览；JSON 的 `record_index` 按1起算，JSONL 另保留原文件行号。

确认请求为 `{preview_token, policy: "strict"|"skip_invalid"}`；同一令牌同策略重复提交返回原数据集，不同策略返回409，过期返回410。默认严格导入，跳过错误必须显式选择。任何策略均不能导入格式整体错误的文件或空数据集。重复内容按完整原始记录比较（忽略对象键顺序）；同ID冲突全部拒绝。无时区等无法解析的 `created_at` 保留在 `metadata.source_timestamp` 并告警；若该字段已有不同值则拒绝。来源 URL 的查询参数和片段移除并告警，账号密码或非 HTTP(S) 地址拒绝。

预览原文暂存 SQLite，最多20个，过期后每分钟清理，导入时再次校验源哈希；确认后数据集保存不可变原文、来源位置与导入错误报告。未知用户和时间保持 `null`。

分页默认每页50，上限200。SSE 事件带单调递增 `event_id`、`run_id`、`stage`、`type`、时间和进度；进度以实际完成批次计算，不虚构精确百分比。

### M2／M3 当前提取任务

普通任务 `POST /api/runs` 接受 `{dataset_id, review_ids?:string[], idempotency_key}`。范围固定为 `analysis`，提取固定为 `validated`。这两个字段可省略，显式提交其他值返回 400。省略ID列表时选择整个数据集；显式列表非空且不得重复或引用其他数据集的评论。新建分析页面省略评论 ID 列表并使用服务端默认的完整 ATOS 模板和 HDBSCAN 自动分组；导入上限与真实推理容量验证分开。幂等键同参数返回原任务，不同参数409；同一进程最多一个运行，无模型配置明确拒绝。启动返回202；状态为 queued／running／completed／completed_with_issues／failed／cancelled／interrupted。

摘要分别返回数据集总数、选取数、已处理数、通过／复核／失败评论数、有效体验／需求评论数、全部／通过观点数，以及业务模型请求数和 `agent_settled`。失败仍在选取分母内。`is_mock` 表示输入是否合成，`simulated` 表示是否为模拟推理，二者独立；价格未知为 `estimated_cost:null`。成功仅指提取范围完成。

评论结果查询支持 `page`／`page_size`、`status=accepted|needs_review|failed`、`label=defect|request|experience|advertisement|invalid|irrelevant`。返回 `{items:[{review_id,status,reasons,classification,quadruples}],total,page,page_size}`；失败可能没有分类，但保留原因和实际上下文范围。详情增加 `focus` 与 `context` 原文，不返回密钥或模型接口地址。

`GET /api/runs/:id/quadruples` 返回 `{items:[Quadruple & {review_status}],total,page,page_size}`。按原文导入顺序、同评论内观点ID排序；先筛选再分页，默认每页50、最大200，超出末页返回空数组但保留筛选总数。支持精确匹配 `aspect`、`target`、`sentiment=positive|negative|neutral`、观点 `status=accepted|needs_review|rejected` 及所属评论 `review_status=accepted|needs_review|failed`，所有条件取交集。功能／机型优先匹配规范值，无规范值回退原值，两者皆null用 `__unknown__` 查询；不会把原文别名自动展开为规范值。默认保留全部状态，`status=accepted`只代表观点本身，需同时指定 `review_status=accepted` 才限定到通过的评论。返回原始与规范字段、证据、上下文ID和复核原因，不包含模型原始审计或人工答案；无结构化观点的失败评论仍在评论接口查看。不认识的参数、空筛选、重复参数、非法状态或分页返回400，任务不存在404；读取不产生推理。

每条评论的初始分类和提取共用4次请求预算，正式分析另预留1次待复核观点修正和1次 Jev 终审。恢复时计入已用请求。请求开始和结果分别持久化，保留可见提示、哈希、输出、使用量、耗时及受控错误码，未知费用不写零。超8,000个UTF-16单元的焦点原文记录 FOCAL_TEXT_TOO_LONG；上下文最多5层／6,000单元，保留完整祖先，不截断后伪造位置。

分类和提取允许解析一个完整 Markdown JSON 围栏中的对象，随后仍须通过结构检查。提取的 `reason:null` 视为空说明，其余字段按原契约处理。C 在有效分类后遇到空提取时，可以使用原有一次修正额度。修正失败或清空候选时保留第一轮结构合格的候选及各自校验结果。修正有输出时保留第一轮已通过的观点，并逐条校验新增观点。原始模型响应、各轮候选及各观点的调用 ID 均可追溯。接口返回 HTTP 402 时记录 `MODEL_HTTP_402`，该请求无需自动重试。

业务工具每批选择 `max(12,ceil(选取数/30))` 条，最多3条并发；每条完整结果原子保存，批次另外登记完成／中断状态。恢复只复用完整评论，不重写已保存观点，未完成评论的历史请求继续计入预算。运行数据、契约、提示词、词表和模型配置哈希变化时返回409。取消立即改变业务状态并中止请求；重启将原活动任务标为 interrupted，必须显式恢复。

Pi协调器每个业务运行最多40次请求（含恢复），预算在请求发出前检查；SDK自动重试关闭。每条评论的局部失败与关键阶段失败分别记录，完整产物、阶段前置条件和 `agent_settled` 共同判定结束。事件持久化并每秒推送；`Last-Event-ID` 或 `after` 从最后已见事件之后重放，ID全库递增。提取、聚类及完整画像分析范围均已接入。

### M4 当前聚类任务与查询

完整分析的图表阶段支持可选 `source_run_id`、`embedding_template:"atos-v1"|"aspect-opinion-v1"` 与 `analytics_parameters`。默认算法 `hdbscan`、`min_cluster_size:5`、`min_samples:3`、`k:2`、`seed:42`、`minimum_samples:10`、`silhouette_max_samples:2000`；K仅显式KMeans使用。来源任务必须属于同数据集且已完成，选择范围不得超出来源；省略评论ID时沿用来源选择。复制完成的提取结果并保留原模型调用来源，未完成项仍按预算处理。新任务摘要包含可空 `source_run_id`／`analytics_id`。`model_call_count`只计算本任务提取请求，不含来源提取、协调器和Embedding。

`GET /api/runs/:id/clusters` 返回 `{analytics_id,run_id,result,total_counts,filtered_counts,facets,clusters,points,aspect_sentiment,target_sentiment}`，暂无产物返回404。支持 `aspect`、`target`（`__unknown__`匹配未知）、`sentiment`、`cluster_id`、`noise=only|exclude`。所有条件取交集，图表／列表／筛选计数同步；`result.metrics`始终为整次运行指标。计数分别为 `opinion_count`、按review_id去重的 `review_count`、排除null的独立 `user_count`、按review_id去重的 `unknown_user_review_count`。主题ID与成员按持久化观点ID关联；离群不属于普通主题，少样本跳过标签为null且 `is_noise:false`。

向量批次清单记录 `reported_model`、`reported_version`（未报告为 `unreported`）、`dtype:"float64-json"`、`normalized:false`。原向量单独哈希保存。分析结果记录 `analysis_version:"analytics-v1"`、完整参数、NumPy／scikit-learn版本、`normalization:"l2-float64"`、`clustering_space:"normalized_high_dimension"`、退化原因、全部成员与PCA解释方差。轮廓系数、离群率等不可定义时为null，并保留原因。缓存和恢复验证文件完整性，不自动丢弃损坏文件并发起付费重算。

图表中的 `target` 按每条评论所属商品分组，优先使用焦点评论的 `target_hint`，将可识别的容量配置和宣传尾缀从机型标签中去除。缺少可用提示时，回退到该观点的规范化对象或原始对象；仅有“这款手机”等泛称时归入未知。机型筛选、情感柱图、三维观点列表和新导出的图表共用此口径。`facets.has_unknown_target` 表示全图是否有未知机型。比较句中提到的其他机型仍可在原始 ATOS 与证据中核对。

### M5 当前完整分析与画像查询

普通任务的范围固定为 `analysis`，可复用已完成来源的提取结果，随后依次完成向量、聚类／PCA、画像与洞察。完整任务提取批次大小为 `max(12,ceil(selected_count/12))`；画像批大小为 `max(12,ceil(unit_count/12))`，每批至多3个并发单元。工具generate_narratives返回unit_count／processed_count／remaining_count／issue_count，validate_narratives检查全部单元已保存；缺少必需产物不能成功结束。复核或失败单元保留，并使任务状态为completed_with_issues。

每单元最多3次请求。校验未通过时将上一版输出和错误发回模型，结构错误附带字段路径。修正后仍有格式错误且还有调用额度时再修正一次，网络重试同样计入总额度；started即持久化，恢复累计，SDK自动重试关闭，鉴权失败停止阶段。narrative_units保存范围、输入／配置哈希、状态和结果；narrative_calls保存可见请求、输出、修正标记、使用量、耗时及未知费用null。普通查询不返回原始审计内容或配置。运行摘要增加narrative_count／narrative_issue_count／narrative_call_count；既有model_call_count仍仅表示提取请求。

用户端的“用户画像”读取 `GET /api/runs/:id/audience`。它在所选产品分析的已核对观点中，按评论去重计算使用场景、关注点与反馈。场景须在至少两条不同评论的作者原文中出现，允许同一评论提到多个场景。每个场景的 `feedback` 根据匹配场景的原文句子及观点证据位置计算，每类反馈按评论去重并返回最多三条原话。顶层关注点和 `feedback` 覆盖全部有观点的评论，页面没有可选场景时显示顶层反馈。匿名评论不合并为个人。该视图可直接用于重核后的提取任务，未调用新模型，也不依赖旧任务的画像陈述。下列接口及其归档保留原有口径。

profiles支持 `scope=user|comment` 及完整 `user_id` 过滤；insights支持 `scope=group|cluster` 及 `cluster_id` 过滤。均支持page／page_size（默认20，上限200），返回 `{items,total,page,page_size}`。尚无单元返回空列表；未知身份按评论各自成单元。普通GET不发起模型调用。

## 8. Python worker 契约

输入清单包含 `schema_version`、`job_id`、`operation`（聚类／投影／评分）、输入产物ID及受控解析后的绝对路径、哈希、参数、输出目录。路径由后端生成，不由模型提供。

输出包含 `job_id`、`status`、结果清单、指标及警告。失败须非零退出并返回分类错误；部分无意义指标用 `null`，不伪装成失败。后端以退出码和契约校验共同判定成功。

worker 不接收 API 密钥、不直接联网调用模型、不修改数据库。所有随机算法固定并记录种子；跨语言测试验证中文、emoji、观点顺序和数值维度。

M0 另提供内部 `ping` 探针，输入 `{schema_version:"1.0.0",job_id,operation:"ping",text}`，返回原文与 UTF-16 长度，用于验证子进程协议；它不执行聚类、评分或模型推理。

M4实际内部请求为 `{schema_version:"1.0.0",job_id,operation:"analyze",input:{path,sha256},output_dir,parameters}`。输入文件包含run_id、有序Embedding批次ID／观点ID、dimension及vectors，最大256MiB；stdio请求最大1MiB。结果文件固定为 `analytics-result.json`，返回受控路径和SHA256。后端复核路径、退出码、哈希、契约、绑定和数量。程序白名单环境不传模型密钥／地址；评分操作仍未实现。

`POST /api/settings/check` 使用 `{services:["llm","embedding"]}`（可仅选一种，省略时两种），用户发起后才调用真实服务；同一服务进程不并行重复检查，重复请求返回409。响应只返回能力状态、缺失／无效字段、上次检查时间与脱敏错误码。报告在本地按配置哈希保存，配置不匹配时状态回到待验证；未知费用为 `null`。

## 9. 导出格式

每次导出至少包含：

- `manifest.json`：结构版本、数据哈希、运行ID、程序提交ID、模型和提示词版本、算法参数、Mock／真实标记及各项覆盖率。
- `reviews.jsonl`、`classifications.jsonl`、`quadruples.jsonl`：按选择范围导出，默认匿名化。
- `clusters.json`、`projection.json`、`profiles.json`、`insights.json`：分析结果及证据引用。
- `summary.md`：面向阅读的分析摘要，标明数据范围与限制。
- 按需导出的 CSV：对以 `=`、`+`、`-`、`@` 等开头的单元格做表格公式转义。

普通分析导出不附带评测集标准答案或密钥。导出缺失的阶段列入清单，不生成假的空白“已成功”文件。


### M5实际导出契约

POST请求严格为 `{idempotency_key,include_csv?:boolean}`，CSV默认开启，不接受路径。运行queued／running返回409，终态／停止状态可导出部分结果。同键同参数200返回既有快照（复核所有文件哈希），同键不同参数409，新快照201。成功data为 `{export:{export_id,run_id,created_at,privacy,missing_stages,files,bundle},reused}`；每文件含artifact_id、固定ASCII filename、mime_type、sha256、byte_size。GET历史返回 `{items}`，最多50份，不重新生成。

ZIP最大64 MiB，包含results.json、reviews.jsonl、实际存在的分类／观点／聚类／投影／画像／洞察、可选reviews.csv／quadruples.csv、summary.md及manifest.json。无提取产物不生成假quadruples文件；已处理但无观点时允许空JSONL。聚类合法skipped不算缺失。CSV为UTF-8 BOM、CRLF、双引号转义，公式及控制字符开头加单引号。

privacy固定 `pseudonymized_with_contact_redaction`：评论／用户／线程／观点／主题用包内别名，不附原映射，源URL为null、自由metadata为空。常见联系方式／HTTP链接／已配置密钥及原始长标识遮盖为等长UTF-16方块；所有证据从脱敏全文重建。此非完全匿名化，姓名／地址等可能保留，必须人工检查。缺失父评论另标reply_to_unavailable；selected／context_only分开，原文引用沿别名可追踪。

manifest记录源数据哈希、导出哈希、覆盖与缺失、模型／版本／维度／向量源哈希、提示词／资源哈希、实际算法参数、调用数和费用未知。program仅是当前导出代码的源码指纹及可用Git状态；源运行历史提交未记录，明确列为限制。manifest.files只含其他包内文件的哈希，不自引用；HTTP摘要提供manifest及ZIP自身哈希。普通导出不包含内部请求、会话、向量、任意元数据或人工答案。

下载仅允许export_files已登记ID，Content-Disposition附件、Cache-Control no-store及nosniff。大小／SHA256／根目录及真实路径全部验证；任意path查询400、内部ID404、文件损坏／缺失／路径越界409，不自动修复。写入失败事务回滚发布索引并尽力删除文件；断电或删除失败留下未登记私有文件，不宣称文件系统事务。


## 10. 质量评测

`POST /api/test-sets` 接收普通 JSON 评论文件结构，每条评测评论增加必填的 `answer` 四元组数组。可选的 `context_reviews` 保存仅作回复上文的普通评论，不带答案，也不单独分析或计分。导入事务单独保存标准答案和评论，重复导入同一份内容返回已有测试集。列表和详情分别为 `GET /api/test-sets` 和 `GET /api/test-sets/:id`。

`POST /api/test-sets/:id/analyze` 对全量评论启动完整产品分析，活动任务返回当前进度，中断任务可继续。完成后详情返回逐评论一对一匹配的精确率、召回率、F1、正确／多提／漏提数和差错原文。标准答案仅用于评分；没有观点的参考答案必须显式填写空数组。

### 历史人工标注和冻结评测契约

以下为旧版本工作流记录。人工创建、修改和冻结标注的写入接口已经移除，已有归档保留读取与离线复算能力。

`POST /api/annotation-sets`：严格接受 `{dataset_id,name,purpose:"development"|"test",review_ids?:string[],idempotency_key}`。省略ID表示全数据集；重／空／跨集ID拒绝，按导入顺序建单元。GET同路径列最近200个集；GET `/api/annotation-sets/:id` 返回集状态；GET `/:id/units?page&page_size` 默认20、最多200。集保存version、guidelines_hash、taxonomy_hash和frozen摘要，不把模型预测附给标注。

GET `/api/annotations/:id` 返回 `{unit,set,focus,context,warnings,aspects,targets}`，focus／context只含原文ID、匿名用户、text、target_hint，无元数据或预测。unit包含version、status、actor、reviewed_by、notes、annotation_assisted及answer（初始null）。answer为 `{is_effective,labels,reason,quadruples}`；每观点含原／规范化ATOS、aspect_resolution、target_granularity、已定位evidence及context_dependent。证据沿用UTF-16 resolvedEvidence。

PUT `/api/annotations/:id`：`{expected_version,actor,status:"draft"|"discussion"|"reviewed",notes,annotation_assisted,answer}`。草稿允许空reason／labels／opinion和空证据，结构仍校验；复核要求完整且证据通过，失败422及可解释问题码。旧版409且不覆盖；每次追加修订、version加1并递增集version。assisted标记不可清除。GET `/:id/revisions`列最近100次完整修订。actor为本机人工填写化名，不代表已验证人员身份。

POST `/api/annotation-sets/:id/freeze`：`{expected_version,reviewer}`。全部复核、版本及隔离检查通过后保存不可变快照，重复请求返回同一摘要；修改已冻结单元409。summary含freeze_id、sha256、effective_review_count、formal_eligible及eligibility_reasons。机器资格检查并不能证明人工质量。规范、资源、原文／上下文及gold留在本地独立冻结表；纠错新建版本。

POST `/api/evaluations`：`{freeze_id,run_id,idempotency_key,prediction_policy?}`，要求同数据集、非活动任务及原文哈希一致。prediction_policy默认accepted_product；raw_structured_unvalidated只允许A／B，明确不做证据过滤。相同键返回原评分快照，参数冲突409。成功 `{evaluation,reused}`。GET同路径最近50份，GET `/:id`读取一份；POST `/:id/replay`空对象，用归档预测＋原冻结答案重算并比较6类结果，返回 `{evaluation_id,verified,scorer_hash,prediction_hash,freeze_hash}`。损坏或评分器字节变化409，不冒充已复算。CLI使用相同构建模块，避免TS开发执行与JS服务执行的哈希差异。

独立评测脚本使用 `POST /api/benchmarks/runs` 创建仅提取的对照任务，显式指定 extraction_variant。运行摘要包含 extraction_variant，枚举validated（默认C）／focus_only（A）／context_direct（B）；旧记录缺字段按C。A／B仅extraction范围，禁止复制为clustering／analysis的source；方案进入非默认指纹和幂等参数，默认C保持旧运行指纹规则。A只屏蔽祖先，保留焦点target_hint。三组都作本地产品证据检查，A／B仅关闭反馈修正，不能绕过产品校验。新评分为atos-score-v2，结果顶层含extraction_variant／prediction_policy，coverage增加scored_prediction_count／scored_review_count。原始基线快照保存raw_extractions，按每条最后响应完整Schema解析，无效时不恢复更早候选；产品accepted数量仍另列。原始分类不因后续产品复核而过滤。旧v1读兼容，原代码哈希不同则复算拒绝，需原构建或新v2评分。

严格评分按评论边界匹配原始ATOS（仅合并Unicode空白并trim），一对一，不用语义相似；重复预测多余项FP。仅评论status=accepted且观点accepted作为可用输出，其余的gold保留FN；未选取评论也保留。规范化功能用冻结词表内人工／模型规范标签，目标用冻结原文别名映射，未知别名原值；单列辅助分数。零分母为0且reasons说明，gold为0时meaningful=false。

结果保存strict／normalized、coverage、classification（有效性、6类及macro）、groups（句内／依赖上下文、单多观点、缺目标）及errors。prediction_hash覆盖完整保存预测／检查点／分类快照；freeze_hash覆盖原输入与答案；scorer_hash是实际运行的评分模块字节。普通M5导出和Pi分析工具都不读取标注表，评测错误含gold，仅在独立工作区可见。历史归档保留当时资格，后续新评分重新检查当前隔离。人工真实数据与正式A／B／C成绩尚无。

## 三维观点空间

“按主题着色”使用每条观点的功能名称 `aspect`。同一功能在平面图、三维图和观点列表中使用相同颜色，图例列出当前可见的功能。聚类编号与离群标记仍用于聚类筛选。

`GET /api/runs/:id/space?analytics_id=...` 返回 `data.analytics_id`、`available`、`message` 和 `points`。每个点保留观点、评论、主题和情感绑定，并提供有限数值 `x/y/z`。支持现有 `aspect/target/sentiment/cluster_id/noise` 筛选。空间采用完整分析结果的固定坐标，筛选仅取其子集。读取明确绑定本次运行与指定分析结果，跨运行的分析 ID 返回 404。

三维投影以经过哈希检查的分析输入产物为源，在 Python 中按既有 L2 归一化规则计算三分量 PCA。缓存键包含分析 ID、输入哈希与 `pca-3d-v1` 版本，迁移 010 的 `opinion_spaces` 表登记结果产物。并发首次读取共用计算；显示缓存损坏时可从源向量重新计算。少样本补零轴，相同向量保留重合位置。源向量不可用时 `available=false`，返回保存的二维坐标及 `z=0`，界面提供平面显示。

`GET /api/runs/:id/space/:point/neighbors?analytics_id=...` 使用相同筛选，返回 `data.available` 与最多三个 `items`。排序使用原始高维向量的余弦相似度，排除当前观点，分值相同按观点 ID 排序。当前观点不在筛选范围内时返回 404。详情读取既有评论详情接口并按 `quadruple_id` 定位，原文高亮使用该观点的 UTF-16 证据位置。

`GET /api/examples/opinion-space`、`GET /api/examples/opinion-space/:point/detail` 和 `GET /api/examples/opinion-space/:point/neighbors` 提供内置示例。示例版本为 `synthetic-vectors-v1`，评论、观点、向量及坐标均为明确标记的合成演示材料，读取不建立运行或评测记录。
