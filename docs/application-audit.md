# NR 应用代码与隐式状态机审计

审计基线为 `528c74f`，首轮审计在 2026-11-29 至 2026-11-30 完成，后续修复的实测记录更新至 2026-12-02。阅读、采集、报告和对话共用一个 Flask 应用，状态分别保存在新闻库、会话库、助手库、文件和浏览器内存中。最值得直接改的地方集中在读路径的全库扫描、逐条 SQL，以及正文翻译任务中断后的恢复。

## 范围与删减依据

基线包含 88 个非测试 Python 文件、静态目录与编辑器的 47 个 JavaScript 文件（含生成的编辑器）、脚本目录中的 16 个 MJS 文件，以及 14 个自有适配器实现文件。核对起点包括 Flask 工厂、185 个已注册 HTTP 方法与路径、后台线程、静态页面、运行时桥接和更新入口。对 Python 同时查调用、装饰器、回调与测试，对浏览器同时查 HTML、模板字符串、事件委托、动态类名、CSS 组合选择器、编辑器源文件和打包入口。也核对了 SQL 视图、触发器、旧库迁移、历史会话格式，以及直接声明的 Node 和 Python 依赖。编辑器、推送、模型桥接、构建和测试各有可定位的依赖入口。仓库证据只覆盖应用本身，对外部脚本的调用量无法作出判断。[程序入口](../app.py) · [后台装配](../nr/bootstrap.py) · [路由契约](../tests/fixtures/backend-routes.txt)

| 对象 | 处理及依据 |
| --- | --- |
| 本地历史副本 | 删除 38 个名称带 ` 2` 的未跟踪源码、测试和文档。逐个核对原路径 Git 对象，全部与可恢复的提交内容逐字节相同，3 个也与审计基线文件相同。同时清除了由这些文件产生的 28 个孤立 Python 字节码缓存。 |
| 旧界面 | 从 71 条 CSS 规则中去掉 38 个现行界面不会生成的 CSS 类，包括新闻多选批操作、旧设置卡片、旧笔记输入框、旧思考面板和 Toast。多个选择器共用声明时保留仍在使用的选择器。删除 5 个已无引用的新闻源图标，现行来源徽标由文字生成。移除未调用的 Codex 模型选择渲染方法及多处无用导入。[样式](../static/style.css) · [徽标](../static/ui.js) · [设置](../static/settings-panel.js) |
| 前端控件复核 | 移除了已无实例的 `DateTimePicker`，以及旧已读按钮、旧停靠模式、手机角标变体和输入框选中态共 7 条样式规则。报告创建使用 `Calendar`，采集记录使用 `DatePicker`，排期时分仍由共享表单控件生成。[日期控件](../static/date-picker.js) · [排期控件](../static/form-controls.js) |
| 阅读、追踪、市场 | 删除旧排序与计数函数、未调用的市场总览和标签映射、追踪默认规则构造器。仅为旧导入样本重建匹配的入口移到测试夹具。当前规则匹配、历史条目和对外处理器各有具体调用方。[阅读](../nr/reading.py) · [市场](../nr/market.py) · [追踪规则](../nr/tracked_rules.py) · [旧库夹具](../tests/legacy_news_seed.py) |
| 模型、报告和运维 | 删除旧式 Pi 模型文本解析、旧流协议片段解析和 Pi 旧路由的资源探测。仅供测试的原生资源信任检查移入其夹具。也移除了未用的 Codex 登录状态探针、单值访问地址包装、报告索引刷新参数及其失去错误来源的分支。模型过滤测试改走现行目录，历史报告错误仍可显示。SQLite 自定义函数直接使用项目支持的 Python 版本所提供的接口。[模型设置](../nr/preferences.py) · [进程任务](../nr/agent_jobs.py) · [定期报告](../periodic_reports.py) · [数据库连接](../nr/database.py) |
| 已退出主界面、仍对外可达的功能 | 市场工作台／标签、旧复盘、新闻提醒和手动追踪仍有 HTTP 契约与回归。其中市场笔记、来源快照和条目详情还互相引用。同步新闻对话与新对话也共用归档能力。整组下线涉及 API 和历史数据，若要继续瘦身，先确定支持期限、读取旧资料的替代路径和调用量。[市场](../nr/market.py) · [复盘](../nr/reviews.py) · [新闻提醒](../nr/reminders.py) · [手动追踪](../nr/tracked_topics.py) · [对话归档](../nr/news_chat.py) |
| 动态入口与保留资产 | 保留浏览器编辑器生成的 `.ProseMirror-selectednode`、运行时拼接的高亮颜色类、HTML 解析器回调、运行时加载的扩展和设计规范明确交付的原始品牌资源。历史正文视图、旧版收藏迁移及会话续接仍支撑现有数据。设置模块将 `DEFAULT_DB_PATH` 明确列为外部 Python 调用方可导入的兼容常量。[编辑器](../frontend/idea-markdown-editor.js) · [品牌规范](brand-assets.md) · [数据兼容](data-compatibility.md) · [版本视图](../news_versions.py) |
| 采集验收指纹 | 已删除正文模块的两个未用常量、采集和验收脚本各一个未用导入，以及 Reuters 的测试导出。它们涉及的文件参与实站验收指纹。每次推送前用 `npm run check:release` 核对当前代码和仓内验收记录。[指纹算法](../scripts/verify_collection_runtime.py) · [发布检查](../scripts/check_opencli_release.py) |


<details>
<summary>38 个本地副本对应的 Git 提交和原文件</summary>

下表列出原文件。对应副本在最后一个扩展名前多出一个空格和数字 2。可以用 `git show <提交>:<原文件>` 查看删除前的完整内容。

| 可恢复的提交 | 副本数 | 原文件 |
| --- | ---: | --- |
| `33c0fd8f08` | 26 | `docs/periodic-reports.md`、`periodic_reports.py`、`report_model.py`、`report_schedule.py`、`scripts/report_model.mjs`、`static/form-controls.js`、`static/report-panel.js`、`static/report-status.js`、`static/report-windows.js`、`static/schedule-observer.js`、`static/task-progress.js`、`tests/test_periodic_reports.py`、`tests/test_report_comparison.py`、`tests/test_report_maintenance.py`、`tests/test_report_manual.py`、`tests/test_report_model.py`、`tests/test_report_observation.py`、`tests/test_report_overrides.py`、`tests/test_report_pause.py`、`tests/test_report_previews.py`、`tests/test_report_schedule.py`、`tests/test_report_windows.py`、`tests/ui/report-comparison.spec.js`、`tests/ui/report-model-picker.spec.js`、`tests/ui/reports.spec.js`、`tests/ui/schedule-settings.spec.js` |
| `7207658463` | 6 | `static/anchored-popover.js`、`static/topic-status.js`、`task_progress.py`、`tests/test_task_progress.py`、`tests/ui/feature-models.spec.js`、`tests/ui/task-progress.spec.js` |
| `cd3f61936a` | 4 | `report_generation.py`、`reports/selection-rules.json`、`reports/trading-calendar.json`、`tests/test_report_generation.py` |
| `2c623233b5` | 2 | `tests/test_classification_batches.py`、`tests/ui/bilingual-updates.spec.js` |

