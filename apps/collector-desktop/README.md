# 知枝桌面采集器

> 面向最终用户的操作说明见 [USER_GUIDE.md](USER_GUIDE.md)。本文件主要面向开发、构建与发布验收人员。

开发版，目标为 Windows 11 x64 和 macOS 14+（Apple Silicon / Intel）。同一个 Rust + Tauri 2 应用包含置顶悬浮卡片、本机收件箱、Git 采集和设置。两端的系统拖放、安装和签名仍待实机验收。

## 收集文字和图片

1. 在「设置」勾选「启动时显示置顶悬浮卡片」并保存，或在托盘／菜单栏临时显示。
2. 把选中的文字、UTF-8 `.txt` / `.md` 或 PNG、JPEG、WebP 图片拖进收集区。也可粘贴纯文本，或在主窗口选文件。**没有单条 256 KiB 限额**，文字和图片共用收件箱 100 MiB 总容量，每次最多 8 个文件。
3. 长文默认只显示开头，可编辑全文、复制、导出或删除。图片只显示名称、格式和大小，不生成缩略图；导出保留原字节。

收件箱默认不上传，也不记录原文件的绝对路径。开启「拖入后自动上传到知枝」并在设置中配置 `text:ingest` 桌面上传令牌后，新收集的资料会先保存到本机收件箱，再自动上传到 `POST /api/v1/ingest/local-file` 生成来源草稿；单份上限 10 MiB，文本最多 120,000 字符。上传队列显示等待、上传并解析、已生成草稿、失败或结果待核对，可手动重试或从详情手动上传。资料与普通设置在系统用户的应用数据目录（`dev.zhizhi.collector/collector.sqlite3`），没有应用层加密。0.1.1 在事务中迁移旧版收件箱，保留正文、编号和设置。旧版不适合打开已迁移的库；如果需要回退测试，先从托盘／菜单栏退出并备份旧版应用数据目录。关闭窗口只隐藏，不是退出。

## Git 采集和上传

- 在「Git 采集 → 选择仓库」选一个或多个可信的本机仓库，每个仓库单独设起止提交和别名。需要支持 `--attr-source` 与 `--no-lazy-fetch` 的 Git（建议 2.45+）；也可在设置中指定程序。缺 Git 不影响收件箱。采集不拉取对象或执行外部 Diff，但不是不可信 `.git` 目录或网络挂载的沙箱。
- **本地上传：**在设置保存 API 地址后，从知枝网页「知识来源 → 桌面采集 → 管理采集令牌」签发用途为「拖拽上传（text:ingest）」的令牌并在桌面设置使用。令牌与 `git:ingest` 互不通用；只用于当前 API，退出或换地址后需重新输入。服务端 `POST /api/v1/ingest/local-file` 接收原始字节与百分号编码的 `x-zhizhi-title` / `x-zhizhi-filename` 请求头，经 `local_file` 插件和解析子循环同步生成来源草稿（`201 { sourceId }`），不写入持久化任务队列。
- **手动上传：**先在设置保存知枝 API 地址，再从知枝网页「知识来源 → 桌面采集 → 管理采集令牌」签发用途为「Git 采集（git:ingest）」的令牌并在桌面设置使用。回到 Git 页，点击「生成本地预览 → 上传这份预览」，核对目标地址和提交范围后确认。令牌只用于当前 API，退出或换地址后需重新输入。
- **批量上传：**在「设置 → Git 采集」开启并保存「启用批量上传（确认后发送）」。勾选仓库并点「采集并上传」，确认页展示各仓库提交数、文件数、字节数和可展开的过滤后预览；核对 API 地址和各仓库完整提交 SHA 后一次确认、逐个发送。默认关闭；启动、定时和普通预览都不发送。停止只影响尚未开始的项。
- 本机收件箱容量与 Git 协议无关。Git 每仓库每次实际 JSON 请求最多 256 KiB；超过时请缩小范围。过滤不能保证去除敏感内容，知枝及其解析模型会收到发送的素材。每份成功上传只生成一个草稿；在「打开知枝来源页」审阅并正式存卡。网络结果不明时先去来源页核对，不要直接重发。
- 远程 API 与网页地址须使用 HTTPS；本机回环地址（`127.0.0.1` / `::1`）和私有局域网 IP（如 `192.168.x.x`）可使用 HTTP，但令牌与提交内容会明文传输，仅用于可信内网。

