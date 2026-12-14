# 架构与接口说明

2026-11-08：采集架构已改为应用内 opencli → 持久暂存 → 翻译 → 正式新闻库，详见[当前采集架构与接口](../native-collection.md)。下文涉及扫描和文件导入的历史记录已退役。

应用由同一个 Flask 进程提供静态页面和 JSON API，SQLite 保存本地业务数据。正文抓取、翻译和研究任务依赖进程内线程及本机 CLI。当前启动方式面向单实例；改为多进程 WSGI 或容器集群前，需要重新设计任务领取、进程恢复、会话及更新控制。

## 未浏览新闻的推荐评估

`recommendation_pinned` 在当前新闻库保存固定关注和固定排除，以及由设置开关和规则编译结果得到的有效状态。`item_recommendations` 按条目保存标题指纹、规则版本、评估状态、模型与时间。`recommendation_due` 只保存仍可领取的未浏览任务，分别索引到期时间与发布顺序。结果按标题、评分版本、实际服务和模型复用。评分指纹只覆盖题目，生效版本另含门槛，默认 0.60。启动时核对设置，新入库只检查本次发布的 ID。修改规则后仅重排未浏览条目。领取与写回均核对现存标题、有效规则和未浏览状态，写回还校验领取号。读完后才返回的判断无法覆盖浏览时的记录，未完成的评估可按状态辨别。

分类服务将同一标题的分类、主题归属和推荐问题合入判断请求，推荐只采用标题。独立的推荐请求也使用当前判断服务的并发上限、限流退避和备用服务。`edit_versions.py` 提供数据库标识、整数修订和字段摘要。两条固定喜好写入路径共用 `merge_pinned`，按栏合并，冲突返回 409。固定喜好修订与列表结果修订互相独立。设置页保存通过 `PUT /api/settings` 一并写入开关和固定喜好。`GET/PUT /api/recommendations/pinned` 读写固定喜好，`GET /api/recommendations/progress` 统计当前规则下未浏览条目的队列状态，`POST /api/recommendations/retry` 重新排入其中的失败项。

停用推荐时保留已完成的判断，撤销未浏览条目的在途租约。同规则重启推荐后，仅续处理待办、标题有变化或缺少当前版本判断的未浏览新闻。推荐历史记录的是某版规则对标题的判断。首次标读来源保存在 `item_state.read_source`，`feed_scroll` 配合 `read_surface` 区分普通、推荐和搜索入口。页尾未见项为 `feed_end`。主动打开复用阅读位置接口并校验库、ID、URL 和标题。独立领取推荐按发布时间和 ID 倒序，合批时按同一条新闻领取。租约过期且用尽尝试次数的待办在领取事务中转为失败。配置错误暂停判断服务时，设置页显示原因，手动恢复会重新允许共享服务领取任务，限流退避继续生效。

列表、搜索和批量标读接受 `recommended=1`，限定为当前规则下评估完成且命中的未浏览标题。省略该参数或传 `0` 使用原筛选范围。`include_facets=1` 的 `recommended_count` 与分类计数共用当前主筛选、来源和搜索条件，选中二级标签后仍可读取其他分类的计数。

列表、搜索与批量预览共用 `item_feed_keys.source_key` 识别信源，旧库启动时补齐该字段。推荐批量预览固定条目 ID，确认时跳过已通过其他入口标读的条目。确认请求显式携带的推荐范围必须与预览凭据对应。

### 推荐规则学习

`recommendation_learning.LearningService` 在工作台启动后串行消费主库任务。`recommendations.learning_interval_months` 接受整数 1、2、3，旧配置缺省为 2。保存设置时将间隔同步至主库的 `recommendation_learning_schedule`，启动时用已保存的配置核对。调度器和状态接口从同一行读取间隔、暂停状态和游标。北京时间每月、偶数月或季初月的 1 日 08:00 到期，取材覆盖此前对应数量的完整自然月。启用、恢复以及推荐开启时保存新间隔，都在写事务内把 `scheduled_through` 设为当前时间。停机跨过多个尚未入队的期次时，只为最近到期的一期建任务。部分唯一索引限制每期一个定时任务及全库一个待执行／运行中任务。任务入队时记录取材窗口、期次、触发方式、当时的生效版本和模型配置。领取时设置 600 秒租约，模型执行在事务外，每 60 秒续租。中断的定时任务按原窗口恢复，落盘须持有有效租约。

`recommendation_samples.py` 按标记发生时间或弱对照到期时间取样，无时区的旧时间按北京时间处理。先索引有效行为，再在发布时间前后 72 小时核对其他报道，包括未浏览项。`recommendation_events.py` 比较链接、标题、变化方向、数字和时间，统一常见的中文和阿拉伯数字量级。模糊关联只取消未标记组的反证资格。明确正例仍可进入训练、配对、留出和切换后的观察。自身及时落选且有直接关联组及时入选时，漏选记为未知。训练与留出隔离相关组，不能将疑似重复的正例算作多次找回。以进展首次发现前的判断计算覆盖，无法确认先后时保持未知。仅推荐入口实际滚动经过的及时入选项才可能归入 FP。非本人想法、预取、主动打开、撤销和批量操作均不能产生可靠反证。

确认价值和标题兴趣分别预留 100、50 条，组内优先漏选，剩余名额互借。对照最多 200 条，优先同对象不同进展的成熟对照。输入分别限制为 32,000 和 40,000 个 UTF-8 字节，配对前后核对引用并记录实际发送数。完整重建至少需要 15 个正例和 50 个对照。旧库优先取 `read_later_joined_at` 或仍在队列中的 `read_later_at`。仅存完成时间、无操作类型时，手动重建和无生效学习版本的排期可保留历史标题兴趣。按实际时间同秒至少 10 条的完成记录隔离，和是否补充历史对照无关。手动重建或首次无生效版本的排期可在不足时单列历史未标记。历史材料不支持排除或直接自动启用。已有判据的针对性修订可由两个同方向的独立错选线索发起。

`recommendation_rules.py` 校验分组、ID、权重和实际送出的证据。至多 8 条关注、6 条排除，每项最多引用 3 个例子。周期衰减系数 0.75，低于 0.20 进入淘汰计算。衰减只用于生成提案，不能自动带入其他改动。新增或改写排除的权重上限为 0.50。支持排除或削弱关注的可靠对照必须来自两个独立事件，各自与规则有实词交集，可以分别命中不同的并列用词。正文改写始终校验方向。主动调权与当前生效值比较，不能把衰减后的计算参考当作原值。自动降权若会令排除反超关注或与之持平，拒绝该修订。

手动任务取发起前 90 天，领取升级前遗留的 60 天手动任务时按原结束时间补足窗口。模型输入的 `decayed` 两组均为空。模型根据本轮材料重新归纳，固定喜好仅供避免重复。`validated_changes(..., rebuild=True)` 要求 `removals` 为空、过滤后至少留有一条有效规则。草稿差异与发起时的生效版本比较。未保留的旧规则显示「本次重新学习未保留该旧规则。」

`recommendation_calibration.py` 在 `recommendation_calibration` 单例中冻结候选、留出样本、题目、真实判断服务和模型、时限与成本。每次只验证一项。保留原题时，门槛按 0.03 调整，限定在 0.54 至 0.66，复用分数。候选验证和生效后观察分别最多追加 32 道核验题，另计未读准备。每次领取最多追加 8 道。正常任务优先，验证不切备用服务。评估按留出回放、反馈前的对照判断、自然反馈和同批未读库存依次推进。已命中的正例不得丢失。新反馈须兼有确认价值和可靠对照。找回至少两个价值进展且新增可靠略过少于找回数，或保住原命中、避免至少两个可靠略过且无新增干扰，才算通过。冷启动须找回至少两件、至少有两个可靠对照且无新增干扰。库存变化只作记录。

准备范围与普通待办都限可见、非空标题的未读新闻。没有库存时可直接切换。仅改门槛时本地复用同题同路由的有效分数。改题时按未缓存的不同标题核算，准备阶段每个候选最多追加 256 次调用。超额保留候选，等待库存变化或到期。原版失败、异路由或缺分条目切换时重新排队。请求前持久化预算与待答标记。可重试故障按 15、30、60 秒或服务要求的更长间隔退避，租约过期后可恢复未完成请求，连续重试最多三次。运行错误、超额、过期和路由变更不写冷却。仅受保护正例丢失、固定条件冲突、冷启动误选和实际撤回记录指纹，最近 12 个有效。

模型请求在写事务外执行。写回核对库、版本、固定喜好、开关、租约、服务及活动修订。新旧判断和版本在同一事务中切换。`recommendation_snapshot` 只保留上一版可恢复的未读分数，已读、标题变化或删除后清理。恢复补排缺口，不改已读记录和手动草稿。关键漏选立即撤回，普通退化按两段七天窗口和七天成熟期检查。观察完成后释放临时评分、训练记录编号、留出材料和逐条预测，保留决定摘要、引用依据和撤回所需状态。暂停或编辑固定喜好取消在途候选。用户点击启用手动草稿时，客户端提交 `expected_active` 核对界面所见版本，过时返回 409。