</details>

### 退出主界面的接口还承担哪些职责

下表按方法和路径组合计数。代码库能确认现行浏览器调用和后端数据依赖。外部客户端的实际流量仍需从用户允许使用的部署记录确认。[接口契约](../tests/fixtures/backend-routes.txt)

| 候选功能 | 接口数 | 退休前要处理的调用或数据 |
| --- | ---: | --- |
| 市场工作台、标签与笔记 | 18 | 兼容详情加载标签及其选项，旧问答上下文读取条目标签，想法可以包含历史市场笔记。入口、读取和历史保存有不同的迁移成本。[详情](../nr/details.py) · [聊天](../nr/news_chat.py) · [想法](../nr/ideas.py) |
| 旧复盘 | 11 | 默认导航摘要仍返回待复盘数量。链、证据、关联提醒、重新追踪形成的前后继关系都可被既有接口读取。[导航](../nr/reading.py) · [复盘](../nr/reviews.py) |
| 新闻旧提醒 | 5 | 兼容详情读取与条目有关的提醒，复盘可以建立关联提醒。个人助手的定时提醒有自己的存储、调度及接口。[新闻提醒](../nr/reminders.py) · [助手提醒](../personal_assistant_reminders.py) |
| 手动追踪 | 8 | 兼容详情会取可选的手动追踪主题。现行自动主题研究使用另一组表、作业和路由。[手动追踪](../nr/tracked_topics.py) · [自动主题](../nr/topics.py) |
| 旧同步问答与共享归档 | 2 | 现行浏览器问答走异步 Agent 作业。“存为想法”仍直接调用 `POST /api/news/<item_id>/chat/archive`。若退休同步问答，应单独处理 `/chat`。[浏览器归档调用](../static/agent-panel.js) · [处理器](../nr/news_chat.py) |
| 个人助手会话列表 | 1 | 当前页面打开主会话。旧会话仍可通过 `GET /api/personal-assistant/threads` 分页查看，后端测试覆盖已有数据的读取。[会话查询](../personal_assistant.py) · [兼容测试](../tests/test_personal_assistant.py) |

在合成库打开一篇普通新闻，`GET /api/news/<item_id>/detail` 在新闻库执行 27 条 SQL，其中 4 条读取市场标签、手动追踪选项或旧提醒。若继续优化阅读详情，可先为现行阅读器按所需字段取数，维持旧客户端的默认响应，再实测每次打开与后台刷新的成本。[详情查询](../nr/details.py)

## 已实施的性能改动

同一份合成 SQLite 数据含 24,000 条新闻、6,000 条未读、8,000 条带正文、2,400 条约 4 KB 的独立想法、12 个主题和 24,000 条已匹配的主题关系。在两个相同副本上分别应用各版本的 schema，按「旧、新、新、旧」顺序运行。每个场景预热 2 次、测量 7 次，表中取两个轮次中位数的中位数。SQL 计数使用 SQLite trace，包含显式事务语句。前 13 行在两个版本上对返回 JSON 或列出的关键字段取哈希，对照结果完全一致，计算时剔除了观察时刻。最后一行另建相同新闻库副本，给 2,400 条新闻各放入一个待抓取和一个待翻译任务，每次测量前恢复这批输入，操作后核对数据库状态。耗时来自本机热缓存，覆盖应用和 SQLite 的执行时间。测量期间同机也在执行回归，绝对延迟会波动。公网、模型和真实站点速度需要另外测量。

| 操作 | 旧 → 新，中位耗时（ms） | 旧 → 新，SQL 次数 | 检查对象 |
| --- | ---: | ---: | --- |
| 侧栏总数 | 57.45 → 17.06 | 3 → 3 | 导航计数 |
| 未读新闻列表和分类计数 | 31.50 → 28.24 | 9 → 9 | 列表、分页和计数 |
| 稍后再看列表和分类计数 | 28.66 → 9.12 | 9 → 9 | 列表、分页和计数 |
| 新闻来源及目录 | 52.85 → 35.90 | 1 → 2 | 来源、名称与数量 |
| 稍后再看来源及目录 | 60.25 → 37.60 | 2 → 3 | 来源、名称与数量 |
| 跨内容搜索 | 76.04 → 64.88 | 9 → 9 | 命中、分页和计数 |
| 独立想法，无搜索词 | 10.41 → 5.47 | 3 → 3 | 列表、分页和计数 |
| 冻结积压总结材料 | 80.94 → 45.59 | 2 → 2 | 输入哈希和起止日期 |
| 核对 6,000 条冻结原文 | 47.27 → 34.12 | 6,000 → 1 | 核对结果，另测删除、变更与排除项 |
| 12 个主题的列表 | 29.15 → 25.11 | 15 → 3 | 主题列表及最新任务 |
| 40 条新闻的主题详情 | 61.14 → 14.63 | 56 → 16 | 新闻及其跨主题归属 |
| 重复确认 10 条已浏览 | 10.37 → 1.53 | 15 → 5 | 冻结集合中仍存在的条数 |
| 重复确认 6,000 条已浏览 | 18.13 → 7.57 | 6,005 → 5 | 同上，含重复确认 |
| 2,400 条待看新闻批量看完 | 42.09 → 26.84 | 2,413 → 6 | 已看完集合、待抓取和待翻译任务取消状态 |

首次确认也单独计时。每次先把指定条目恢复为未读并建立冻结预览，只计确认请求，再核对库中所有指定条目的阅读状态。10 条从 10.34 ms 降至 2.00 ms，6,000 条从 20.13 ms 降至 11.04 ms。

