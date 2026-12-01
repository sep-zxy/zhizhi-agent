# Agent Note: V1 开发前关键架构与业务决策（混合检索、联网搜索、卡题规则与推进路线）

Status: proposed

## Problem

在完成全栈底座与 PR #1（公共基础能力域、通用采集编排管线与私有化进程内抖音插件）后，仓库中仍有多项已确认或待落地的核心业务与能力决策尚未沉淀进权威工程文档：

1. **知识库混合检索（`kb_search`）尚为空壳**：`packages/infra/db/src/schema.ts` 的 `wiki_cards` 尚未建立全文检索与语义向量列，`packages/agent/runtime/src/tools.ts` 的 `kb_search` 固定返回空数组；需明确单机（PGlite）、4 人共享服（PostgreSQL）与未来 GitHub 开源用户如何统一向量维度且避免高门槛的外部向量 API Key 依赖。
2. **联网搜索（`web_search`）尚为空壳且未做无 Key 裁剪**：`packages/agent/runtime/src/tools.ts` 固定返回 `Web search provider not configured yet.`，需明确团队自用共享服与单机/开源用户的 Key 优先级和降级策略。
3. **跨模块业务规则与推进顺序需统一基线**：删卡/合卡时的题目与错题归属、Git 采集器的端云边界、V1 两批推进里程碑，以及代码巡检发现的用户模型 Key 明文透传隐患，均需沉淀为多线协作的权威依据。

## Proposal

以下 6 项经团队拍板确认，作为后续各功能线开发与验收的统一规范（待对应代码实现落地后，按模块拆分或整体移入 `.agents/notes/implemented/`）：

1. **知识库混合检索：内嵌 30MB 免费开源中文向量模型 + 512 维向量列（方案 A）**
   - 后端直接内嵌开源中文轻量模型 `bge-small-zh-v1.5`（量化版约 30MB，通过本地推理在普通 CPU 运行，零费用、免额外申请向量 API Key、可配置国内镜像缓存加速）。
   - `wiki_cards` 新增固定 512 维向量列 `embedding`（关系表与向量共用同一数据库，不引入独立向量库）：
     - 服务端 PostgreSQL 16 使用已配置的 `pgvector` 镜像；
     - 本地零 Docker 模式（`@electric-sql/pglite` 0.6.0）安装并加载官方 `@electric-sql/pglite-pgvector` 扩展。
   - V1 实现「中文关键词全文检索 + 512 维语义向量检索 + Wiki 总目录导航」混合检索；单机、团队服与未来开源用户保持 100% 统一维度，数据互导无需重算。
   - 中文全文检索的分词/匹配实现需同时兼容 PGlite 与标准 PostgreSQL（具体选型在检索实现 PR 中明确落地并补单测）。

2. **联网搜索（`web_search`）：个人 Key 优先 → 服务端公共兜底 → 无 Key 自动隐藏（方案 A）**
   - 统一联网搜索 Capability Seam，同时适配 **博查（Bocha）** 与 **Tavily** 两类服务商。
   - 每轮请求按三级优先级解析可用 Key：
     1. 优先读取当前用户在「系统设置」中配置的个人搜索 Key；
     2. 其次读取服务端 `.env` 环境变量中的公共兜底 Key（仅团队自用服务器私下配置，严禁将真实 Key 提交到仓库）；
     3. 两处均未配置时，参照 `@zhizhi/cap-asr` 的 `DisabledProvider` 模式自动降级，并在 `ZhizhiAgentRuntime` 每轮下发工具前将 `web_search` 从模型 Tool 白名单中动态隐藏（开源/单机用户默认无 Key 需自填，未填时只查本地知识库、绝不报错）。

3. **删知识卡与合并知识卡的题目/错题归属规则**
   - **删除知识卡**：级联清空该卡关联的 `card_questions`、`quiz_attempts` 与 `wrong_book` 记录，不留孤儿错题（`packages/infra/db/src/schema.ts` 已配置 `onDelete: 'cascade'`，保持不变）。
   - **合并两张知识卡**：在合并事务中先将被合并旧卡名下的 `card_questions.card_id` 与 `wrong_book.card_id` 全部迁移改挂到合并后的目标卡 ID，再删除被并掉的旧卡，确保不丢题、不浪费已生成题库。

