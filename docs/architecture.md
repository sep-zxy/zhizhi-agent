# 知枝 Web 系统架构规范（Engineering Architecture）

本文档是 `docs/specs/zhizhi-web-architecture-v1.html` 的工程落地索引，定义各包职责边界与核心能力缝隙（Capability Seam）。

## 1. 五层架构与包映射

| 架构层 | 对应包 / 应用 | 核心职责 |
| :--- | :--- | :--- |
| **L1 展示与多页情境层** | `apps/web` + `packages/client/core` | 6 个预设情境独立页（问答/搜索/来源/Wiki/地图雷达/独立错题）、页内受控卡片槽 + Pin 钉住、零 DOM 状态与 SSE 客户端 |
| **L2 接入与多租户鉴权层** | `apps/server` | Hono HTTP + SSE 协议网关、JWT/PAT 鉴权中间件、`TenantContext(userId)` 注入，组装 Wiki 与题库服务、后台任务和 Agent 工具；Git 与本地文件上传入口分别校验仅限 `git:ingest` / `text:ingest` 的 PAT |
| **L3-A Agent 主循环层** | `packages/agent/runtime` | 封装 `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`；按 UI 开关动态裁剪 Tool 白名单；桥接 SSE 与 `canvas_op` |
| **L3-B 公共能力与插槽解析层** | `packages/capabilities/*` + `packages/ingest/*` | 公共能力包 `cap-mcp-client`、`cap-asr`、`cap-media-frames`、`cap-embedding`。可拆卸 `SourcePlugin` 注册表（含进程内插件 `plugin-douyin`、`plugin-local-file`）、通用 `ingest-pipeline` 与 `StandardMarkdown` 校验 |
| **L3 Wiki 业务域** | `packages/domain/wiki`（`@zhizhi/domain-wiki`） | 三类知识卡、Markdown 正文与历史版本、主题扉页、四类有向边、整卡混合检索、查重、两步合卡与拆卡、按需巡检及后台摘要和连边。由 L2 的 22 个受保护 `/api/v1/wiki/*` 路由调用 |
| **L3 知返题库业务域** | `packages/domain/quiz`（`@zhizhi/domain-quiz`） | 异步出题、手动生成、抽题、单选和多选判分、独立错题本及每卡统计。由受保护的 `/api/v1/quiz`、`/api/v1/wrong-book` 和对话出题工具调用 |
| **L4 基础设施与存储层** | `packages/infra/{db,storage,jobs}` | Drizzle ORM（PGlite / PostgreSQL 双驱动、pgvector、租户上下文）、对象存储接口与 LocalFs 实现、基于 `async_jobs` 表的持久化队列 |
| **共享契约层** | `packages/shared/{brand,errors,contracts}` | 品牌 ID、结构化 `ZhizhiError` 和 Wiki 等跨端 Zod 契约（零外部业务依赖，Host 与 Client 共用） |

## 2. 核心设计铁律（ADR 摘要）

