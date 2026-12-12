# Terminal 0.1.0 验收记录

2026-12-12 在 Apple Silicon macOS 27.2.1 上后台验证。Node v25.3.0、npm 11.7.0、Rust/Cargo 1.96.0、Tauri CLI 2.13.0。系统 `PATH` 未提供 Rust，`scripts/local-rust` 将已校验的项目专用 `.local/cargo` 和 `.local/rustup` 加入当前命令的环境。Rust 安装器与官方 SHA256 一致，无需修改用户 shell 配置。Windows 工作流固定 Node 24.15.0，npm 和 Rust 依赖分别由各自锁文件固定。

## 本机实测

| 命令或入口 | 结果与证据 |
| --- | --- |
| `npm ci` / `npm run build` | 隔离目录的依赖安装、TypeScript 检查与 Vite 生产构建通过，日志 `.local/npm-ci.log`、`.local/frontend-build.log`。 |
| `PLAYWRIGHT_BROWSERS_PATH="$(cat .local/browser-dir)" TERMINAL_CAPTURE="$PWD/docs/screenshots" npm run test:ui -- --workers=1` | 无头 Chromium 3 项通过。覆盖双击连接与指纹确认、会话 CRUD、模糊搜索、分屏拖动和尺寸命令、隐藏会话保持、广播隔离、搜索、WebGL 缺失时的渲染回退、剪贴板桥接、中文输入、重连、高亮设置、聚焦节流、提醒、进度、收起、取消及下载与安装重试。截图测试检查分屏后的实际渲染像素。日志 `.local/ui.log`。 |
| `sh scripts/local-rust cargo fmt --manifest-path src-tauri/Cargo.toml --check` | Rust 格式通过。 |
| `sh scripts/local-rust cargo test --locked --manifest-path src-tauri/Cargo.toml` | 12 项通过。实际 russh 服务仅监听隔离回环端口，测试密码、加密私钥、PTY、resize、早期输出、指纹复用和主机密钥变化拒绝。其余测试覆盖 ANSI/OSC/CSI、SGR 恢复、备用屏幕、词级/整行/正则、无换行提示符、日志滚动与错误、保存事务、并发、凭据抽象和更新状态机。日志 `.local/rust-tests-final.log`。 |
| `sh scripts/local-rust npm run tauri -- build --debug --bundles app --ci -- --locked` | macOS ARM64 应用包生成。位置由 `.local/build-dir` 指定，包位于该目录下的 `debug/bundle/macos/Terminal.app`。日志 `.local/mac-build.log`。 |
| `Terminal.app/Contents/MacOS/terminal --headless-smoke <新建的隔离路径>` | 真实 WKWebView 返回初始化确认，通过窗口不可见和未聚焦断言，写入 `webview-ready` 并返回 0。macOS 同时记录一条对应用包路径的 sandbox-extension 警告，初始化和退出仍完成。日志 `.local/mac-smoke.log`。 |
| `cargo xwin check --locked --manifest-path src-tauri/Cargo.toml --tests --target x86_64-pc-windows-msvc --features custom-protocol` | Windows x64 应用和 Windows 专用测试通过交叉检查，包括 DPAPI、更新插件及 Windows API 调用的编译。测试运行见 Windows 待验收范围。日志 `.local/windows-xwin-check.log`。 |
| `cargo xwin build --locked --release --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc --features custom-protocol` | 从 macOS 交叉链接实际的 x86-64 Windows GUI PE32+ 应用。使用 cargo-xwin 0.24.2、Microsoft Windows SDK、校验过的 LLVM/LLD 23.1.7 和 APFS Cargo 缓存及构建目录，绕过外置盘的 AppleDouble 元数据文件。日志 `.local/windows-xwin-build.log`。 |
| `npm run tauri -- bundle --target x86_64-pc-windows-msvc --config .local/windows-release.conf.json --ci` | 使用 NSIS 3.13 交叉生成约 4.28 MiB 的实际普通安装包。NSIS 引导程序的 PE 为 x86，内部应用为 x64。在 `.local/artifacts/` 收集 `Terminal_0.1.0_x64-setup.exe`、`SHA256SUMS.txt`、`latest.template.json` 并校验 SHA256。日志 `.local/windows-nsis-build.log`。 |
| `node scripts/windows-release.mjs prepare` / `collect` | 除收集实际普通安装包外，在隔离目录用 PE 头夹具验证缺密钥时拒绝签名构建，以及 Tauri 临时测试密钥生成的版本绑定 `.sig`、签名清单字段和版本不匹配拒绝。夹具未经安装，测试没有使用 owner 的签名密钥。 |