- 标已浏览从「读取全库 ID、在 Python 求交集、逐条更新」改为 SQLite 按冻结 ID 集合一次写入。数据库主键负责匹配，重复点击保留首次阅读时间，预览后新来的新闻留在未读列表。稍后看批量看完也改为按同一份集合更新状态和取消待执行任务，取消操作只影响排队中的抓取与翻译。[批量写入](../nr/read_state.py)
- 阅读计数、筛选和来源统计按需要连接表。未请求正文的路径直接使用条目与状态，给稍后再看建了与条件一致的部分索引，减少无关行和正文视图的访问。来源目录在同一读事务中流式计数，Python 只保留各来源的聚合。表中额外的 1 条 SQL 是开启读事务。空关键词的想法列表跳过全文拼接。[查询组装](../news_query.py) · [阅读服务](../nr/reading.py) · [索引迁移](../database_schema.py)
- 修复旧收藏恢复错误。此前旧库从 `bookmarked` 迁移后，用户取消收藏，下一次启动又会把它加回来。现在仅在旧库首次增加 `favorite_at` 时迁移，保留原收藏时间，也保留以后取消的操作，启动时少一次对条目状态表的更新扫描。[迁移](../database_schema.py) · [经过 HTTP 取消后重启的回归](../tests/test_data_compatibility.py)
- 总结材料按日期值复用解析结果、只排序一次。核对阶段用一次联接遍历锁定 ID，保留输入位置，校验全部原文，包括此次总结模型没有选中的部分。原文缺失或改变仍终止。校验在异常路径也及时释放游标。[积压总结](../news_summaries.py) · [回归](../tests/test_news_summaries.py)
- 导航统计主题更新时，只检查有无未读和新进展。主题列表一次汇总匹配数量、未读数量和最近时间，批量查各主题最近任务。详情从此次冻结的未读集合得出计数，并一次查回本页新闻的跨主题归属。设置页组装各功能的可选模型时，同一个 Codex 目录只读取一次，各功能仍保有独立选择。[主题查询](../topic_tracking.py) · [模型目录](../nr/preferences.py) · [模型设置回归](../tests/test_model_settings.py)

<details>
<summary>复测样本的组成与调用入口</summary>

从 1 至 24,000 为新闻编号，按编号模 3 分配 Reuters、Bloomberg 和 X，每 4 条保留 1 条未读。编号模 10 为 1 的进入待看，为 2 的进入已看完。每 3 条存 1 条正文，以 28 天为周期分配发布日期。给前 6,000 条新闻按模 3 分组，每组归到 12 个主题中的 4 个。想法使用 2,400 个独立条目，每条正文为 4,000 个字符。

读取入口为 `GET /api/nav-summary`、`/api/news`、`/api/sources`、`/api/search`、`/api/ideas`。列表启用分类计数，来源同时请求目录和分组，搜索词为 `marker`。总结测 `snapshot` 与 `Service.verify_sources`，主题测 `Service.listing` 与 `detail(limit=40)`。写入测 `POST /api/news/mark-all-read` 与 `/api/news/clear-read-later`。用隔离数据库、Flask 测试客户端、Python 单调计时器和 SQLite `set_trace_callback` 可复测各项。首次确认与批量看完在请求前恢复原始状态，重放确认复用同一预览。[阅读查询测试](../tests/test_reading_queries.py) · [待看状态测试](../tests/test_read_later_states.py)

</details>

同一份主样式表从 171,872 字节减到 162,317 字节。按应用的 gzip 级别 6 压缩后，从 31,826 字节减到 30,278 字节。[静态响应实现](../static_delivery.py)

## 状态机清单

共识别 63 组状态流程，覆盖阅读、采集、主题、报告、对话和运行环境。每行列出一组相关的触发条件、状态和持有者。代码中的状态值使用等宽文本，其余转移用产品语言描述。数据库字段、时间、令牌或多个标记共同决定下一步的流程也列入。同一种弹窗或列表在不同页面的实例合列。浏览器、SQLite、外部站点和模型内部的实现位于本次边界之外。

正文翻译线程启动时在数据库写事务外读取本进程的身份，同一线程领取的任务复用这次结果。写回先核对领取号，再检查新闻版本。仍由本次领取、但新闻已换版的任务会记为中断，用户可对当前版本重新翻译。

```mermaid
stateDiagram-v2
    [*] --> pending: 首次请求
    pending --> running: 领取并保存进程和领取号
    running --> running: 重复请求沿用本次执行
    running --> success: 当前领取和缓存版本有效
    running --> failed: 执行失败、新闻换版或恢复时发现中断
    failed --> pending: 用户重试
    success --> pending: 重新翻译
    pending --> canceled: 移出待看队列
```

### 阅读与本地写入