1. **ADR-01 原生多人隔离**：所有数据表与对象键强绑定 `user_id`，本地单人通过默认单账号复用同一套底座。
2. **ADR-02 插槽式来源插件**：抖音解析在服务端进程内运行，无需独立容器；保留外部 MCP Server 扩展缝隙，卸载任一插件不阻断主干运行。
3. **ADR-03 统一 Markdown 中间层 + AI 子循环**：原始输入禁止直入主循环。解析子循环先将输入转为通过 `StandardMarkdownSchema` 校验的文档；一般采集由异步 Worker 执行，Git 采集走下述请求内处理路径。
4. **ADR-04 Git 与本地文件剥离原始素材**：`apps/collector-desktop/core` 通过本机 Git 只读提交对象，输出过滤预览，不发上传请求；桌面应用不调用 `apps/git-collector` 的 TypeScript CLI。服务端 `POST /api/v1/ingest/git-summary` 独立鉴权，在请求内调用子循环，不将输入写入 `async_jobs` 或对象存储，只保存校验后的标准 Markdown 和必要出处。`POST /api/v1/ingest/local-file` 使用独立 `text:ingest` PAT，将原始字节交给 `local_file` 插件在请求内解析为草稿（文本进入标准 Markdown，图片落入租户资产存储），同样不写入持久化任务队列；正式存卡仍由用户经 Wiki API 确认。
5. **ADR-05 统一问答入口 + 动态工具裁剪**：`kb_search`、`kb_browse_index` 和 `kb_read_card` 通过服务端注入的 `KbSearchProvider` 查库。`web_search` 保留联网入口。`draft_wiki_card`、`split_wiki_card` 和各类 `quiz_generate_*` 工具按每轮请求的 UI 开关裁剪。
6. **ADR-06 预设情境多页 + 页内有限调整**：按功能分页固定情境骨架，页内卡片槽仅允许白名单预设卡片，支持 Pin 钉住防覆写，记忆表按 `user_id × page_scene` 持久化。
7. **ADR-07 强绑定 1:N 题库与异步出题**：`card_questions` 按知识卡和版本关联选择题。Wiki 保存后异步投递新卡双题或改卡差量补题，两种处理器都检查用户的自动出题开关。改卡先过滤纯排版变动，再将实际文字差异与既有考点交给模型。差量补题按每卡 15 道总题数封顶，用户仍可手动继续出题。合卡时在事务中迁移题目、作答和错题，保留出题版本快照。
8. **ADR-08 独立错题本与每卡学习统计**：作答流水与错题状态在同一事务中更新。原题和变式题共用原错题条目，活跃错题连续答对两次自动归档，答错清零。抽题先选未做题，再选活跃错题，最后选最久未练的题。题目读取隐藏答案，作答结果返回解析。统计服务提供题目数、正确率、活跃错题数及最近练习时间。
9. **ADR-09 Wiki 整卡检索与维护**：卡片和主题各存一条可空的 1024 维向量。关键词、整卡向量和主题三路取候选，再用加权倒数排名融合。关键词路使用标题、简介和 `search_terms`，向量与主题路共同参与排序。检索最终命中的卡片才读取 Markdown 生成摘录。按需巡检读取索引，摘要润色和语义连边走队列。
10. **ADR-10 Wiki 正文以 Markdown 文件为准**：卡片正文、历史快照和主题导读分别保存在租户目录 `u/{userId}/wiki/` 的分类目录、`.history/` 和 `topics/`。三张 Wiki 索引表保存文件路径与索引字段。服务端启动时迁移旧库，文件写入成功后移除旧正文列。卡片主题归属同步更新数据库关联、卡片 YAML 和主题扉页目录。
11. **ADR-11 Wiki 分类与有向关系**：卡片分为实体、概念、操作三类。AI 合卡和拆卡草稿经结构校验与确定性 Markdown 渲染，再由用户确认。人工输入可使用自由 Markdown，保存时统一执行字数限制和正文双链同步。查重将达到阈值的同类卡视为合并候选。四类边为 `prerequisite`、`applies`、`contrast`、`supplement`，单卡读取按方向归入六组，`followups` 由前置边计算。

## 3. 桌面本机边界

`apps/collector-desktop` 将 React 界面打包进 Tauri。Rust 管理窗口、本机 SQLite、Git 和文件对话框。浮窗只有按块导入和窗口操作权限；收件箱、Git、上传队列和设置由主窗管理，浮窗只显示上传状态事件。文字与图片以 BLOB 保存在用户应用数据目录，共用本机存储预算；收件箱默认不经过服务端。开启自动上传后，Rust 将新收集的资料从收件箱读入有界上传队列，使用独立的会话 `text:ingest` PAT 发送到已保存并确认的 API 地址；单份超过 10 MiB 只保留本机，不做后台自动重发。Git 上传使用 Rust 持有的固定快照和会话 `git:ingest` PAT，只向已保存并确认的 API 地址发送。批量发送由用户主动启动并确认，不随预览、启动或定时触发。浏览器只在用户点击时打开配置的知枝页面，不携带资料或令牌。

## 4. 4 人并行开发切分

- **A 线（底座与 Wiki）**：`packages/infra/*`、`packages/domain/auth`、`packages/domain/wiki`
- **B 线（插槽与中间层）**：`packages/ingest/*`、外部 MCP 解析插件
- **C 线（桌面采集与知识地图）**：`apps/collector-desktop`、`packages/domain/graph-radar`
- **D 线（Agent、多页画布与题库错题）**：`packages/agent/*`、`packages/domain/quiz`、`packages/domain/memory`、`packages/client/core`、`apps/web`
