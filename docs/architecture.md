# 知枝 Web 系统架构规范（Engineering Architecture）

本文档是 `docs/specs/zhizhi-web-architecture-v1.html` 的工程落地索引，定义各包职责边界与核心能力缝隙（Capability Seam）。

## 1. 五层架构与包映射

| 架构层 | 对应包 / 应用 | 核心职责 |
| :--- | :--- | :--- |
| **L1 展示与多页情境层** | `apps/web` + `packages/client/core` | Green Glass 四入口导航、来源工作台、任务与设置入口、页内受控卡片槽与 Pin、零 DOM API 客户端 |
| **L2 接入与多租户鉴权层** | `apps/server` | Hono HTTP + SSE 网关、租户上下文注入、来源上传与编辑、模型和 B 站凭证管理 |
| **L3-A Agent 主循环层** | `packages/agent/runtime` | 封装 Pi Agent、按 UI 开关裁剪工具、桥接 SSE 与 `canvas_op`、租户隔离的 JSONL 会话回放与压缩、注册并执行隔离子循环 |
| **L3-B 公共能力与插槽解析层** | `packages/capabilities/*` + `packages/ingest/*` | MCP、ASR、截帧与文档解析能力，抖音、B 站和本地文档进程内插件，采集子循环与 `StandardMarkdown` 校验 |
| **L3 Wiki 业务域** | `packages/domain/wiki`（`@zhizhi/domain-wiki`） | 知识卡、快照与回退、主题树、租户内关键词索引、删除预检、两步合卡、拆卡服务预览、变更日志和出题入队钩子。既有服务能力由 L2 的 `/api/v1/wiki/*` 路由调用 |
| **L4 基础设施与存储层** | `packages/infra/{db,storage,jobs}` | Drizzle ORM（PGlite 零 Docker / PostgreSQL 双驱动 + RLS 事务钩子）、LocalFs/S3 对象存储、基于 `async_jobs` 表的持久化队列 |
| **共享契约层** | `packages/shared/{brand,errors,contracts}` | 品牌 ID、结构化 `ZhizhiError` 和 Wiki 等跨端 Zod 契约（零外部业务依赖，Host 与 Client 共用） |

## 2. 核心设计铁律（ADR 摘要）

1. **ADR-01 原生多人隔离**：所有数据表与对象键强绑定 `user_id`，本地单人通过默认单账号复用同一套底座。
2. **ADR-02 插槽式来源插件**：抖音、B 站和本地文档解析在服务端进程内运行。B 站优先取字幕，缺字幕时使用音频转写。本地文档通过 `DocumentParserProvider` 读取切片、页码或章节锚点与内嵌附件。插件注册表保留外部 MCP 扩展缝隙。
3. **ADR-03 统一 Markdown 中间层 + AI 子循环**：信源队列通过 `SubLoopRegistry` 调用 `ingest_to_cards`，在独立 Pi Agent 会话中查看全篇大纲、按需读取章节并查阅租户 Wiki 索引。归档正文和候选卡分别生成，候选卡随来源保存，由用户明确确认入库。`wiki_card_split` 生成拆卡草稿及关系建议供预览。对话派发复用信源队列，主循环只接收处理回执。
4. **ADR-04 Git 剥离代码片段**：跨端采集器与子循环仅沉淀架构级抽象 Markdown，脱离原仓库代码快照。
5. **ADR-05 统一问答入口 + 动态工具裁剪**：`kb_search` / `web_search` 常驻自主路由。`draft_wiki_card`、`dispatch_ingest_subloop` 与各类 `quiz_generate_*` 工具由 UI 开关在每轮请求前裁剪。`/chat/turn` 在鉴权后回放当前租户会话的有效 JSONL 窗口，自动压缩追加摘要并保留历史原记录。
6. **ADR-06 预设情境多页 + 页内有限调整**：按功能分页固定情境骨架，页内卡片槽仅允许白名单预设卡片，支持 Pin 钉住防覆写，记忆表按 `user_id × page_scene` 持久化。
7. **ADR-07 强绑定 1:N 题库与异步出题接线**：独立 `card_questions` 表允许一张卡关联多道题。显式保存新卡或实际修改正文时，Wiki 服务在事务提交后检查对应处理器，并按规则投递 `card_auto_quiz` 或 `card_diff_quiz`。新卡还受用户的自动出题偏好控制。合卡在同一事务中迁移题目、作答和错题，留存迁移题的出题版本快照后删除旧卡。
8. **ADR-08 独立错题页解耦 + 地图驱动雷达**：`wrong_book` 仅作客观记录并支持 `active / archived / deleted`；知识雷达显式依赖知识地图拓扑与掌握度推荐下一张待学卡。

## 3. 4 人并行开发切分

- **A 线（底座与 Wiki）**：`packages/infra/*`、`packages/domain/auth`、`packages/domain/wiki`
- **B 线（插槽与中间层）**：`packages/ingest/*`、外部 MCP 解析插件
- **C 线（Git 采集与知识地图）**：`apps/git-collector`、`packages/domain/graph-radar`
- **D 线（Agent、多页画布与题库错题）**：`packages/agent/*`、`packages/domain/quiz`、`packages/domain/memory`、`packages/client/core`、`apps/web`
