# 知枝 Web 系统架构规范（Engineering Architecture）

本文档是 `docs/specs/zhizhi-web-architecture-v1.html` 的工程落地索引，定义各包职责边界与核心能力缝隙（Capability Seam）。

## 1. 五层架构与包映射

| 架构层 | 对应包 / 应用 | 核心职责 |
| :--- | :--- | :--- |
| **L1 展示与多页情境层** | `apps/web` + `packages/client/core` | [草地阅读室](specs/zhizhi-meadow.html) 响应式导航、悬浮对话与收集、来源工作台、知识库、地图、搜索、错题本、任务与设置入口、页内受控卡片槽与 Pin、零 DOM API 客户端 |
| **L2 接入与多租户鉴权层** | `apps/server` | Hono HTTP + SSE 网关、租户上下文注入、来源上传与编辑、模型和 B 站凭证管理 |
| **L3-A Agent 主循环层** | `packages/agent/runtime` | 封装 Pi Agent、按 UI 开关裁剪工具、桥接 SSE 与 `canvas_op`、租户隔离的 JSONL 会话回放与压缩、注册并执行隔离子循环 |
| **L3-B 公共能力与插槽解析层** | `packages/capabilities/*` + `packages/ingest/*` | MCP、ASR、截帧与文档解析能力，抖音、B 站、网页、文本摘录和本地文档进程内插件，采集子循环分别保留原文、整篇导读与候选知识卡，执行 `StandardMarkdown` 校验 |
| **L3 Wiki 业务域** | `packages/domain/wiki`（`@zhizhi/domain-wiki`） | 三类知识卡、Markdown 正文与历史版本、主题扉页、四类有向边、整卡混合检索、查重、两步合卡与拆卡、按需巡检及后台摘要和连边。由 L2 的受保护 `/api/v1/wiki/*` 路由调用 |
| **L3 知返题库业务域** | `packages/domain/quiz`（`@zhizhi/domain-quiz`） | 异步出题、手动生成、抽题、单选和多选判分、独立错题本及每卡统计。由受保护的 `/api/v1/quiz`、`/api/v1/wrong-book` 和对话出题工具调用 |
| **L4 基础设施与存储层** | `packages/infra/{db,storage,jobs}` | Drizzle ORM（PGlite / PostgreSQL 双驱动、pgvector、租户上下文）、对象存储接口与 LocalFs 实现、基于 `async_jobs` 表的持久化队列 |
| **共享契约层** | `packages/shared/{brand,errors,contracts}` | 品牌 ID、结构化 `ZhizhiError` 和 Wiki 等跨端 Zod 契约（零外部业务依赖，Host 与 Client 共用） |

## 2. 核心设计铁律（ADR 摘要）

