# Terminal v4.5 生产改造验收

仓库位于 `/Volumes/T7/work/Terminal`。验收以 owner 的 `prototype/terminal-redesign-v4.html` 为准。开始和验收时核对的 SHA-256 均为 `e450f573280ebb712ef4aaab1b1406ee7324a97ffbe41a9bcccef9428eb57aa5`。

改动覆盖 React 工作区、Tauri 窗口与 IPC、SSH/本地 PTY、SFTP、规则预览、测试和截图。原型保持原样。现有 `release-config.json`、生产签名公钥、NSIS 配置和 Windows 发布工作流保持原有配置。执行范围限于本机编译、测试和产物检查，没有读取发布私钥或执行推送、打标签、远端构建和发布。

## 验证结果

| 验证 | 结果和边界 |
| --- | --- |
| Rust 格式和锁定依赖测试 | `cargo fmt --check` 与 `cargo test --locked` 通过。macOS 运行 18 项。 |
| 真实 SSH 协议 | 使用仅监听回环地址的 russh 服务和临时数据目录。验证拒绝与接受主机指纹、已固定指纹变化、首次指纹确认后提交密码、加密私钥、PTY 数据与调整行列、跳板与目标各自验证指纹的 ProxyJump `direct-tcpip`，以及进程内隔离 Agent 的真实 SSH 签名。 |
| 真实 SFTP 协议 | 通过同一活跃 SSH 连接的独立子系统通道访问本机 OpenSSH `sftp-server`。测试仅使用临时目录，验证列出目录、建目录、上传、下载的字节比对、同名保护、文本预览与写回、文件和空目录删除及断开状态。完成 65 MiB 回环双向流式传输，检查短写与断开清理、并发更改保护及 POSIX 模式保留。 |
| 真实本地 PTY | 隔离的 `/bin/sh` 使用临时 HOME，验证命令输入、输出、行列调整、退出码及 OSC 133 透传。生产 Windows 通过 portable-pty 使用 ConPTY 启动 PowerShell / WSL，macOS 提供本机 Shell。 |
| 流式规则、凭据、会话记录和更新 | 验证 ANSI 跨数据块、区分大小写、整行与匹配着色、Unicode 和备用屏旁路、日志滚动和错误、跨分卷精确预览与导出、凭据事务、已知主机保护、更新状态及手动回退。Windows DPAPI 代码和专属测试通过交叉编译，实际 DPAPI 测试需 Windows。 |
| 前端隔离夹具 | TypeScript 和 Vite 生产构建通过。6 项 Chromium headless 测试通过，覆盖窗口控制 IPC 参数、主题、浮动和固定抽屉、标签改名与中键关闭、拖拽分屏与回拖、四分屏和放大、广播、内联认证、SFTP 传输及增删、查找与告警筛选、右键添加规则、七个设置区、快捷键重录、保存和恢复工作区、导出日志、更新提醒与取消、下载与安装重试。另验证 OSC 7 跟随和手动路径、命令吸顶/折叠/展开与返回实时 xterm、档案预览和完整导出入口。这里的 SSH/SFTP/更新回包由隔离夹具驱动，真实协议结果见上面的 Rust 测试。 |
| macOS 原生隐藏 smoke | 真实 WKWebView 创建时隐藏，并验证窗口不可见、未聚焦且无系统装饰。通过真实 WebView IPC 往返二进制哨兵数据后写入隔离目录的 `webview-ready` 并退出。 |
| Windows x64 | 从 macOS 执行带 `custom-protocol` 的 `cargo xwin check --locked --tests`，并交叉链接。Windows 发布模式的输出通过 `file` 确认为 x86-64 PE32+ GUI。Windows 桌面窗口控制、WebView2 拖文件、系统剪贴板与 IME、ConPTY 下的 PowerShell 和 WSL、原生 DPAPI 与签名安装仍需隔离 Windows 真机。 |

## 截图对照

18 张生产截图和 16 张配对参考图均以 1280×800 Chromium 视口捕获。原型捕获脚本仅调整窗口外围桌面边距、窗口尺寸和原型评审控件的显示。逐屏对照了颜色、标题栏、抽屉、落点遮罩、窗格边界、状态条、设置和浮层。生产截图数据来自独立测试夹具。生产版本铺满当前窗口，原型的白色外边距、窗体阴影和评审控件属于参考页面。截图中的远端内容、主机数和队列取决于夹具。图片包含 macOS 字体回退。

