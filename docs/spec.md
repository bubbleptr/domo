# Domo 设计规范

- **名字**：**Domo**（取自 *Majordomo*，统管前厅与后厨的首席总管）。守护进程为 `domod`（Bun + TypeScript），桌面原生客户端为 `Domo.app`（NSH 0.12.0 + TSX），数据目录默认 `~/.domo`。
- **定位**：在独立仓库中构建、作为纯外部消费者依赖 `@aoa-dev/sdk` 与 `@aoa-dev/store-sqlite` 的**本地个人常驻云电脑（Personal Cloud Computer）**与编码、事务参谋应用。
- **核心主张**：
  1. **隐藏 Session 边界**：全局和每个项目各有一条持续的对话。内核隔离各自的会话并独立换代，用户无需手动管理 Session。
  2. **每位后厨队友一块持久化工作区，直接交付可用结果**：不再要求按仓库预先登记配置与按任务切分一次性 Git Worktree，也不再通过独立 `verifier` 签发代码合并回执。每位命名 `teammate` 持有跨任务持久化的独立工作区（`<workspacesDir>/agents/<workspace>/`，由服务端生成 `<slug>-<8位hex>`，名字保存后锁定、删除时保留目录），严格限定在各自工作区与临时目录内执行并拥有默认联网能力（零命令审批弹窗），干完一轮活后调用 `submit_for_review` 交付摘要与一等产物（`artifacts`：结果截图、构建输出、报告文件等）进入 `in_review`，由 `domo` 直接在聊天与任务卡/Inbox 中内联呈交，由 `domo` 对照派单目标验收结单（`completed`），需要人判断的才留在 `in_review` 升级给人（[ADR-0002](adr/0002-model-decided-task-completion.md)）。
- **底座约束**：不改动 `aoa` 规范的五个原语与 C1–C20 不变量，零内部路径依赖，严守包导出边界。

---

## 1. 目标与非目标

### 1.1 要解决的问题
1. **消灭多窗口注意力碎片**：不再让用户记忆 `<thread>`、切换会话标签页或手敲底层 CLI。
2. **自然吸收碎片化表达与完成后续追**：支持连发短句、隔几分钟追补约束、中途打断改向，也支持针对已完成的任务（`completed`）或失败停下的任务（`dead`）在原会话和原持久化工作区里直接追单续跑（`append_task`）。
3. **本地个人云电脑与多队友并行**：一份 `domod` 实例统管 1–8 位命名后厨队友（`teammates`，各自独立运行在 `pi` 或 `codex` harness 上）。任务不必绑定预设仓库配置，目标仓库、本机路径、克隆约定或产出要求均在 `instruction` 中自然描述；每位队友在自己的持久化工作区中保留克隆仓库、构建缓存与依赖环境，不污染用户本地检出。
4. **一等产物直达对话**：结果截图、报告与日志通过 `submit_for_review` 快照归档到 `~/.domo/artifacts/<taskHex>/`，直接附着在 `domo` 回复气泡、Inbox 待验收卡与 `Tasks` 卡片上内联展示、点击即开。
5. **纯原生轻量客户端**：`desktop/` 使用 NSH 原生组件渲染 TSX，零 WebView。受限通信助手经 Unix socket 连接 `domod`。

### 1.2 不做
- **不在客户端里造代码编辑器或重型 Diff 对比器**：砍掉复杂代码排版负担，保持 `domo` 客户端极薄极快。
- **不让前厅直接动手改业务代码或阻塞单流**：前厅 `domo` 仅挂载本地只读浏览、网页读取、附件读取、任务控制与受安全分类器把关的短等待自动转后台 `bash`（`bash` / `bash_status` / `bash_kill`），不挂载 `write`、`edit` 或 `ask_user`；需要人工放行的高风险或工作区外写命令通过异步 `Approval` 卡片等待用户确认，保证单流永远秒回、永不卡死。
- **后厨工作区沙箱内零审批弹窗**：后厨 `pi` 与 `codex` 严格限定在各自持久化工作区（及 `tmpdir`）内读写、执行命令与默认联网（零命令审批弹窗），同时硬性阻断自我保护路径与工作区外写操作；只有后厨主动调用 `ask_user` 向人提问时才暂停对应任务。
- **不再维护 `verifier`、仓库/分类器设置页与第三方 IM 多渠道路由**：移除了独立的 `verifier` 角色、`VerificationReceipt`、`Repositories` / `Permissions` 配置、`Telegram` 通道、外部输入染色（`taint` / `admit`）及 GitHub PR 轮询与自动合入链路。

---

## 2. 总体拓扑

应用分为**常驻守护进程 `domod`（Bun + TypeScript，持有 `@aoa-dev/sdk` `Host`）** 与 **原生薄客户端 `Domo.app`（NSH + TSX，附带 Bun 编译的通信助手）**。`domod` 内登记唯一对外的 **`domo`（前厅总管）**，以及 1–8 位对内隔离的命名 **`teammates`（后厨执行队友）**。