`GET /api/recommendations/learning` 返回排期、最近任务、当前规则、手动草稿、历史和最近自动调整摘要 `automatic`。`POST /api/recommendations/learn` 创建重新学习任务（`trigger_kind=manual`），忙时返回 409。定期增量任务由调度器创建（`trigger_kind=scheduled`）。暂停传目标布尔值至 `/api/recommendations/learning/schedule-pause`。版本的 `activate` 与 `discard` 操作均为 POST。`pinned-only/activate` 退回仅固定喜好。顶栏复用任务进度和失败提示清理机制。独立模型配置为 `feature_models.recommendations`，Pi、Codex 与 DSH 通过隔离的 `recommendation_rules` 临时任务返回结构化规则。

## 组件关系

### Runtime 依赖与调用边界（2026-11-16）

- 项目锁定 `@botiverse/oar@0.153.0`、`@earendil-works/pi-coding-agent@1.9.0` 和 `@earendil-works/pi-ai@1.9.0`。OAR 与直接 SDK 调用共用同一套 Pi 依赖。模型选项只列出 NR 已接入的运行时。各入口的升级步骤和验证记录见[统一调用迁移清单](../runtime-migration.md)。
- 第一批新闻 Chat／文章 Agent／对话归档摘要的 Pi、Codex 均固定经过 `oar_client.py` → `scripts/oar_bridge.mjs` → OAR，不保留这批功能的 CLI 回退。当前新闻面板通过后台 Agent 任务提问，对话归档仍使用共享的 `/chat/archive`。
- Pi、Codex、外置 DSH 经 OAR 执行文章问答、个人助手、总结、主题和报告任务。Pi 使用私有配置，DSH 在私有目录恢复原生会话，两者按任务注册 NR 工具。Codex 使用本机 app-server 和原生搜索。
- 外置 Antigravity CLI 经 OAR 执行问答、归档、个人助手、总结、主题追踪、推荐规则学习、翻译后备和定期报告。`antigravity_models.py` 提供按需刷新的本地模型目录，`scripts/antigravity_runtime.mjs` 负责每轮独立的原生会话与任务工具。[Gemini 设置与适用范围](../runtime-migration.md#antigravity-与-gemini2026-12-11)
- 文章问答及联网研究的 `nr_web` 只调用 DeepSeek Search 和 Fetch。必联网任务检查本次工具进程写入的成功记录。个人助手同时挂载 `nr_assistant` 查询新闻、讨论和记忆。模型推理与检索凭据分别读取。
- 归档、材料任务、后备翻译及连接测试使用临时会话。长报告使用报告 MCP 工作区。直接翻译、分类和判断仍走专用 API。外置安装、模型目录及状态边界见[运行时说明](../runtime-migration.md)。
- 真实依赖与本地模拟模型验证新旧会话、实际搜索工具、过滤、信任、归档不落盘、停止与进程树清理。自动化用本地模型服务，另通过 computer use 验证真实模型与页面，公网搜索限制单独记录；验收细目见[统一调用迁移清单](../runtime-migration.md)。

### 阅读查询与加载（2026-11-12）

- `news_query.py` 先筛选轻量的新闻 ID、时间和有效分类，在一个 SQL 语句中复用筛选结果计算日期统计、分类统计和当前页 ID；`app.load_news_item_map()` 仅为当前页补齐正文／精读状态、想法、提醒及历史版本。统计与正文补齐共用读事务，避免全库视图物化及重复排序。SQLite 需支持物化 CTE（3.35+）和 JSON 函数。
- `/api/news` 和 `/api/search?feed_filters=1` 支持 `include_facets=1`：`total`、`date_counts` 对应所选分类，`filter_total`、`category_counts` 对应当前主筛选／来源／搜索下的全部分类。旧版 `count_only` 契约保留。搜索按服务端排序、分页、批次边界和游标加载；只有明确执行搜索范围的批量操作时才收集全部匹配 ID。
- 导航三个新闻计数合并为一次条件聚合。`/api/sources?include_catalog=1` 一次返回当前阅读状态的 `sources` 和全状态 `catalog`；`source_groups=1` 提供全库来源名称，使全部隐藏／已浏览或不在当前集合的来源仍有筛选入口，无需读取模型设置。纯 URL 判断／来源解析使用有上限的内存缓存；可变阅读状态、搜索结果和统计不做服务端持久缓存。
- 首页先请求可见列表，复用响应中的统计；导航和来源随后刷新，设置／模型目录及研究列表在打开对应页面时加载。浏览器最多保留 12 个筛选范围、30 秒的首屏预览，返回时仍立即请求最新数据；本地状态版本变化后不复用旧预览，预览期间不自动标读。
- `/api/ideas` 先在数据库筛选、统计和分页，再补齐当页内容；`q` 搜索全部匹配条目，「全部」包含历史趋势笔记，「独立想法」使用 `type=unlinked` 合并显示独立想法和历史趋势笔记。接口的 `type=standalone` 仍只返回独立想法，`type=trend` 可单独读取历史趋势笔记，旧参数 `reading_only=1` 仍会过滤趋势笔记。独立想法的 Markdown 编辑器按需导入。
- 想法列表使用 `cursor_mode=1`，后续页传 `cursor_updated_at`、`cursor_id`，以 `(updated_at, idea_id)` 为稳定边界，返回 `next_cursor`；删除或保存已加载条目不改变续页起点。`total / date_counts` 仍覆盖完整筛选范围，旧页码接口保持兼容。前端保存后复用响应更新卡片，保留当前顺序、已加载页与视口锚点；当前分页会话的写入记录防止较早发出的列表响应覆盖已保存内容或恢复已删除卡片，切换筛选时清空记录并重新读取。
- `static_delivery.py` 为文本静态资源提供 gzip、`Vary: Accept-Encoding` 和有上限的压缩结果缓存；继续保留条件验证、304、Range 及未版本化模块的 `no-cache` 行为，不缓存 API 状态。
- 日报调度将时钟与秒精度的持久游标按相同精度比较，避免微秒差导致空转；真正超过 90 天的补排仍立即继续，下一排期仍按精确时刻唤醒。

### 按功能配置模型

- 设置页在「模型与 Agent」中以始终展开的共享分区分别编辑 Chat、主题追踪、新闻总结、日报（早／午／晚）及周报／月报。Chat 保持 `agent.runtime / agent.codex / llm.pi_chat` 的原有存储与 API 契约；主题、总结保存在 `feature_models.topics / summaries`；早午晚报共用 `feature_models.reports`，周报与月报共用 `feature_models.reports_periodic`，没有自定义报告模型配置，每项含 `runtime`、`codex`、`pi`。各功能分别保留两种 Runtime 的选择，切换不清空另一种配置。
- `settings.feature_model_config()` 返回独立副本。旧文件缺少主题、总结或报告总配置时从原 Chat 配置填充；缺少周月报组配置时从原 `reports` 独立复制，明确设置优先；首次保存固化这些初值，以后改变 Chat 或旧客户端省略 `feature_models` 均不覆盖其他功能。`normalize_feature_models()` 校验 Runtime、模型字段和 Codex 配置，设置接口对变化的 Codex 配置核验目录模型及推理强度，拒绝非空 Profile／服务商覆盖；Codex 目录按本机配置目录和可执行文件缓存，Pi 按其服务商注册表读取。
- 新闻总结通过 `news_summaries.capture_config()` 读取 summaries；主题创建、研究和精简保存各自的 topics 模型快照，重试沿用任务已保存的快照；报告通过 `report_model.configuration()` 和 `settings.report_model_feature(kind)` 将五种报告类型映射到日报与周月报两组配置；历史自定义任务的未绑定配置兼容读取 reports。任务和已有 Chat 会话的配置快照不被设置更新改写，后续新任务使用各功能当前配置；显式重试沿用对应服务既有的重新取配置规则。
- Pi 的可选 `reasoning_effort` 随各功能的 `pi`／`llm.pi_chat` 保存；`pi_models.py` 统一规范化并按 SDK 元数据验证。目录复用 `scripts/report_model.mjs` 的无推理请求分支，每次创建 ModelRuntime 读取当前 auth、环境及 models 配置，使用 `getAvailable()` 和 `getSupportedThinkingLevels()`；不再解析外部 CLI 表格来生成设置候选。有效空目录与读取错误区分，前端均撤下旧 Pi 候选，已有配置单独保留。所有 Pi 生成调用通过 OAR `SessionOptions.effort` 执行；文章问答在 executor_config 中固定档位，主题和总结写入任务快照，报告默认与临时配置均携带档位。
- `connection_tests.py` 使用当前功能草稿，经 `runtime_tasks.run()` 创建隔离 OAR 请求。Pi/Codex 均要求精确返回 `NEWSREADER_CONNECTION_OK`，不恢复或保存原生会话，禁用外部 MCP、搜索与扩展等能力，拒绝实际工具调用。保留 45 秒生成超时和全局单次执行锁；只有完整结果与进程正常退出均满足才成功。测试说明一次模型请求成功，不证明搜索或其他工具可用。
- 主题新闻归属与重要进展筛选使用「新闻分类」设置中的 Jev。正文精读与翻译在「API 管理」独立选择 DeepSeek 或 OpenCode Go 订阅，并配置跨 API 后备和 Pi 后备。功能配置分离只改变模型选择来源，不改变权限、工具或认证边界。

### 正文翻译与 API 后备

- API 管理只保留 DeepSeek 与 OpenCode Go 订阅；Go 沿用原 OpenCode 的 `OPENCODE_API_KEY`（环境变量优先，否则 Keychain）。目录为 `https://opencode.ai/inference/go/v1/models`，测试及翻译为 `https://opencode.ai/inference/go/openai/v1/chat/completions`。旧 HTTP 服务商标识 `opencode` 通过 `canonical_provider()` 映射到 `opencode-go`，包括密钥路由、模型目录与测试，避免旧客户端继续调用按量入口。
- Go 请求以本应用 User-Agent 标识，每次翻译或连接测试生成独立的 `x-opencode-session`；SDK 不自动重试，单次翻译内使用同一会话标识。`_pi_subprocess_env()` 不再读取并注入 API 管理的 Keychain 密钥，Pi 的自身登录、用户显式设置的父进程环境仍有效。Pi provider 名称不参与 HTTP 旧标识迁移，用户的功能模型选择与 Pi 凭据不被改写。按[官方 Go 接口](https://opencode.ai/v2/docs/console/go/)接入，订阅权限、额度和流量限制以服务端响应为准。
- Go HTTP 目录仅提供 Chat Completions 支持项：有 `api` 元数据时必须含 `chat-completions`，兼容旧目录缺少元数据的情况。Pi 的模型目录支持其他协议，不受此过滤影响。

- OpenCode Go 与 Jev 的手动目录请求使用 `model_apis.MODEL_CATALOG_TIMEOUT_SECONDS`（25秒），作用于 urllib 的阻塞网络操作，包含 HTTPS 握手，不是整个请求的总时限。`managed_api_snapshot()` 区分 `connection_timeout`（含 `URLError.reason` 包装的超时）、HTTP 已知原因、`network_error`、`response_parse_failed` 及 `key_read_failed`；模型接口继续返回 `error=models_unavailable`，增加 `reason` 与适用的 `upstream_status / retry_after_seconds`，超时返回504，其余目录失败返回502。页面沿用原状态提示，不回显原始异常或响应。
- `model_apis.API_PROVIDERS` 统一登记目录、测试、密钥名、模型路径和翻译地址。DeepSeek 与 OpenCode Go 支持正文翻译，Jev 使用专用判断协议，不进入翻译链路。Jev 配置仍保存于 `api_models.jev.model`，仅设置入口移到新闻分类。`model_apis.is_hidden_model()` 在 HTTP、Pi 及日报临时模型目录统一过滤 OpenCode／OpenCode Go 免费项（名称、Big Pickle 别名或零价格元数据），只影响候选目录；其他服务商及已有配置不变。过滤后空目录仍表示读取成功。
- `llm.translation.provider` 指定首选 DeepSeek／OpenCode Go；旧 `opencode` 自动归并到 Go。`fallback_enabled` 控制另一直连 API，`pi_fallback_enabled` 控制最后一级 Pi，旧设置缺省均为 true。DeepSeek 模型仍为 `llm.translation.model`，Go 为 `api_models.opencode-go.model`。`normalize_api_models()` 把旧 `api_models.opencode.model` 迁入 Go，已有非空 Go 模型优先；输出移除旧入口，归并后清空模型不会恢复旧值。旧客户端省略配置时保留已保存的设置。
- `app.generate_news_translation()` 在每次任务开始时固定配置快照，先尝试首选 HTTP API，失败后按开关、按 `TRANSLATION_PROVIDERS` 顺序尝试其余 API（DeepSeek、OpenCode Go，跳过首选），最后才尝试快照内 `llm.pi_chat` 的 Pi 模型，与 Chat 当前 Runtime 无关。`llm_client._generate_translation()` 用 OpenAI 兼容 SDK 发送提示词与正文：DeepSeek 保留严格函数参数协议，Go 使用 JSON 文本响应。请求禁用 SDK 内部重试，正文翻译120秒、含精读180秒超时。调用失败、结构错误、截断、拒绝或缺少中文正文均作为失败进入后备；X 仅保存正文，不生成精读摘要。
- 只有校验成功后才写入 `article_ai`；`raw_json.translation_route` 记录首选、实际成功服务、是否后备及各次尝试的脱敏错误码。全部失败时任务为 failed，原文和已有译文不改写，可手动重试；保存新设置不重新生成已有译文。外部错误正文、密钥不写入任务错误或结果。其他使用 DeepSeek 的 X 评论总结及旧接口不跟随正文翻译的首选与后备配置。


### v0.2.1 新闻分类

- `classification/rules.json` 定义 `news-category-v3`。`news_classification.py` 在同一次判断中按完整标题选择主题并判断中国是否为核心对象，产出一个主分类。主题为 AI 时优先归 AI，其余标题在中国概率严格大于 0.5 时归中国，否则使用所选主题。
- 主题按标题更新的事实判断。AI 涵盖具体应用能力、前沿安全与研发限制、AI 驱动的核心硬件供需，以及主营 AI 模型或应用企业的经营动态。多业务公司按涉及的业务判断，消费电子按新品或能力进展区分，行情回顾归经济与金融。中国焦点区分中方的行动或具体预期、外方直接针对中国的措施，以及外方单方面希望中国参与的诉求。
- `item_classifications` 以 `item_id` 为主键，保存标题原文／SHA-256、规则版本、类别、模型、概率、复核标记、token 用量、任务状态与租约。与投资标签和阅读状态独立；不设置删除级联，以便全量索引复用相同 ID 和标题的分类。
- 启动初始化及采集发布复用 `enqueue()`。标题相同且已完成的 `compatible_versions` 记录保留原类别、版本和完成时间，适用于已读与未读新闻。当前兼容 `news-category-v2`。新入库和标题变化的新闻按当前规则排队。对同标题的旧记录，先保留手动放弃项，再重排版本不兼容或仍未完成的任务。入队时清理已删除新闻的分类，后台领取后才请求判断服务。只更换模型时继续复用已有结果，实际使用的模型逐条留存。
- `main()` 按 `classification.concurrency` 启动后台分类线程（默认 8，范围 1–32），读取新闻分类设置中的 Jev 密钥／模型。设置保存后热更新共享并发门限，增加上限时按需增建线程，减少时允许已有请求完成。SQLite 写事务领取任务，180 秒租约允许崩溃恢复；完成时核验租约令牌、标题指纹、规则与当前标题，拒绝过期结果。网络及一般服务错误默认间隔 5 秒，最多 4 轮。关闭自动备用时，凭据或模型配置错误会暂停该配置。
- `classification.enabled` 为自动分类总开关（默认 true），服务初始化及设置保存时加载。关闭与任务领取共用锁，关闭后不领取新的分类任务、不为主分类发起新的模型调用（主题归属不受此开关影响），已领取请求允许完成；索引仍维护队列，结果和筛选保留，重新开启后继续处理。关闭时重试接口返回409 `classification_disabled`，状态接口返回 `enabled=false`，前端隐藏分类分组并将分类降为空闲轮询，主题与日报进度独立保留。旧 Jev 并发与未读配置在读取时迁入 `classification`，新对象字段优先，后续保存仅在 `api_models.jev` 保留模型；兼容旧客户端传入分类字段，API 模型单独保存不重置分类开关。
- `AdaptiveConcurrency` 对当前进程的分类线程按判断服务共享有效并发和冷却。429／529 使有效并发减半，按请求代次避免同批响应重复降速；本地默认等待 5 秒，服务端给出更长的 `Retry-After`（秒数或 HTTP 日期）时采用其时限。冷却后稳定至少 30 秒且累计 `max(8, 有效并发×2)` 次连续成功，每次增加 1，最多恢复至配置上限；限流前发出的请求即使迟到成功也不能触发恢复。限流任务保留 pending、撤销本次失败次数并保存下次执行时间；手动重试和调整并发不清除共享冷却。调速状态在进程内维护，重启按保存的上限开始，已有分类和队列重试时间继续保留；多进程部署需另做跨进程限速。
- `classification.unread_only` 是布尔开关（默认 false），保存后即时更新服务，启动时恢复。开启时 `claim`、`status`、`retry_failed` 使用同一未读条件：不存在 `item_state.read_at IS NOT NULL` 的状态记录；无状态记录也视为未读。领取任务与设置切换串行，模型请求在锁外执行；切换前已领取的请求继续完成。索引仍维护全部新闻的队列，已读待处理记录不消耗请求或尝试次数，关闭开关后自动恢复资格。已有结果不清除，分类筛选不受开关影响；进度接口返回 `unread_only` 及当前范围的计数。
- `classification_progress_batch` 与 `classification_progress_items` 仅保存当前批次及其新闻标题指纹／规则版本。首次读取状态或领取任务时，在写事务内收录当前可执行且未完成的新闻；本批仍有待处理、在途或失败任务时合入新增任务，已结束后出现新任务才清空成员并生成新批ID。刷新、服务重启和重试保留批次；仅未读范围变化重新建立，已完成成员不因标读退出。已删除或标题／规则不符的成员不计入，改写任务重新收录。状态查询的短写事务用于持久化批次发现，模型请求仍在事务外。
- `GET /api/news/classification` 的 `coverage.done` 统计全库当前或兼容版本中标题一致的已完成新闻。`done` 按“全部”或“仅未读”范围统计这些有效结果。`batch` 只计算当前版本的工作。接口也返回 `throttle`（配置并发、有效并发、在途数及剩余冷却秒数）。`errors` 按当前标题、版本和范围聚合未完成任务的安全错误码、状态及数量，包括自动重试项。采集记录复用快照显示异常及角标。`POST /api/news/classification/retry` 重排失败任务并恢复因配置错误暂停的分类，保留限流冷却。凭据及上游错误正文保持私密，等待密钥期间仍可阅读和索引。
- `static/classification-progress.js` 为设置页和顶栏共享分类批次快照。有 pending／running 时每 2 秒读取进度，空闲每 30 秒探测。页面隐藏时暂停，回到前台或刷新索引时立即读取，同一时间只发起一个请求。读取异常时保留上次结果。`static/task-progress.js` 负责顶栏按钮和详情，分类独占时按 `batch.done / batch.total` 绘制圆环。当前批次结束后移除分类分组，其他任务或读取异常仍可从顶栏查看。
- `/api/news`、`/api/search`、`/api/news/mark-all-read` 接受 `category=all|china|ai|politics|economy|business|science|other`，未知类别返回 400。分类筛选、计数、日期分组、分页、批量标读及卡片标签均认可当前和兼容版本中与现标题一致的完成结果。新闻序列化包含 `category`、`category_label`、`classification_status`。未完成记录只出现在全部，侧栏全局计数不跟随分类。
- 新闻列表复用 `/api/news`、`/api/search` 的 `date_counts` 生成日期分组。`count_only=1` 可追加 `date_counts=1` 取得同一筛选范围的每日完整数量；不传时保持仅返回总数。未知日期归入 `unknown`。主筛选统计使用 `category=all`，日期统计保留当前分类；前端以请求序号、范围及写入版本隔离过期响应，乐观标读同步更新当日数量。
- `count_only=1&category_counts=1` 在上述统计响应中追加 `category_counts`，按当前请求筛选范围一次分组统计七类新闻，零值保留。前端在主筛选统计请求中传 `category=all`，据此为未选中的非空二级标签显示浅黄色边框。一次查询覆盖全部匹配项和所有分类。标读／撤销与失败回滚复用现有乐观计数和过期响应保护。

顶栏任务异常由 SQLite 的 `task_progress_notices` 标识每一次失败或任务重试。建库及升级时补入现存异常。源任务完成、恢复或删除时，同一事务移除对应提示，再次失败生成新编号。`POST /api/tasks/progress/dismiss` 校验新闻库标识，按各来源最后观察到的编号确认提示。并发新增异常继续待看，清理结果仅用于顶栏。分类与任务接口的读取故障以及临时服务状态由标签页按连续故障记忆，断线时也能收起提示。

### 当前数据流

```mermaid
flowchart LR
  C[内置采集排期] --> D[opencli]
  D --> S[持久暂存与后台翻译]
  S --> DB[(正式新闻主库 SQLite)]
  UI[浏览器 static] --> API[Flask app.py]
  API --> DB
  API --> W[正文和翻译工作线程]
  W --> CLI[opencli 正文抓取]
  W --> HTTP[DeepSeek 或 OpenCode HTTP 翻译]
  HTTP -. 启用且 API 均失败 .-> PI[Pi 翻译后备]
  API --> A[研究会话和任务]
  A --> ADB[(Agent 独立 SQLite)]
  A --> R[OAR 管理 Pi RPC / Codex app-server]
  API --> NS[news_summaries]
  NS --> R
  NS --> DB
  L[launcher 与 updater] --> API
```

## 模块职责与修改入口

2026-11-03报告阅读完成：`periodic_reports.initialize()` 为旧库增加可空 `read_completed_at`，列表与详情均返回，不改写生成时间。前端通过共享新闻状态队列保存来源浏览状态后，调用 `POST /api/reports/<report_id>/read`。`report_reader.complete_reading()` 在写事务中核验数据库令牌、生成状态和当前引用来源的已浏览状态，幂等保存报告完成时间；无有效来源可直接完成报告，不按旧来源 ID 操作其他新闻。完成按钮与中／右栏标签使用同一持久字段，前端按数据库隔离的已确认记录防止迟到响应撤回状态。

2026-10-31排期与可编辑新闻窗口：启动配置与历史为 `report_schedule`／`report_schedule_history`，窗口独立使用 `report_windows`／`report_window_history`；旧配置缺省沿用08:30／14:30／21:30及整周整月边界。`report_schedule.news_window()` 统一计算五类范围，自动任务按历史启动时刻选择生效窗口，补报不追溯改写。保存校验启动不早于窗口结束、同日起点早于终点，旧过早启动等候完整窗口。已创建任务、快照、重试保持原起止时间。设置编辑复用小时／分钟及前日／当日 Picker；手动表单绑定 `windows` 中所选规则并随 `selection` 提交单份 `window`，打开期间改设置不改变所见范围。旧表单窗口不匹配时提示刷新。

2026-10-31 起固定标准速度；当前所有 Codex 生成请求由 OAR 入口显式设置 `service_tier="default"` 与 `features.fast_mode=false`，原 CLI 命令构造器已退役。覆盖 Chat、主题追踪、新闻总结、日报、归档及连接测试，以及续聊、临时会话、既有队列和报告重试；本机默认开启 Fast 也不会覆盖。模型、推理程度、会话映射及已绑定报告配置保持兼容，不修改本机 Codex 配置；Pi 不使用该开关。

2026-10-31临时报告模型：新增日报默认收起临时 Runtime／模型／推理程度 Picker；`GET /api/reports/manual-options` 增加公开默认选择，`POST /api/reports/model-options` 按需读取目录，创建的 `model_override` 经白名单与能力校验后绑定单份报告。Pi SDK 传入实际推理程度，Codex 保留只读限制；2026-11-15 起停用 NR Profile／服务商覆盖并校验目录模型；不保存到全局设置。重复提交保持原配置，目录读取在数据库写事务外。

2026-10-31报告模型对比：所有创建入口将对应报告类型的功能配置写入每份任务的 `config_json`；自动／手动重试均保留绑定，旧未绑定任务在首次执行或重试时补齐。生成池最多3线程，领取在SQLite写事务内检查运行数量与租约，运行期间60秒心跳续租。`periodic_report_snapshots` 按标准化起止时间唯一保存材料及规则，`snapshot_id` 引用共享输入，报告类型保持独立。索引刷新、取材和发布共享现有索引锁，模型调用在锁外并行；步骤缓存仍按报告ID隔离，删除最后一份同窗口报告时清理对应快照；另外每7天自动清理保存满7天且没有未完成报告占用的材料，排期与失败重试保存在 `periodic_report_snapshot_cleanup`，索引锁不可用时稍后再检查。清理移除材料引用，保留最终内容与来源，过期后新建对比报告会重新取材。完成内容不被改写。报告 `generation_seconds` 独立保存最后一次成功执行耗时，页面显示在模型旁。观察接口增加 `concurrency`、`current_reports` 及预先保存的模型名称，保留 `current` 的兼容字段，不解析模型配置或材料正文。

2026-10-31材料快照管理：观察接口通过 SQLite 字节长度聚合返回 `snapshot_storage`，共享材料不按报告引用数重复计数。`POST /api/reports/snapshots/clear` 验证库令牌，沿用自动清理的共享保护条件和索引／事务锁；手动不限制材料年龄，不改变周期间隔。页面移除最近执行区块，底部提供大小与清理，定时控制改为语义色图标。

2026-10-31报告主动暂停：`periodic_report_schedule_pauses` 保存按数据库隔离的起止区间，唯一索引限制一个活动暂停。`POST /api/reports/schedule-pause` 事务内验证数据库令牌，幂等写入目标暂停状态并唤醒调度。暂停与自动入队共享写事务锁；暂停不推进报告游标，恢复扫描时剔除暂停区间中的到期任务，保留普通停机缺期规则。已创建任务、手动生成及材料清理独立继续。观察／列表返回 `schedule_control`，前端立即控制不混入设置草稿。

2026-10-31新增顶栏统一进度：`GET /api/tasks/progress` 通过 `task_progress.snapshot()` 在一个只读事务中读取主题任务、主题匹配队列及报告阶段，不加载新闻正文、模型配置或生成结果，也不启动工作线程。只保留当前主题生命周期的最新活动／失败任务及未处理匹配，排除归档与已完成任务；报告返回全量状态计数及最多10条元数据。`static/task-progress.js` 与分类轮询共享顶栏浮层，运行中每2秒、空闲每30秒观察；成功的主题／报告写请求发出 `tasks:changed` 立即刷新，查看状态本身没有生成或标读副作用。

2026-10-30新增定期报告：`periodic_reports.py` 使用独立调度与生成线程，负责排期、刷新后的快照、重试与归档；`report_generation.py` 负责按模型容量规划一次成文或分批编辑、引用覆盖及局部修复；`report_model.py` 解析模型容量并执行无工具调用；`static/report-panel.js` 复用工作台阅读器，展示重点与简讯。完整窗口、启用边界、数据表和日历维护约定见 [定期报告](../periodic-reports.md)。

2026-11-12月报重要新闻：`report_monthly.py` 定义当月重要新闻必收及历史仅作背景的补充规则；共享窗口的 `monthly_snapshot_json` 在首份月报取材时固定重要标记和补充来源，旧独立快照使用报告自身同名字段。`report_generation.py` 和 `report_workspace.py` 在初筛、归并、章节计划及成稿引用中执行必收／背景约束，仍先按标题选稿、后开放入选摘要与正文。补充材料沿用原快照的并发、租约、用量及清理生命周期，已完成报告不改写。

2026-11-12报告元信息与环境记录：`periodic_reports.source_count` 在生成前保存取材条数，材料清理后保留；列表与详情的 `selected_source_count` 按存档正文及简讯的实际来源引用去重计算。`collection_environment_checks` 保存每个环境检查项最近的脱敏结果、时间及待复查标记；`GET /api/collection/environment` 只读取记录，POST 检查完成后更新记录，重查浏览器后保留并标记旧 X 登录结果为待复查。

| 位置 | 职责 | 修改时关联检查 |
| --- | --- | --- |
| `app.py` / `nr/bootstrap.py` | Flask 工厂、路由装配、初始化和服务启动 | 按功能定位实现和定向测试，见[后端开发地图](../backend-development.md) |
| `news_collection.py` / `collection_sources.py` / `collection_translation.py` | 内置排期、采集、身份账本、暂存与翻译后发布 | 不在外部请求期间持有写事务；不改变历史 ID |
| `schema.sql` | 新闻库基础表、索引及触发器 | 不是全部数据库结构，另有运行时 DDL |
| `settings.py` / `secret_store.py` | 路径优先级、配置规范化、macOS Keychain | 不读取并发布真实密钥；配置更换路径需重启 |
| `llm_client.py` | 翻译、精读、摘要及兼容模型调用 | 与新闻研究 Agent 的配置通道区分 |
| `oar_client.py` / `scripts/oar_bridge.mjs` / `scripts/oar_codex.mjs` | Pi／Codex 共用桥接；新闻功能固定 OAR，其他功能逐批迁移 | stdin JSON / stdout 事件；终止时清理 OAR 独立子进程组 |
| `codex_client.py` | Codex OAR 请求、原生会话映射与隔离启动策略 | 本机凭据；read-only 沙盒及不请求审批配置；拒绝已停用的 Profile／服务商覆盖 |
| `runtime_tasks.py` | Pi 翻译后备与 Pi/Codex 连接测试的 OAR 执行 | 独立临时目录、禁用工具、严格完成、异常回收 |
| `model_catalogs.py` / `pi_models.py` / `connection_tests.py` | Codex 目录缓存、Pi 当前可用目录及能力、草稿连接测试 | Codex 失败保留缓存；Pi 刷新替换旧目录；不覆盖其他设置草稿 |
| `model_apis.py` | HTTP 模型服务注册、配置规范化及原生测试协议 | DeepSeek／OpenCode Chat Completions 与 Jev System One 各自解析响应；密钥仍由 `secret_store.py` 管理 |
| `news_summary_selection.py` / `news_summaries.py` | 选择范围、预览快照、任务执行、验证、事务归档 | 成功保存报告和批量标读必须原子完成 |
| `daily_briefings.py` | 旧日报文件解析 | 保留兼容 API |
| `launcher.py` / `updater.py` | 单实例服务管理、健康检查、版本更新与恢复 | Git 工作区、更新源、版本和实例校验 |
| `static/app.js` / `static/item-state.js` / `static/read-later.js` | 列表、集合、阅读器与状态呈现 | 计数竞态、滚动标读、稍后再看状态机 |
| `reader_sources.py` / `static/reader-sources.js` | 日报与新闻总结共用来源解析、紧凑卡片与状态按钮；按 URL 校验存档 ID，读取当前新闻状态；总结在归档所属数据库连接内解析，保留不可变来源快照 | 来源失效时保留原站安全链接或纯文本，不操作无关新闻 |
| `static/agent-panel.js` / `static/summary-panel.js` | 单篇研究与新闻总结界面 | SSE、轮询、任务恢复、过期请求 |
| `static/research-notes.js` / `static/reader-highlights.js` | 新闻评论、引用与高亮 | 文字偏移、重复文本、非 BMP 字符 |
| `static/standalone-ideas.js` / `frontend/idea-markdown-editor.js` | 独立想法及 Markdown 编辑器源文件 | 草稿、撤销、异步保存；变更编辑器后重新构建 |
| `static/vendor/idea-markdown-editor.js` | 已提交的编辑器构建产物 | 用 `npm run build:idea-editor` 生成，不手工改压缩代码 |
| `static/keyboard-shortcuts.js` | 快捷键默认表、组合键规范化、冲突校验、本地持久化与提示同步 | 与设置草稿、新闻／想法／总结按键处理一起回归；不写服务器配置 |
| `static/settings-panel.js` / `static/update-panel.js` / `static/schedule-observer.js` | 设置草稿、保存、模型、更新状态及报告排期编辑／观察 | 防止旧响应覆盖新草稿，排期按下次执行时间升序 |
| `static/settings-help.js` / `static/accordion.js` | 设置中的分类帮助内容与共享多项展开问答 | 帮助只读，无独立 API；文件扫描、信源删除或状态语义改变时同步维护文案 |
| `report_schedule.py` | 北京时间排期校验与生效历史，独立计算启动时刻与可编辑新闻窗口 | 不追溯更改已创建的报告，旧漏期按原时刻补齐 |
| `static/upstream-errors.js` / `static/error_ui.js` | 上游报错浏览及错误反馈 | 区分采集异常、API 错误、模型错误 |
| `static/tokens.css` / `static/style.css` / `static/design-tokens.json` | 主题与布局 | CSS Token 和 JSON 映射保持一致 |
| `static/brand/` / `docs/brand-assets.md` | 标志、字标、favicon 及来源说明 | 保留轮廓字标和第三方许可文件 |

## 数据结构与迁移入口

| 数据域 | 主要表 | 主键或关联方式 |
| --- | --- | --- |
| 新闻索引 | `source_files`、`items` | 源文件相对路径；稳定新闻 ID |
| 用户状态 | `item_state`、`reading_checkpoints` | item_id；阅读检查点按 scope |
| 抓取和精读 | `detail_jobs`、`article_details`、`ai_jobs`、`article_ai` | 主要按 URL |
| 新闻想法 | `article_notes`、`article_note_entries`、`article_note_metadata` | URL；元数据按 note_id，删除触发器同步清理 |
| 高亮及独立想法 | `article_highlights`、`standalone_ideas` | 高亮含 URL、正文类型、哈希、偏移和上下文 |
| 新闻总结 | `news_summary_meta`、`news_summary_previews`、`news_summary_jobs`、`news_summaries` | request_id、database_token、不可变快照和来源引用 |
| 媒体 | `media_cache` 与缓存目录 | URL、cache_key、相对文件路径 |
| 主题追踪 | `event_topics`、`topic_ingestions`、`topic_checks`、`topic_jobs`、`topic_nodes`、`topic_node_items` | 首次入库序号、主题／新闻独立归属、任务租约与增量节点 |
| 历史功能 | `market_*`、`article_market_tags`、`news_reminders`、`tracked_*`、`review_*` | 保留旧业务关系和数据 |
| 独立 Agent 库 | `agent_sessions`、`agent_jobs`、`agent_messages` | 会话、任务和消息 ID；与新闻 item_id 关联 |

主库的基础 DDL 在 `schema.sql`；`database_schema.apply_schema` 和 `app.ensure_db` 执行旧库兼容，`news_summaries.SCHEMA` 创建总结表，`topic_tracking.SCHEMA` 创建主题追踪表。Agent 表由 `app.ensure_agent_db` 创建。当前没有统一的版本化迁移框架，不能只运行 `schema.sql` 就认定完成初始化。

带 URL 的新闻 ID 为 `sha256(date + "|" + url)`；无 URL 时退回日期、来源、标题组合。修改 ID 算法、URL 规范化或解析日期可能使旧状态失去关联。重新索引会更新索引内容，变更文件中消失的条目可被删除；`full=true` 会先清空新闻索引和源文件记录，因此不是恢复个人状态的方式。

## 核心执行流程

**新闻导入**：页面请求增量 `/api/reindex` → 递归找 Markdown 入口 → 有效 sidecar 优先，否则 Markdown → 按文件签名跳过未变输入 → 排除视频页 → 稳定 ID upsert → 更新索引和统计。应用不写回原采集文件。

2026-11-03起，`scanner.reindex()` 在写入 `items` 和首次入库账本前复用 `feed_sources.is_bloomberg_video_url()`：仅排除 Bloomberg 主域／子域下路径以 `/news/videos/` 开头的页面，不按标题、来源标签或 URL 中的 `video` 单词猜测。Markdown、有效 JSON sidecar、JSON 失败后的 Markdown 回退、增量与全量重建均遵循相同规则；被跳过的新视频不产生新闻索引、分类或主题匹配任务。`source_files.item_count` 只计实际收录，刷新接口的 `skipped_videos` 统计本次实际解析文件中跳过的视频条数，未变化文件不重复计数。不会因升级强制重扫或清空旧库；旧视频在对应输入重新解析时按既有 stale 索引规则移出，历史个人状态沿用原有保留规则。原查询端的 `visible_news_sql()` 继续保护旧库，日报取材另有同规则过滤，防止未重扫的历史视频进入新材料。

**正文与翻译**：加入稍后再看 → `detail_jobs` → 后台调用特定 opencli 命令 → 保存正文 → 后续精读任务写入 `article_ai`。正文临时错误每轮最多尝试 3 次，间隔 5 秒和 15 秒；登录受限、空正文和格式错误不反复自动请求。后台恢复依赖任务状态及进程信息。

**研究 Agent**：有新闻标题和链接（正文可选）→ 建立会话和快照 → 提交任务返回 202 → 工作线程运行 Pi/OAR 或 Codex → SSE 事件或轮询更新 → 成功、失败、停止或中断。默认 2 个 Agent 工作线程、单任务 300 秒硬超时；会话 TTL 为 72 小时，可选 24 小时，运行任务不被 TTL 清理。新会话和未手动选模型的空会话采用设置中的当前默认配置，有对话后保留会话配置。面板内通过 `PATCH /api/news/<item_id>/agent/session/model` 临时修改 Runtime、模型和推理程度，仅更新目标会话并设置 `model_override=1`，保留对话历史；新建会话从设置重新取默认配置且覆盖标记清零，其他新闻／报告的会话互不继承选择。旧会话的迟到修改请求经 `session_id` 校验拒绝，不覆盖新会话。首轮的 `build_agent_prompt` 仅组织新闻元数据、正文／无全文状态、问题和引用。正常原生续接的 `build_agent_resume_prompt` 只返回新问题及可选引用，不再注入应用行为规则或重复新闻。Pi 桥接仍保留完整资料和可见历史作为迁移／重建备用输入，只有无法正常续接而确需重建时使用；正常续聊由原生运行时保留上下文。新闻对话不设置 `research_budget_ms`／`max_tool_calls`，避免软预算通过 steer 插入回答要求；硬超时、取消、模型绑定和原生权限继续生效。旧会话历史中的既有规则不改写。

**Agent 归档**：`POST /api/news/<item_id>/chat/archive` 提供 `agent_session_id` 时，在读事务中核验新闻与会话归属、检查未结束任务并读取已存消息，忽略客户端消息副本。读取 201 条以检测 200 条上限，超限拒绝而非沿用页面截断结果；空助手占位不作为回答，单条 20000 字符、引用 4000 字符超限均不调用模型。没有持久会话 ID 的旧客户端仍校验并使用提交的消息。归档在独立临时模型会话中综合全部主要主题，使用原会话模型配置，不设最低字数或固定压缩比例，一句话足够就只写一句。正文上限为 `min(300, 原对话正文字符数)`：逐条正文去除首尾空白后按 Unicode 字符计数，含内部空白、标点和链接；引用、新闻元数据及提示模板不计入原对话长度。Pi／Codex 共用长度预算与提示词，超长时根据完整对话重新压缩一次；再次超长返回 `invalid_archive_summary`，不截断保存。完全没有实质内容时模型输出内部标记 `[[NO_ARCHIVE_CONTENT]]`，转为空结果并返回 `empty_archive_summary`，界面提示没有可归档的实质内容。仅合规结果追加想法及来源会话 ID，不改原对话或历史归档；重试失败、空结果及超长均不改既有想法。

**新闻总结**：scope 估算 → prepare 锁定快照 → create 确认 → 后台生成与引用验证 → 同一事务保存报告及锁定集合已读状态。每个数据库只允许一个 active 总结；配置、数据库或原材料改变会阻止旧任务提交。

## 主题追踪执行约定（v0.2.5）

`topic_tracking.py` 独立管理事件档案，`static/topic-panel.js` 管理列表、创建、双时间线和阅读器返回；不复用旧版关键词跟踪的 `tracked_*` 表及接口。

时间线的「重要」「稍后再看」通过 `app.js` 注入的 `cardAction` / `toggleState` 复用新闻流的 `ItemStateQueue`、状态接口和错误回滚。`important_at` 按新闻 ID 全局共享；当前主题原地更新按钮，其他主题重取详情时获得相同状态，过期详情响应由写入版本校正。重要、收藏、稍后再看设为 true 时联动 `read_at`，取消不清空；不联动主题重要进展的 `seen_at`。

1. 创建请求携带 `request_id`，联网生成定义及横向收录规则后进入 draft。初稿和确认邀请保存到 `topic_definition_messages`；draft阶段通过messages接口多轮协商，discuss任务使用主题追踪的独立模型配置，输入当前定义、初始来源和最近40条对话，必要时可联网核实（不强制每轮检索）。每轮问题含幂等request_id及rules_revision，回复可仅解释或原子更新完整定义；修订和消息均持久化，重试不重复问题，旧draft可补齐初始对话。每轮收取问题及完成回复均递增rules_revision；活动或失败的回复阻止initialize，确认携带最新版本以拒绝旧稿。聊天中的同意不改变状态，只有用户点击确认按钮提交initialize才开始历史研究；新主题拒绝monthly模式。联网整理历史成功时，在同一事务内写入历史节点并捕获 `topic_ingestions` 的最大序号，再进入 ready。
2. `topic_ingestions` 在迁移时登记既有 items，之后随索引 upsert 登记首次入库，永久保留稳定ID的序号。完整重建索引、源文件删除再出现都不能把旧ID误判为新入库。只有 ready 主题边界之后的新闻排入 `topic_checks`；不向模型传历史新闻库，初始化期间的新闻不补匹配。
3. Jev 的现有 worker 优先领取新主题判断，再合并同一新闻符合范围的主分类请求；主分类仍只看标题，独立 `tracked_<id>` Choice 使用标题和已有摘要。每个主题分别属于／不属于／信息不足，一条新闻可多归属；信息不足不纳入且不抓正文。分类开关、unread_only及阅读状态仅约束主分类；并发门和限流与主题共享。
4. 每个判断保存标题＋摘要指纹、模型和概率；租约180秒，普通错误最多 4 轮，默认重试间隔 5 秒，凭据和限流错误不消耗次数。更改标题／摘要会重新排队；回写核验当前内容、主题版本和租约，数据库切换后旧响应不会写进新库。
5. 所有主题均按重要进展追踪。新闻匹配完成至少 3 秒后安排 `milestone` 任务，由所选决策模型与归属判断共用并发和限流。每个主题最多一个活动任务，每次判断一条新闻，下一条可看到刚新增的节点。输入为标题／摘要、该新闻的规则快照及最近80个非month节点的ID／日期／标题；Choice 返回新增节点、某个已有节点、不收录或信息不足。新节点原样使用标题／摘要及报道日期；已有节点仅增加新闻关联，其余结果保留纵向新闻。返回结果校验选项、概率、租约、主题生命周期版本及内容指纹，拒绝过期回写。milestone复用持久任务表，租约180秒、普通错误最多 4 轮，默认重试间隔 5 秒，限流和配置错误不消耗次数；失败显示在主题详情并可重试。升级时将旧月度主题转为重要进展模式，保留原有节点、来源、关联报道与归档状态。当前有效的未完成旧任务转入重要进展队列，只处理尚未判断进展的匹配报道。
6. 定义、协商、整理初始历史及手动精简使用「研读与助手 → 主题追踪」配置。Codex 按原生搜索完成事件核验，Pi 与 DSH 按 NewsReader 的 DeepSeek 搜索或抓取工具成功取得来源的记录核验。所有初始节点要求实际来源URL，来源仅内部留存。手动精简只使用已有节点，宿主拒绝工具调用。
7. 模型请求不持有写事务；Agent研究任务持久化配置和输入快照，租约1020秒，子进程最长900秒。失败或租约到期可在主题详情重试；参数不完整、来源变化及非法模型引用均不保存部分结果。最多32个未归档主题（含创建中），删除主题不改变 items/item_state 或首次入库账本。
8. 主题详情分页默认40条、最多400条；`topic_activity` 的新闻未读数量以 `item_state.read_at IS NULL` 统计，排除已从新闻库删除的记录；详情 `is_new` 与新闻流红点共用这一状态。`unread_ids` 在同一读事务中返回该主题整批未读新闻ID，包含未加载分页，不受节点筛选影响；前端只在完整主题详情连续可见6秒后，通过新闻流的 `ItemStateQueue` / `ReadBatchWriter` 标读这批ID，保存成功再调用 `seen` 确认重要进展。没有逐条打开或滚动标读；期间新收录新闻不进入旧批次。共享保存队列原地更新红点、`new`、阅读器状态及导航计数，失败回滚，过期详情的新闻状态和未读ID列表按写入版本校正。同一新闻跨主题共享新闻浏览状态，成功保存后不可逆，不再用主题 `seen_at` 决定 `new`。
9. `seen` 仅保存重要进展的主题查看截止时间；详情在读事务前捕获 `observed_at`，避免后到的进展被旧确认清除。`/api/nav-summary.topics_unseen` 按有未读新闻或未查看进展的未归档ready主题去重计数；主题ISO时间保留微秒。普通轮询不重置同一批次的6秒计时；离开主题、手机返回列表、打开新闻正文、筛选／编辑页面及后台隐藏均取消计时，新批次重新计时。匹配／研究后台在 `main()` 启动；创建或重试研究也会唤醒工作线程。
10. `event_topics.archived_at` 独立于创建状态，由 `database_schema.apply_schema` 为已有主题库补列。归档仅允许ready主题；事务内递增revision、撤销未完成的匹配／整理租约并冻结现有资料，在途模型结果不得写回。归档期间不入队，也不能重试；恢复递增revision并把cutoff_seq设为当前首次入库账本最大值，不补收历史或归档期间新闻。重复设置同一状态不改变边界；已归档主题不占32个活动名额。

11. 初始历史通常5–10个、最多12个阶段里程碑，生成的历史正文上限600字符，模型提示通常不超过160字；决策模型后续选出的新节点直接保留新闻标题和已有摘要。用户可触发refine任务，仅使用现有非month节点（最多300个／160000字符）离线合并，输出最多12组；所有旧节点id必须恰好覆盖一次，日期来自组内旧节点。全量校验后先存入 `topic_refinements` 预览快照，任务状态为preview，现有节点不变。用户通过版本ID显式apply后原子替换，保留来源、新闻映射、月度节点及阅读状态，任务才改为done并更新时间。apply对比原始节点、来源和关联快照及主题生命周期版本，旧预览返回冲突；discard不占用冷却。restore只恢复最近应用的版本，保留之后新增的节点与报道；原合并节点获得的新报道留在原合并节点，原有报道恢复精简前关联，避免凭空推测新报道归属。apply／discard／restore幂等，restore不修改成功应用时间。精简入口和retry在事务内检查上次成功应用refine任务的updated_at，必须满一个自然月；月末日期截到下月最后一天同一时刻。详情返回冷却状态供前端隐藏按钮，失败不记成功时间，不新增主题表时间字段，既有成功任务也受限制。归档／删除取消在途回写；失败保留原时间线，重试成功前不启动新整理任务，避免失败状态被掩盖。

12. ready主题可通过definition接口编辑名称、定义、范围及horizontal_rule；不修改历史起点或已有模式。rules_revision用于乐观并发校验，与初始化／归档用的revision分开。保存前将已入库但未排队的新闻按旧规则排队，并补齐旧记录快照；topic_checks.rules_json保存首次排队时的定义／规则版本，之后标题或摘要变更也保留此快照。编辑不改归属、节点、cutoff或生命周期版本，在途结果可按旧规则完成。保存后首次入库的新新闻使用新规则；归档期间编辑在恢复后的新新闻生效。迁移补齐默认横向规则，并将旧events尚未完成的update任务转换为Jev milestone任务，既有节点与新闻保留。

自动化验证用隔离数据库和确定性模型替身，见 `tests/test_topic_tracking.py`；真实外部模型结果质量与搜索能力仍需在用户实际配置下验证。Jev协议依据：[官方SDK类型](https://github.com/typesafe-ai/typesafe-sdk-js/blob/main/src/types.ts)。

## 信源删除（2026-11-03）

`feed_sources.py` 统一设置、来源筛选与删除操作的媒体栏目／X 采集账号识别，保留 Bloomberg Tech 别名与 X 转帖按采集账号归属的规则。`GET /api/settings/sources/<source_key>` 返回只读删除预览，`DELETE` 同路径必须提交预览的 `confirmation_token`。`source_deletion.Plan` 共用统计和删除条件，令牌绑定新闻库文件身份、信源、全部待删记录及缓存文件的大小／修改时间；变化返回409 `source_data_changed`，缺少确认返回400，不存在返回404。

删除与重新索引共用 `INDEX_REFRESH_LOCK`，用 `BEGIN IMMEDIATE` 和附加 Agent 库统一提交新闻、状态、分类及主题匹配关联、正文、译文、想法、高亮、队列、旧提醒／复盘关联、当前库临时会话及通知。URL 级记录只有在其他信源不再引用时删除；仍使用的抓取任务重新绑定到保留新闻。媒体引用按正文／译文单次扫描，专属媒体文件与当前库会话目录先在各自缓存目录内改名暂存，事务失败恢复，成功后清理；其他新闻库会话、无明确库归属的旧会话保留。缓存清理失败明确返回 warning，不宣称完全释放磁盘。大小按记录内容 UTF-8 字节及专属文件实际大小统计，不包含 SQLite 页、索引和空闲空间；不在交互请求中执行 VACUUM。

`deleted_news_items` 只保存实际删除的新闻 ID 的 SHA-256 二进制指纹，每条有效内容32字节，使用 `WITHOUT ROWID` 的单一主键 B-tree，重复写入不增加记录。不保留网址、标题、摘要或正文，不建立信源级黑名单。扫描器为每条输入计算原有稳定 ID（通常由报道日期和 URL 生成），在写事务内通过索引查找对应删除指纹，命中才跳过。Markdown、JSON sidecar、增量、全量重建和重启均遵循此规则；同一信源的新 ID 正常入库，包括晚到的历史报道。修改旧新闻标题但日期／URL 不变时仍视为原新闻。删除指纹不会在全量重建中清空，也不按时间过期，否则原始文件中的旧记录可能恢复。合成库实测额外页占用：1千条40 KiB、1万条412 KiB、10万条约3.97 MiB（SQLite 3.45.3、4 KiB页，实际随页填充情况变化）。

媒体下载前与落盘事务内检查新闻 URL 是否仍有索引记录，删除后的在途下载不会遗留缓存，无需额外保存已删除 URL 列表。正文任务沿用所有权校验，翻译增加完成前的任务有效性校验；删除的 Agent 任务视为取消，退出时再次清理可能重建的运行目录。外部原始采集文件、已生成日报／新闻总结、主题研究成果及其不可变引用快照属于独立成果，不按单个来源整体删除。前端成功后刷新信源、导航和列表，清空已删除新闻的当前阅读内容，保留其他设置草稿。

扫描进度由 `source_files` 按 DailyNews 根目录下的相对路径保存，记录修改时间、组合签名（历史字段名 `size`）、解析方式、条目数与最后成功扫描时间。组合签名覆盖 Markdown 及同名 JSON 的纳秒修改时间、字节大小和 JSON 是否存在。无记录、记录缺少解析方式或签名变化时整文件重读，记录完整且签名未变则跳过正文解析；每个文件成功入库后与扫描记录一起提交。普通刷新递归检查全部日期文件，不设回溯天数；全量重建清空文件扫描记录，但保留新闻删除指纹。

## 常用接口契约

以下是维护入口摘要，全部显式路由见 [API 索引](api-routes.md)。参数和错误边界以处理函数及 `tests/test_api.py`、相应专项测试为准；仓库未提供 OpenAPI 规范。

| 请求 | 请求或返回重点 |
| --- | --- |
| `GET /api/version` | 应用版本和 Git/运行实例信息；健康检查使用此接口 |
| `POST /api/reindex` | JSON `{"full": false}`；返回扫描、变更、入库和解析方式统计 |
| `GET /api/news` | `collection=feed/read_later/important/favorites/notes`；`read_filter`、`source_filter`、`q`、`sort_order=default/reverse`、`page`、`per`；返回 items、total、has_more、next_cursor |
| `GET /api/search` / `/api/sources` / `/api/nav-summary` | 搜索、信源及导航统计；参数与新闻接口不应假定完全相同 |
| `PATCH /api/news/<item_id>/state` | `read`、`important`、`read_later`、`favorite` 均为布尔；看完使用 `{"read_later":false,"read_later_done":true}` |
| `POST /api/news/mark-read-by-ids` | `{"item_ids":["..."]}`；按新闻ID批量标读，主题使用详情快照的整批未读ID，覆盖未加载分页 |
| `POST /api/news/mark-all-read` | 传来源、搜索和集合条件；由服务端覆盖匹配记录，不限当前页 |
| `POST /api/news/clear-favorites` | 清除全部收藏，无筛选范围限制 |
| `GET /api/news/<item_id>/detail` | 正文、精读、想法和抓取状态；重试走 `/detail/retry` |
| `POST /api/news/<item_id>/notes` | `note`；可选 `quote={text,source,paragraph}`，source 为 original/translated/conclusion/points；删除走 `/notes/<note_id>` |
| `POST /api/standalone-ideas` | `{"title":"可选标题","note":"Markdown 正文"}`；返回 idea。创建时标题与正文至少一项有内容，可传 UUID 格式的 request_id 用于重试。PATCH 支持单独更新标题或正文，清空正文时同时传入标题 |
| `POST /api/news/<item_id>/agent/session` | 可选 `new_session` 或 `reset`；返回会话、消息、任务 |
| `POST /api/news/<item_id>/agent/jobs` | `question`、`quote_text`、`quote_source`、可选 session_id；引用来源可用 selection；问题和引用各最多 4000 字符；返回 202 仅表示接受任务 |
| `GET /api/news/<item_id>/agent/jobs/<job_id>/stream` | SSE；另有 GET 状态、POST stop/retry |
| `GET/POST /api/news-summaries/scope` | 计算范围，不锁定材料、不调用模型 |
| `POST /api/news-summaries/prepare` | 使用 request_id 和当前 database_token 建立预览；token 从 scope 或列表取得；返回 preview id 和范围 |
| `POST /api/news-summaries` | 原 request_id、preview_id、database_token；返回 202 和 job |
| `GET /api/news-summaries/jobs/<job_id>` | 轮询；取消用 POST 同路径 `/cancel` 并传 database_token |
| `GET/PUT /api/settings` | 获取和保存配置；UI 连接测试使用当前草稿；路径环境变量优先 |
| `POST /api/settings/apis/<provider>/models`、`/test` | `deepseek`／`jev`／`opencode` 共用模型获取与测试入口；测试传 `{model}`，不保存配置；旧 `/translation/models`、`/translation/test` 路径继续可用 |
| `PUT/DELETE /api/settings/secrets/<provider>` | 按服务保存／删除钥匙串密钥；Jev 使用 `TYPESAFE_API_KEY`，环境变量优先；响应仅返回掩码 |
| `GET /api/update/check` / `/api/update/status` | 检查远端稳定标签及读取进度；实际应用更新用 POST `/api/update/apply` |

大多数错误返回 `ok:false` 和错误码，但成功响应并未完全统一，例如新闻列表正常返回没有 `ok`。前端应结合 HTTP 状态和接口契约判断，不能把缺少 `ok` 统一判为失败。分页时应透传服务端游标，避免标读导致集合缩小后使用 offset 漏项。

### 新闻浏览状态单向写入（2026-11-02）

`PATCH /api/news/<item_id>/state` 在任何写入前拒绝 `read: false`，返回400 `read_state_irreversible`；混合请求整次失败。单条、批量与兼容写入保留原有非空 `read_at`，首次确认才填入时间。开启重要、收藏、稍后再看与浏览确认在同一事务中完成。没有历史数据回填或数据库结构变更。

`ItemStateQueue` 拒绝反向意图、合并重复浏览确认，并保留已成功保存的浏览状态；未确认时的新标记各自携带浏览确认，保证先前请求失败不影响后续标记成功。失败可回滚未提交的乐观状态，其他标记仍可切换。`KeyboardShortcuts` 不再注册 read 操作，旧偏好中的 read 绑定在加载时删除，存储不可写时也不参与解析；全文完成按钮与自动完成规则不变。

2026-11-16 第4批报告迁移：五类报告及自动／手动／对比／修复／重试统一经 `report_model.run → oar_bridge.mjs`。Pi 也改为 Agent，长报告与 Codex 同用报告 MCP 工作区，去掉 Pi `completeSimple` 生成和 JSON actions 编排分支。短报告不接入报告 MCP，宿主拒绝工具调用；长报告仅开放本期快照与报告草稿工具。Codex 原生子 Agent、只读权限与标准速度保留。结束须同时满足根会话完成、OAR 释放及桥接正常退出，停止或失败不接受部分内容。Pi 的每请求输出预算与截断检测由专用扩展和 OAR 原生记录提供。目录和容量仍是无推理的元信息查询。

## 2026-11-17 Jev / OpenAI Decisions 可替换判断服务

- `classification.provider` 只接受 `jev` / `openai-decisions`，旧配置缺省为 Jev；API 模型单独保存、旧客户端写入或仅修改分类范围均保留当前服务。模型路径为 `api_models.<provider>.model`，密钥使用既有环境变量／Keychain，分别为 `TYPESAFE_API_KEY` / `OPENAI_API_KEY`，不写入设置文件或注入 Agent。
- `decision_protocol.py` 把同一份内部判断题映射到两个原生协议。Jev 继续使用 `state`、字典形式的 `questions` 与 `noul`；Decisions 使用 `input`、具名题目数组、`predicate` 与 `choices`，结构化标题／摘要通过 `input_json` 发送。调用固定官方地址，不把密钥发送到另一服务。
- 官方协议依据：[指南](https://developers.openai.com/api/docs/guides/decisions)、[请求与响应字段](https://developers.openai.com/api/reference/resources/decisions/methods/create)，核验日期 2026-11-17。当前 Decisions 支持 `gpt-6-luna`；模型目录与保存／测试按这一支持范围校验，后续扩展需核实协议。
- 两个协议统一校验题名、题型、选项全集、概率范围及总和、最大概率选择、模型字段；Decisions 数组按题名匹配，拒绝重复或缺失答案、重复概率值和拒答。整个请求验证通过才交给原队列落库，拒答记为 `decision_refused`，不保存部分业务结果。
- 新闻分类、主题归属与重要进展共用原 worker、并发门、租约和重试逻辑。每次调用捕获服务／密钥／模型，服务切换后仅领取新任务使用新配置；旧调用可以按原身份完成并记录来源。保存配置与任务领取串行，旧配置迟到的错误不会暂停或降速新配置。既有限流冷却保留，不通过切换绕过退避。
- `item_classifications.provider` 加列默认 `jev`，旧分类及模型记录保留；主题归属及横向筛选把 `provider` 写入原 `result_json`。更换服务不会让已完成结果重跑，不改新闻浏览状态。未完成／失败任务延续原队列及手动重试入口。
- OpenAI 凭据／权限／模型错误以及明确 `insufficient_quota` 暂停当前配置；429 频率限制沿用共享退避并遵守 `Retry-After`。自动备用关闭时仅调用首选服务，错误响应只保留已知错误码。分类开关和未读范围仍仅约束主分类。
- 测试以隔离 SQLite、官方协议形状的确定性替身及浏览器设置交互验证；不据此推断两种模型的真实判断质量相同。

- 2026-11-18：`classification.fallback_enabled` 默认 false。开启后，在后台领取分类、主题匹配或重要进展任务前检查服务可用性。在同一租约内首先尝试首选，遇到网络、限流、服务端错误、鉴权、模型不可用或额度不足，最多追加一次备用调用。拒答、非法概率和请求校验失败仍由当前任务处理。
- 两家独立计时、降速和恢复，共享设置的总并发上限。每个服务从故障发生时起默认等待 5 秒，包括鉴权和额度错误。服务端给出更长的 `Retry-After` 时，以该服务的时限为准。两家均不可用时，分类、主题匹配和重要进展任务按两个服务中最早的可重试时间重新排队，调用备用已花费的时间计入首选的等待。下一轮优先使用可用的首选服务。首选仍在等待时，可用的备用服务可以继续处理任务。等待期满后只用一条实际任务探测该服务，有效回答恢复正常路由。没有任务时不发送探测。两个服务均暂不可用时暂停领取，运行中的任务仍通过原租约完成或排队。服务恢复状态保存在进程内，重启后由后续任务重新判断。

2026-12-11 新增判断服务 `gemini-decisions`，支持分类、主题归属、重要进展与推荐判断。它使用 `GEMINI_API_KEY` 调用 Gemini Developer API 的 `/v1beta/decisions`，固定模型为 `gemini-decision-1`。返回按题名校验，通过后记录本次请求的模型。开启自动备用时，在同一租约内先尝试首选，再按 Jev、OpenAI Decisions、Gemini Decision 1 的顺序尝试其余已配置且可用的服务，每家最多调用一次。[Gemini Decisions 协议](https://aistudio.google.com/api-reference/decisions/create-decision)
