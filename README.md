# News Reader Workbench

本地新闻阅读与研究工作台，汇集媒体报道和你关注的 X 账号发布的帖子。桌面和手机都能阅读，进度、收藏和想法保存在运行服务的电脑上。

当前稳定版本：`v0.7.8`。[版本记录](CHANGELOG.md)

## 界面与功能

| 想做什么 | 怎么用 |
| --- | --- |
| [采集新闻](docs/native-collection.md) | 按时或手动采集，抓取结束后就绪新闻先入库；失败项单独重试。在「采集记录」按日期查看各来源的收录数量和错误。 |
| [筛选未读推荐](docs/handoff/01-product.md#未读标题推荐) | 在「采集与处理 → 新闻推荐」设置固定喜好和自动学习间隔。NR 在后台核验单项调整，依据不足时沿用原版。可查看和撤回自动调整，或从最近 90 天的样本手动重建草稿。 |
| [阅读与笔记](docs/reading-and-research.md#阅读与笔记) | 按来源或分类筛选，切换中英双语正文，划线写想法，或加入「稍后再看」。独立想法可添加标签、按标签筛选，也可递给个人助手。 |
| [研究单篇报道](docs/reading-and-research.md#新闻研究-agent) | 引用多段新闻或对话向 Pi、Codex、DSH 或 Antigravity 提问，把讨论结论保存到这篇新闻的想法中。 |
| [追踪事件](docs/reading-and-research.md#主题追踪) | 在「主题追踪」定义事件，沿时间线查看新收录的报道和重要进展。 |
| [整理积压新闻](docs/reading-and-research.md#积压新闻总结) | 在「新闻总结」预览未读范围，生成可回溯来源的报告，成功归档后标读。 |
| [阅读定期报告](docs/periodic-reports.md) | 在「日报」查看早报、午报、晚报、周报和月报，展开来源即可回到原文。可分别为日报和周月报设置模型，包括通过 Antigravity 使用 Gemini。 |
| [查看助手提醒](docs/personal-assistant.md) | 在「提醒日历」按日期查看排期、管理提醒，回看历次汇报和原始委托。 |
| [使用个人助手](docs/personal-assistant.md) | 点击顶栏最右侧入口或按 `Control+Q` 打开侧栏，引用新闻、报告和对话追问，复制或分享选中的消息，查看或修正长期记忆。也可约定定时提醒、会前准备或定期查进展。 |
| [接收浏览器通知](docs/browser-push.md) | 在「设置 → 通用 → 浏览器通知」为当前浏览器订阅日报、采集失败、个人助手和文章问答通知。 |

## 安装与启动

在 macOS 上准备 Git、Python 3.10+、Node.js 24+ 和 npm。首次安装时，在项目根目录运行以下命令。

```bash
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r requirements.txt
npm ci --ignore-scripts --omit=dev
npm run check:collection
./启动NewsReader.command
```

以后可直接在 Finder 中双击 `启动NewsReader.command`，默认会打开 `http://127.0.0.1:8080/`，可在此订阅本机通知。手机和 Mac 连接同一 Tailscale 尾网并启用尾网 HTTPS 证书后，默认启动器会复用或建立私有 HTTPS 入口。在「设置 → 通用 → 访问地址」复制完整网址，在手机上打开并订阅通知。[安装运行与维护](docs/handoff/03-operations.md#启动方式的区别) · [浏览器通知](docs/browser-push.md)

首次采集时，在服务所在电脑上连接 Chrome 的 OpenCLI 扩展，到「设置 → API 与运行环境 → 采集环境检查」确认连接。在「采集与处理」选择正文翻译服务，然后回到「采集排期」点击「立即采集」。浏览器来源需要 Chrome 保持运行，公开 RSS 可独立采集。[OpenCLI 安装与升级](docs/opencli-integration.md) · [分类与翻译设置](docs/reading-and-research.md#新闻分类与翻译)

## 数据与配置

- 在「设置 → 通用 → 数据库位置」选择已有的 SQLite 新闻库，保存本页并重启即可沿用阅读状态、收藏、想法和已缓存正文。[数据库选择顺序](docs/data-compatibility.md#继续使用原数据库)
- 应用设置保存在 `app_settings.json`，API 密钥可在系统钥匙串中保存。个人助手的讨论和记忆另存于 `personal-assistant/`，备份时一并保存。[数据备份](docs/handoff/04-data-migration.md#制作一致性备份) · [助手备份](docs/personal-assistant.md#备份与回退)
- 服务按北京时间每天检查稳定版本。发现新版后，在带红点的「设置 → 通用 → 版本与更新」查看，确认后开始下载。安装更新需通过启动器运行并保持 Git 分支干净。[升级与回退](docs/handoff/03-operations.md#发布与回退)
- 从 v0.6.10 在应用内升级后，即可在私有 HTTPS 或 Mac 本机地址启用浏览器通知。更新器会安装所需的推送依赖。[浏览器通知配置](docs/browser-push.md#配置私有-https)

## 开发与维护

运行测试或重新构建想法编辑器时，在项目虚拟环境执行 `python -m pip install -r requirements-dev.txt` 和 `npm ci --ignore-scripts --include=dev`。

| 任务 | 入口 |
| --- | --- |
| 接手项目，查配置或排障 | [项目交接总览](docs/handoff/README.md) · [环境变量](docs/handoff/03-operations.md#配置清单) |
| 修改后端功能，找对应测试 | [后端开发地图](docs/backend-development.md) |
| 修改界面或共享组件 | [设计规范](docs/design-guidelines.md) · [组件与 Token 映射](docs/design-token-mapping.md) |
| 运行 Python、OAR 和浏览器测试 | [测试命令与环境](docs/handoff/03-operations.md#开发与测试) |

使用示例新闻预览界面，可运行 `python3 tests/ui/server.py`，然后打开 `http://127.0.0.1:8765`。
