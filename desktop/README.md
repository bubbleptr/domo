# Domo 桌面客户端 · NSH + TSX

Domo 的桌面入口使用 NSH 原生组件和 signals。[Rune 版本](../client/) 保留作回退和行为对照。公共数据类型来自 [daemon 协议](../daemon/src/protocol.ts)，[交互测试](App.test.tsx)和 Rune A9 共用 [示例数据](../client/fixtures/)。

## 在云端开发

在仓库根目录安装依赖，确保 [NSH CLI](https://nsh.dev) 和 Bun 位于 `PATH`。当前验证版本为 NSH 0.12.0 和 Bun 1.5.0。初次检查会生成 `desktop/.nsh/` 下的类型声明。命令使用仓库安装的 TypeScript。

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

macOS 上，开发、联调和打包使用锁文件中与 CPU 架构匹配的 Bun 1.5.0 编译通信助手。该可选依赖不替换系统 Bun，也不改变启动 `domod` 的路径。若跳过可选依赖，会改用当前 Bun。部分旧版 Bun（实测包括 1.3.12）生成的助手无法通过 macOS 签名校验，出现此错误时请运行 `bun install --frozen-lockfile` 安装可选依赖，或使用 Bun 1.5.0 构建。

有图形环境时，运行 `bun run desktop:demo` 打开 [App.tsx](App.tsx)。示例数据保存在内存里，发送消息只产生本地回显。要验证发布版字节码，可在 `desktop/` 运行 `nsh test --release`。

### 单独验证 WebView 审阅区

在仓库根目录运行 `bun run desktop:review-lab`。[实验入口](src/review/webview/App.tsx)使用独立的 [nsh.json](src/review/webview/nsh.json)，只显示内置离线页面，不加载交付的 HTML，不连接 `domod` 或 Artideck。正式包不授予 WebView 权限。

1. 打开 Daily planner v1，确认先显示原生日程。点击 Start interactive preview 后才创建 WebView。选择 Timeline 或 Cards，原生反馈框应出现 `Choice A` 或 `Choice B`。补充一条中文意见，再改选，意见应保留。发送只在内存中回显。
2. 切换顶部主题，检查网页与原生面板同步变色。切到 v2 应看到另一份日程和空草稿。切回 v1 或跨过 860 点窗口宽度，草稿应恢复，预览需重新启动。关闭审阅区后直接打字，应落在聊天输入框。
3. 分别在 macOS WKWebView 和 Linux WebKitGTK 6.0 的真实窗口检查首次加载、连续开关十次后的进程和内存。Linux 缺库或不能启动 WebKit 沙箱时应保留原生日程、草稿和重试按钮，不要禁用沙箱。`desktop:test` 只验证原生状态，不能代替网页交互检查。

### 在 Linux 上验证原生窗口

安装 NSH Linux 测试组件、GTK 4、Graphene、Xvfb 和 xauth。在仓库根目录运行以下步骤，检查示例窗口的主题、提问卡、发送和看板。截图写入已忽略的 `.nsh/`。如只有 NSH Web 测试组件，可将命令中的 `--target linux --headless` 替换为 `--target web` 做布局检查。应用本身不嵌入 WebView。

```sh
cd desktop
nsh test --target linux --headless App.tsx <<'EOF'
await app.waitFor("id:composer");
await app.setViewport(1060, 760);
await app.waitFor("id:reply-input:call:q1");
for (const theme of ["pixelGlow", "aqua", "default"]) {
  await app.press("id:nav:settings");
  await app.press("id:theme:" + theme);
  await app.press("id:settings-close");
  await app.waitFor("id:composer");
  await app.screenshot(".nsh/" + theme + ".png");
}
await app.type("id:composer", "Check the build");
await app.press("id:send");
await app.waitFor("id:item:7");
await app.type("id:composer", "Keep the build cache");
await app.press("id:project-picker");
await app.press("text:Domo");
await app.waitFor("id:item:6");
await app.type("id:composer", "Add a test for feature.txt");
await app.press("id:send");
await app.waitFor("id:item:8");
await app.screenshot(".nsh/project-chat.png");
await app.press("id:project-picker");
await app.press("text:全部");
await app.waitFor("id:item:7");
await app.screenshot(".nsh/global-chat.png");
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

聊天默认显示最近 200 条，向前每次加载 50 条。重连时根据消息序号合并历史。流式增量没有序号，客户端按完整增量与快照尾部的重叠去重，最终正文以服务端完整消息为准。点击消息内的链接时，macOS 助手只打开经检查的 HTTP、HTTPS 或单收件人邮件地址，本机路径只在 Finder 定位。

## 在开发机生成本机包

运行 `bun run desktop:package` 生成 [Packaged.tsx](Packaged.tsx) 对应的本机应用，输出位于 `desktop/.nsh/package/`。macOS 14 及以上使用 AppKit，Linux 使用 GTK 4。发布入口通过 `asset:/bridge/bin/domo-app-bridge` 使用随包附带的助手，禁用从 PATH 启动其他程序。macOS 默认使用临时签名，可通过 `DOMO_SIGN_IDENTITY` 指定签名身份。

与原客户端相同，管理助手在构建时记录当前仓库根目录与 Bun 路径，应用依赖这两处路径和仓库已安装的依赖。移动仓库或更换 Bun 路径后需要重新构建。安装脚本在 Mac 上更新 `~/Applications/Domo.app`，只有更新前已打开才会重新打开。打包命令本身不会安装或启动应用。

打包版连接时优先复用正在运行的服务。没有响应时才尝试启动进程组独立的 `domod`。关闭窗口或退出客户端不会关闭服务。管理助手将启动标记和套接字身份保存在服务目录下独立的 `domod-manager.sqlite`，仅在验证归属且任务空闲时允许重启。由终端或 launchd 启动的实例仍由原方式管理。Computer 和 Domod 菜单可打开日志，Agents 可打开已保存的队友工作目录。

## 功能与验收范围

| 区域 | 现状 |
| --- | --- |
| 侧栏项目选择器 | 默认「全部」：Chat 显示全局对话，Tasks 显示所有任务。选中项目后进入独立对话，Tasks 筛选同一份任务清单，Inbox 始终汇总所有项目。新建只需名称，配置、归档和恢复均在同一菜单。旧服务未提供项目列表时隐藏相关控件。 |
| 项目对话 | `/state` 返回 `projectStreams`（可为空对象）才支持独立项目对话。仅返回 `projectChat: true` 的旧服务仍可筛选任务，但项目聊天和项目产物反馈提示升级，不会代发到全局。项目消息携带 `projectId`，全局聊天只显示未标记的消息。流式文字、活动和等待回复状态按范围独立更新。认领任务不改变旧消息。Inbox 和任务卡的产物反馈跟随交付目标，不受侧栏选择影响。 |
| 历史与草稿 | `/state.feed` 保留混合的最近 200 条供 Inbox 等使用。全局聊天向前翻页用 `GET /feed?scope=global&before=…&limit=50`，即使首屏全是项目消息也可加载；旧服务回退到混合分页后过滤。项目首次打开及重连时用 `GET /feed?projectId=…&limit=50` 刷新，向前翻页带 `before`。各范围在窗口内存中分别保留分页、草稿和附件，发送失败回填原处。 |
| 任务归属 | 在「全部」下可切换全部任务与未归属任务。看板和窄窗列表均标明项目；未归属任务可点「认领」选择活动项目（需有工作项 ID），以服务端推送的任务列表为准。 |
| 历史任务 | 看板保留所有开放单，每个项目和未归属组各显示最近 50 张已结束的单。从交付回复跳转到更早的任务时，客户端按任务 ID 单独读取。 |
| Chat | Markdown、流式回复、历史分页、提问与审批、任务验收。聊天文本不会自动批准命令。支持通过文件选择器、拖放或粘贴添加附件，单文件上限 20 MiB。可取消上传、重试和预览图片。交付物支持文档、表格与图片预览，按版本保留批注。 |
| Inbox、Tasks | 共享问题草稿和处理状态，支持四列看板、窄窗口列表、展开、验收、继续、停止和丢弃。 |
| Schedules | 显示计划和下次运行时间，支持取消。 |
| Agents、Settings | 首次设置打开 Agents。可编辑 Domo、分类器、队友、工作目录和 MCP，检查 Pi 与 Codex 状态。Vault 单独保存或移除密钥。保存配置前会检查外部改动，必要时提示重启服务。 |
| 主题 | 默认主题 Default 跟随系统，Pixel Glow 固定深色，Aqua 固定浅色。首次连接会尝试只读导入 Rune 的外观、快捷键、侧栏、任务视图与已忽略提醒，后续使用 NSH Storage。 |

主题代码集中在 [src/design](src/design/)，视觉约束见 [DESIGN.md](DESIGN.md)。Pixel Glow 的按键响应使用原生动画近似原版，缺少着色器支持时保留基础配色。无头测试覆盖四种外观的对比度、切换主题时保留输入和窗口缩放。Web 截图用于检查布局。

### macOS 发布前验收

演示窗口不注册全局快捷键，也不发送系统通知。Linux 的 Xvfb 测试可验证 GTK 布局和输入，系统权限、通知与快捷键依赖实际桌面。以下项目留给独立的 Mac 测试环境，使用临时数据目录和脚本模型。

- 核对 AppKit 的窗口恢复、侧栏缩放、关闭驻留、全局呼出、菜单与点击通知回到 Chat。
- 确认中文输入法选词不会误发送，VoiceOver 能读出关键控件，文件选择、拖放、粘贴及 Finder 定位正常。
- 对比四套主题的文字、气泡、Metal 动效、降低动态效果和空闲功耗。Pixel Glow 的按键波纹使用近似实现。
- 检查签名、更新与原有偏好导入。确认仅更新前已运行的应用会重新打开，外部服务与忙碌任务不会被重启。

在 macOS 上验收已启动的 NSH 包时，先从仓库根目录运行 `bun run desktop:window "/绝对路径/Domo.app"`。该命令使用 Swift 和辅助功能接口，只检查指定路径的进程、主窗口及 Chat、Tasks、Agents 三个导航标识，不启动应用、不切换桌面、不读取对话正文。运行环境需已有辅助功能权限。检查器的单元测试使用 `swift test --package-path desktop/macos`。

若当前桌面是另一个应用的全屏空间，`AXWindows` 可能返回空列表。检查器也会查询 `AXMainWindow` 和 `AXFocusedWindow`。输出 `Domo window ready` 表示主窗及导航可访问，窗口可能仍位于其他桌面。要在屏幕上查看，可点 Dock 中的应用图标。隐藏、最小化或未就绪时返回 1，权限或查询异常时返回 2。不要仅凭窗口列表为空就回滚，服务连接和业务数据需另行核对。

## 交付物审阅

从 Chat、Inbox 和 Tasks 的交付物卡片打开预览。在宽度达到 860 点时并排显示，窄窗口使用弹窗。可选择 Markdown 片段或键入引用添加批注，一次反馈最多 50 条。CSV、TSV 与 JSON 表格支持排序和多行选择，发送时使用源文件行号。失败的反馈和不同版本的草稿保留在当前窗口内。

助手仅为专用快照目录中的普通文件提供预览，拒绝符号链接、硬链接和越界路径。文档和表格上限为 2 MiB，图片上限为 20 MiB。按 Open 时，未知类型的文件只在文件管理器中定位。