| 流程与归属 | 转移、触发和恢复条件 | 定位 |
| --- | --- | --- |
| 新闻列表、搜索与翻页 · 浏览器／主库 | 初载 → 当前结果 → 追加或重载。来源、日期、搜索词和分类变化开启新请求。批次边界限制本轮可见新闻，分类修订参与刷新，迟到响应不能覆盖新视图。 | [列表](../static/app.js) · [查询](../news_query.py) |
| 列表首屏预览与续页 · 浏览器 | 返回范围时，可先显示 30 秒内且字段版本匹配的首屏缓存。真实请求完成后替换，预览期间暂停自动标读。新闻及想法按滚动续页，失败保留已有内容，等待重试。 | [列表预览与分页](../static/app.js) · [组件约定](design-token-mapping.md) |
| 已浏览与阅读位置 · 浏览器／主库 | 打开条目、已曝光卡片在下滚时移出上边界，或在列表末尾停留 5 秒，都会写入首次 `read_at`。添加重要、收藏或稍后看也确认阅读。离开视图取消待执行的阅读计时，列表末尾与新批次有独立确认。阅读位置按 scope 保存，回到列表时重新验证 URL 可见性。 | [曝光与选中](../static/app.js) · [写入与检查点](../nr/read_state.py) |
| 稍后再看 · 主库／界面派生 | `idle → pending → running → ready → done`。排队可取消，抓取失败可重试，已看完可重新加入。历史版本缺正文显示 `unavailable`。同时检查待看意愿、完成时间、正文就绪和作业状态，后台预抓取独立于用户意愿。批量看完只处理当前范围的待看条目，同事务取消待执行作业。 | [七种界面状态](../static/read-later.js) · [写入](../nr/read_state.py) |
| 收藏、重要与乐观更新 · 浏览器／主库 | 用户切换 → 立即展示 → 按条目串行提交。成功确认，失败回滚仍属该请求的字段。连续点击合并到最后意图，旧列表响应按字段版本合并。已浏览批量写入另有待发送、在途和后续批次。 | [ItemStateQueue 与 ReadBatchWriter](../static/item-state.js) |
| 全部标已浏览 · 主库 | 预览冻结 ID → 30 分钟内确认 → 仅更新仍存在的 ID。重复确认可重放，过期需重新预览。筛选范围和新到条目只在制作预览时判定。 | [预览与确认](../nr/read_state.py) |
| 同链接新闻与正文版本 · 主库 | 首见建立身份。重复标题去重，标题变更留下独立条目及历史快照。活动版本读取 URL 缓存，旧版本读取已冻结正文。来源撤销会使旧写入凭据失效。 | [身份](../news_identity.py) · [版本与视图](../news_versions.py) |
| 引用来源与阅读跳转 · 浏览器／主库 | 打开引用 → 按已归档身份及 URL 解析 → 可跳转、原文缺失或历史不可用。来源弹层的展开、选中与已读回写随当前阅读对象更新。 | [历史引用解析](../reader_sources.py) · [来源组件](../static/reader-sources.js) |
| 高亮及批注 · 主库／浏览器 | 选区 → 保存正文种类、哈希、偏移和上下文 → 原位有效或唯一重定位。找不到唯一位置时标为 `orphan`。已存高亮可改色、修改／清除批注、删除。新闻和报告共用锚定规则。 | [锚定](../nr/highlights.py) · [选区与操作](../static/reader-highlights.js) |
| 新闻想法与独立编辑器 · 主库／浏览器 | 新建或打开 → 编辑草稿 → 发布、保存失败重试或放弃。删除需确认。新闻笔记条目与按 URL 汇总的历史笔记保持同步，独立想法另有自己的 ID 和编辑器生命周期。 | [新闻笔记](../static/research-notes.js) · [独立想法](../static/standalone-ideas.js) · [持久化](../nr/ideas.py) |
| Markdown 编辑器 · 浏览器 | 按需装载模块 → 挂载选中草稿 → 编辑、撤销或重做 → 保存基线／销毁视图。切换对象时保留各自草稿，过期装载结果丢弃，加载失败可重试。 | [编辑器加载与草稿](../static/standalone-ideas.js) · [编辑事务](../frontend/idea-markdown-editor.js) |
| 来源永久删除 · 主库／会话库／文件 | 预览影响 → 核验来源与条目 → 暂移相关文件 → 事务提交与清理，异常则恢复移出的文件。墓碑和缓存版本阻止被删除新闻随迟到工作复活。 | [删除计划与文件暂存](../source_deletion.py) · [接口](../nr/preferences.py) |
| X 账户与订阅 · 主库／浏览器 | 编辑、检测、保存、退订或连历史删除。保存用修订号排除过时面板。退订撤销相应的待处理来源，删除历史另外使用来源删除流程。 | [账户与修订号](../x_accounts.py) · [设置控件](../static/x-account-settings.js) |

### 采集、正文与分类

| 流程与归属 | 转移、触发和恢复条件 | 定位 |
| --- | --- | --- |
| 采集排期与手动启动 · 主库／时钟 | 启用后检查每日和交易日时段 → 建立唯一时段任务 → 唤醒执行。已存在的时段或活动批次复用，关闭排期阻止后续自动触发。 | [采集排期](../collection_schedule.py) · [批次协调](../news_collection.py) |
| 采集批次与各来源 · 主库 | 批次 `pending → running → done / partial / failed`，尚有未完成来源时可回到 `pending`。来源独立领取、成功、失败或撤销，来源冷却与批次租约分别控制下次尝试。 | [领取、续租及结批](../news_collection.py) · [账户撤销](../x_accounts.py) |
| 来源适配器的请求与恢复 · 子进程／浏览器 | RSS 单次请求与正文读取共用期限。Reuters、Ars 和 TechCrunch 各自区分暂时性错误、限流、需要登录或访问验证、永久错误和有效正文，按本来源的等待与次数上限退出，再交给外层作业。 | [RSS](../collection/adapters/rss-feed.md) · [Reuters](../collection/adapters/reuters-section/README.md) · [Ars](../collection/adapters/ars-home/README.md) · [TechCrunch](../collection/adapters/techcrunch/README.md) |
| 单条采集与入库前翻译 · 主库 | `pending → running → ready → done`。暂时失败进入 `retry_wait`，用尽次数后隔离为 `failed`。过租重新领取，按身份或墓碑终止为 `duplicate / deleted`。备用翻译按配置和错误条件切换。 | [条目队列](../news_collection.py) · [标题与摘要翻译](../collection_translation.py) · [重复处理](../news_versions.py) |
| 发布到新闻库 · 主库 | 翻译就绪的条目可分批发布。批次抓取已经结束时，`publication_status` 仍可为 `pending`。发布成功落下边界与时间，失败记录错误，可单独重试。 | [发布及入库](../news_collection.py) |
| 采集异常与环境检查 · 主库／浏览器 | 异常发生 → 显示待查看 → 按具体异常标识确认。新失败可再次提示，历史热力图保留。环境与 X 登录检测另行保存结果，重新检测浏览器能让先前的登录结果变为待复查。 | [异常记录](../news_collection.py) · [环境探测](../collection_environment.py) · [环境面板](../static/collection-environment.js) |
| 正文抓取 · 主库／子进程 | 等待 → 占有任务 → 成功缓存、暂时失败延后或最终失败。排队可撤销。领取时记录进程号、启动时间和唯一领取号。写回时核对领取号和新闻版本。写库中断后，线程在下次领取前按已用尝试次数安排重试或结束任务。 | [正文队列](../nr/details.py) · [适配及错误分类](../nr/article_fetch.py) |
| 正文翻译与重新翻译 · 主库／模型 | 排队 → 领取 → 成功或失败。同 URL 的重复请求合并。新闻换版时，仅将原领取号仍匹配的任务标为 `AI_INTERRUPTED`，清空执行者与领取号。写回事务失败后，线程在下一轮领取前恢复中断任务，同一进程重启线程时也会恢复。两个队列都有积压时轮流领取。旧库无所有者、原进程已退出或 PID 被复用时同样可恢复，其他活进程的任务继续执行。重新翻译成功前保留原有译文。 | [翻译任务](../nr/details.py) · [中断及并发回归](../tests/test_opencli_details.py) |
| 翻译服务回退 · 进程／模型 | 依据来源决定正文翻译或结构化精读 → 首选服务 → 允许时切换其他服务和配置的本机运行时 → 校验译文、记录成功来源或汇总失败。单次尝试与上一行的持久化作业各有重试边界。 | [正文翻译路由](../nr/details.py) · [结果校验](../llm_client.py) · [采集翻译](../collection_translation.py) |
| 媒体缓存 · 文件／主库 | 正文中的媒体引用 → 下载、校验、写入本地或回退展示。删除来源时辨识共享引用，暂存与恢复受删除事务约束。 | [抓取与媒体处理](../nr/article_fetch.py) · [文件引用清理](../source_deletion.py) |
| 单篇新闻分类 · 主库 | 待分类 → 领取中 → 有效类别或失败／等待重试。标题指纹、规则版本和租约决定能否提交。标题或规则变化后旧结果失效。已读范围可改变可领取集合。 | [队列与匹配](../news_classification.py) |
| 决策服务并发与回退 · 进程 | 获得许可 → 成功放宽并发或限流后冷却 → 试探恢复。主服务不可用时可切备用服务，参数变化更新代次，旧请求结果不能改写新代次的控制状态。分类和主题匹配共享此约束。 | [AdaptiveConcurrency、DecisionLane](../news_classification.py) |
| 分类进度与任务异常 · 主库／浏览器 | 首批失败或在途工作 → 建立并维护进度成员 → 结束或因范围变化换批。错误通过触发器生成通知。按观察到的通知 ID 忽略，后来产生的新错误仍可见。 | [批次同步](../news_classification.py) · [触发器](../task_notices.py) · [跨功能进度](../task_progress.py) |
| 交易日历 · 文件／时钟 | 从内置数据、缓存和覆盖文件解析年份。先前结果不足时进入检查，解析成功替换缓存，失败按期限重试。日历未就绪会影响排期，个人提醒可保持等待。 | [缓存与重试](../trading_calendar.py) · [离线读取](../trading_calendar_data.py) |