## 视觉证据

Playwright 截图尺寸为 1280×800。界面样例来自 IPC 夹具，SSH 输出和更新版本由夹具提供。真实 SSH 可见于 Rust 回环测试结果，真实 macOS WebView 可见于隐藏启动结果。

| 场景 | 截图 |
| --- | --- |
| 空窗格 | [01-empty.png](screenshots/01-empty.png) |
| 暗色终端 | [02-terminal.png](screenshots/02-terminal.png) |
| 左右分屏 | [03-two-panes.png](screenshots/03-two-panes.png) |
| 四分屏与空窗格 | [04-four-panes.png](screenshots/04-four-panes.png) |
| ANSI 高亮设置 | [05-highlight-settings.png](screenshots/05-highlight-settings.png) |
| 非模态更新提醒 | [06-update-reminder.png](screenshots/06-update-reminder.png) |
| 更新详情 | [07-update-details.png](screenshots/07-update-details.png) |

## 更新对齐依据

| 本机只读参考 | Terminal 采用的行为 |
| --- | --- |
| `Loop/app/main/updater.cjs`、`Loop/tests/updater.ui.cjs` | 延迟 25 秒启动检查、每两小时定时检查、聚焦节流、用户确认下载和安装、带进度的取消、独立的检查/下载/安装阶段。Terminal 的自动和手动检查冷却分别为 15 分钟和 2 秒。 |
| `Tools/Tools-Suite/electron/updates.cjs`、`Tools/Tools-Suite/src/updates.js` | 底栏版本、可操作的非模态卡片、红点、按版本记录稍后提醒和关闭、下载收起继续、保留已验证包后重试安装。Terminal 使用 24 小时提醒；取消后的下载重新开始。 |
| `Loop/package.json`、`Loop/tools/verify-update-artifacts.cjs`、`Tools/Tools-Suite/package.json` | GitHub Releases、稳定 `v<版本>`、Windows x64 NSIS 和元数据引用实际安装包的约定。Terminal 使用 Tauri `latest.json`、版本绑定 `.sig` 和 `SHA256SUMS.txt`。 |

相关上游格式见 [Tauri v2 更新插件](https://v2.tauri.app/plugin/updater/)和 [Tauri Windows 安装包](https://v2.tauri.app/distribute/windows-installer/)。Loop 与 Tools-Suite 仅被读取，已有工作区改动保持原状。

## 交付边界

真实 Windows 运行需要 Windows 10/11 x64 验收或获授权的 Windows runner。验收范围包括 DPAPI 按当前用户持久化、真实 WebView2、系统 IME 和剪贴板、NSIS 安装与升级，以及真实签名和 GitHub 发布资产的更新链路。仓库 `origin` 已核对为 `https://github.com/tangyuanx/Terminal`，只读查询成功，查询时无远端 refs。公钥和发布签名密钥仍待 owner 配置；本轮不推送、不打标签、不触发远端构建、不发布。

终端高亮以换行、控制序列、16 KiB 上限或约 18 ms 刷新间隔为处理边界。该策略让无换行的交互提示保持及时，超出缓冲边界的文本片段独立匹配。初版取消后重新开始下载，已经通过校验的完整包会保留供安装重试。
