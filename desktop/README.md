# Domo 桌面客户端 · NSH + TSX

Domo 的桌面入口使用 NSH 原生组件和 signals。[Rune 版本](../client/) 保留作回退和行为对照。公共数据类型来自 [daemon 协议](../daemon/src/protocol.ts)，[交互测试](App.test.tsx)和 Rune A9 共用 [示例数据](../client/fixtures/)。协议和服务端保持不变。

## 在云端开发

在仓库根目录安装依赖，确保 [NSH CLI](https://nsh.dev) 和 Bun 位于 `PATH`。当前验证版本为 NSH 0.11.1 和 Bun 1.5.0。初次检查会生成 `desktop/.nsh/` 下的类型声明。命令使用仓库安装的 TypeScript。

```sh
bun install --frozen-lockfile
bun run desktop:check
bun run desktop:test
bun run desktop:build
```

- `desktop:check` 检查 TSX 客户端和通信助手的类型。
- `desktop:test` 依次运行 NSH 无头测试和 Bun 通信测试。端到端用例在临时目录里编译助手，启动[脚本模型服务](../daemon/test/serve-scripted.ts)，从界面发消息、答复一张问题卡，最后核对服务端状态。无需 API 密钥或正在运行的 Domo。
- `desktop:build` 生成两个入口的发布版 QuickJS 字节码，分别放到 `desktop/.nsh/out/demo` 和 `desktop/.nsh/out/live`。生成 macOS 应用包和签名需要单独处理。
- NSH 负责运行 `*.test.tsx` 和 `src/*.test.ts`。根目录的 `bunfig.toml` 让 Bun 跳过这些文件，保留 `bridge/*.spec.ts`。单独运行服务端回归可以用 `bun run test`。

有图形环境时，运行 `bun run desktop:demo` 打开 [App.tsx](App.tsx)。示例数据保存在内存里，发送消息只产生本地回显。云端没有桌面宿主时，可选装 NSH Web 测试组件，用以下命令检查布局。应用本身不嵌入 WebView。

```sh
cd desktop
nsh test --target web App.tsx <<'EOF'
await app.setViewport(1060, 760);
await app.waitFor("id:reply-input:call:q1");
await app.screenshot(".nsh/chat.png");
await app.press("id:nav:tasks");
await app.waitFor("id:tasks-board");
await app.screenshot(".nsh/tasks.png");
EOF
```

## 连接开发实例

[Live.tsx](Live.tsx) 连接已运行的 `domod`，界面操作会改变目标实例的数据。使用独立的开发实例，并将 `DOMO_HOME` 指向含 `domo.sock` 的目录。开发测试不要使用个人实例。未指定环境变量时，助手按原客户端约定查找用户主目录下的默认实例。

```sh
DOMO_HOME=/path/to/test-instance bun run desktop:live
```

启动命令先用 Bun 为当前平台编译 [domo-desktop-bridge](bridge/main.ts)，再把它所在目录临时加到 `PATH`。该助手使用标准输入输出与 TSX 通信，通过 Unix socket 访问本地服务。它不启动或停止 `domod`。目前助手随 Bun 运行时一起编译，在 Linux x64 上约 154 MiB，生成文件已排除在版本控制外。

[权限清单](nsh.json)仅允许启动指定助手，界面没有通用文件系统或网络权限。允许的请求覆盖状态、历史、事件流、配置读写、Pi 与 Codex 状态，以及发送、决策、任务操作和取消日程。每次连接先订阅事件，再读取快照。断线自动重连，失败的写入由用户手动重试。Vault 只显示密钥来源，输入新值后会清空输入框。助手仅转发约定的配置字段错误和保存结果，不把服务端原始错误传到界面。

## 在开发机生成本机包

运行 `bun run desktop:package` 生成 [Packaged.tsx](Packaged.tsx) 对应的本机应用，输出位于 `desktop/.nsh/package/`。macOS 14 及以上使用 AppKit，Linux 使用 GTK 4。发布入口通过 `asset:/bridge/bin/domo-app-bridge` 使用随包附带的助手，禁用从 PATH 启动其他程序。macOS 默认使用临时签名，可通过 `DOMO_SIGN_IDENTITY` 指定签名身份。

与原客户端相同，管理助手在构建时记录当前仓库根目录与 Bun 路径，应用依赖这两处路径和仓库已安装的依赖。移动仓库或更换 Bun 路径后需要重新构建。安装脚本在 Mac 上更新 `~/Applications/Domo.app`，只有更新前已打开才会重新打开。打包命令本身不会安装或启动应用。

打包版连接时优先复用正在运行的服务。没有响应时才尝试启动进程组独立的 `domod`。关闭窗口或退出客户端不会关闭服务。管理助手将启动标记和套接字身份保存在服务目录下独立的 `domod-manager.sqlite`，仅在验证归属且任务空闲时允许重启。由终端或 launchd 启动的实例仍由原方式管理。Computer 和 Domod 菜单可打开日志，Agents 可打开已保存的队友工作目录。

## 功能与验收范围

| 区域 | 现状 |
| --- | --- |
| Chat | Markdown、流式回复、历史分页、提问与审批、任务验收。聊天文本不会自动批准命令。支持通过文件选择器、拖放或粘贴添加附件，单文件上限 20 MiB。可取消上传、重试和预览图片。交付物支持文档、表格与图片预览，按版本保留批注。 |
| Inbox、Tasks | 共享问题草稿和处理状态，支持四列看板、窄窗口列表、展开、验收、继续、停止和丢弃。 |
| Schedules | 显示计划和下次运行时间，支持取消。 |
| Agents、Settings | 首次设置打开 Agents。可编辑 Domo、分类器、队友、工作目录和 MCP，检查 Pi 与 Codex 状态。Vault 单独保存或移除密钥。保存配置前会检查外部改动，必要时提示重启服务。 |
| 主题 | Monochrome 和 Warm Paper 跟随系统，Pixel Glow 固定深色，Aqua 固定浅色。首次连接会尝试只读导入 Rune 的外观、快捷键、侧栏、任务视图与已忽略提醒，后续使用 NSH Storage。 |

主题代码集中在 [src/design](src/design/)，视觉约束见 [DESIGN.md](DESIGN.md)。Pixel Glow 的按键响应使用原生动画近似原版，缺少着色器支持时保留基础配色。无头测试覆盖六种外观的对比度、切换主题时保留输入和窗口缩放。Web 截图用于检查布局。

已在 Live 入口实现全局呼出、通知、窗口驻留、菜单和侧栏缩放。演示窗口不注册全局快捷键，也不发送系统通知。发布前仍需在 macOS 实机核验 AppKit 窗口、中文输入法、VoiceOver、Metal 动效和功耗、安装与签名。

## 交付物审阅

从 Chat、Inbox 和 Tasks 的交付物卡片打开预览。在宽度达到 860 点时并排显示，窄窗口使用弹窗。可选择 Markdown 片段或键入引用添加批注，一次反馈最多 50 条。CSV、TSV 与 JSON 表格支持排序和多行选择，发送时使用源文件行号。失败的反馈和不同版本的草稿保留在当前窗口内。

助手仅为专用快照目录中的普通文件提供预览，拒绝符号链接、硬链接和越界路径。文档和表格上限为 2 MiB，图片上限为 20 MiB。按 Open 时，未知类型的文件只在文件管理器中定位。
