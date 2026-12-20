# Agent Note: 插槽式子循环注册表、主循环 JSONL 记忆与知识卡自适应合成

Status: implemented

## Decision

- `SubLoopRegistry` 注册并执行带输入和输出 Schema 的 Pi Agent 子循环。每次执行使用独立空历史和局部工具。交付校验失败时以 `isError: true` 返回具体字段及引用错误，模型可在限定轮次内修正。循环耗尽或模型失败时有限重试，仍失败则返回结构化错误。
- `/chat/turn` 按当前租户校验会话归属，回放 `SessionHistoryStore` 的有效历史，并按会话串行处理回放及追加。JSONL 存放在 `u/{userId}/sessions/{sessionId}.jsonl`。达到模型上下文阈值时，独立调用模型生成 `compaction`，回放使用最近摘要及其后消息，原始行保留。`chat_messages` 用于保存显示所需的用户与助手消息。
- 信源页面和对话服务端入口共用 `ingest_sub_loop` 队列及 `ingest_to_cards` 插槽。对话工具可提交本轮的受支持链接，或关联当前账号通过 `/sources/upload` 创建的制卡任务。主循环接收任务状态、任务 ID 或来源 ID 与候选卡数量。来源原文、归档正文和子循环的中间消息留在采集链路。
- `needsSubLoop` 来源选择 `wiki_card` 时，短视频和长文档均通过 `ingest_to_cards` 候选制卡。子代理查看全篇大纲、按需读章节并查阅租户 Wiki 索引。四节正文结构和约 2,000 字的篇幅建议写入模板。交付校验覆盖 Schema、空标题或正文和本次来源的 `asset://` 白名单。候选卡数量和篇幅由知识点决定。
- 原始信源的 Markdown、页码或时间轴与配图独立归档，`raw_sources.frontmatterJson` 及队列结果保存候选卡。制卡失败时保留归档，由任务状态反馈失败。`actionHint`、`targetCardId` 与 `mergeReason` 是兼容旧草稿的可选字段。信源工作台显示「建议补入已有卡」链接。正式写入由用户确认。
- `WikiService.previewSplitCard()` 通过 `wiki_card_split` 读取租户内同主题索引，生成继承 `sourceRefs` 的原子卡草稿及 `prerequisite`、`contrast`、`supplement` 关系建议。预览只读。Wiki 索引通过租户内关键词匹配查找主题、标题及摘要。

## Consequences

- JSONL 和 `chat_messages` 分别承担完整会话历史与文本展示。双写失败会在 SSE 中反馈，压缩失败会记录日志，已保存的原始 JSONL 可以追溯。默认 LocalFs 使用数据目录中的会话路径。服务端可用 `ZHIZHI_SESSION_DATA_DIR` 指定独立根目录。
- 对话提交链接或关联上传任务的能力由 `/chat/turn` 服务端接口提供。现有 `ChatWorkbench` 继续使用本地演示。Wiki 拆卡对外提供服务级预览方法。
- 原方案的四个测试文件共增加 9 个用例。`pnpm run check:all` 通过 Token 校验、双端类型检查、Lint、5 条静态门禁和 138 项测试。`pnpm run test:integration` 通过 8 项测试，`pnpm run build` 构建成功。
- 既有 `pnpm run test:e2e` 在 `ZHIZHI_LIVE_E2E=0` 下通过本地 HTTP 上传 Markdown、后台生成草稿和显式保存知识卡的用例。两个访问外网的 B 站用例按原方案离线纪律跳过。

## Acceptance criteria

### 1. 唯一自动化收口命令

```sh
pnpm run check:all        # tokens:check + 双端 typecheck + oxlint --type-aware + 5 条静态门禁 + vitest run
pnpm run test:integration # 数据库事务 + 队列 + 多租户隔离集成测试
pnpm run build            # 全包与前端构建
```

### 2. 规定死的最小充要测试矩阵（共 9 个增量用例 · 精确到文件与断言，禁止自由发挥）

**测试执行纪律（GPT 强制遵守）**：
- 只允许在下方指定的 **4 个现有测试文件**中增量添加这 **9 个 `it(...)` 用例**，**严禁新建额外 `*.spec.ts` 文件、严禁新增 Playwright/浏览器脚本、严禁请求外网**；
- 禁止水测试（禁止只断言 `toBeDefined()` / `ok: true`）；每个用例必须严格命中下列断言点。

#### 文件 A：`packages/agent/runtime/tests/runtime.spec.ts`（新增 4 个用例）
1. `it('registers, resolves, and disposes sub-loop slots via SubLoopRegistry')`
   - 注册一个测试插槽并调用 `get()` / `list()` 校验元信息；
   - 重复注册同 `id` 必须抛 `ZhizhiError('CONFLICT')`；
   - 执行返回的 `dispose()` 后再次 `get()` / `run()` 必须抛 `ZhizhiError`（`NOT_FOUND` 或 `PLUGIN_UNAVAILABLE`）。
2. `it('retries inside sub-agent loop when validation returns isError and succeeds on correction')`
   - 用 `createDeterministicFauxProvider()` 预设 2 轮响应：第 1 轮调用局部交付工具传非法参数（如空标题或伪造 `asset://missing.png`），第 2 轮传合法参数；
   - 必须断言：第 1 轮工具事件触发且**未直接抛出终止循环**（`tool_execution_end` 带 `isError: true` 且消息历史里含具体错误文本），第 2 轮进入模型上下文并最终成功返回合法输出，`agent.state.messages` 全程不依赖任何外部会话历史。