4. **Git 采集器（`apps/git-collector`）：端侧不调 AI，轻量名片 + 过滤 Diff 发服务端总结且阅后即焚**
   - Win/Mac 电脑端小工具不内置也不调用大模型，仅通过用户 PAT 令牌与服务端通信。
   - 本地读取选中提交范围的 `git log` / `git diff`（过滤锁文件、构建产物等噪音），并附带一份轻量「项目背景名片」（顶层目录树 + `README.md` / 依赖清单摘要）发送给服务端。
   - 服务端复用 `@zhizhi/ingest-pipeline` 与用户的 `sub_loop` 模型提炼「0 代码残留的架构心得 Markdown」；收到的原始 Diff 与项目背景名片处理完毕即从内存销毁，严禁落盘或入库。

5. **V1 两批推进路线（4 人自用闭环 → 补齐特色模块 → GitHub 开源）**
   - **第一批（核心学习闭环，优先上线自用）**：Wiki 知识卡增删改合/版本回退/混合检索/用户 Key 加密设置页；网页/Markdown/PDF 来源插件与统一三出口；统一问答页真实 `kb_search` + `web_search` + SSE、存卡自动出 2 道选择题、改卡判重补题与独立错题本重练/归档。
   - **第二批（特色模块与开源收尾）**：`apps/git-collector` 跨端小工具与 PAT 接入；知识地图关系图谱（掌握度着色）与知识雷达推荐；复用 ASR/截帧底座接入 B站/YouTube 插槽；完善零 Docker 一键启动体验与贡献指南后公开开源。

6. **代码巡检待补项：用户模型 API Key 加解密闭环**
   - 当前 `apps/server/src/app.ts`（问答入口）与 `packages/ingest/pipeline/src/index.ts`（采集子循环）均直接将 `user_api_keys.encryptedSecret` 作为明文 `apiKey` 传给模型路由。
   - 实现「系统设置 → 保存用户模型 Key」接口时，必须统一接入服务端 AES-GCM 加密落库与读取解密工具，并同步改造上述两处调用点及补充自动化测试，杜绝密文直传 401 或明文落库风险。

## Alternatives considered

### 向量检索：为什么不把向量延后到 V1.5（方案 B）？

若 V1 仅做关键词全文检索与目录，虽可节省首次启动下载与约 200–350MB 内存，但「字面不同、语义相近」的个人笔记无法有效召回，且后续补向量需要编写并执行全量历史卡片回填脚本。内嵌 30MB 开源中文小模型零费用、免第二个 API Key，一次性统一单机、共享服与开源用户的 512 维向量契约。

### 联网搜索：为什么不采用纯个人自配（方案 B）？

纯个人自配虽能 100% 账单隔离，但 4 人共享服自用阶段每位成员都需要额外注册并配置搜索 Key，上手繁琐。三级回退策略（个人覆盖 → 服务端 `.env` 公共兜底 → 无 Key 自动隐藏）既让团队共享服开箱即用，又保证未来开源单机用户零报错优雅降级。

## Acceptance criteria

- [ ] `wiki_cards` 在 PGlite（`@electric-sql/pglite-pgvector`）与 PostgreSQL 16 均支持 512 维 `embedding` 向量写入与混合检索，`kb_search` 能按租户 `userId` 命中已有知识卡并返回出处。
- [ ] `web_search` 支持博查与 Tavily 适配，覆盖「个人 Key 优先」「服务端 `.env` 兜底」「双空自动从 Tool 白名单隐藏」三类自动化测试。
- [ ] 合并知识卡事务完成后，原两张卡的题目与错题记录全部归属至合并后的目标卡，无数据丢失且多租户隔离测试通过。
- [ ] `apps/git-collector` 推送后仅在服务端产出 0 代码残留的 `StandardMarkdown` 知识草稿，数据库与本地存储中均不保留原始 Diff 与项目名片。
- [ ] `user_api_keys.encryptedSecret` 全链路采用服务端 AES-GCM 加密落库并在问答与采集子循环中正确解密调用，且测试覆盖密文落库与正常鉴权。
- [ ] 上述各模块落地时均通过 `pnpm run check:all`（含全部 5 条静态门禁与单元测试）及 `pnpm run test:integration`。

## Risks

- **内存与首次拉取耗时**：内嵌 `bge-small-zh-v1.5` 会使后端常驻内存增加约 200–350MB，首次启动需下载缓存约 30MB 模型文件；需在实现时支持本地缓存目录与国内镜像地址配置，并提供清晰启动日志。
- **PGlite 扩展兼容性**：需在检索模块开工前先行实测 `@electric-sql/pglite@0.6.0` 与 `@electric-sql/pglite-pgvector` 在 Windows/Linux 下的初始化与向量索引查询兼容性。
- **共享服搜索额度与密钥管理**：服务端 `.env` 公共搜索 Key 与 AES-GCM 主加密密钥严禁入库，需在 `.env.example` 与部署文档中明确标注配置项与轮换说明。
