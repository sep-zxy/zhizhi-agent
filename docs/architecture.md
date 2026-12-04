# 知枝 Web 系统架构规范（Engineering Architecture）

本文档是 `docs/specs/zhizhi-web-architecture-v1.html` 的工程落地索引，定义各包职责边界与核心能力缝隙（Capability Seam）。

## 1. 五层架构与包映射

| 架构层 | 对应包 / 应用 | 核心职责 |
| :--- | :--- | :--- |
| **L1 展示与多页情境层** | `apps/web` + `packages/client/core` | 6 个预设情境独立页（问答/搜索/来源/Wiki/地图雷达/独立错题）、页内受控卡片槽 + Pin 钉住、零 DOM 状态与 SSE 客户端 |
| **L2 接入与多租户鉴权层** | `apps/server` | Hono HTTP + SSE 协议网关，校验 JWT 并注入 `TenantContext(userId)`，组装 Wiki 服务、后台任务与 Agent 工具；Git 采集入口单独校验仅限 `git:ingest` 的 PAT |
| **L3-A Agent 主循环层** | `packages/agent/runtime` | 封装 `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`；按 UI 开关动态裁剪 Tool 白名单；桥接 SSE 与 `canvas_op` |
| **L3-B 公共能力与插槽解析层** | `packages/capabilities/*` + `packages/ingest/*` | 公共能力包 `cap-mcp-client`、`cap-asr`、`cap-media-frames`、`cap-embedding`。可拆卸 `SourcePlugin` 注册表（含进程内插件 `plugin-douyin`）、通用 `ingest-pipeline` 与 `StandardMarkdown` 校验 |
| **L3 Wiki 业务域** | `packages/domain/wiki`（`@zhizhi/domain-wiki`） | 知识卡与版本、主题目录、正文双链、整卡混合检索、查重、两步合卡与拆卡、按需巡检及后台摘要和连边。由 L2 的 22 个受保护 `/api/v1/wiki/*` 路由调用 |
| **L4 基础设施与存储层** | `packages/infra/{db,storage,jobs}` | Drizzle ORM（PGlite / PostgreSQL 双驱动、pgvector、租户上下文）、LocalFs/S3 对象存储、基于 `async_jobs` 表的持久化队列 |
| **共享契约层** | `packages/shared/{brand,errors,contracts}` | 品牌 ID、结构化 `ZhizhiError` 和 Wiki 等跨端 Zod 契约（零外部业务依赖，Host 与 Client 共用） |

## 2. 核心设计铁律（ADR 摘要）

1. **ADR-01 原生多人隔离**：所有数据表与对象键强绑定 `user_id`，本地单人通过默认单账号复用同一套底座。
2. **ADR-02 插槽式来源插件**：抖音解析在服务端进程内运行，无需独立容器；保留外部 MCP Server 扩展缝隙，卸载任一插件不阻断主干运行。
3. **ADR-03 统一 Markdown 中间层 + AI 子循环**：原始输入禁止直入主循环。解析子循环先将输入转为通过 `StandardMarkdownSchema` 校验的文档；一般采集由异步 Worker 执行，Git 采集走下述请求内处理路径。
4. **ADR-04 Git 剥离代码片段**：`apps/collector-desktop/core` 通过本机 Git 只读提交对象，输出过滤预览，不发上传请求；桌面应用不调用 `apps/git-collector` 的 TypeScript CLI。服务端 `POST /api/v1/ingest/git-summary` 独立鉴权，在请求内调用子循环，不将输入写入 `async_jobs` 或对象存储，只保存校验后的标准 Markdown 和必要出处。正式存卡仍由用户经 Wiki API 确认。
5. **ADR-05 统一问答入口 + 动态工具裁剪**：`kb_search`、`kb_browse_index` 和 `kb_read_card` 通过服务端注入的 `KbSearchProvider` 查库。`web_search` 保留联网入口。`draft_wiki_card`、`split_wiki_card` 和各类 `quiz_generate_*` 工具按每轮请求的 UI 开关裁剪。
6. **ADR-06 预设情境多页 + 页内有限调整**：按功能分页固定情境骨架，页内卡片槽仅允许白名单预设卡片，支持 Pin 钉住防覆写，记忆表按 `user_id × page_scene` 持久化。
7. **ADR-07 强绑定 1:N 题库与异步出题接线**：独立 `card_questions` 表允许一张卡关联多道题。显式保存新卡或实际修改正文时，Wiki 服务在事务提交后检查对应处理器，并按规则投递 `card_auto_quiz` 或 `card_diff_quiz`。新卡还受用户的自动出题偏好控制。合卡在同一事务中迁移题目、作答和错题，留存迁移题的出题版本快照后删除旧卡。
8. **ADR-08 独立错题页解耦 + 地图驱动雷达**：`wrong_book` 仅作客观记录并支持 `active / archived / deleted`；知识雷达显式依赖知识地图拓扑与掌握度推荐下一张待学卡。
9. **ADR-09 Wiki 整卡检索与维护**：卡片和主题各存一条可空的 1024 维向量。关键词、整卡向量和主题三路取候选，再用加权倒数排名融合。目录按需从主题表和卡片归类关系逐层读出。查重给出合卡或新建建议。拆卡先预览，确认时在一个事务中写新卡、同步关系并替换原卡。按需巡检只读，摘要润色和语义连边走队列。

## 3. 桌面本机边界

`apps/collector-desktop` 将 React 界面打包进 Tauri。Rust 管理窗口、本机 SQLite、Git 和文件对话框。浮窗只有按块导入和窗口操作权限；收件箱、Git 和设置由主窗管理。文字与图片以 BLOB 保存在用户应用数据目录，共用本机存储预算，不经过服务端。Git 上传使用 Rust 持有的固定快照和会话 PAT，只向已保存并确认的 API 地址发送。批量发送由用户主动启动并确认，不随预览、启动或定时触发。浏览器只在用户点击时打开配置的知枝页面，不携带资料或令牌。

## 4. 4 人并行开发切分

- **A 线（底座与 Wiki）**：`packages/infra/*`、`packages/domain/auth`、`packages/domain/wiki`
- **B 线（插槽与中间层）**：`packages/ingest/*`、外部 MCP 解析插件
- **C 线（桌面采集与知识地图）**：`apps/collector-desktop`、`packages/domain/graph-radar`
- **D 线（Agent、多页画布与题库错题）**：`packages/agent/*`、`packages/domain/quiz`、`packages/domain/memory`、`packages/client/core`、`apps/web`