### 主题研究与历史工作台

| 流程与归属 | 转移、触发和恢复条件 | 定位 |
| --- | --- | --- |
| 主题建档 · 主库 | `defining → draft → initializing → ready`。定义讨论可多轮修订，确认草稿后初始化。单独的 `archived_at` 控制归档、停止检查与恢复，重新启用使用新的采集边界。 | [主题服务](../topic_tracking.py) · [主题面板](../static/topic-panel.js) |
| 定义、讨论、初始化、精简作业 · 主库 | `pending → running → done / failed / cancelled`。同主题的活动工作受互斥限制，过期研究执行标为中断，可显式重试。规则与配置随作业冻结。 | [研究作业](../topic_tracking.py) |
| 新闻匹配与里程碑消费 · 主库 | 每条新闻、每个主题分别待检 → 领取 → 匹配或未匹配 → 匹配结果待消费／已消费。里程碑另领任务、可退避重试，归档或修订阻止旧任务提交。 | [匹配与里程碑队列](../topic_tracking.py) · [进度投影](../task_progress.py) |
| 主题时间线精简 · 主库 | 生出 `preview` → `discarded` 或 `applied`。符合条件的最近已应用版本可转 `restored`。预览和旧版本带修订号，成功精简后生效的冷却时间保存在库中。 | [预览与版本操作](../topic_tracking.py) |
| 主题新闻的“新”、未读与跨主题归属 · 主库／浏览器 | 新匹配 → 用户可见停留 → 将这次快照捕获的未读 ID 写入全局已浏览，再按观察时刻确认主题进展。后来匹配的新闻保留，新进展与全局已浏览使用独立凭据。同一条新闻可属于多个主题。 | [主题状态与详情](../topic_tracking.py) · [主题面板](../static/topic-panel.js) |
| 旧手动追踪 · 主库 | 符合规则或手动加入 → 可见、隐藏或恢复。更改追踪规则可重新回填。保留手工加入／隐藏意图与匹配来源，防止回填覆盖用户操作。 | [追踪接口](../nr/tracked_topics.py) · [规则](../nr/tracked_rules.py) |
| 旧复盘、提醒、市场标签 · 主库 | 复盘日期使活动链从进行中转为待复盘，可继续观察、完成或新开后继链。关联新闻提醒在 `active / done / dismissed` 之间按操作变动。市场标签有合并、删除与置顶，影响已有新闻和市场笔记。 | [复盘与后继](../nr/reviews.py) · [提醒](../nr/reminders.py) · [市场标签](../nr/market.py) |

### 积压总结与定期报告

| 流程与归属 | 转移、触发和恢复条件 | 定位 |
| --- | --- | --- |
| 积压总结的材料预览 · 主库 | 冻结范围、原文、数据库与模型选择 → 15 分钟内确认、放弃或过期。相同请求可重放。确认时再核对数据库身份、材料及配置，避免生成与预览不同的总结。 | [预览协议](../news_summaries.py) · [材料范围](../news_summary_selection.py) |
| 积压总结的执行与取消 · 主库／子进程 | `pending → generating → checking → completed`，也可失败或取消。库的唯一身份、进程及启动身份用来识别中断。最终核对、归档与应标记条目的阅读状态在事务内提交。 | [总结服务](../news_summaries.py) · [界面进度](../static/summary-panel.js) |
| 定期报告排期 · 主库／时钟 | 启用、暂停、恢复 → 到期建立版次或补排。过期的盘中版可跳过。手动版与试生成有独立版次键。时间窗口设置保存生效历史。 | [版次与窗口](../report_schedule.py) · [调度与暂停](../periodic_reports.py) |
| 定期报告作业 · 主库／子进程 | `pending → running → done / skipped / failed`。过租、可重试错误和手工重试决定重新排期，租约心跳保护长任务。数据库令牌、版次和并发限额约束提交。 | [报告作业](../periodic_reports.py) |
| 报告材料与试生成 · 主库 | 等待材料 → 捕获新快照或复用冻结快照 → 绑定到版次，符合条件时可清理。手动请求、试生成和对比时可选择材料，其他任务仍依赖的共享快照有独立保留规则。月报还会冻结补充材料。 | [材料与对比](../periodic_reports.py) · [月报补充](../report_monthly.py) |
| 报告生成与校验 · 主库／模型 | 材料分块 → 生成 → 校验来源编号、覆盖及结构 → 通过或局部修复。可复用的步骤保存检查点，失败会按错误类型进入报告作业的重试或终态。 | [生成与修复](../report_generation.py) · [模型执行](../report_model.py) |
| 长报告工具工作区 · 持久化检查点／进程 | 批次审阅 → 覆盖完整后锁定提纲 → 逐章撰写 → 阅读草稿及复核 → 接收成稿。修改前序材料会使依赖它的计划或草稿失效。再次执行可以从有效检查点继续。 | [工作区及工具约束](../report_workspace.py) |
| 报告阅读、新报告与任务观察 · 主库／浏览器 | 发布完成 → 可读 → 用户完成阅读。新报告的已见进度、来源新闻是否已浏览、生成任务进度分别记录。观察器按打开的页面、可见性和当前请求决定轮询及更新。 | [完成阅读](../report_reader.py) · [报告面板](../static/report-panel.js) · [观察器](../static/schedule-observer.js) |

