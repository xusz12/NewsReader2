# NR 后端开发地图

NR 使用一个 Flask 服务进程。启动入口是 `python3 app.py` 或现有启动器。应用工厂 `app.create_app()` 装配路由与服务，`nr/bootstrap.py` 负责数据库初始化、迁移和启动后台线程。正文抓取和模型执行按需调用本机 CLI。新增路由和保存到 SQLite 的业务规则直接放进对应功能模块。

性能基线、已清理的遗留代码、跨前后端的状态转移与后续改造见[应用代码与隐式状态机审计](application-audit.md)。

## 从功能定位代码

下表的模块位于 `nr/`，测试文件位于 `tests/`。从 URL 入手时，可以先在 [HTTP 路由清单](../tests/fixtures/backend-routes.txt) 找到处理函数，再用 `rg` 搜索函数名。

| 维护任务 | 实现及直接调用方 | 首选回归测试 |
| --- | --- | --- |
| 新闻列表、搜索、收藏、稍后读、阅读进度 | `reading.py` 负责查询，`read_state.py` 负责状态写入，`reader_items.py` 组装新闻和报告共用的阅读数据 | `test_feed_api.py`、`test_read_later_states.py` |
| 新闻推荐 | 根目录 `news_recommendations.py` 编译固定与学习规则、维护未浏览标题队列，`news_classification.Service` 共享判断请求，`nr/recommendations.py` 提供固定喜好、进度和重试接口。自动周期排期、重新学习草稿和版本回退由 `recommendation_learning.py` 管理，`recommendation_events.py` 关联报道，`recommendation_samples.py` 汇总事件及配对，`recommendation_rules.py` 校验规则与引用，`recommendation_calibration.py` 负责核验、原子切换、监测及撤回。列表和批量标读复用当前版本的推荐条件 | `test_recommendation_learning.py`、`test_recommendation_feedback.py`、`test_recommendation_calibration.py`、`test_runtime_tasks.py`、`test_news_recommendations.py`、`test_recommendation_retry.py`、`test_reading_queries.py`、`tests/ui/recommendations.spec.js`、`tests/ui/recommendation-learning.spec.js` |
| 高亮、重定位、批注 | `highlights.py` 负责各类正文的偏移、哈希与写入，新闻详情 `details.py` 和报告详情 `reports.py` 共用 | `test_highlights.py`、`test_report_reading.py` |
| 新闻想法、独立想法、历史趋势笔记 | `reading.py` 提供想法列表，`news_query.py` 选择当前页，`ideas.py` 读取历史 `market_trend_notes` 并处理现行想法的编辑。`edit_versions.py` 为独立想法与固定喜好提供跨端冲突检查 | `test_ideas_workbench.py`、`test_feed_api.py` |
| 自动主题研究 | `topics.py` 接入根目录的 `topic_tracking.py`，负责定义讨论、时间线和新报道匹配 | `test_topic_tracking.py` |
| 正文、图片、翻译、重试 | `article_fetch.py` 对接抓取命令、错误分类与媒体缓存，`details.py` 负责任务领取、持久化和详情响应 | `test_opencli_details.py`、`test_detail_api.py`、`test_article_fetch.py`、`test_translation_routing.py` |
| 新闻对话、归档、停止任务 | `news_chat.py` 提供问答提示词和共享的 `/chat/archive`，`agent_sessions.py` 管理异步问答会话及任务状态，`agent_jobs.py` 执行与终止任务 | `test_news_chat_api.py`、`test_agent_lifecycle.py`、`test_agent_conversation.py` |
| 浏览器通知、设备偏好、事件与投递 | `browser_push.py` 管理设备和投递，`push_transport.py` 检测 Python 推送库并在旧环境调用项目内的 Node 推送库。根目录 `push_events.py` 为完成回复保存事件，主库事务记录日报和采集批次 | `test_browser_push.py`、`test_agent_notifications.py`、`test_personal_assistant.py` |
| 个人助手提醒、到期执行、待发提问与送达 | 根目录 `personal_assistant_reminders.py` 负责北京时间排期与事务内变更，`personal_assistant_scheduler.py` 负责串行消费与重启恢复。定时轮可记录自身进展或结单，改期由用户聊天轮提交。`personal_assistant.py` 接入聊天、设置及原有回复通知。历史清理只删除提醒和执行记录，保留主对话消息及其 `job_reminders` 关联，后者记录提醒实际使用的 runtime。`bootstrap.Workbench.start()` 启动调度，首次使用才建立助手库。交易日历由 `trading_calendar_data.py` 离线读取 | `test_personal_assistant_reminders.py`、`test_personal_assistant.py`、`test_backend_architecture.py` |
| 提醒日历 | `GET /api/personal-assistant/reminders/calendar` 合并可见日期的执行记录和调度器排期。选中提醒后，`GET /api/personal-assistant/reminders/<id>` 按计划时间倒序分批读取送达正文和运行时，另行定位日历选中的执行记录。`personal_reminder_calendar.py` 为原始委托中的每条新闻、报告、对话或想法引文解析跳转目标，新闻按保存的网址和条目 ID 核对。原始用户消息可通过线程快照按消息 ID 定位 | `test_personal_assistant_reminders.py`、`tests/ui/reminder-calendar.spec.js` |
| 分类、采集、任务进度、积压总结、定期报告 | `tasks.py`、`summaries.py`、`reports.py` 提供接口。调度与生成在根目录同领域服务，实例由 `bootstrap.py` 装配 | `test_news_classification.py`、`test_news_collection.py`、`test_task_progress.py`、`test_news_summaries.py`、`test_periodic_reports.py` |
| 应用设置、路径、更新、启动 | `preferences.py` 与 `configuration.py` 处理配置，`database.py` 打开主库和会话库，`updates.py` 对接现有启动器、更新器 | `test_preferences_api.py`、`test_data_compatibility.py`、`test_updater.py`、`test_launcher.py` |
| 其他设备访问地址 | `updates.py` 的设置接口复用 `network_access.py` 的网络发现和实例核验，与启动终端共用地址排序 | `test_network_access.py`、`test_preferences_api.py`、`test_launcher_replacement.py` |