| 场景 | 截图与观察 |
| --- | --- |
| 深色单窗格 | [01](screenshots-v4/01-dark-single.png)。标题栏为 40px，底部为 24px，使用原型中性炭灰和曲线标签耳。xterm 的字宽和真实行高决定每行列数。 |
| 主机抽屉及落点 | [02](screenshots-v4/02-host-drawer-drop.png)。固定抽屉为 280px，推挤终端并重新计算 PTY 行列。落点有蓝色边框和半透明遮罩。macOS 本地组显示本机 Shell。 |
| SFTP 列表和预览 | [03](screenshots-v4/03-sftp-list.png)、[04](screenshots-v4/04-sftp-preview.png)。生产界面有可直接输入的远端路径、真实文件操作和 UTF-8 写回。空队列时省略队列容器。 |
| 四分屏 | [05](screenshots-v4/05-quad.png)。逐窗格核对真实 xterm 行文本与前景像素，复测拖拽、放大和调节尺寸后输出仍可见。 |
| 高亮设置 | [06](screenshots-v4/06-highlights.png)。保留 216px 设置导航、规则集、快捷预设、实时预览。规则列表另有匹配类型与顺序按钮，已有规则按原配置读入。 |
| 浅色单窗格、查找和命令 | [07](screenshots-v4/07-light-single.png)、[08](screenshots-v4/08-light-search.png)、[08b](screenshots-v4/08b-light-command.png)。浅色画布与深色共用尺寸，查找使用 xterm 搜索装饰和告警索引，命令面板显示当前平台和保存数据。 |
| 更新与内联指纹 | [09](screenshots-v4/09-update-reminder.png)、[10](screenshots-v4/10-update-details.png)、[11](screenshots-v4/11-inline-fingerprint.png)。更新和认证均使用应用内浮层或窗格卡片。 |

### 本轮的逐场景对照

| 对照输出 | 核对记录 |
| --- | --- |
| [组 1](screenshots-v4/comparison/group-1.png) | 深色终端、主机抽屉与拖拽落点、远端文件列表。280px 抽屉保留分组和计数。实际标签、主机名和传输队列随夹具数据变化。 |
| [组 2](screenshots-v4/comparison/group-2.png) | 文件预览的保存、下载和关闭位于标题区，底部显示 UTF-8 和保存状态。四分屏使用真实渲染网格。高亮设置保留 216px 导航，生产保留匹配方式、规则顺序及显式保存。 |
| [组 3](screenshots-v4/comparison/group-3.png) | 浅色单窗格、查找和命令面板。窗体尺寸、控制区位置与原型对应，文字流由 xterm 网格和真实字形决定。macOS 本地入口显示本机 Shell。 |
| [组 4](screenshots-v4/comparison/group-4.png) | 内联指纹、命令吸顶和单块折叠。生产从实时 PTY 标记取得命令边界，折叠发生在独立回看层。 |
| [组 5](screenshots-v4/comparison/group-5.png) | 展开、记录与外观。记录采用同层级的图标卡片和开关，保留可编辑目录、阈值和时间戳。外观保留三张主题预览、字号与字体卡片、状态栏、窗格淡化和恢复开关。 |
| [组 6](screenshots-v4/comparison/group-6.png) | 工作区分组、图标、布局副标题及分屏保存入口。生产保留重命名与删除入口。 |

16 对原始图位于 [reference](screenshots-v4/reference/)，并排输出位于 [comparison](screenshots-v4/comparison/)。除配对截图外，另保留了应用更新提示与详情两张生产状态截图。

## 实现边界