### 文章对话、个人助手与通知

| 流程与归属 | 转移、触发和恢复条件 | 定位 |
| --- | --- | --- |
| 新闻／报告 Agent 会话 · 会话库／目录 | 建立 → 活动 → 归档或超过有效期。库的作用域、条目和执行配置决定能否续接。到期清理避开活动作业并处理会话记录与运行目录，已写入想法的归档另行持久化。 | [会话及清理](../nr/agent_sessions.py) · [归档接口](../nr/news_chat.py) |
| 单轮 Agent 作业 · 会话库／子进程 | `queued → running → succeeded / failed`，停止时经 `stopping → stopped`，重启可转 `interrupted`。读取端也识别历史活动值 `pending / streaming`。有效终态事件、正常退出和未被取消共同决定发布答案与通知。 | [作业执行](../nr/agent_jobs.py) · [持久化](../nr/agent_sessions.py) |
| 原生会话与模型绑定 · 文件／运行时 | 新会话 → 保存原生运行时 ID → 同配置续接。上下文或模型改变、原生状态失效、单轮重试时，按绑定选择续接／重建。桥接层处理启动、工具事件、终态、超时和停止信号。 | [OAR 调用](../oar_client.py) · [桥接](../scripts/oar_bridge.mjs) · [模型选择](../static/agent-model-picker.js) |
| 模型工具调用与证据 · 进程／作业目录 | 工具开始时记录调用 ID，接到同一调用的结束事件后才报告完成。工具服务通过标准输入输出分派初始化、枚举与执行，研究工具可随任务写出所用来源。 | [工具开始与结束事件](../scripts/oar_tool_events.mjs) · [工具分派](../stdio_tools.py) · [来源记录](../deepseek_web_tools.py) |
| 对话面板与归档 · 浏览器／主库 | 发送、等待、停止、终态可重试。在途通过 SSE 更新，断线后轮询，切换条目会丢弃迟到事件。归档另走生成、校验、保存成想法的过程，失败可重新发起。 | [事件与轮询](../static/agent-panel.js) · [归档写入](../nr/news_chat.py) |
| 个人助手主线与排队提问 · 助手库／文件锁 | 首次发送建立唯一主线。`queued / running → done / failed / stopped`。提醒运行中可暂存一条带请求 ID、引文和模型选择的提问，允许撤回，空闲时优先晋升。重启识别中断。 | [发送／停止](../personal_assistant.py) · [串行调度](../personal_assistant_scheduler.py) |
| 助手草稿、引文与历史浏览 · 浏览器 | 草稿文字、引文及待确认请求保存在标签页会话中。发送后对照服务端快照确认或恢复草稿。查看旧消息时可加载更早一页，跟随最新与手动返回最新是独立状态。 | [草稿恢复与消息游标](../static/personal-assistant.js) |
| 个人提醒与定时执行 · 助手库／时钟 | 提醒可活动、暂停、结束、取消、失败或错过。按一次、重复周期或交易日排期。执行以提醒和时段去重，区分直接送达和调用模型。重试保存下次时间，执行期间被改期、暂停或删除则按修订号丢弃旧结果。 | [提醒规则](../personal_assistant_reminders.py) · [执行及恢复](../personal_assistant_scheduler.py) |
| 个人记忆与模型上下文 · 文件／助手库 | 记忆读取带修订号 → 核验引用的用户消息 → 加锁写入。过时修订不能覆盖新内容。执行配置按 epoch 绑定，原生缓存可压缩、失效或重建，重试保留原轮选择。 | [记忆工具](../personal_assistant_tools.py) · [运行时](../personal_assistant_runtime.py) · [上下文管理](../scripts/oar_assistant_context.mjs) |
| 回复提示与可见性确认 · 会话库／助手库／浏览器 | 回复成功产生未查看提示。目标回复进入可见阅读区域时按任务 ID 确认，也可主动忽略。旧确认不应清掉后来回复。后台标签、被遮盖内容和其他新闻库不会误确认。 | [文章通知](../agent_notifications.py) · [可见性](../static/agent-notifications.js) · [助手通知](../static/personal-assistant.js) |
| 浏览器推送授权与投递 · 浏览器／主库 | 合适的地址与浏览器能力 → 请求授权、订阅、按设备选择类型或退订。服务按事件游标排队 → 领取 → 送达、延后重试、过期或清除失效订阅。Service Worker 点击通知后定位目标。 | [设备与投递](../nr/browser_push.py) · [事件](../push_events.py) · [浏览器订阅](../static/browser-push.js) · [通知点击](../static/push-sw.js) |

### 界面协调、设置与运行环境

