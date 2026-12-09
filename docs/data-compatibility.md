# 原数据库与数据输入兼容

独立想法沿用原记录编号。自动保存首次创建时附带请求编号，同一次创建在断线后重试会返回已有记录。旧库升级时增加可空的 `request_id` 字段和唯一索引，保留历史标题、正文和更新时间。旧客户端仍可按原接口提交正文。

项目和版本管理独立，数据接口沿用原 News Reader。`parser.py`、`scanner.py` 沿用原项目基线。`v0.0.2` 增加 `article_note_entries` 表以保存多条想法，保留原 `article_notes` 聚合内容供旧版、搜索和想法列表读取。旧单条想法首次追加时自动转为评论，原内容与时间保留；旧客户端直接写入数据库的整体编辑仍可作为一条完整想法读取。当前 HTTP 客户端通过评论条目接口增删改想法。

研读评论另以 `article_note_metadata` 表保存作者、引用正文及原文／译文段落来源、Agent 归档摘要和会话 ID。原五列评论表及聚合文本保持兼容，删除评论的触发器同步清理元数据；重复启动不会改写已有内容和时间。旧版单独保存的 `【Chat 归档｜时间】` 评论可识别为 Agent，混合历史笔记不自动拆分或推定作者。

正文抓取队列启动时为旧库补上可空的 `worker_start` 和 `claim_id`，保留现有状态和尝试次数。旧任务只记录 PID 时，恢复操作会保留其他活进程的任务。新领取的任务同时记录进程启动时间和唯一领取号。

「稍后再看」同一条新闻只能处于待看或已看完其中一种状态。升级时，两个时间都有值的旧记录保留待看时间，清空看完时间。插入和更新时间戳时，数据库触发器拒绝两者同时非空的写入。[迁移回归](../tests/test_data_compatibility.py)

新闻列表按视频类型和子来源筛选。首次升级时，应用读取历史新闻的 URL 和来源，把派生值写入 `item_feed_keys`。表和索引占用额外的主库空间。新采集的新闻在入库事务中写好这两个值。旧工具仍可直接写原来的 `items` 表，触发器只将新增或变更的记录标为待计算。阅读器当次查询就按最新内容筛选，随后启动应用会补存这些值。删除新闻会同步删除对应记录。[迁移与旧工具回归](../tests/test_data_compatibility.py)

正文高亮继续使用 `article_highlights`，新增 `original` 类型供非推文原文使用。启动时按需扩展旧表约束，保留已有高亮 ID、颜色、批注及时间；重复启动不重建已升级的表。原文、译文、结论和要点分别保存定位信息，正文更新后沿用既有文本重新定位规则。

2026-11-12：高亮菜单增加红、绿、蓝，启动迁移同时检查颜色约束并加入 `red`；已有黄、绿、蓝、粉色记录完整保留，包含新闻与报告的定位、批注和时间。升级后的表不重复重建。

## 继续使用原数据库

原 `news_index.sqlite3` 可以直接打开，无需转换、导出或重建。数据库路径按以下顺序确定：

1. `NEWS_READER_DB_PATH` 环境变量。
2. `app_settings.json` 中的 `database.path`（也可在「设置 → 通用 → 数据库位置」选择）。
3. 已存在的项目父目录 `news_index.sqlite3`，兼容原安装布局。
4. 项目根目录下的 `news_index.sqlite3`，用于新安装。

本机原项目配置中的数据库是 `/Users/x/news-reader/news_index.sqlite3`。可以在项目目录这样启动：

```bash
NEWS_READER_DB_PATH='/Users/x/news-reader/news_index.sqlite3' ./启动NewsReader.command
```

也可以在新项目设置中选择这个文件，保存后重启。使用原库副本时，只需选择副本路径。路径由环境变量指定时，设置页会显示该状态。

新闻 ID、已读、重要、稍后再看、收藏、新闻想法、独立想法、原文和中文精读缓存沿用原数据。旧库首次增加 `favorite_at` 列时会把 `bookmarked` 映射为收藏时间。已有该列的库使用现有收藏值，取消收藏后再次启动也会保持取消。

2026-12-02 下线市场工作台、判断复盘链、单篇提醒、手动追踪、同步问答及助手会话列表的 44 项 HTTP 路由。升级保留 `market_*`、`article_market_tags`、`review_*`、`news_reminders`、`tracked_*` 及助手会话和消息表。想法页直接读取 `market_trend_notes`，包括带旧唯一索引的表。历史笔记展示原日期、看多／看空方向和正文，优先使用保存的标签显示名，缺少标签定义时显示原标签键。[兼容回归](../tests/test_ideas_workbench.py)

## 沿用原数据输入

默认目录仍为：

```text
/Users/x/Library/Mobile Documents/iCloud~md~obsidian/Documents/DailyNews
```

继续递归扫描 `dailyFreshNews_*.md`，包括 `2026年5月/` 等子目录。原采集脚本、文件名称和 Markdown 段落格式无需调整。

同目录存在同名 `dailyFreshNews_YYYY-MM-DD.newsreader.json` 时，使用 `newsreader.daily.v1` 结构化数据；缺少 sidecar 时解析 Markdown，sidecar 无效时回退到 Markdown。JSON 仍以对应 Markdown 文件作为扫描入口。

`NEWS_READER_DAILY_NEWS_DIR` 继续覆盖输入目录。Markdown 或 sidecar 更新都会触发增量导入，日期和 URL 相同的新闻沿用相同 ID，从而保留原有状态和想法。读取和扫描不会修改输入文件。

## 验证

`tests/test_data_compatibility.py` 覆盖旧表结构启动、旧收藏标记、历史状态／想法／缓存保留，以及 Markdown、JSON 和 JSON 异常回退后的重复增量导入。`tests/test_settings.py` 覆盖原路径优先级和输入目录参数。

2026-10-15 使用本机原数据库的只读备份进行了验证：原库包含 28,527 条新闻；扫描原 DailyNews 的 162 个文件（110 个有效 sidecar、52 个纯 Markdown）后，临时副本增量至 28,785 条新闻。28,443 条阅读状态、102 条新闻想法、2 条独立／板块想法、1,270 条原文缓存、1,155 条中文精读、19 条划线及其他历史记录的内容校验均未变化，数据库完整性检查通过。验证未修改真实原库，也未将新项目的运行配置切换到原库。