```mermaid
flowchart LR
  subgraph Client["桌面客户端（desktop/）"]
    Desktop["Domo 原生窗口（NSH + TSX）"]
    Bridge["受限通信助手（Bun）"]
    Desktop <-->|"标准输入输出 · JSON"| Bridge
  end

  subgraph Daemon["domod（Bun 常驻进程 · @aoa-dev/sdk Host）"]
    API["本地协议（~/.domo/domo.sock · JSON + SSE）"]
    Router["RouterChannel（DesktopAdapter）"]
    Domo["前厅 domo（定制 Pi SDK KernelRuntime：快模型）"]
    Mem["domo Memory（notes / preferences / index）"]
    Ledger["TaskLedger（domo_tasks 表）"]
    Teammates["后厨 teammates（HarnessRuntime：本机 pi / codex · 持久化 agents/<workspace>/）"]
  end

  Bridge <-->|"Unix socket · HTTP + SSE"| API
  API -->|"append user_message (canvas:k)"| Domo
  Domo <--> Mem
  Domo -->|"dispatch_task / append_task / complete_task / discard_task"| Ledger
  Ledger -->|"append (task:id)"| Teammates
  Teammates -->|"submit_for_review({ summary, artifacts }) → task_report"| Domo
  Domo -->|"notify（含 artifacts）"| Router
  Teammates -.->|"ask_user → Question 决策卡直透"| Router
  Router -->|"Feed / SSE / notify"| API
  API -.->|"POST /decisions/:id → agent.answer()"| Teammates
```

### 角色配置分工

| 维度 | 前厅 `domo`（System 1） | 后厨命名 `teammates`（System 2） |
| :--- | :--- | :--- |
| **Runtime 档位** | 定制前厅 `KernelRuntime`（`daemon/src/front/` 直连 `@earendil-works/pi-*`，脱离 `@aoa-dev/sdk/pi`） | 统一使用 `HarnessRuntime`（1–8 位花名册 `teammates` 各自独立选型）：`pi`（本机 `pi --mode rpc` 子进程）或 `codex`（本机 `codex app-server`），架构取舍见 [ADR-0001](adr/0001-separate-front-pi-and-kitchen-harnesses.md) |
| **工作目录** | `<workspacesDir>/domo/`（`0700`；可覆盖本机路径执行只读/轻量 `bash`，屏蔽 `~/.domo` 与 `.codex-home`） | `session.prepare` 准备并复用 `<workspacesDir>/agents/<workspace>/`（`0700`；`<slug>-<8位hex>`），跨任务持久化保留克隆仓库、构建缓存与环境 |
| **权限与网络** | 只读浏览（`read` / `grep` / `find` / `ls`）、`fetch_url`、`read_attachment`、任务控制与分类器把关的自动转后台 `bash`（`allow` 直接跑，超短等待转后台发 `bash_done`；`unsure` 发非阻塞 `domo_bash` 审批卡），不挂载 `write` / `edit` / `ask_user` | 工作区沙箱 + 默认联网（各自工作区及 `tmpdir` 内全权读写 + `bash` 零审批弹窗），硬性阻断工作区外写与自我保护路径（`protectHome` / `confineWorkspace` / `denyList` / `outsideWorkspaceGuard`） |
| **防抖 `debounceMs`** | 默认 `200ms` | 默认 `800ms`（收拢短时间连续追补） |
| **对外 `channel`** | 挂载 `RouterChannel`（`DesktopAdapter`），`rate` 不限交互回复 | `undefined`（仅通过 `complete_task` 汇报前厅，或以 `ask_user` 直透 `Question` 卡片） |
| **核心职责** | 意图归并、长期记忆、只读查证、派单追话、携带 `artifacts` 向用户交付答复、按用户确认结单 | 自主调研、编码、跑测试/构建、生成结果截图或文件，调用 `submit_for_review` 交付本轮摘要与 `artifacts` |

---

## 3. 状态模型与关键机制

```spec
-- 1. 每个范围内的单流画布独立换代（Rolling Epoch）
EpochId      ≜ Nat                                  -- 1, 2, 3, ...
CanvasThread ≜ "canvas:" ⊕ str(EpochId)             -- 当前活跃线程键，如 "canvas:1"
Origin       ≜ { channel : ChannelId, replyTo : str? }

-- 2. 一等产物（由后厨 submit_for_review 快照归档到 ~/.domo/artifacts/<taskHex>/，taskHex 为 taskId 去掉 task: 前缀）
Artifact ≜ { label : str, path : FilePath }

-- 3. 后厨任务账本（应用层表 domo_tasks，与 HostStore 同库同连接）
TaskId     ≜ "task:" ⊕ Hex8                         -- 同时作为后厨 inbox 的 thread 键
TaskStatus ≜ queued | active | awaiting_user | in_review | completed | closed | dead
OPEN_STATUSES ≜ [queued, active, awaiting_user, in_review]

TaskRecord ≜ {
  id        : TaskId,
  title     : str,
  origin    : Origin,                               -- 发起该任务时的渠道定位（当前为 { channel: "desktop" }）
  worker    : str?,                                 -- 分配或锁定的 teammate 名字；未指定且全忙排队时为 null
  sessionId : SessionId?,                           -- teammate.read.sessionFor(id)
  summary   : str?,                                 -- submit_for_review 交付的最新一轮结果摘要
  artifacts : [Artifact],                           -- 任务产出的结果图片/文件快照列表
  status    : TaskStatus,
  createdAt : Timestamp,
  updatedAt : Timestamp
}
```

