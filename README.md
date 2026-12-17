# Terminal

面向 Windows 10/11 x64 的轻量中文 SSH 终端。使用 Tauri v2 和 WebView2，终端由 React、TypeScript、Vite 和 xterm.js 渲染，SSH、日志、凭据和更新在 Rust 后端处理。macOS 可用于开发和后台验证。

## 使用

- 从左侧创建、分组、编辑或复制会话，双击连接。使用分组列表上方的按钮全部折叠或展开会话分组。使用 `Ctrl+K` 搜索会话，或选择临时直连。支持密码和本机私钥文件，首次连接时核对 SHA256 主机指纹。主机密钥变化后连接会被拒绝。
- `Ctrl+Shift+1/2/3/4` 分别切换单窗格、左右、上下和四分屏。缩小布局会保留暂时隐藏的连接。分割线可以拖动，空窗格可克隆当前连接、选择会话或临时直连。广播按标签页启用，默认关闭，仅发送到该页可见的已连接窗格。
- 选中终端文字即复制，右键粘贴。`Ctrl+Shift+F` 搜索当前窗格。窗格工具栏提供高亮开关、清屏、重连和关闭。字号与高亮规则在设置页调整。
- 会话日志默认写入应用数据目录的 `logs` 子目录，默认剥离 ANSI、按 50 MB 滚动。可配置时间戳、大小和目录。修改日志设置后，新连接使用新配置。
- Windows 使用当前用户的 DPAPI 保存密码和私钥口令。macOS 的凭据仅保留在应用进程内，应用退出后需重新输入。应用保存的是私钥文件路径，私钥文件由用户管理。

## 开发和验证

使用 Node 24.15.0（CI）、Rust 1.96.0 和锁定的依赖。Windows 构建需要 MSVC、Windows SDK 和 WebView2。macOS 用 Xcode Command Line Tools。已有标准 Rust 工具链可直接使用 `cargo`，当前工作区的独立工具链可用 `sh scripts/local-rust cargo` 调用。

```sh
npm ci
npm run build
npx playwright install chromium --only-shell
npm run test:ui -- --workers=1
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

Playwright 使用无头 Chromium。应用构建后可将可执行文件直接以 `--headless-smoke <新的绝对目录>` 启动，该入口使用隔离数据，窗口从创建起不可见且不聚焦。收到真实 WebView 的初始化确认后，入口写入 `webview-ready` 并退出。完整验证范围、截图和 Windows 交付条件见[验收记录](docs/verification.md)。

| 路径 | 用途 |
| --- | --- |
| `src/` | 会话管理、工作区、终端、设置和更新界面 |
| `src-tauri/src/` | SSH、ANSI、异步日志、凭据存储和 Tauri 更新 |
| `tests/` | 无头界面测试和 IPC 夹具 |
| `.github/workflows/windows-release.yml` | Windows 测试、NSIS 构建、隐藏 WebView2 检查和产物归档 |
| `release-config.json` | GitHub 仓库和更新公钥配置 |

## Windows 安装包与更新

工作流可在 PR 或手动运行中构建 Windows x64 NSIS 当前用户安装包。安装包使用 WebView2 引导程序，在缺少运行时时下载。工作流归档安装包和 SHA256 清单，发布由 owner 另行执行。

当前 `origin` 和 `release-config.json` 使用 `tangyuanx/Terminal`。已签名构建从 `https://github.com/tangyuanx/Terminal/releases/latest/download/latest.json` 检查更新。版本菜单中的 GitHub Releases 入口在普通构建也可用。普通构建的公钥为空时，自动更新禁用，SSH、会话管理和日志可离线启动。

启用签名更新时，由 owner 生成并保管 Tauri 更新密钥，将公钥填入仓库变量 `TERMINAL_UPDATER_PUBLIC_KEY`，并配置 Actions secrets `TAURI_SIGNING_PRIVATE_KEY` 和（密钥设置了口令时）`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。可用 `npm run tauri -- signer generate --help` 核对生成方式。CI 签名构建通过 `workflow_dispatch` 的 `signed=true` 启用。`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 的版本须一致，并配置对应的 `docs/releases/v<版本>.md`。

签名工作流归档 `Terminal_<版本>_x64-setup.exe`、同名 `.sig`、`SHA256SUMS.txt` 和 `latest.json`。验收后由 owner 在 `v<版本>` 的稳定 Release 中上传并核对这些实际文件。普通构建只有带占位签名的 `latest.template.json`，可用于检查元数据结构。Tauri 使用内置公钥对包和签名内绑定的版本进行验证，并在安装前再次验证。Windows Authenticode 代码签名属于单独的签名配置。