1. **ADR-01 原生多人隔离**：所有数据表与对象键强绑定 `user_id`，本地单人通过默认单账号复用同一套底座。
2. **ADR-02 插槽式来源插件**：视频、文档、文字摘录与公开网页解析在服务端进程内运行。网页采集只访问解析为公网 IPv4 的标准 HTTP(S) 地址，逐跳校验；登录页或网络受限时可直接粘贴正文。B 站优先取字幕，缺字幕时使用音频转写。Cloudflare Whisper 从来源提取术语提示，长音频按停顿切片并还原时间轴。具备时间戳和模型时，AI 阅读逐字稿后选择有讲解价值的字幕行，FFmpeg 从受控下载的本地视频取帧，导读与原文共用截图。本地文档通过 `DocumentParserProvider` 读取切片、页码或章节锚点与内嵌附件。插件注册表保留外部 MCP 扩展缝隙。
3. **ADR-03 统一 Markdown 中间层 + AI 子循环**：信源队列通过 `SubLoopRegistry` 调用 `ingest_to_cards`，在独立 Pi Agent 会话中查看全篇大纲、按需读取章节并查阅租户 Wiki 索引。默认制卡流程保留归档正文，按原顺序读取全部章节生成导读，再单独提炼候选卡。导读与草稿分别保存在来源的 `readingGuide` 和 `wikiCardDrafts` 字段，保存知识卡不会删除导读。来源目录与全局来源搜索通过 `/api/v1/sources/summaries` 在租户内检索标题、导读和原文，按页返回命中片段及分类计数。打开资料时通过 `/api/v1/sources/:id` 读取完整内容和待学关联。没有模型或未取得视频转写时，展示原文和提示。修改来源正文会清除旧导读。只有用户确认的卡片进入 Wiki。`wiki_card_split` 生成拆卡草稿及关系建议供预览。对话派发复用信源队列，主循环只接收处理回执。
4. **ADR-04 Git 剥离代码片段**：跨端采集器与子循环仅沉淀架构级抽象 Markdown，脱离原仓库代码快照。
5. **ADR-05 统一问答入口 + 动态工具裁剪**：`kb_search`、`kb_browse_index` 和 `kb_read_card` 通过服务端注入的 `KbSearchProvider` 查库。对话检索只返回候选，引用仅关联本轮读过且回答明确标注的知识卡。`web_search` 保留联网入口。`draft_wiki_card`、`dispatch_ingest_subloop`、`split_wiki_card` 和各类 `quiz_generate_*` 工具按每轮请求的 UI 开关裁剪。`/chat/turn` 在鉴权后回放当前租户会话的有效 JSONL 窗口，自动压缩追加摘要并保留历史原记录。
6. **ADR-06 预设情境多页 + 页内有限调整**：按功能分页固定情境骨架，页内卡片槽仅允许白名单预设卡片，支持 Pin 钉住防覆写，记忆表按 `user_id × page_scene` 持久化。
7. **ADR-07 强绑定 1:N 题库与异步出题**：`card_questions` 按知识卡和版本关联选择题。Wiki 保存后异步投递新卡双题或改卡差量补题，两种处理器都检查用户的自动出题开关。改卡先过滤纯排版变动，再将实际文字差异与既有考点交给模型。差量补题按每卡 15 道总题数封顶，用户仍可手动继续出题。合卡时在事务中迁移题目、作答和错题，保留出题版本快照。
8. **ADR-08 独立错题本与每卡学习统计**：作答流水与错题状态在同一事务中更新。原题和变式题共用原错题条目，活跃错题连续答对两次自动归档，答错清零。抽题先选未做题，再选活跃错题，最后选最久未练的题。题目读取隐藏答案，作答结果返回解析。统计服务提供题目数、正确率、活跃错题数及最近练习时间。
9. **ADR-09 Wiki 整卡检索与维护**：卡片和主题各存一条可空的 1024 维向量。关键词、整卡向量和主题三路取候选，再用加权倒数排名融合。关键词路使用标题、简介和 `search_terms`，按短语、全词覆盖和字段权重排序后再截取候选，向量与主题路共同参与排序。检索最终命中的卡片才读取 Markdown 生成摘录。按需巡检读取索引，摘要润色和语义连边走队列。
10. **ADR-10 Wiki 正文以 Markdown 文件为准**：卡片正文、历史快照和主题导读分别保存在租户目录 `u/{userId}/wiki/` 的分类目录、`.history/` 和 `topics/`。三张 Wiki 索引表保存文件路径与索引字段。服务端启动时迁移旧库，文件写入成功后移除旧正文列。卡片主题归属同步更新数据库关联、卡片 YAML 和主题扉页目录。
11. **ADR-11 Wiki 分类与有向关系**：卡片分为实体、概念、操作三类。AI 合卡和拆卡草稿经结构校验与确定性 Markdown 渲染，再由用户确认。人工输入可使用自由 Markdown，保存时统一执行字数限制和正文双链同步。查重将达到阈值的同类卡视为合并候选。四类边为 `prerequisite`、`applies`、`contrast`、`supplement`，单卡读取按方向归入六组，`followups` 由前置边计算。

12. **ADR-12 Wiki 主题管理**　新卡保存后使用资料整理模型在后台归类。用户点击整理触发一次增量处理，新主题反查历史卡，主题按子级到父级更新导读。变化、人工决定和批次进度分别持久化在 `wiki_topic_changes`、`wiki_topic_decisions` 与 `wiki_topic_runs`。结构调整、人工归属移除和手写导读替换须预览确认。父级展示和搜索包含子孙卡片，按编号去重。

## 3. 4 人并行开发切分

- **A 线（底座与 Wiki）**：`packages/infra/*`、`packages/domain/auth`、`packages/domain/wiki`
- **B 线（插槽与中间层）**：`packages/ingest/*`、外部 MCP 解析插件
- **C 线（Git 采集与知识地图）**：`apps/git-collector`、`packages/domain/graph-radar`
- **D 线（Agent、多页画布与题库错题）**：`packages/agent/*`、`packages/domain/quiz`、`packages/domain/memory`、`packages/client/core`、`apps/web`