| 流程与归属 | 转移、触发和恢复条件 | 定位 |
| --- | --- | --- |
| 阅读工作区布局 · 浏览器 | 宽度、个人助手是否打开及可用列宽共同派生 `mobile / wide / alongside / compact`。侧栏临时折叠、用户长期偏好以及列表／详情单栏选择分别保存，断点变更重新计算。 | [布局](../static/workspace-layout.js) · [应用导航](../static/app.js) |
| 弹层与表单控件 · 浏览器 | 打开、键盘／指针定位、确认或放弃、返回焦点。共享下拉、确认框、日期选择和浮层有各自的临时值或锚点。移动端选区弹层还随选区、滚动、可视口与底部导航重新定位。 | [确认框](../static/confirm-dialog.js) · [下拉](../static/select-control.js) · [日历](../static/date-picker.js) · [锚定弹层](../static/anchored-popover.js) · [选区](../static/reader-highlights.js) |
| 主题、字号、快捷键与设置编辑 · 浏览器／设置文件 | 偏好载入后响应用户或系统主题变化。快捷键进入录制、冲突／确认、恢复默认。设置面板按功能持有草稿、保存中及错误状态，关闭或切换时核对当前编辑对象。 | [界面设置](../static/settings-panel.js) · [快捷键](../static/keyboard-shortcuts.js) · [启动偏好](../static/index.html) |
| 凭据、模型目录与连接检测 · 设置文件／凭据存储／浏览器 | 保存或删除凭据，选择运行时后加载模型、校验推理选项并测试连接。可用目录写入缓存，刷新失败时按缓存状态给出反馈。外部可执行文件、授权和模型可用性分别检测。 | [设置接口](../nr/preferences.py) · [目录缓存](../model_catalogs.py) · [连接检测](../connection_tests.py) |
| 任务、采集错误与报告观察控件 · 浏览器 | 收起、预览、固定、打开明细或关闭，有新错误时重新出现。可见性、焦点、任务是否在途决定轮询频率。确认绑定到打开时看到的错误或版次。 | [任务控件](../static/task-progress.js) · [来源异常](../static/upstream-errors.js) · [分类](../static/classification-progress.js) · [报告观察](../static/schedule-observer.js) |
| 启动及数据库升级 · 主库／进程 | 新库建表，旧库按列与迁移标记升级，再启动各后台工作。重复启动需要幂等，后台工作分别恢复属于自身领域的活动记录。助手存储在首次使用时创建。 | [启动装配](../nr/bootstrap.py) · [迁移及一次性标记](../database_schema.py) · [助手初始化](../personal_assistant.py) |
| 静态资源缓存与响应校验 · 服务进程／浏览器 | 相同文本资源可命中进程内压缩缓存，缓存按容量淘汰。请求的编码、验证标识和 Range 控制完整响应、条件响应及压缩，资源内容变化触发新的缓存键。 | [压缩缓存和条件响应](../static_delivery.py) |
| 启动器与私网访问 · 进程／文件锁 | 获取实例锁、识别已有服务、启动或接管重启、健康确认、关闭。区分自己启动的子进程和已有进程。私网地址发现、已存在转发、自建转发和退出回收另有所有权。 | [启动器](../launcher.py) · [访问与转发](../network_access.py) · [访问地址控件](../static/access-address.js) |
| 更新发现与确认 · 主库／进程／浏览器 | 每日检查、缓存检查结果、发现版本、用户确认已看。更新记录面板按展开状态加载、翻页，失败可重试。手动检查结果有 5 分钟缓存，安装确认令牌有效 10 分钟。点击安装前复查提交和工作区，过期或发生变化需重新检查。 | [检查及令牌](../nr/updates.py) · [更新面板](../static/update-panel.js) · [更新记录](../static/release-notes.js) |
| 安装、依赖切换与回退 · 进程／磁盘 | `validating → fetching → stopping_old → merging → starting_new → checking_health → healthy`。失败可进 `rolling_back → rolled_back / rollback_failed`。依赖先暂存、再激活，保留与代码匹配的回退目标。 | [更新执行](../updater.py) · [依赖准备与恢复](../dependency_update.py) |

## 轮询和来源筛选复测

浏览器同时打开清理前后的页面，使用同一隔离服务，保持入库批次固定，采样约 60 秒。空闲单页的采集状态请求均为 12 次，附带的新新闻计数从 12 次降到 0 次。两张可见标签页合计从 24 次降到 0 次。模拟分类进行中时，新新闻计数同样从 12 次降到 0 次，分类进度仍刷新 30 次。实际入库后，页面会按当前筛选显示新增条数，在另一页面标为已读后会再次修正提示。[到达、筛选和分页回归](../tests/ui/native-collection.spec.js)

在同一份 24,000 条新闻的数据库副本中比较导航统计，其中含 600 条视频和 4,800 条已读新闻。每种筛选先预热 3 次，再取 12 次查询的中位数。默认筛选从 9.78 ms 降至 8.58 ms，返回 19,200 条未读。隐藏 Reuters World 后从 91.04 ms 降至 8.09 ms，返回 12,800 条未读。两版每次均执行 3 条 SQL。隐藏来源时，原版每次调用 Python 视频判定 24,000 次、来源判定 19,200 次，完成回填后两项均为 0。另用 24,000 个与采集一致的 64 位十六进制新闻 ID 比较同一数据库的两个副本。各自执行 VACUUM 后，保存派生值及其索引的副本多占 5.98 MiB。[导航查询](../nr/reading.py) · [索引及回退视图](../schema.sql)

在相同数据库上采样分类进度。空队列的稳定查询前后都执行 11 条 SQL，写事务从 1 个降到 0 个。存在 51 条待分类新闻且批次成员稳定时，SQL 从 13 条降到 11 条，写事务同样从 1 个降到 0 个。成员或范围变化时仍在写事务中重新核对批次。回归测试令另一连接持有写锁，并将读连接的锁等待设为零，验证轮询仍能返回同一批次。[批次与并发回归](../tests/test_classification_batches.py)

在 6,000 条隔离新闻上，另一连接持有写锁时可以连续读取生成中和已完成的总结，并打开历史列表。测试在读连接上禁止写入，也禁止 SQLite 读取任务的 `snapshot_json` 列。旧库迁移时从快照提取条数、日期和公开范围。三种运行时的另一份 6,000 条变长材料均保留 2,960 条，新旧实现的完整预览逐字节相同。每种运行时各执行三次，预览选择耗时中位数从 73–76 ms 降至 31–32 ms。[状态与迁移测试](../tests/test_news_summaries.py) · [字节边界测试](../tests/test_news_summary_selection.py)

阅读器通过 `view=reader` 请求列表、状态、导航和详情。普通新闻详情减少 4 条旧模块查询。单条「稍后再看」保存直接返回该新闻版本的缓存结论。连续精读可以在前一项结束后立即开始，正文抓取间隔仍按单调时钟计时。[查询回归](../tests/test_reading_queries.py) · [队列调度](../tests/test_opencli_details.py) · [卡片交互](../tests/ui/card-actions.spec.js)

来源目录在空闲同步和窗口重新聚焦时复用。采集批次推进、保存设置或删除来源会使缓存失效。另一客户端删除旧批次的新闻时，最新批次号可能不变，导航计数同时返回的新闻总数能触发目录更新。[空闲与新批次](../tests/ui/native-collection.spec.js) · [跨客户端删除](../tests/ui/source-deletion.spec.js)