- 终端使用 xterm DOM 渲染和真实 PTY，以保留光标移动、选区、鼠标报告、IME、粘贴和 Vim/top 的备用屏。调整 WebGL 为 DOM 渲染后，窗口重排及抽屉尺寸变动通过实际前景像素检查。
- 命令块来自真实 shell 发出的 OSC 133 生命周期。退出码使用 D 标记，耗时是本机观察 C 到 D 的单调时钟间隔，受到远端输出批次影响。普通缓冲区支持吸顶、复制、单块和全部折叠/展开。无标记、原生备用屏和已淘汰滚动历史继续遵循 xterm 行为。折叠层用于回看，返回终端可继续输入，折叠不会改写输出。未修改系统或用户 shell 配置。
- 日志快速预览明确区分 xterm 缓冲区和真实会话档案。档案预览最多读末尾 32 KiB，完整导出按滚动分卷顺序流式合并点击导出时已写入的字节，保存到系统下载目录。档案范围为一次实际连接，重连开始新的档案。
- SFTP 上传通过 256 KiB 浏览器分片和具备背压的二进制 IPC 流式传至远端。下载从 SSH 通道写入系统下载目录的本地临时文件，完成后以安全文件名提交。进度以实际字节计量，常规传输已移除 64 MiB 限制。链路仍可用时清理中断的远端临时文件，网络丢失可能留下临时文件。
- 编辑仅支持 256 KiB 内的 UTF-8 普通文件。同目录临时文件保留 POSIX 模式与属主、属组，检查原内容后通过 OpenSSH POSIX rename 扩展原子替换。不支持扩展、权限不足或检测到并发修改时保护原文件。SFTP v3 标准不包含 ACL 或扩展属性，其他客户端在最后检查与提交之间修改仍存在竞争窗口。
- 目录跟随只消费带绝对路径的 OSC 7 file URI。无标记时可以打开面包屑旁的路径输入，也能用终端链接定位远端目录。
- 当前 ProxyJump 支持一个已保存的独立跳板，跳板和目标分别验证主机指纹与认证。启动恢复保留布局与连接地址，重新连接由用户发起。凭据通过现有 DPAPI 或进程内保护路径处理。
- 原型定稿并未逐像素复刻。保留的差异包含实时 PTY 与折叠回看层、校验及设置保存方式、额外的路径输入和工作区编辑入口。测试没有在真实 Windows 上运行应用和安装程序。

## 本机复现

从仓库根目录运行。此前的本机工具链已在 `.local`，Playwright 仅启动 headless Chromium。

```sh
npm run build
scripts/local-rust cargo fmt --manifest-path src-tauri/Cargo.toml --check
CARGO_TARGET_DIR="$(cat .local/build-dir)" scripts/local-rust cargo test --locked --manifest-path src-tauri/Cargo.toml
PLAYWRIGHT_BROWSERS_PATH="$(cat .local/browser-dir)" TERMINAL_CAPTURE="$PWD/docs/screenshots-v4" npm run test:ui -- --workers=2
PLAYWRIGHT_BROWSERS_PATH="$(cat .local/browser-dir)" node scripts/capture-terminal-v4-reference.mjs
shasum -a 256 prototype/terminal-redesign-v4.html
```

macOS 创建隔离的临时目录，应用从创建起隐藏。

```sh
terminal_build=$(cat .local/build-dir)
CARGO_TARGET_DIR="$terminal_build" scripts/local-rust cargo build --locked --manifest-path src-tauri/Cargo.toml --features custom-protocol
terminal_smoke=$(mktemp -d /tmp/terminal-v4-smoke.XXXXXX)
"$terminal_build/debug/terminal" --headless-smoke "$terminal_smoke/data"
cat "$terminal_smoke/data/webview-ready"
```

Windows 交叉验证仅本机执行。当前机器使用已有 APFS 构建目录、Microsoft SDK/CRT 以及 LLVM/LLD。为本地 Homebrew 工具补齐动态库查找路径后运行。

```sh
terminal_llvm=$(cat .local/llvm-dir)
export DYLD_LIBRARY_PATH="$terminal_llvm/z3/5.5.0/lib:$terminal_llvm/llvm/23.1.7_1/lib:/opt/homebrew/lib"
export PATH="$PWD/.local/xwin-bin:$terminal_llvm/llvm/23.1.7_1/bin:$terminal_llvm/lld/23.1.7/bin:$PWD/.local/cargo/bin:$PATH"
export CARGO_HOME="$(cat .local/windows-cargo-dir)" RUSTUP_HOME="$PWD/.local/rustup" CARGO_TARGET_DIR="$(cat .local/build-dir)"
cargo xwin check --locked --manifest-path src-tauri/Cargo.toml --tests --target x86_64-pc-windows-msvc --features custom-protocol
cargo xwin build --locked --release --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc --features custom-protocol
file "$CARGO_TARGET_DIR/x86_64-pc-windows-msvc/release/terminal.exe"
```