`Updates.start()` 在服务启动后按北京时间领取当日版本检查。主库 `application_update_checks` 按更新仓库保存检查日期、最近成功的稳定版本和已查看版本，各浏览器经 `/api/update/notice` 共享状态。后台检查、手动检查共用标签解析，只有手动检查会校验本地升级条件并签发安装凭据。

个人助手由 `personal_assistant.py` 管理独立锁与 SQLite 事务。`assistant_main_thread` 选定唯一主线，`message_quote_items` 按消息 ID 和顺序保存引文快照，`message_quotes` 保留首段以兼容旧版。`thread_models` 保存最近一轮的执行选择，供原轮重试使用。首次有效发送在同一写事务内建立主线、任务与消息。`assistant_reply_notice` 在回复成功提交时记录待看的任务 ID，`/api/personal-assistant/reply-notice` 查询提醒或按精确任务 ID 确认已读。主库按永久条目 ID 读取。`personal_assistant_tools.py` 检索正文、引文和标题，核验记忆所引用户消息。三种 runtime 的压缩能力及用量检查位于 `scripts/oar_assistant_context.mjs`，停止、超时与缓存重建由 `personal_assistant_runtime.py` 管理。回归入口为 `test_personal_assistant.py`、`test_oar_assistant.py`、`test_personal_assistant_runtime.py` 和 `test_agent_conversation.py`。迁移、备份与回退见[个人助手说明](personal-assistant.md)。修改共享阅读行为时同时检查新闻和报告。修改任务停止行为时同时检查 HTTP 状态、SQLite 记录和执行线程。

顶栏采集异常的查看状态保存在主库 `collection_alert_views`。`GET /api/error-stats` 的明细响应附带本次异常标识，`POST /api/error-stats/seen` 核对新闻库并在事务内确认已查看的异常。轻量统计返回待查看数量，当日错误统计与热力图沿用采集历史。

文章问答的 worker 仅在阶段变化时更新 `agent_jobs.progress`。取得有效终态且进程正常退出后，才在同一事务中写入任务答案、消息正文和通知。现有任务 SSE 及单任务 GET 的 `?updates=1` 返回同一组轻量字段，仅成功终态附带 `answer_text`。新闻与报告共用这套机制。

