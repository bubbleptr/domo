# Domo

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Bun](https://img.shields.io/badge/Bun-%3E%3D1.3-14151a?logo=bun&logoColor=white)
![NSH](https://img.shields.io/badge/NSH-0.12.0-22334e)
![Platform](https://img.shields.io/badge/platform-macOS%2014%2B-lightgrey)

[English](README.md) · 简体中文

一个常驻的本地个人云电脑与编码、事务参谋。你可以在全局或各项目的独立对话里与 `domo` 交流。`domo`（前厅）可以直接跑安全分类器把关的轻量本机 `bash`，也能把复杂编码/长任务交给后厨的命名 `teammates`（`pi` 或 `codex`）；每位 teammate 严格在跨任务持久化的独立工作区内工作（含默认联网），干完一轮活后通过 `submit_for_review` 直接把结果摘要、截图与输出文件内联交回聊天、Inbox 与任务板对齐审阅，由 `domo` 对照派单目标验收结单，需要你判断的才留给你拍板（`complete_task` / `Complete`）。设计见 [docs/spec.md](docs/spec.md)，本地协议见 [docs/protocol.md](docs/protocol.md)。

- `daemon/`：`domod`，Bun + TypeScript，建在 [`@aoa-dev/sdk`](https://www.npmjs.com/package/@aoa-dev/sdk) 上。
- [`desktop/`](desktop/README.md) 是默认桌面客户端，使用 [NSH](https://nsh.dev) 原生组件与 TSX 开发，零 WebView。界面通过本机通信助手连接 `domod` 的 Unix socket。
- [`client/`](client/) 保留旧版 Rust + Rune 实现，供对照和回退。只有构建旧版时才需要[指定的 Rust 工具链](client/rust-toolchain.toml)。

<p align="center">
  <img src="docs/screenshots/chat.png" alt="Domo Chat 视图" width="49%" />
  <img src="docs/screenshots/tasks.png" alt="Domo Tasks 看板视图" width="49%" />
</p>

*上图为旧版 Rune 客户端的 Chat 与 Tasks 页面。*

## 环境要求

- macOS 14 或更高版本，用于 `Domo.app`、内核 Seatbelt 沙箱与 LaunchAgent 常驻。Linux 可做无头检查并构建 GTK 4 客户端。
- [Bun](https://bun.sh) `>= 1.3` 和 [NSH CLI](https://nsh.dev) `0.12.0`，均需加入 `PATH`
- 打包 macOS 应用需要 Xcode 26 或更高版本，用于编译[青柠图标](docs/design-system.md#应用图标)。
- **后厨运行时（按需）**：本机 `pi` CLI 和/或 `codex` CLI（`>= 0.154`）

## 运行

```bash
git clone https://github.com/bubbleptr/domo.git
cd domo
bun install --frozen-lockfile
bun run domod
```

在另一个终端进入同一仓库根目录，连接运行中的 `domod`。

```bash
bun run desktop:live
```

两个终端使用同一个 `$DOMO_HOME/domo.sock`（默认 `~/.domo/domo.sock`）。首次启动时，在 **Agents** 配置模型与队友，在 **Settings → Vault** 保存密钥。

只想查看界面时，安装依赖后直接运行 `bun run desktop:demo`。示例窗口使用内存中的样例数据，无需启动 `domod`，也不会注册全局快捷键或发送系统通知。

运行 `bun run desktop:package` 可在 `desktop/.nsh/package/` 生成当前平台的应用包。要直接构建并安装到 `~/Applications/Domo.app`，运行 `scripts/build-app.sh`。应用启动时优先连接现有服务，找不到时使用构建时的仓库和 Bun 路径启动 `domod`，请保留这两个路径。**Settings → Computer** 中的 **Open log** 可查看日志，**Restart domod** 可重启由应用启动且当前空闲的服务。手动或 `launchd` 启动的服务仍通过原方式重启。

## 界面

- **左栏页面**：`Chat · Inbox · Tasks · Schedules · Agents`，底部 `Settings`（或 `⌘,`）在当前页上打开设置对话框。
- **项目对话**：全局 Domo Chat 和每个项目各自保留对话、草稿、流式回复与模型记忆。各入口使用同一个 Domo，共享任务记录和 Inbox。认领任务不会搬动旧对话。从混合对话升级时，旧消息仍可查阅，模型从新上下文开始。
- **项目约束**：每轮项目对话和新派单都会将项目信息、本机目录及约束文档前 16 KiB 发给相应模型，请只指定可分享的 UTF-8 文档。队友仍在自己的工作区使用仓库副本。目录或文档离线时可在「配置项目」重新定位；任务卡显示派单当时是否带入约束，之后更改文档不会改写旧单。
- **Chat**：`Enter` 发送、`Shift+Enter` 换行（`Settings → General` 可改成 `⌘↵` 发送、`Enter` 换行），往上翻一页 50 条地拉更早的记录；可通过文件选择器、拖放或粘贴添加附件（单个最大 20 MB，存在 `~/.domo/uploads/`）。任务完成时，`domo` 的回复气泡内直接内联显示结果截图和产出文件芯片，点开可预览图片、文档或表格并发送批注。
- **Inbox**：统一收拢待回答的 `Question` 提问卡（以及历史/自定义决策卡）、`domo` 升级给你验收的 `in_review` 任务卡和连续失败的任务告警。Inbox 是聊天的补漏清单：`in_review` 卡一直留到任务真正被处理（在 Inbox、Tasks 页或聊天里 `Complete`，或回复返工让任务回到进行中）才消失，卡上提供 `Complete`、`Reply`（切回聊天并在输入框带上任务引用）与 `Show in Tasks`，没有「标为已读」。
- **Tasks**：按生命周期分 `Queued · In progress · In review · Done` 四列看板（窗口较窄时自动退回列表视图，列表卡片默认展开、可点标题收起）；明确区分未开跑的 `Queued` / `Queued for <worker>` 与已绑定工作区等待原队友槽位的 `Waiting for <worker>`；展开卡片可查看所属 `worker`、运行次数、完整摘要、`artifacts` 截图与文件，以及 `Answer in Chat` / `Complete` / `Stop` / `Discard` / `Continue` 操作。
- **Schedules**：展示活跃的一次性提醒与周期日程，支持一键取消。
- **Agents**：配置 `domo` 与 1–8 位命名 `teammates`（名称支持中文与空格、保存后锁定不可改名、可选 `Open folder` 直达持久工作区 `agents/<workspace>/`、专长描述、`Pi` / `Codex` runtime 与对应模型/推理强度），并实时显示每个 teammate 正在运行或排队的任务。
- **Settings**：分 `General`（唤起快捷键、发送键、主题 `Default` / `Pixel Glow` / `Aqua`）、`Computer`（`workspacesDir`、`domod` 状态、日志、重启与 `Experimental` 开关）和 `Vault`（所有 API Key）。Agents 和 Settings 编辑同一份草稿，多数改动保存即生效，不打断正在跑的任务。增删 teammate（删除保留磁盘工作区目录）、切换 runtime 或移动 `workspacesDir` 等拓扑改动需要重启 `domod`。key 写进 `~/.domo/env`（`0600`），Vault 只显示「`Saved` / `From environment` / `Missing`」，不回显值。
- **快捷键与本机偏好**：`⌃⌥⌘D` 从任意应用唤起 Chat 并聚焦输入框，在 Domo 里再按一次隐藏窗口（`General` 里可改键或关掉）。macOS 下关闭窗口后应用继续驻留。NSH Storage 在本机保存唤起快捷键、发送键、主题、Tasks 视图、已忽略告警与侧栏布局。macOS 正式客户端首次从 `~/Library/Application Support/dev.domo.app/prefs.json` 导入缺失的偏好，保留原文件。

### 在 Claude Code 里用 Domo（MCP）

这是实验性功能，默认关闭：先在 `Settings → Computer → Experimental` 点击 `Enable MCP` 并保存（即时生效，不用重启；关闭后工具一律报错）。之后只要 `domod` 跑着，就可以把 Domo 接进 Claude Code（或任何 stdio MCP 客户端），在那里派单、等交付、回答队友的提问：

```bash
claude mcp add --scope user domo -- bun <仓库路径>/daemon/src/main.ts mcp
```

`main.ts mcp` 只是连到运行中 `domod` 的 stdio MCP 服务（`$DOMO_HOME/domo.sock`，设了 `DOMO_PORT` 时走回环端口 + `~/.domo/token`）：不起守护进程、不写 `~/.domo`、不读任何 key；`domod` 没在跑时工具直接报错。`domod` 用了自定义 `DOMO_HOME` 或 `DOMO_PORT` 时，同样传给 MCP 服务：`claude mcp add … -e DOMO_HOME=… -- bun …`。六个工具：

| 工具 | 作用 |
| --- | --- |
| `inspect_tasks` | 列出 teammates 与任务（状态、摘要、产物路径、待答提问） |
| `dispatch_task` | 派单，任务记 `via: "mcp"`，交付时不唤醒前厅 `domo`，只发 notice 与系统通知 |
| `append_task` | 追加指令或返工，可 `interrupt`，可续跑已交付/已完成/失败的任务 |
| `wait_task` | 等到任务需要你：提问、交付、失败、停滞或被关闭；默认 300 秒、最长 1500 秒，超时返回当前状态，可再次调用 |
| `list_decisions` | 列出可回答的队友提问 |
| `answer_question` | 回答队友的 `Question` 卡；审批卡一律拒绝，只能在 Domo 里由你本人处理 |

结单（`Complete`）、丢弃、审批与日程只在 Domo 客户端里操作。`wait_task` 超过约 2 分钟时 Claude Code 会把调用转到后台，结束后照常回到对话。

声明了 MCP Tasks 扩展（`io.modelcontextprotocol/tasks`，协议 2026-07-28）的客户端调用 `wait_task` 时，若任务还不需要你，拿到的是一个可轮询的 MCP task，不受 1500 秒上限约束；它完成时的结果与同步 `wait_task` 相同。取消这个 task 只是不再等待，队友照常工作。客户端同时声明了表单 elicitation 时，队友的 `Question` 卡会以表单直接问你本人，答复走与 `answer_question` 相同的闸门；你拒绝作答时，这次等待以当前状态结束，提问仍保留，可用 `answer_question` 或在 Domo 里回答。审批卡永远不会出现在表单里。

开机常驻（macOS LaunchAgent，登录时启动、退出自动拉起，日志在 `~/.domo/domod.log`）：

```bash
scripts/launchd.sh save-keys   # 把 config.json 引用的 key 从当前 shell 存进 ~/.domo/env（0600）；launchd 不读你的 shell 配置
scripts/launchd.sh install     # 先停掉手动启动的 domod
scripts/launchd.sh status
```

`restart`、`uninstall` 同理。`install --dry-run` 只打印并校验 plist。

配置在 `~/.domo/config.json`（`DOMO_HOME` 可改目录），Agents 页与 Settings 对话框编辑的就是它（`rollover`、`debounceMs` 只能手改；旧配置里残留的未知字段会被安全忽略）：

```json
{
  "teammates": [
    {
      "name": "coder-1",
      "description": "Backend APIs & SQLite",
      "runtime": "pi",
      "pi": { "thinking": "high" }
    },
    {
      "name": "codex-1",
      "description": "CLI & heavy refactors",
      "runtime": "codex",
      "codex": { "effort": "high" }
    }
  ],
  "workspacesDir": "~/.domo-workspaces",
  "models": {
    "domo": { "provider": "anthropic", "modelId": "claude-haiku-5-5", "apiKeyEnv": "ANTHROPIC_API_KEY" }
  }
}
```

- `workspacesDir`（默认 `~/.domo-workspaces`，设了 `DOMO_HOME` 时是 `$DOMO_HOME-workspaces`）是 agent 干活的地方，必须在 `~/.domo` 外，可以放到另一块盘（装 `target/`、`node_modules` 这类大构建目录）；有未完成任务时不让改，改它要重启 `domod`。内部目录约定为：
  - `domo/`（`0700`）：前厅默认工作目录。
  - `agents/<teammateName>/`（`0700`）：每位 teammate 跨任务持久化的独立工作区（可在其中克隆仓库、保留构建缓存与环境，不污染用户自己的代码检出；也可按指令直接操作指定路径）。
  - `.codex-home/`（`0700`）：所有 Codex teammates 共享的隔离 `CODEX_HOME`。
- **两层权限边界与自我保护**：后厨 Pi 与 Codex teammates 严格限定在各自持久化工作区（及 `tmpdir`）内工作并具备默认联网能力，执行期间零命令审批弹窗；通过 `sandbox` / `denyList` / `outsideWorkspaceGuard` / 桥接扩展 `tool_call` 钩子与执行层 macOS Seatbelt 沙箱（非登录 shell `zsh -fc`）硬性阻断工作区外写与 `~/.domo`、`<workspacesDir>/domo`、`<workspacesDir>/.codex-home`、`~/.codex`（Pi 额外禁止工具读取 `~/.pi/agent/auth.json`）。前厅 `domo` 面向更广的本机路径开放 `bash`（同样经 Seatbelt 执行层阻断禁区且不载入登录 profile），每次调用先过安全分类器（`models.classifier`，默认沿用 `models.domo`，可在 Agents 页 `Domo` 卡片中按需单独指定，带超时保护）：安全命令直接跑（超时自动转后台发 `bash_done`），有风险命令发非阻塞 `Approval` 卡片等用户确认；`models.domo.thinking` 也支持在该卡片按需设置。
- **密钥隔离**：前厅与分类器引用的 `apiKeyEnv`（未显式指定时按 `pi-ai` 规范环境变量名推导，如 `GEMINI_API_KEY`、`GOOGLE_CLOUD_API_KEY`）以及 `codex.auth` 为 `"apiKey"` 时的 `codex.apiKeyEnv` 读出后立即从 `process.env` 删除，后厨子进程拿不到；任何 HTTP 端点、SSE、日志与 feed 都不回显值。没写 `apiKeyEnv` 的前厅/分类器由 `domod` 按 `pi-ai` 的默认变量名从 shell 或 `~/.domo/env` 读出 key 显式交给它；后厨 Pi teammate 默认直接继承本机 `~/.pi` 配置与登录凭据。
- `teammates`（1–8 位，兼容未设时从旧版 `coders` + `coderRuntime` + `models.coder` 推导）定义每位后厨成员：`name`（支持中文与空格，`1..32` 字符，不能叫 `domo`）、`description`（可选，向导给前厅 `domo` 路由用，热生效）、`runtime`（`"pi"` 或 `"codex"`），以及各自的 `pi: { model?, thinking? }`（Pi；仍兼容旧版 `model`）或 `codex: { model?, effort? }`（Codex）。增删改名或切换某人的 `runtime` 需要重启 `domod`；只改 `description`、共享 `pi.*`/`codex.*` 或单人 `pi`/`codex` 模型与推理强度，都在各自 teammate 下一次 run 立即生效。
- `pi` 是所有 Pi teammates 共用的连接设置（默认完整继承本机 `~/.pi`）：`bin`（`pi` 可执行文件绝对路径，不设就在 `domod` 的 PATH 与 `~/.local/bin` 找）与未单设时的 fallback `model` / `thinking`。`codex` 是所有 Codex teammates 共用的连接设置：`auth`（`"chatgpt"` 借用本机 `codex login` 的登录，默认；`"apiKey"` 用 `apiKeyEnv` 指的 key，默认 `OPENAI_API_KEY`）、`bin`（`codex` 的绝对路径，不设就在 `domod` 的 PATH 上找），以及未单设时的 fallback `model` / `effort`（默认 `high`）。

## 测试

```bash
bun test daemon
bun run typecheck
```

`daemon/test/acceptance.test.ts` 覆盖[规范第 6 节](docs/spec.md)的 A1–A8，使用脚本模型、假时钟与临时目录。`daemon/test/live.test.ts` 让循环真正跑起来。桌面端的无头交互与通信测试使用夹具和临时 socket 上的脚本模型服务，详见[桌面开发指南](desktop/README.md)。

```bash
bun run desktop:check   # 检查 TSX 与通信助手的类型
bun run desktop:test    # A9 无头交互、主题、通信与端到端测试
bun run desktop:build   # 构建 App.tsx 与 Live.tsx 的发布版字节码
```

如需验证旧版回退，运行 `(cd client && cargo test)`。

## 设计要点与实现补充

- **多命名 teammates 与队列调度**：后厨由 `teammates` 花名册（1–8 位）组成，每人拥有独立 inbox，同一时间最多跑一个 run，互不阻塞。前厅 `dispatch_task({ title, instruction, worker?, attachments? })` 不带 `repo` 参数，仓库、路径与目标均写在 `instruction` 中；可选填 `worker` 指定某位 teammate，留空则自动分配给空闲 teammate，全忙时进入 `queued` 队列等待，指定了 `worker` 的任务则等待该 teammate 空闲而不阻塞其他人接单。
- **一等产物、`in_review` 验收对齐与续跑**：后厨完成一轮工作时调用 `submit_for_review({ summary, artifacts? })`，`domod` 会校验产物为工作区内非禁区的常规文件且 `<= 20 MB`，拷贝快照至 `~/.domo/artifacts/<taskHex>/<timestamp>-<index>-<basename>`，将任务标记为 `in_review` 并通过 `task_report` 把 `artifacts` 传给 `domo` 写进聊天气泡、`Inbox` 与 `TaskView`。后续用户在聊天里对 `in_review`、刚 `completed`（或 `dead`）的任务追问或提修改意见时，`domo` 可直接对同一 `taskId` 调用 `append_task`，在原 Session 和原持久化工作区里无缝续跑（仅 `closed` 不可恢复）；`domo` 收到 `task_report` 后默认自行验收：交付对得上目标就在同一轮 `complete_task` 结单并告知（不对随时回复续跑），需要主观判断、涉及对外或不可逆动作、未验证、偏离指令或你要求亲审时则留在 `in_review` 并说明原因；你也可以在聊天里确认或在 UI 点击 `Complete` 结单（见 [ADR-0002](docs/adr/0002-model-decided-task-completion.md)）。
- **防搁浅与手动续跑**：处于 `active` 的任务若在没有在途 run、没有排队事件且没有未决 `Question` 卡片的情况下静默退出（未调 `submit_for_review` / `ask_user`），Sync 在短暂缓冲后会自动催促一次（同一轮最多一次，绝不死循环）；若催促后仍未交付，则发一次 notice 并在 Tasks 页标记为 `Needs follow-up`，可在卡片直接点击 `Continue`（`POST /tasks/:id/continue`）手动续跑；连续三次非主动打断失败会收口为 `dead` 并在 Inbox 发出失败告警。
- **各对话独立换代**：换代时，`domod` 把本对话的结论、本范围内变更的任务和逐条精简的对话写进各自记忆目录的 `notes/canvas-<k>.md`。`index.md` 只索引最近 5 个 epoch，更早的交接文件保留在磁盘上，可沿 `Previous:` 逐代回查。新 epoch 的第一个事件只带上本对话最近 `rollover.carry` 条原文。同一 epoch 内，前厅 Pi 将自动压缩阈值上限收口到 500K tokens（窗口更小的模型沿用 Pi 默认预留值），避免 1M 大窗口模型上下文持续膨胀打满每分钟 TPM 配额。
- **前厅工具集**：前厅挂载通用本地只读浏览工具（`read`、`grep`、`find`、`ls`，默认 `workdir: <workspacesDir>/domo`）、受安全分类器把关与短等待自动转后台的 `bash` / `bash_status` / `bash_kill`（均受 `protectBrowseHome` 保护禁止读取 `~/.domo` 与 `.codex-home`）、`fetch_url`（读取公网 HTTP(S) 与提取 HTML 文本，禁止内网/本机地址与凭据，最多 1 MiB / 10 秒超时 / 3 次重定向）和 `read_attachment`（按 id 查看上传文件，图片缩到 1568 像素以内；模型不收图片时 pi-ai 换成一行占位）。前厅没有 `ask_user`、`write`、`edit`，且所有工具（含 `domo_bash` 审批）均不阻塞单流。
- **定时提醒与周期日程**：定时提醒与周期例行检查存储在应用层 `domo_schedules` 表中，由 `ScheduleRunner` 在到点后通过 `canvas.append` 投递进当前 `canvas:k`（不绑定单个 `SessionId`，也不会因换代 `closeSession` 被取消，支持本地时区 5 段 cron 与休眠合批）；未显式指定渠道时，桌面聚焦回传桌面，否则回传 `last_active_origin`。客户端 `Schedules` 页展示活跃日程并支持一键取消。
- **打断与丢弃**：`agent.abort(sessionId)` 用于在途打断（A8）与丢弃。丢弃（Tasks 页的 `Stop` / `Discard` 或 `discard_task`）会中止在途 run、清空排队事件、resolve 关联 `call` 决策并标为 `closed`；SDK 中断后重新放回 inbox 的事件由后厨的 `whileOpen` 包装层空跑消化，待无在途 run 时干净关闭 Session，**并保留持久化工作区**。
- **附件副本**：转给后厨的附件在每次 run 前复制进 `<agentWorkspace>/.domo-attachments/<id>/<name>`（若目录在 Git 仓库内，自动写入 `.gitignore` 为 `*` 防提交）：后厨碰不到 `~/.domo` 的任何路径。
- **MCP 入口**：`main.ts mcp`（见「在 Claude Code 里用 Domo」）经 `GET /tasks`、`POST /tasks`、`POST /tasks/:id/append` 与 `POST /decisions/:id/answer` 四个端点，让用户驱动的 MCP 客户端（如 Claude Code）派单、追话、查进度和回答后厨 `Question` 卡，见 `docs/protocol.md`。这类任务记 `via: "mcp"`，交付时不往前厅画布投 `task_report`（不唤醒 `domo`、不重复汇报），改为一条 feed notice 加系统通知；结单、丢弃、审批卡与日程仍只在客户端由用户本人操作。
- **系统通知**：没有聚焦窗口连接时，`domod` 通过 SSE 推送 `notify` 事件。`Domo.app` 获得系统授权后通过 NSH 发送通知，点击通知可回到 Chat。系统未授权时，聊天记录仍保留在 feed 中。

## Pi teammate

前厅 `domo` 使用定制 Pi SDK 运行时（`daemon/src/front/`，脱离 `@aoa-dev/sdk/pi` 仅保留 `@aoa-dev/sdk` 的 Inbox/Session 模型）；选择 `runtime: "pi"` 的后厨 teammate 则与 Codex 一样作为独立本地 harness 接入（详见 [ADR-0001](docs/adr/0001-separate-front-pi-and-kitchen-harnesses.md)），运行本机 `pi --mode rpc` 子进程。

- **本机继承与隔离**：后厨 `pi` 默认完整继承本机 `~/.pi`（认证凭据、自定义 provider/model、skills、extensions 与 MCP），同时通过 `--session-dir` 把会话持久化到 `<workspacesDir>/agents/<workspace>/.pi-sessions/`，并通过 `-e` 注入内置桥接扩展，仅暴露 `submit_for_review` 与 `ask_user`（经 nonce 校验的 UI dialog 隧道直连 `domod`）。`GET /pi` 通过 `pi --list-models` 与 `~/.pi/agent/settings.json` 返回本机状态与可选模型。
- **沙箱边界**：macOS 下 `pi --mode rpc` 运行在内核 Seatbelt 沙箱（`/usr/bin/sandbox-exec`）中：`~/.pi` 与本机其他位置仅只读，写白名单严格限定在 `[当前工作区, .pi-sessions, tmpdir]`，并硬性拒绝对 `~/.domo`、`<workspacesDir>/domo`、`<workspacesDir>/.codex-home` 与 `~/.codex` 的读写；桥接扩展 `tool_call` 钩子额外拦截工作区外写及读取 `~/.pi/agent/auth.json`。

## Codex teammate

选择 `runtime: "codex"` 的 teammate 跑在本机的 `codex app-server` 上（需要 `codex-cli` 0.154 或更新）。每位 Codex teammate 在 `domod` 整个生命周期里有一个 runtime，第一次派到任务时才起 `app-server`；所有 Codex teammates 共用同一套本机 Codex 连接（`codex.auth`、`codex.apiKeyEnv`、`codex.bin` 与 `<workspacesDir>/.codex-home`），并各自按自己的 `codex.model` 与 `codex.effort` 执行。

- **权限与网络**：`codex` 在 `domod` 通过 `-c` 钉死的 `domo` 权限配置中运行：`default_permissions="domo"`、`permissions.domo.filesystem={":root"="read", ":workspace_roots"="write", ":tmpdir"="write", ...denyList="deny"}`、`permissions.domo.network={enabled=true}`、`approval_policy="never"`，可在本机其他位置只读、在自身持久化工作区（及 `tmpdir`）内读写与执行命令并默认联网，无审批弹窗；硬性拒绝读写 `~/.domo`、`<workspacesDir>/domo`、`<workspacesDir>/.codex-home`、用户本机 `~/.codex`（及 `userCodexHome()`），并阻断工作区外写。禁用 `mcp_servers={}`、`web_search="disabled"`、`apps` 与 `plugins`。
- **登录隔离**：worker 使用 `<workspacesDir>/.codex-home`（`0700`，不读用户的 `~/.codex/config.toml` 与全局 `AGENTS.md`）。ChatGPT 登录时，`domod` 另起一个运行在用户 `~/.codex` 上的 token broker，worker 仅拿到 access token；API Key 登录时 key 从 Settings → Vault 或启动环境读取并写入 `.codex-home/auth.json`（`0600`），且该目录同样在沙箱拒绝清单内。
- **工具**：Codex 仅挂载 `submit_for_review` 与 `ask_user`；代码读写、命令执行与 git 操作均由 Codex 在持久化工作区内直接完成。若触发残余审批 RPC，由 `denyGuard` 与 `outsideWorkspaceGuard` 拒绝禁区路径及工作区外写，并放行其余安全请求；`ask_user`（`item/tool/requestUserInput`）照常生成 `Question` 卡片等用户回答。
- **找不到 codex**：app 启动 `domod` 时 PATH 是 `<bun 目录>:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`。bun 或 npm 装的 `codex` 是 `#!/usr/bin/env node` 脚本，node 也得在这个 PATH 上，不然在 Settings → Computer 里把 `codex.bin` 指到别的 `codex`。`GET /codex` 会报告具体原因。
- **首个 run 被中断**：session 的第一个 run 就被中断（追加指令时打断或停止）时，codex 的 thread 还没记到 session 上（SDK 只在 run 正常结束时记），下一次 run 会检测到 `no rollout found` 并干净新开 thread；事件与持久化工作区均完整保留。

## 留存与任务预算

`config.json` 支持以下可选配置。示例是默认值，天数和次数须为正整数，重启后生效。

```json
{
  "retention": { "base": "main", "branchDays": 30, "artifactDays": 90 },
  "taskBudget": { "maxRuns": 20 }
}
```

`domod` 每小时检查一次。要提前检查，可向已启用此功能且完成配置的 `domod` 进程发送 `SIGUSR2`，触发同一轮维护，忙碌的队友等到空闲再清理。不要向旧版本或仅运行设置服务的进程发送该信号。

- 在[队友仓库](docs/agents/workspace.md)中，首次确认本地 `domo/*` 分支已合入本地基线后开始计时。超过 30 天，分支仍指向同一提交、仍已合入且未检出，才可删除。保留开放任务的分支、`task/*` 和远端分支。只看本地记录，不自动 fetch。
- 仅清理 `artifacts/<八位十六进制任务号>/` 下目录和文件都超过 90 天的快照。开放任务、近期更新的任务、近期消息和未决卡片引用的目录保留。画布产物不参与清扫。更早的历史记录仍在，但过期文件可能已不可打开。
- 每项任务可运行 20 次后厨，包括返工、重试和自动催促。第 21 次启动前，任务进入 `awaiting_user`。在 `Run limit` 卡上选择再授权一份预算，原指令与答复会在同一会话继续；也可选择丢弃。聊天和 MCP 不能代批。计数跨重启保留，不限制单次运行的 token 用量。

## 还没做

- 接入 Claude Code / dsh 等更多后厨 harness（目前支持 `pi` 与 `codex`）。
- `~/.domo/uploads/` 的过期自动清理策略。

## 致谢

- [`@aoa-dev/sdk`](https://github.com/bubbleptr/aoa) —— 为 `domod` 提供 Inbox / Session 持久化调度底座。
- [NSH](https://nsh.dev) —— 提供原生 TSX 桌面运行时。
- [Rune](https://github.com/anomalyco/rune) —— 驱动旧版 Rust 客户端。
- 客户端界面图标来自 [Lucide](https://lucide.dev)（ISC，部分图标源自 Feather，MIT），许可声明见 [`client/LICENSES/lucide.txt`](client/LICENSES/lucide.txt)。

## 许可

基于 [MIT License](LICENSE) 开源。
