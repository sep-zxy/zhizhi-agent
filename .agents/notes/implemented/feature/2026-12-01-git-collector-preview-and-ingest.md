# Agent Note · Git 采集离线预览与服务端接收

Status: implemented

## Decision

- `apps/git-collector` 从本地已提交的树中提取有限的文本 Diff、提交说明和项目名片。它只输出预览，不读取令牌或发起网络请求。完整采集器交付仍按 [V1 开发前决策](../../proposed/architecture/2026-11-30-v1-pre-dev-decisions.md) 推进。
- 登录用户可创建、列出、撤销仅限 `git:ingest` 的 PAT。PAT 带过期时间，数据库只存其 SHA-256 哈希；明文只在创建响应中返回。Git 入口从 PAT 得出账号，不接受 JWT；Wiki 与来源读取仍使用 JWT。
- `/api/v1/ingest/git-summary` 使用有体量上限的原始采集契约替代旧架构稿中桌面端预先总结的契约。原始输入只用于当前请求的解析子循环，不进入 `async_jobs`、对象存储或业务日志。仅将结构化输出转换成 `git_summary` 类型的标准 Markdown 及项目别名、提交范围等出处。
- 来源工作台对已生成的 Git 草稿提供编辑和显式存卡，正式卡由现有 Wiki API 创建并引用 `sourceId`。

## Consequences

- 持久化任务以重启后重试为目标，不适合携带 Git 原始材料。Git 请求处理失败或中断时不保留可重试的原始任务。
- 请求需要真实解析子循环模型。模型不可用、输出校验失败或检测到长行原文复述时，不会把原文当草稿保存。输出检查不能代替人工审阅。使用云模型会把输入发送给该服务；知枝自己的不落盘限制不代表云模型的留存策略。经过代理部署时，入口也不能缓存或记录原始请求体。
- 旧 CLI 不含上传。Windows/macOS 图形界面与 Rust Git 迁移在 [桌面采集器 V1](../../proposed/feature/2026-12-02-desktop-collector-v1.md) 跟踪，该路径独立于旧 CLI。端到端交付仍待验证。
