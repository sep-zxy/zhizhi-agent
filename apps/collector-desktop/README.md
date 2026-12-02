# 知枝桌面采集器

开发版，目标为 Windows 11 x64 和 macOS 14+（Apple Silicon / Intel）。同一个 Rust + Tauri 2 应用包含置顶悬浮卡片、本机收件箱、Git 预览和设置。桌面程序暂不发送 Git 材料，也不接收令牌。两端的系统拖放、安装和签名仍待实机验收。

## 使用

1. 在「设置」勾选「启动时显示置顶悬浮卡片」并保存，或在托盘／菜单栏临时显示。
2. 把选中的文字或 UTF-8 `.txt` / `.md` 拖进收集区；也可在聚焦的收集区粘贴。主窗口支持文件选择。每条最多 256 KiB，每批最多 8 个文件，正文总预算 100 MiB。收件箱可查看、编辑、复制、导出和删除。
3. 在「Git 采集」选择本机仓库，设定起止提交，点击「生成本地预览」。需要支持 `--attr-source` 与 `--no-lazy-fetch` 的 Git（建议 2.45+）；若自动查找不到，在设置中选择可信的 Git 可执行文件。Git 缺失不影响文字与文件采集。请选择可信的本机目录；采集器禁用 Git 的网络传输和外部 Diff，但不是不可信 `.git` 目录或网络挂载的沙箱。

程序不记录导入文件的绝对路径。正文与普通设置保存在系统用户的应用数据目录（`dev.zhizhi.collector/collector.sqlite3`）；未做应用层加密，也不会自动同步。关闭窗口只隐藏；用托盘或 macOS 菜单栏退出应用。不要直接共享 Git 预览：文件名过滤不能排除写在内容里的全部敏感信息。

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

- **同一浮窗，两路拖放**：资源管理器／Finder 的 `.txt`、`.md`；浏览器和能拖出纯文本的编辑器各一款。检查中文、emoji、换行、空白、编码错误、单项与批量超限。粘贴成功不等于拖选区成功。
- **窗口与本机数据**：首次浮窗隐藏；保存开关、置顶、不抢焦点、隐藏和恢复；双击启动不多开；多屏和不同 DPI，移走显示器后回到可见位置。断网导入，重启及升级后数据保留；导出不覆盖既有文件。
- **Git**：两个完整提交 SHA、净 Diff、未提交内容和测试敏感路径排除。缺 Git 或版本过旧时有可执行的提示；收件箱仍正常。不要用真实私有仓库、令牌或模型服务跑迁移用例。
- **独立安装**：在没有 Node、pnpm 或 Rust 的 Windows 和两种 Mac 架构上测试同一平台产物。核对实际包体积、安装／卸载、升级留存、Windows 签名及 Mac 公证结果。

发布范围与后续 Git 服务接入见 [V1 方案](../../docs/specs/zhizhi-desktop-collector-v1.html)。