### 3.1 全局与项目各自的单流画布和换代（Rolling Session）

全局 Domo Chat 和每个 Project 各有一个 SDK inbox。它们使用同一 `domo` 身份和工具权限，共享 `domo_projects`、`domo_work_items`、`domo_tasks` 和 Inbox 决策事实。各范围可并发运行，不跨范围合批或注入近期回复。用户消息按发送时的范围路由，任务报告按任务归属路由，MCP 报告不唤醒前厅。后台命令与日程回到发起范围，归档项目不接受新消息，日程暂停触发。

1. `domod` 按范围持久化 `current_canvas_thread`（初始为 `"canvas:1"`）、起点、最近活动与交接状态。`(inbox, thread)` 决定恢复哪个 `Session`。纯全局旧库沿用原会话和 `memory/`；含项目消息的旧库保留历史供查阅，隔离旧混合会话，从升级分界点后重新积累记忆。新项目和迁移后的全局记忆分别位于 `chat-memory/<projectId>/` 和 `chat-memory/global/`。
2. **触发条件**：当当前 `Session` 累计消息数超过阈值 `rollover.maxMessages`（默认 400），或距离上一轮交互静默超过 `rollover.idleMs`（默认 12 小时）且当前线程无在途或排队事件时。
3. **原子交接顺序（满足 `I-CTX-2` 信息守恒）**：
   - 在旧 Epoch 收尾时，将本范围的结论、期间变更的所属任务和逐条精简的对话写进各自记忆目录下的 `notes/canvas-<k>.md`；`index.md` 索引最近 5 个 Epoch，更早的交接文件沿 `Previous:` 指针保留回查。
   - 调用 `domo.closeSession(oldSessionId)`，推进 `current_canvas_thread` 为 `"canvas:(k+1)"`。
   - 新 Epoch 首次运行只携带该范围最近 `rollover.carry` 条（默认 10 条）人机对话原文，不跨越旧混合历史分界点。

### 3.2 持久化工作区与两层安全边界（前厅分类器 + 后厨工作区沙箱）

Domo 采用面向职责的两层安全边界：后厨队友严格限定在各自持久化工作区内免审批执行长任务，而工作目录范围更大的前厅 `domo` 则通过安全分类器把关本机 `bash` 并以异步卡片放行风险操作：

- **工作区目录拓扑（`<workspacesDir>`）**：默认 `<home>-workspaces`（即 `~/.domo-workspaces`，必须位于 `~/.domo` 之外，不与 `home` 相互包含）：
  - `domo/`（`0700`）：前厅 `domo` 的默认工作目录。
  - `agents/<workspace>/`（`0700`）：每位命名 `teammate` 独占的持久化工作区（创建时分配 `<slug>-<8位hex>`，旧配置兼容 `agents/<name>/`），跨任务且在移除队友后继续保留。支持中文与空格命名（`1–32` 字符，保存后不可改名，仅支持新增/删除）。队友在其中克隆仓库、搭建依赖、缓存编译产物（如 `target/`、`node_modules`）并产出交付物，不修改或污染用户本机其他目录。
  - `.codex-home/`（`0700`）：所有 Codex teammates 共享的隔离 `CODEX_HOME`。
- **附件副本隔离**：用户上传的附件存在 `~/.domo/uploads/<id>/<name>`（最大 20 MB）。当 `domo` 通过 `dispatch_task` / `append_task` 把附件转交后厨时，`domod` 在每次 run 开始前将其复制到 `<agentWorkspace>/.domo-attachments/<id>/<name>`（若工作区内存在仓库，同步写入内容为 `*` 的 `.domo-attachments/.gitignore` 防误提交），使后厨在不接触 `~/.domo` 的前提下直接读取附件。
- **密钥剥离与隔离**：配置引用的前厅与分类器密钥（`models.domo.apiKeyEnv`、`models.classifier.apiKeyEnv`）以及 Codex API key（`codex.apiKeyEnv`）在启动或热加载读入后立即从 `process.env` 删除并存入 `~/.domo/env`（`0600`），后厨与前厅子进程均无法通过环境变量获取已剥离密钥；HTTP 端点、SSE、日志与 feed 绝不回显密钥值。
- **后厨工作区沙箱与自我保护边界（`sandbox` / `denyList` / `outsideWorkspaceGuard` / 桥接扩展）**：
  - **后厨 `pi`**：通过本机 `pi --mode rpc` 子进程运行，默认完整继承本机 `~/.pi` 只读配置（认证凭据、自定义 provider/model、skills、extensions 与 MCP），同时将执行期会话目录重定向至 `<workspacesDir>/agents/<workspace>/.pi-sessions/` 并注入桥接扩展（仅注册 `ask_user` 与 `complete_task`）。macOS 下由内核 Seatbelt 沙箱（`/usr/bin/sandbox-exec`）将写操作严格限定在 `[当前工作区, 会话目录, tmpdir]`，允许工作区内联网与命令执行零弹窗，并硬性阻断 `~/.domo`、`<workspacesDir>/domo`、`<workspacesDir>/.codex-home` 与 `~/.codex`；桥接扩展 `tool_call` 钩子额外拦截工作区外写与读取 `~/.pi/agent/auth.json`（阶段一边界取舍见 [ADR-0001](adr/0001-separate-front-pi-and-kitchen-harnesses.md)）。
  - **后厨 `codex`**：通过 `-c` 钉死 `default_permissions="domo"`、`permissions.domo.filesystem={":root"="read", ":workspace_roots"="write", ":tmpdir"="write", ...denyList="deny"}`、`permissions.domo.network={enabled=true}`、`approval_policy="never"`，同时禁用 MCP、`web_search`、`apps` 与 `plugins`。`denyList` 拦截 `~/.domo`、`<workspacesDir>/domo`、`<workspacesDir>/.codex-home` 及用户 `~/.codex`（含 `userCodexHome()`）；残余审批回调由 `denyGuard` 与 `outsideWorkspaceGuard` 双重守卫。