3. `it('persists tenant-isolated JSONL history and compacts messages beyond token threshold')`
   - 连续向 `TenantJsonlSessionStore` 写入超过压缩阈值的多轮记录（归属 `userA`）；
   - 必须断言：生成并持久化 `compaction` 条目；`loadEffectiveHistory(userA, sessionId)` 返回摘要 + 压缩点之后的新消息（条数显著少于原始全量条目），且原始 `.jsonl` 仍保留完整全量行；
   - 使用 `userB` 读取 `userA` 的 `sessionId` 必须被租户校验拦截或返回空并抛出 `TENANT_ISOLATION_VIOLATION` / `NOT_FOUND`。
4. `it('dispatches sub-loop from main turn without leaking raw source text into main history or JSONL')`
   - 在主循环派发一次带特殊标记原文 `RAW_SOURCE_SECRET_MARKER_XYZ` 的子循环任务；
   - 必须断言：主循环 `result.finalText` 与主会话 JSONL / `messages` 仅含紧凑回执（`status` / `sourceId` / `draftCount`），**`JSON.stringify(mainMessages)` 不得包含 `RAW_SOURCE_SECRET_MARKER_XYZ`**。

#### 文件 B：`packages/ingest/pipeline/tests/pipeline.spec.ts`（新增 3 个用例）
5. `it('routes short video_note under 6,000 chars through ingest_to_cards sub-loop instead of copying raw body')`
   - 输入一段 `< 1,000` 字且 `disposition: 'wiki_card'` 的抖音/B 站视频测试物料（含口水开场 + 1 个核心知识点），用 `fauxProvider`（或注入的 `SubLoopRegistry` 测试桩）让 `ingest_to_cards` 返回结构化 4 节知识卡草稿；
   - 必须断言：`raw_sources` 保存原始归档 `standardMarkdown`，而 `result.wikiCardDrafts` 为子循环产出的结构化知识卡（标题与正文不同于原封不动拷贝的归档正文，且保留有效 `asset://`）。
6. `it('uses outline + section tools and lookup_wiki_index in ingest_to_cards without batch-fragmenting long docs')`
   - 构造包含 12 个切片、总长 `> 20,000` 字的长文档测试输入，并在当前租户库预置 1 张标题相关的旧 Wiki 卡 `cardExisting`；
   - 必须断言：子循环在单次 `ingest_to_cards` 会话中调用了 `list_source_outline`、`lookup_wiki_index` 与 `submit_ingest_cards`，产出高内聚候选卡（例如 2 张而非机械按批次炸出 10+ 张），且命中旧卡的那张草稿带有 `actionHint: 'append_existing'` 与 `targetCardId === cardExisting.id`；`userB` 的同名旧卡绝对不能被 `userA` 的 `lookup_wiki_index` 查到。
7. `it('invokes SubLoopRegistry ingest_to_cards identically from DbJobQueue worker')`
   - 通过 `DbJobQueue('ingest_sub_loop')` 入队并执行任务；
   - 必须断言：后台 Worker 经同一 `SubLoopRegistry` 产出 `wikiCardDrafts` 并回填 `job.result` 与 `raw_sources.frontmatterJson`。

#### 文件 C：`packages/domain/wiki/tests/wiki-service.spec.ts`（新增 1 个用例）
8. `it('runs wiki_card_split sub-loop slot to preview atomic cards with tenant isolation')`
   - 创建一张超长测试卡（归属 `userA`），调用 `wiki.previewSplitCard(tenantA, cardId)`；
   - 必须断言：通过 `SubLoopRegistry` 的 `'wiki_card_split'` 产出 `>= 2` 张原子卡草稿与建议 `wiki_edges`（且未静默修改原卡正文/版本号）；`tenantB` 调用 `previewSplitCard(tenantB, cardId)` 必须抛 `404 NOT_FOUND`。

#### 文件 D：`apps/server/tests/server.spec.ts`（新增 1 个用例）
9. `it('replays TenantJsonlSessionStore window across /chat/turn turns and keeps sub-loop receipt compact')`
   - 对同一 `sessionId` 连续发起 2 次 `POST /api/v1/chat/turn`（第 1 轮普通对话记忆，第 2 轮触发主循环派发子循环）；
   - 必须断言：第 2 轮传给 `runPiAgentTurn` 的 `history` 包含第 1 轮记忆；子循环完成后 `/chat/turn` SSE 流正常收尾且 `chat_messages` / 会话 JSONL 不包含原始大文本；账号 B 请求账号 A 的 `sessionId` 不得读到任何历史。

### 3. 防过度验收红线（Out-of-Scope · 违反即驳回）

1. **禁止引入硬字数拦截或硬性卡片数量截断**：不在工具校验层因 `bodyMarkdown.length > 2000` 或多于 N 张卡直接拒绝交付。
2. **禁止顺手实现完整嵌入模型下载或新增 E2E/Playwright 测试**：`lookup_wiki_index` 在 1 号 `bge-small-zh-v1.5` 未合入前使用租户内关键词/标题检索接口（预留向量无缝替换缝隙）；禁止修改 `vitest.config.ts`、`vitest.integration.config.ts`、`scripts/verify-*.ts` 或其他既有测试。
3. **禁止破坏既有 1 号/2 号路由与前端交互**：仅扩展草稿卡片可选展示「建议补入已有卡」提示（若有），不推翻现有 Green Glass 工作台布局。