## 新增与拆分约定

1. 从一个用户动作定位数据、调用方和领域测试。路由、校验、查询与序列化通常放在同一功能文件，仅在有独立生命周期、多个真实调用方或可独立验证的行为时拆分。用可搜索的领域名、类型和测试表达意图，在上表登记新模块的入口、调用方和回归文件。评估拆分成本时，记录实际需整读的文件和按符号查阅的函数、测试。
2. 工厂通过 `register(app, ...)` 注册路由并注入依赖。数据库路径、锁、线程、队列、会话和缓存归所属服务实例。根目录业务模块保持独立，由 `nr/` 单向导入。`app.py` 和 `launcher.py` 分别承担装配和启动职责。[分层与装配回归](../tests/test_backend_architecture.py)
3. 替换功能时核对界面、后台任务和公开接口的调用方，说明哪些历史记录留在原库、哪些仍可从现有入口只读查看。随功能退役清理旧路由、旧写入以及仅为旧功能服务的常用查询，更新路由清单、契约测试和发布说明。[接口退役实例](application-audit.md#2026-12-02-下线的旧接口)
4. 一次性回填与完成标记在同一事务提交。随回填新增的列可作为标记，已有结构上的回填使用迁移记录。互斥状态由数据库约束或触发器保证。用旧库副本走完「升级 → 用户修改或撤销 → 再次启动」，核对状态和时间戳。[数据兼容约定](data-compatibility.md)
5. 一次操作在同一连接中读写关联数据，由发起层统一提交或回滚。需要提前取得写锁时，将 `BEGIN IMMEDIATE` 放在负责异常回滚的事务上下文中，子操作沿用已有事务。应用自管且有并发读写的 SQLite 文件库在初始化时开启 WAL。
6. 空队列和稳定的进度轮询只读本地状态。有候选任务时才进入短写事务复核并领取，查钥匙串、访问网络和调用模型都放在领取任务的锁外。写回时核对领取号，输入可变时也核对版本。验证重复请求、取消、写入中断与重启后的重试。
7. 列表、预览和批量操作共用服务端筛选条件。「全部」在预览时冻结完整命中集合，确认时只处理其中仍存在的记录。「全部看完」还须核对条目仍在待看队列。回归覆盖未加载的下一页、确认期间的增删和重复点击。[批量阅读回归](../tests/test_reading_queries.py)
8. 列表按页读取展示字段，批量核对使用集合查询。高频筛选使用可走索引的 SQL 条件或入库时预计算的字段，将逐行 Python 回调限于尚未回填的记录。在相同数据、查询和预热条件下，对照返回结果、耗时及 SQL 或请求次数。
9. 续页只追加新卡片，保留焦点和滚动位置。按数据变化刷新，复用保存接口的返回值。随浏览增长的状态容器设回收水位或容量上限，保留在途读写需要的记录。各面板合并新闻状态时，在请求前取得 `beginStateRead()` 句柄，用 `reconcile()` 合并并在 `finally` 中调用 `finish()`。[阅读状态队列](../static/item-state.js)
10. 打开设置时从本地读取配置和模型目录，用户主动刷新目录时才联网。Python 用 `urllib` 访问公网 HTTPS 时复用 `https_client.urlopen()` 或 `https_client.verified_context()`。创建客户端、数据库连接或游标的一方负责在成功、异常和提前返回时释放资源。[HTTPS 公共入口](../https_client.py)
11. 结构移动与行为、性能调整分开提交。优先在已有领域测试中从实际入口复现争锁、乱序或写入中断。测试夹具隔离数据库与钥匙串账户，为新增的进程缓存和环境变量设置独立初值，用例结束后还原。先跑领域及直接调用方测试，后端代码交付前运行架构、相关集成和全量回归。
12. 生产安装只引入运行依赖，构建与测试工具归开发依赖。编辑器源代码或依赖变更时才重新构建。采集实站验收的输入指纹变化时重跑，指纹一致时按发布流程校验并复用已有记录。[发布流程](handoff/03-operations.md#发布与回退)