- **前厅 `domo` 工具与分类器把关**：
  - 挂载本地只读浏览工具（`read`、`grep`、`find`、`ls`，默认 `workdir: <workspacesDir>/domo`）、`fetch_url`（仅公网 HTTP(S) 与 HTML 文本抽取，1 MiB / 10 秒超时 / 最多 3 次重定向）、`read_attachment`（读取附件，图片缩至 1568px 以内），以及 `bash` / `bash_status` / `bash_kill`。
  - `domo` 全部工具均受 `protectBrowseHome` 硬阻断 `~/.domo` 与 `.codex-home`；`bash` 额外以非登录 shell（`zsh -fc`）+ macOS Seatbelt 执行层策略对子进程及间接脚本硬阻断上述目录读写并剥离配置密钥环境变量。
  - 每次 `domo` 调用 `bash` 前均先过安全分类器（`models.classifier`，未单设时默认沿用 `models.domo`，带超时与取消信号保护）：`allow`（只读查证或仅限 `<workspacesDir>/domo` 的无害命令）直接运行；`block` 硬性拒绝；`unsure`、分类器超时或异常（fail-closed）则不卡死画布，而是立即生成一张 `kind: "domo_bash"`、`chatSettles: false` 的非阻塞 `Approval` 卡片等待用户点击 `Allow` / `Deny`。
  - 前厅 `bash` 采用「短等待 + 自动转后台」模式：在默认等待窗口（15 秒，可调上限 30 秒）内结束直接返回输出；超时未结束立即返回 `{ status: "running", jobId }` 让单流继续响应用户，命令在后台完成后向当前 `canvas:k` 投递 `bash_done` 事件唤醒 `domo` 汇报，也可随时用 `bash_status` / `bash_kill` 查看或终止（保持 `SIGKILL` 升级直到整个进程组 `-pgid` 退出）。

### 3.3 桌面投递与产物回传（`RouterChannel` & `DesktopAdapter`）

- **产物随消息上屏**：当后厨调用 `submit_for_review({ summary, artifacts })` 后，任务进入 `in_review`（待人工验收对齐），`task_report` 事件进入 `domo` 画布（`via: "mcp"` 的任务除外，见 §4.2）；当 `domo` 在该批次内调用 `notify`（或 `replyFallback` 为静默输出自动补发 `notify`）时，`RouterChannel.deliver` 通过 KV 记录（`msg_artifacts:<msgKey>`）将报告里的 `Artifact[]` 关联到该条 `domo` `FeedItem.artifacts`，直接推往前端内联渲染。
- **系统通知**：没有聚焦窗口（`?focused=1`）连接时，`DesktopAdapter` 通过 SSE 推送 `notify` 事件，覆盖 `domo` 消息、`Question` 决策卡及连续失败三次的任务停机提醒。客户端再次检查窗口焦点与通知权限，由 NSH 发送通知，点击后切回 Chat。演示与无头测试不发送系统通知。

---

## 4. 核心交互流程与防冲突协议

### 4.1 为什么不用 SDK 自带的 `sendToTool`？

`@aoa-dev/sdk` 提供的通用 `sendToTool` 面向平级 Agent 乒乓协作，非回复场景每次调用都会开出新 `thread` 与新 `Session`，且受 `MAX_HOPS` 限制。`domo` 作为长寿单流总管，使用专门面向 `TaskLedger` 的一组低风险（`risk: "low"`）任务工具：