浏览器分批回收已保存的字段版本。回收时核对最早在途读取的版本、待保存的写入，以及已加载内容里的未读状态。2,000 条标读测试覆盖正常回收、未同步条目和两个旧响应倒序返回。分类进度的全局修订号使用 `updated_at` 单列索引取最大值。[状态队列测试](../tests/item_state.test.mjs) · [查询计划](../tests/test_classification_batches.py)

## 值得继续做的改造

| 优先级 | 具体成本 | 建议的第一步与验收条件 |
| --- | --- | --- |
| 2 · 多标签页的基础状态轮询 | 采集批次未前进时已跳过新新闻计数，分类批次稳定时进度查询只读。多个可见页面仍各自请求采集状态、分类和任务进度。 | 如继续在标签页间共享响应，需要覆盖换库、休眠恢复、另一页面变更设置和最后一个可见页面关闭的情况。[顶栏](../static/app.js) · [分类进度](../news_classification.py) · [任务观察](../static/task-progress.js) |
| 3 · 跨正文搜索 | 包含式搜索仍要遍历候选正文、版本快照和笔记。本样本耗时约 65 ms，是表中最慢的读取项。数据更大时值得单独压测。 | 在 2.4 万和 10 万条新闻上比较候选索引与现行结果。验收覆盖中文单字、双字、子串、通配字符、历史正文和来源永久删除，再决定是否维护额外全文索引。[搜索入口](../nr/reading.py) · [查询构造](../news_query.py) |
| 4 · 长时间阅读与前端重绘 | 列表部分更新仍重建整段 HTML，尚未测得特定设备上的帧耗时。 | 记录连续阅读 100、1,000 条后的堆大小和交互帧耗时。如测得重绘瓶颈，按条目更新，复测滚动位置、焦点和乐观回滚。[状态合并](../static/item-state.js) · [列表渲染](../static/app.js) |
| 开发验证 · 启动器夹具 | 启动器测试每次构造临时仓库后会完整复制工作区的 `node_modules`。本次在桌面同步目录的依赖副本上观察到复制等待，干净的离线安装可正常执行同一组测试。 | 给多个临时仓库复用经过验证的只读依赖种子，同时隔离测试中会替换的依赖目录，保留真实更新与回滚测试。[启动器夹具](../tests/test_launcher.py) |

## 验证记录

本轮在按锁文件离线安装依赖的干净副本中跑完全部 2,279 项 Python 测试。108 项 Node 单元测试、369 项采集适配器测试和 OpenCLI 发布记录校验均通过。浏览器回归两轮分别通过 246 项和 33 项，合计覆盖 259 个不同用例，包括各阅读主题、手机布局、搜索批量标读和来源删除。[阅读卡片](../tests/ui/card-actions.spec.js) · [批量标读](../tests/ui/mark-all-read.spec.js) · [旧库迁移](../tests/test_data_compatibility.py)

本轮四个任务包之前，`57cec78` 通过了当时全部 2,267 项 Python 测试。缺少 `cryptography` 的 Python 同样能收集全部测试，单独运行 HTTPS 握手组时跳过 3 项，安装该库后 3 项均通过。前端删减后运行 68 项浏览器回归，随后针对轮询、阅读、分类、任务进度和上游错误的 94 项浏览器回归也全部通过。[HTTPS 回归](../tests/test_https_client.py) · [阅读查询回归](../tests/test_reading_queries.py) · [采集实站记录](../collection/opencli-release.json)

| 验证 | 结果与范围 |
| --- | --- |
| 数据库和后端 | Python 全套 2,233 项通过，覆盖 185 项 HTTP 契约、旧库迁移、阅读写入、冻结材料、进程恢复和取消。专门验证了旧收藏取消后重启、PID 复用、同秒旧任务回写，以及来源删除后的批量操作。[契约](../tests/test_backend_architecture.py) · [旧库](../tests/test_data_compatibility.py) · [翻译作业](../tests/test_opencli_details.py) |
| JavaScript 与适配器 | Node 单元测试 106 项通过，7 个 Vitest 适配器文件的 369 项通过。Pi 的项目资源信任断言继续运行在原生 SDK 测试夹具中。[桥接测试](../tests/oar_bridge.test.mjs) · [适配器测试配置](../vitest.adapters.config.mjs) |
| 浏览器 | 全套 974 项中首轮 973 项通过。唯一失败来自旧断言，要求 320px 新闻选区工具栏两侧各留 8px。现行规范要求七个 44px 触控目标在 320px 贴边排列。同步断言后，含该用例的 212 项全过。最后对主题和阅读写入又分别复跑 105 项、42 项，均通过。这些复跑有重叠。[工具栏规范](design-token-mapping.md) · [修正用例](../tests/ui/v010.spec.js) · [多宽度回归](../tests/ui/reader-polish.spec.js) |
| 样式删除前后 | 在同一个隔离应用页面轮换基线及清理后的主样式表。390px 手机比较新闻列表、正文和设置目录，1440px 桌面比较新闻列表与正文分栏、设置页。每种布局覆盖浅色、深色、系统随浅、系统随深和墨水屏。等待内容加载完毕后比较 PNG 解码像素，25 对画面均完全一致。 |
| 采集实站 | 2026-12-01 至 12-02 在本机 Chrome Bridge 上重跑采集与正文。最终指纹 `c393008543b1…` 对应的 12 个来源和 9 类正文全部通过。发布记录由实站报告与离线回归生成，`npm run check:release` 校验通过。采集输入再变更时，发版前须重新验收。[验收步骤](opencli-integration.md#更新策略) · [仓内记录](../collection/opencli-release.json) |

两处并发测试也校准了等待条件。个人助手显示上一轮回复完成后，调度线程还可能持有工作锁。测试在推进模拟时钟或手工改记忆前等待调度器结束本轮工作。[提醒并发](../tests/test_personal_assistant_reminders.py) · [上下文恢复](../tests/test_oar_assistant.py)

翻译恢复复核后，Python 全套 2,238 项通过。一项测试在模型执行期间切换新闻版本。另一项让 SQLite 在最终写入时抛错，同一进程重启线程后通过重译接口取得新译文。另用第二个连接验证读取线程身份时可以取得写锁。浏览器相关 34 项通过，其中实际点击「重译全文」后，真实接口将中断任务重新排队，等待期间原有译文可读。[后台回归](../tests/test_opencli_details.py) · [按钮回归](../tests/ui/v002.spec.js)