## 本机开发与打包

需要 Node ≥24.12.0、pnpm 10.33.0、Rust 1.93.1（含 rustfmt）、本机 Git，以及 [Tauri 平台依赖](https://v2.tauri.app/start/prerequisites/)。Windows 用 MSVC 和 WebView2，macOS 用 Xcode 工具链。Node、pnpm、Rust 和旧 TS CLI 只用于构建或迁移比对，不随安装包发行；Git 也不内置。

从仓库根目录安装依赖和验证共享迁移用例，再进入桌面目录：

```sh
pnpm install --frozen-lockfile
pnpm exec vitest run apps/git-collector/tests/collector.spec.ts -t 'matches the shared desktop migration fixture'
cargo install tauri-cli --version 2.13.0 --locked
cd apps/collector-desktop
pnpm exec tsc -p tsconfig.json
cargo fmt --all --check
cargo test --workspace --locked
cargo tauri dev
```

如测试未找到兼容 Git，把 `ZHIZHI_TEST_GIT` 设为可信 Git 的绝对路径。两个实现的迁移用例以固定作者、时间和合成提交生成 [同一 JSON 预期](core/tests/fixtures/git-preview.json)。旧 CLI 只作对照，不是桌面运行时的备用路径。

在对应平台的 `apps/collector-desktop` 目录构建测试安装包：

```sh
# Windows (Git Bash)
cargo tauri build --ci --target x86_64-pc-windows-msvc --bundles nsis -- --locked

# macOS
rustup target add aarch64-apple-darwin x86_64-apple-darwin
APPLE_SIGNING_IDENTITY=- cargo tauri build --ci --target universal-apple-darwin --bundles dmg -- --locked
```

输出在 `target/<target>/release/bundle/`。独立的 [桌面工作流](../../.github/workflows/collector-desktop.yml) 在 Windows 与 macOS runner 构建并保留测试安装包，不发布 Release。Windows 测试包无发布签名，缺 WebView2 时尝试联网引导安装。macOS 测试包只做临时本机签名（ad hoc），不是经过公证的发行包。正式发行需另行提供签名、公证和验收记录。

## 发版前实机检查

按操作系统、版本、来源应用和安装包哈希记录结果；没有实测的项目不标通过。

- **同一浮窗，两路拖放**：分别用资源管理器／Finder 拖文本文件、图片，用浏览器和能拖出纯文本的编辑器拖选区。检查中文、emoji、换行、无效文件和超过 8 个文件的反馈。粘贴成功不等于拖选区成功。
- **窗口与本机数据**：首次浮窗隐藏；保存开关、置顶、不抢焦点、隐藏和恢复；双击启动不多开；多屏和不同 DPI，移走显示器后回到可见位置。用隔离库检查断网导入数 MB 图片、导出哈希、长文编辑、剩余额度、重启与升级；导出不覆盖已有文件。
- **Git**：用合成仓库核对净 Diff、范围与过滤。用模拟接收服务检查手动发送字节、多仓库部分失败、令牌或地址变更、关闭开关、拒绝重定向及超时停批。不要用真实私有仓库、令牌或模型服务跑迁移用例。
- **独立安装**：在没有 Node、pnpm 或 Rust 的 Windows 和两种 Mac 架构上测试同一平台产物。核对实际包体积、安装／卸载、升级留存、Windows 签名及 Mac 公证结果。

实现边界与发布条件见 [V1 方案](../../docs/specs/zhizhi-desktop-collector-v1.html)。