| 工具名 | 参数 | 行为 |
| :--- | :--- | :--- |
| `dispatch_task` | `{ title, instruction, worker?, attachments? }` | 无 `repo` 参数；在 `instruction` 中自然描述目标仓库、路径与交付要求。可选指定 `worker`（工具 schema 动态列出所有 `teammates` 及其 `description`）；生成 `taskId` 写入 `TaskLedger`，有匹配空闲 teammate 时立即分配并写入其 inbox，全忙时入 `queued`。返回 `{ taskId, worker }`。 |
| `append_task` | `{ taskId, instruction, interrupt?, attachments? }` | 向开放任务（`queued` / `active` / `awaiting_user` / `in_review`）追补约束或验收修改意见，**也支持直接唤醒并续跑 `completed` / `dead` 任务**（仅拒绝 `closed` 任务）。若 `interrupt: true` 先向在途 run 发送 `abort`；若恢复 `in_review`/`completed`/`dead` 任务则清空 `stallKey` 并恢复为 `active`（已有 `worker`）或 `queued`。 |
| `complete_task` | `{ taskId }` | 将 `in_review` 任务标记为 `completed`（保留 teammate 会话与持久化工作区，支持事后再次 `append_task`）。整批须受信，且满足其一：批内有受信任用户消息；或批内有**该 `taskId` 自己的**受信任 `task_report`（`domo` 验收通过时结单，见 [ADR-0002](adr/0002-model-decided-task-completion.md)）。一个 `task_report` 不能结别的任务，定时器轮次结单一律硬性拒绝。 |
| `inspect_tasks` | `{ taskId?, includeClosed? }` | 聚合 `TaskLedger`（状态、worker、summary、artifacts）、活跃运行与排队状态、等待中的 `ask_user` 提问与上次失败原因，供 `domo` 回答进度与结果。 |
| `list_decisions` | `{}` | 列出当前未决的决策卡（如 `ask_user` 提问卡）。 |
| `settle_decision` | `{ decisionId, outcome, text? }` | 根据用户在聊天里的答复结算 `chatSettles: true` 的卡片（如替用户转发对 `Question` 卡的回答）。任何 `chatSettles: false` 的卡片仍会被硬性拒绝。 |
| `discard_task` | `{ taskId }` | 停止并丢弃未结束任务：中止在途 run、清理排队事件、resolve 关联的开放 `call` 决策、标记为 `closed`，**同时保留 teammate 的持久化工作区**。 |
| `create_schedule` / `list_schedules` / `cancel_schedule` | 日程参数 / `{ scheduleId }` | 创建、查看或取消一次性提醒与周期日程（存应用层 `domo_schedules` 表，由 `ScheduleRunner` 到点向当前 `canvas:k` 投递；换代不中断）。 |

### 4.2 后厨工具与一等产物闭环（`submit_for_review`）

- 后厨不再使用 `commit`、`run_repo_checks`，也**不直接拥有**将任务置为 `completed` 的工具；统一使用 `ask_user` 与 **`submit_for_review({ summary, artifacts? })`**（`artifacts?: { path: string, label?: string }[]`）。
- 执行 `submit_for_review` 时：
  1. 逐一解析 `artifacts` 中的路径（支持 `~` 展开及相对 `workdir` 路径），通过 `realpathSync` 验证文件存在、为常规文件、大小不超过 `20 MB`，不在 `protectHome` 自我保护禁区内，且未越界出当前 teammate 的持久化工作区；若任意项不合法，抛出明确错误让 teammate 修正。
  2. 将每个产物拷贝快照至 `~/.domo/artifacts/<taskHex>/<timestamp>-<index>-<basename>`（`label` 默认取 `basename`），确保同一持久化工作区在后续返工轮次或后续任务中改动文件时，历史聊天记录引用的旧快照永远不被覆盖。
  3. 更新 `TaskLedger`：`status = "in_review"`、`summary`、`artifacts`，清理 `stallKey`。该状态不占用 teammate 的执行槽位，也不触发防搁浅催促，但允许用户与 `domo` 多轮对齐返工（`append_task` → `active` → `submit_for_review` → `in_review`），直至 `domo` 在 `task_report` 轮次验收通过、或用户通过前厅 `complete_task` 或客户端 `Complete` 按钮确认成功（`completed`）。
  4. 向 `domo` 画布投递 `task_report`（含 `taskId`、`title`、`worker`、`status: "in_review"`、`summary`、`artifacts`），由 `domo` 简短汇报并把产物直接带进聊天气泡。MCP 客户端经 `POST /tasks` 派出的任务（`via: "mcp"`）例外：不投 `task_report`、不唤醒 `domo`，改为一条 `In review` feed notice 与系统通知，由发起的 MCP 客户端通过 `GET /tasks` 读取摘要与产物。

### 4.3 连续发多条消息讨论同一件事的处理矩阵

| 用户行为场景 | 系统实际流转 | 后厨产生的 Session / 工作区变化 |
| :--- | :--- | :--- |
| **几秒内连敲 3 行短句** | 全部落入同一个 `canvas:k`；经防抖或在前一次短 Run 期间积压，被 `domo` 合成一批读取，归纳完整后只调一次 `dispatch_task`。 | **1 个任务 Session**（复用所属 teammate 的持久化工作区） |
| **需求模糊，来回聊了 4 轮才敲定** | `domo` 仅用 `notify`（及只读 `read`/`grep`/`fetch_url` 查证）陪用户确认细节，敲定前不调 `dispatch_task`。 | **0 → 敲定后 1 个** |
| **派单后追加约束或验收返工**（「对了把输出顺便截张图」/「颜色再调一下」） | `domo` 识别对应 `task:xxxxxxxx`，调用 `append_task`。若该 teammate 正在跑同一任务，事件在 inbox 排队（`Waiting for <worker>`）并合批继续下一轮；若任务已进入 `in_review` 或 `completed`，直接在同一 Session 与原工作区续跑补齐。 | **始终还是那 1 个 Session 与工作区** |
| **派单后推翻方向**（「停一下，换个方案做」） | `domo` 调用 `append_task({ taskId, ..., interrupt: true })`，中止在途 Run，携带新指令在同一 Session 立即重启下一轮。 | **始终还是那 1 个 Session 与工作区** |
| **顺口插了另一件毫不相关的事** | `domo` 识别为独立事项，另外调用 `dispatch_task`；有空闲 teammate 时立即并行，全忙或指定同一个 busy teammate 时按队列有序执行。 | **各自独立 Task Session** |

### 4.4 提问卡与「单流直透、互不锁死」

- **只有 `ask_user` 会暂停任务**：当后厨调用 `ask_user` 时，SDK 暂停该任务所属的 `SessionId`，`Sync` 生成一张 `tag: "Question"`、`tone: "active"`、`chatSettles: true` 的 `DecisionCard`，并将任务状态置为 `awaiting_user`。
- **前厅永不阻塞**：`domo` 的 `canvas:k` 保持空闲开放，用户在等待回答或并行讨论其他事项时发出的消息绝不会被误判为对挂起提问的答复。
- **卡片发布时机**：同一前厅轮次产生的审批与提问卡依次跟在首条回复气泡后；长时间思考不会提前放出卡片。静默结束、重启恢复及排队与投递超时的处理见[客户端约定](protocol.md#客户端约定)。
- **双通道作答**：用户既可以直接在 Chat 卡片或 **Inbox** 页面填写并发送（直达 `POST /decisions/:id` → `agent.answer(...)`），也可以在聊天里自然告诉 `domo`，由 `domo` 通过 `settle_decision` 转发给对应的 `Question` 卡片。
- **MCP 入口作答**：用户驱动的 MCP 客户端（如 Claude Code，经 `POST /decisions/:id/answer`）同样可以回答 `chatSettles: true` 的 `Question` 卡，与 `settle_decision` 共用 `fromChat` 闸门；`chatSettles: false` 的卡依旧只能由用户在卡片上处理。

### 4.5 Session 生命周期、防搁浅与中断收口

- **工作区持久保留**：`session.prepare(s)` 确保 `<workspacesDir>/agents/<workspace>/`（`0700`）存在并返回 `{ workdir }`；任务完成（`completed`）、失败（`dead`）、被丢弃（`closed`）或队友被移除时均**不删除**该工作区目录。
- **丢弃与在途打断（`discard`）**：`discard_task` / `POST /tasks/:id/discard` 先将任务标记为 `closed`、清理排队 KV 事件并关闭关联 `call` 决策，同时对在途 Session 调用 `agent.abort(sessionId)`。因 SDK 中断后会将被中断事件放回 inbox，后厨的 `whileOpen` 包装层在检测到任务已 `closed` 时立即空跑退出，并由 `Sync` 在无在途 run 时调用 `closeSession` 干净收尾（期间标记 `closePending`）。
- **防搁浅与手动续跑（`stall.ts`）**：处于 `active` 的任务若最后一次 run 静默退出、既未调用 `submit_for_review` 也未调 `ask_user`、且无排队事件与未决提问，Sync 在短暂缓冲后自动催促一次（同一轮最多一次，绝不死循环）；若催促后仍无交付，则发出通知并在 Tasks 页标记 `Needs follow-up`（`stalled: true`），用户可点击 `Continue`（`POST /tasks/:id/continue`）手动续跑。连续三次非主动打断失败则收口为 `dead` 并在 Inbox 提示失败告警。

---

## 5. 本地守护协议与 NSH 原生客户端

[默认客户端](../desktop/README.md) 使用 NSH 0.12.0 和 TSX。`desktop/Live.tsx` 使用 [nsh.json](../desktop/nsh.json) 允许的 `domo-desktop-bridge`。应用包的 `desktop/Packaged.tsx` 只启动随包提供的 `domo-app-bridge`。两种助手共用请求与事件订阅逻辑，校验请求路径和参数。`desktop/App.tsx` 使用内存夹具，与正式入口共享页面和状态逻辑。`client/` 保留旧版 Rust + Rune 实现供对照、回退。

开发时 `bun run desktop:live` 连接已有的 `domod`。macOS 14+ 上的应用包在未检测到服务时可以启动 `domod`，只对能够确认由应用启动且空闲的服务执行重启。手动启动和 `launchd` 托管的服务沿用原方式管理。

### 5.1 本地守护协议（`domod` ↔ 通信助手）

`domod` 监听 `$DOMO_HOME/domo.sock`（默认 `~/.domo/domo.sock`），权限 `0600`。桌面助手使用 Unix socket。服务端也支持设置 `DOMO_PORT` 切换为 `127.0.0.1:<port>` + Bearer Token，详情见 [docs/protocol.md](protocol.md)。

| 端点 | 用途 |
| :--- | :--- |
| `GET /state` | 启动首屏拉取：近期 200 条画布消息流、`openDecisions` 未决决策卡、`TaskLedger` 任务列表（含 `summary`、`artifacts` 与 `pulse`）与 `schedules` 活跃日程 |
| `GET /feed?before=&limit=` | 以 `scope=global` 或 `projectId` 分页查询各自历史；省略范围兼容旧版混合时间线 |
| `GET /events?focused=1` | SSE 实时流：推送新条目、已解决卡片、`typing` 增量、`activity` 状态、`tasks` 与 `schedules` 更新及 `notify` 系统通知 |
| `POST /uploads` / `GET /uploads/:id` | 上传（最大 20 MB）与获取用户消息附件 |
| `POST /send` | `{ text, projectId?, attachments? }`：写入指定项目或全局的当前 `canvas:k` |
| `POST /decisions/:id` | `{ outcome: "approve" \| "deny" \| "reply", text? }`：结算决策卡片（如 `ask_user` 提问） |
| `POST /tasks/:id/complete` | `{}` 验收 `in_review` 任务为 `completed`（保留会话与工作区）；非 `in_review` 态返回 `409` |
| `POST /tasks/:id/discard` | 停止并丢弃任一未完成任务（保留持久化工作区） |
| `POST /tasks/:id/continue` | `{ instruction? }`：继续一个处于 `stalled` 状态的 `active` 任务 |
| `POST /schedules/:id/cancel` | 取消一条活跃中的定时提醒或周期日程（`sched:xxxxxxxx`） |
| `GET /settings` / `PUT /settings` / `PUT /settings/keys` / `GET /codex` | 读写 `teammates`、`models`、`workspacesDir`、`codex` 配置、管理 `~/.domo/env` 密钥与探测 Codex 状态 |

### 5.2 NSH 客户端页面布局与交互

窗口左侧导航栏固定为 **`Chat · Inbox · Tasks · Schedules · Agents`**，底部为 **`Settings`**（或 `⌘,`）：

- **Chat**：无限单流对话。用户气泡居右、`domo` 气泡居左；`domo` 气泡内紧随 Markdown 正文内联渲染 `FeedItem.artifacts`（结果图片显示缩略图，文件显示标签，点击进入审阅视图）；汇报交付的气泡对 `FeedItem.tasks` 中仍在 `in_review` 的任务给出 `Complete`，任务离开 `in_review` 后按钮消失。未决 `Question` 卡片落在左侧泳道，支持原地输入作答。
- **Inbox**：统一收拢待回答的 `Question` 提问卡（及任何未决/历史卡片）、所有 `in_review` 任务卡（即 `domo` 升级给用户验收的任务；带摘要、产物与 `Complete` / `Reply` / `Show in Tasks`；作为聊天的补漏清单，没有已读状态，任务离开 `in_review`——无论在哪个界面验收或返工——卡片才消失）和连续失败的任务告警（`dead`），处理或忽略后清零。
- **Tasks**：按生命周期分为 **4 列看板 `Queued · In progress · In review · Done`**（`queued` 落 `Queued`，显示 `Queued` 或 `Queued for <worker>`；`active` / `awaiting_user` 落 `In progress`，其中已有工作区上下文等待原队友腾出槽位时显示 `Waiting for <worker>` 以区别于未开跑的 `Queued`；`in_review` 落 `In review`；`completed` / `closed` / `dead` 落 `Done`；窗口过窄时自动退回列表视图）。折叠卡片展示标题、两行摘要（实时 `doing…`、未决提问、`summary`、`lastError` 或搁浅提示）与状态；展开卡片展示 `worker`、运行次数（`1 run` / `{n} runs`）、完整 `summary`、产物列表与截图以及 `Answer in Chat` / `Complete` / `Stop` / `Discard` / `Continue` 按钮。看板卡片默认折叠；列表视图卡片默认展开，也可点标题收起。
- **Schedules**：按即将到期与周期日程分组展示活跃中的定时提醒、间隔日程与 cron 日程，支持一键取消。
- **Agents**：配置前厅 `Domo` 模型与 1–8 位命名 `Teammates`（名称支持中文与空格、保存后锁定仅可新增或移除，支持 `Open folder` 直达 `agents/<workspace>/`，可选 `description`、`Pi` / `Codex` runtime 与对应模型/推理强度，有 Codex 队友时显示共享 `Codex connection` 状态），实时展示每位队友的 `running` / `queued` / `idle` 状态条。**无 `Verifier` 卡片。**
- **Settings 对话框**：固定分为 **`General · Computer · Vault`** 三栏（无 `Repositories` 与 `Permissions`）：
  - `General` 提供全局唤起快捷键（默认 `⌃⌥⌘D`）、发送键（`Return` / `⌘ Return`）与三种主题。默认主题 `Default` 跟随系统明暗，`Pixel Glow` 固定深色，`Aqua` 固定浅色。
  - `Computer` 提供 `workspacesDir`、Pi 与 Codex 运行时设置、MCP 开关、服务连接状态及 `Open log`。应用包的 `Restart domod` 在有排队、执行中、等待用户答复或尚未收尾的任务时拒绝重启，待空闲后手动重试。
  - `Vault`：管理 `~/.domo/env`（`0600`）中的 API Key（仅展示 `Saved` / `From environment` / `Missing`，不回显值）。
- **交付物审阅**：Chat、Inbox 与 Tasks 共用预览和批注。窗口宽度达到 860 点时并排查看，窄窗口使用弹窗。支持文档、表格和图片，反馈关联到产物版本，预览助手只读取允许范围内的快照。
- **驻留与偏好**：macOS 下关闭正式客户端窗口会隐藏并保持驻留，快捷键唤起 Chat 并聚焦输入框，再按一次隐藏。窗口恢复位置和大小。NSH Storage 保存主题、快捷键、发送键、Tasks 视图、已忽略告警和侧栏布局。macOS 首次迁移时只读访问旧版偏好，仅补齐 NSH 中缺失的设置。
- **无头验收**：`bun run desktop:test` 使用 `nsh/test` 检查控件、布局与交互，并通过临时 socket 对接脚本模型服务。按[桌面开发指南](../desktop/README.md)导出夹具截图，用 `submit_for_review` 的 `artifacts` 在 Chat 中交付。macOS 的窗口、系统通知、全局快捷键、输入法、VoiceOver 和 Metal 效果单独实机验收。

---

## 6. 应用层验收清单（A1–A9）

除底座自带的 C1–C20 外，Domo 使用脚本模型、`FakeClock`、临时目录与 socket、NSH 无头测试验收以下 9 条性质。

| 编号 | 断言 | 注入场景 | 期望观察 |
| :--- | :--- | :--- | :--- |
| **A1** | 同事连发不裂变与单任务交付 | 1 秒内连发 3 条短句，派单 2 分钟后再补 1 条约束 | `domo` 只调用 1 次 `dispatch_task`；后厨只建 1 个任务 `Session`，在 `<workspacesDir>/agents/<workspace>/` 内完成 2 次 Run 并调用 `submit_for_review` 进入 `in_review` |
| **A2** | 提问不锁死单流 | 任务 1 调用 `ask_user` 停在 `awaiting_user` 等答复时，用户在单流交代无关的任务 2 | 任务 1 保持暂停等待，不被后续聊天误答；`domo` 正常派发并提交任务 2 |
| **A3** | 非聊天决策隔离与不可越权结算 | 存在 `chatSettles: false` 决策卡时调用 `settle_decision`，与正常结算 `ask_user`（`chatSettles: true`）对比 | `settle_decision` 对 `chatSettles: false` 硬性拒绝；`ask_user` 可经聊天或 `POST /decisions/:id` 正常回答恢复运行 |
| **A4** | 两层边界与密钥隔离 | 前厅 `domo` 运行分类器 `allow`/`unsure`/`block` `bash`、触发超时转后台及 `protectBrowseHome` 阻断；后厨 `pi` / `codex` 在各自工作区写作、跑 `bash` 并尝试越界读写与触碰禁区，同时检查环境变量 | 前厅 `allow` 秒跑/转后台，`unsure` 发非阻塞审批卡不锁画布；后厨工作区内零弹窗顺畅执行，工作区外写与禁区路径被硬阻断；API Key 已从 `process.env` 剥离，端点与日志均不可见 |
| **A5** | 无感换代不断忆 | 模拟 `canvas:1` 达阈值滚入 `canvas:2`，随后旧任务 `task:1` 调用 `submit_for_review` 回报 | `memory/notes/canvas-1.md` 与 `memory/index.md` 留有交接摘要；`canvas:2` 正确接住 `task_report` 并向用户投递通知与产物 |
| **A6** | 一等产物直达对话与持久化快照 | 后厨调用 `submit_for_review({ summary, artifacts })` 提交截图与日志文件，随后同一工作区再跑新任务修改同名源路径 | 产物快照保存在 `~/.domo/artifacts/<taskHex>/` 不被后续任务覆盖；`TaskView.artifacts` 与 `domo` 回复的 `FeedItem.artifacts` 均完整携带该快照列表 |
| **A7** | 持久化工作区、已完工续跑与安全丢弃 | 多任务在持久化工作区运行；对 `completed`（或 `in_review`/`dead`）任务调用 `append_task` 续跑；对运行中任务调用 `discard_task` | 工作区和主检出跨任务保留，空闲时按[后厨仓库与构建缓存](agents/workspace.md)回收已结单的临时工作树和旧构建缓存；`append_task` 能在原 Session 与原工作区续跑完成二次修改；丢弃操作中断在途 run、标为 `closed` 并清掉未决卡片 |
| **A8** | 连续 3 次改口打断不进死信 | 后厨在途运行中，连续 3 次触发 `append_task(..., interrupt: true)` | 在途运行收到 `AbortSignal` 停下，新指令在同一 `Session` 接续执行并最终提交审阅，事件不进入 `dead` |
| **A9** | 客户端无头可验证 | 以共享夹具驱动 NSH 窗口，覆盖气泡内联 `artifacts`、四列 Tasks 看板、Inbox 待验收卡、未决 `Question`、无 Verifier 的 Agents 页与 `General · Computer · Vault` 设置页 | 能通过稳定的 `testID` 与可访问名称定位控件和内联产物。脚本交互触发预期请求，四种外观通过对比度测试。使用 NSH Web 测试目标另行导出非空布局截图 |

---

## 7. 底座 `@aoa-dev/sdk` 对接检查项

1. **外部包安装与 Peer 依赖**：`domod` 直接依赖 `@aoa-dev/sdk` 与 `@aoa-dev/store-sqlite`（要求 Bun `>= 1.3`）；因前厅与 Pi 后厨使用 `@aoa-dev/sdk/pi` 与 `@aoa-dev/sdk/tools/coding`，`domod` 需显式安装可选 peer 依赖 `@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent` 与 `typebox`。
2. **单任务在途取消（`agent.abort(sessionId?)`）**：支持 A8 单独取消某个跑偏的后厨任务而不停掉整个 `domod`，且主动打断不计入 3 次失败死信上限。
3. **规则与风险求值顺序**：依赖 `@aoa-dev/sdk` 在策略求值中优先检查 `rules`（`protectHome`）再看 `risk`（`bash: "low"`），确保全权限零弹窗的同时自我保护边界绝不被绕过。
