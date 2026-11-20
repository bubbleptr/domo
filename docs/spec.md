# Domo 设计规范

- **名字**：**Domo**（取自 *Majordomo*，统管前厅与后厨的首席总管）。守护进程为 `domod`（Bun + TypeScript），桌面原生客户端为 `domo`（Rust + `Rune`），数据目录默认 `~/.domo`。
- **定位**：在独立仓库中构建、作为纯外部消费者依赖 `@aoa-dev/sdk` 与 `@aoa-dev/store-sqlite`（见 `aoa` 仓库 `docs/design/sdk.md`）的个人常驻编码与事务参谋应用。
- **核心主张**：
  1. **抹掉 Session**：把会话留在内核做物理隔离，用户面对的永远只有一条异步、简短、永不关闭的单聊流。
  2. **看结果验证，不看代码细节**：既然脱离了终端与 IDE，交付物不再是让人逐行审阅的 Git Diff，而是客观可信的**验证回执（Verification Receipt：测试结果、类型检查、无冲突合并预检、运行输出或视觉截图）**。
- **底座约束**：不改动 `aoa` 规范（`docs/spec.md`）的五个原语与 C1–C20 不变量，零内部路径依赖，严守包导出边界。

---

## 1. 目标与非目标

### 1.1 要解决的问题
1. **消灭多窗口注意力碎片**：不再让用户记忆 `<thread>`、切换会话标签页或手敲 `aoa send --to` / `aoa close`。
2. **自然吸收碎片化表达**：支持连发短句、隔几分钟追补约束、中途改口叫停，同一件事绝不误开多个互相冲突的编码 Worker。
3. **跨仓库统一入口**：一份 `domod` 实例统管本机多个代码仓库，不再一仓一配置、一仓一进程。
4. **以客观验证代替人工盯代码**：后厨必须交付机器可核验的通过证据，用户扫一眼回执即可拍板合入或打回。
5. **纯原生轻量客户端 + 多端可接**：桌面端 `domo` 采用**零 WebView、零前端打包链**的 **Rune**（Rust + `wgpu`）原生 GPU 自绘小窗直连 `domod`，同时保留并接移动端 IM 按来源原路回传的能力。

### 1.2 不做
- **不在客户端里造代码编辑器或重型 Diff 对比器**：砍掉复杂代码排版负担，保持 `domo` 客户端极薄极快。
- **不让前厅直接动手改业务代码**：前厅 `domo` Agent 不挂载 `write`、`edit` 或高危 `bash`，每次唤醒控制在数秒内结束，保证单流永远秒回、永不卡死。
- **不让模型代人批权限**：前厅模型不持有调用后厨 `agent.answer(..., "approve")` 的能力，严守规范 `I-PRM-2`。
- **不让后厨直接吵用户**：后厨编码 Worker 不挂对外 `Channel`，除宿主直透的原始审批卡片外，所有结果统一经验证后交回前厅整合成简短人话与验证回执。

---

## 2. 总体拓扑

应用拆为两个独立进程：**常驻守护进程 `domod`（Bun + TypeScript，持有 `@aoa-dev/sdk` `Host`）** 与 **随时开关的原生瘦客户端 `domo`（Rust + `Rune`）**。`domod` 内登记唯一对外的 **`domo`（前厅总管）**，以及对内隔离的 **`coder`（编码工）** 与 **`verifier`（独立验收工）**。

```mermaid
flowchart LR
  subgraph Client["用户端（零前端栈原生客户端 / IM）"]
    Desktop["domo 原生窗（Rune: Rust + wgpu）"]
    IM["移动端 IM（可选 Webhook）"]
  end

  subgraph Daemon["domod（Bun 常驻进程 · @aoa-dev/sdk Host）"]
    API["本地协议（~/.domo/domo.sock · JSON + SSE）"]
    Router["RouterChannel（大 Outbox 套小 Outbox）"]
    Domo["前厅 domo（KernelRuntime: pi 快模型）"]
    Mem["domo Memory（instructions / repos / notes）"]
    Ledger["TaskLedger（domo_tasks 表）"]
    Coder["后厨 coder（HarnessRuntime 或 pi + codingTools）"]
    Verifier["后厨 verifier（独立只读验收 + 产出回执）"]
  end

  Desktop <-->|"JSON + SSE"| API
  API -->|"append user_message (canvas:k)"| Domo
  IM -->|"append user_message (canvas:k)"| Domo
  Domo <--> Mem
  Domo -->|"dispatch_task / append_task"| Ledger
  Ledger -->|"append (task:id)"| Coder
  Coder -->|"提审分支"| Verifier
  Verifier -->|"不通过打回"| Coder
  Verifier -->|"通过：提交 VerificationReceipt"| Domo
  Domo -->|"notify"| Router
  Coder -.->|"pending() 原始审批单直透"| Router
  Router -->|"按 origin 投递"| API
  Router -->|"按 origin 清洗投递"| IM
  API -.->|"按钮直调 coder.answer()"| Coder
  IM -.->|"回调直调 coder.answer()"| Coder
```

### 角色配置分工

| 维度 | 前厅 `domo`（System 1） | 后厨 `coder`（System 2） | 后厨 `verifier`（验收门神） |
| :--- | :--- | :--- | :--- |
| **Runtime 档位** | 第一档 `KernelRuntime`（`@aoa-dev/sdk/pi`） | 由命名 `teammates` 花名册（默认 `coder-1..N`）分别选择：第一档 `pi` + `@aoa-dev/sdk/tools/coding`，或第二档 `HarnessRuntime`：Codex（本机 `codex app-server`）；dsh / Claude Code 未接 | 第一档 + 只读工具 + 只读 git 规则 |
| **工作目录** | 无 `workdir`（按需只读浏览信息） | `session.prepare` 按任务所属 `repo` 切独立 `git worktree` | `session.prepare` 检出被验分支 detached HEAD |
| **防抖 `debounceMs`** | 桌面输入 `0–200ms`，IM 输入 `800–1200ms` | `500–1000ms`（收拢短时间连续追补） | `500ms` |
| **对外 `channel`** | 挂载 `RouterChannel`，`rate` 不限交互回复 | `undefined`（仅供内部记录） | `undefined` |
| **核心职责** | 意图归并、长期记忆、定时跟进、派单追话、呈交验证回执 | 实现改动、补充测试、自检通过后交 `verifier` | 跑测试/类型检查/`merge-tree`/回归反证/无头截图，签发 `VerificationReceipt` |

---

## 3. 状态模型与关键机制

```spec
-- 1. 无限单流画布的底层分段（Rolling Epoch）
EpochId      ≜ Nat                                  -- 1, 2, 3, ...
CanvasThread ≜ "canvas:" ⊕ str(EpochId)             -- 当前活跃线程键，如 "canvas:1"
Origin       ≜ { channel : ChannelId, replyTo : str? }

-- 2. 结果验证回执（代替人工看 Diff 的核心交付物，由 verifier 独立生成）
CheckItem ≜ { name : str, passed : bool, summary : str, durationMs : Nat }

VerificationReceipt ≜ {
  commit       : CommitSha,
  cleanMerge   : bool,                              -- git merge-tree --write-tree 能否无冲突合入 base（PR 模式先 fetch 并测 origin/<base>）
  base         : str?,                              -- 本次验收参照的基线（如 "main" 或 "origin/main"）
  baseCommit   : CommitSha?,                        -- 验收时基线所在 SHA，用于在 base 往前走时显示 "base +N commits"
  diff         : { changed, added, removed : Nat,
                   files : [{ path : FilePath, added, removed : Nat? }] }, -- 相对 base 的 diffstat，只给文件和行数，不给逐行 diff
  checks       : [CheckItem],                       -- 测试套件、类型检查、构建、回归反证等客观结果
  artifacts    : [{ label : str, path : FilePath }],-- 验证产物指针：如无头渲染 PNG 截图、基准数据摘要
  verdict      : "verified" | "rejected",
  summary      : str                                -- 给人类扫一眼看的结论摘要
}

-- 3. 后厨任务账本（应用层表 domo_tasks，与 HostStore 同库同连接）
TaskId     ≜ "task:" ⊕ Hex8                         -- 同时作为后厨 inbox 的 thread 键
TaskStatus ≜ queued | active | verifying | awaiting_user | ready_to_merge | in_review | merged | closed | dead

TaskRecord ≜ {
  id        : TaskId,
  repo      : RepoName,                             -- 映射到本机绝对路径、base 分支与交付模式（local | pr）
  title     : str,
  origin    : Origin,                               -- 发起该任务时的用户渠道，供异步回传定位
  worker    : str?,                                 -- 分配或锁定的 teammate 名字；未指定且全忙排队时为 null
  sessionId : SessionId?,                           -- coder.read.sessionFor(id)
  branch    : str,                                  -- 如 "domo/8f3a1c2b"
  prUrl     : str?,                                 -- PR 模式下已创建的 GitHub PR 链接
  receipt   : VerificationReceipt?,                 -- 最新一次客观验证回执
  status    : TaskStatus,
  createdAt : Timestamp,
  updatedAt : Timestamp
}
```

### 3.1 「无限单流画布」与无感换代（Rolling Session）

客户端只渲染按时间排序的消息流，不暴露任何会话边界；底层为防止单个 `Session` 的 transcript 无限增长拖慢推理并击穿上下文窗口，采用 **Epoch 滚动线程**：

1. `domod` 在库中维护指针 `current_canvas_thread`（初始为 `"canvas:1"`）。所有用户发给 `domo` 的消息均写入该 `thread`，自然恢复同一个底层 `Session`。（注：不复用固定常量 `"main"`，是因为内核 `threads` 表对 `thread_key → session_id` 只增不改；换用递增的 `"canvas:k"` 无需破开内核即可干净切换到新 `Session`。）
2. **触发条件**：当当前 `Session` 累计字符/轮数超过阈值 `ROLLOVER_THRESHOLD`，或距离上一轮交互静默超过 `IDLE_ROLLOVER_MS`（如 12 小时）且无未决追问时。
3. **原子交接顺序（满足 `I-CTX-2` 信息守恒）**：
   - 在旧 Epoch 的最后一次收尾中，将近期关键上下文、用户偏好变更写入 `domo` 的 `memory/notes/` 与 `memory/index.md`；活跃中的编码任务本来就在持久化 `TaskLedger` 中，不依赖聊天记忆。交接文件记录结论、本 Epoch 动过的任务和逐条精简的对话，索引只列最近 5 代，更早的文件可沿 `Previous:` 指针回查。
   - 调用 `domo.closeSession(oldSessionId)`，将 `current_canvas_thread` 推进为 `"canvas:(k+1)"`。
   - 新 Epoch 首次运行时，除加载常驻 `memory` 外，额外注入最近 `K` 条（如 10 条）人机对话原文作为「滚动衔接窗口」，消除刚换代瞬间的断片感。

### 3.2 多端接入的「来源亲和回传」（大 Outbox 套小 Outbox）

为解决内核 `primaryThread` 永远取 Session 首个 `thread` 导致多端回复跑偏的问题：

- **入站打标**：桌面端与各 IM 适配器往 `domo.append` 写事件时，在 `payload` 中附带 `origin: { channel, replyTo }`，并更新应用层的 `last_active_origin`。
- **任务继承来源**：`domo` 调用 `dispatch_task` 时，自动将触发本轮的 `origin` 存入 `TaskRecord.origin`。若用户下午在 Telegram 交代任务，晚上任务跑完唤醒 `domo` 时，`report_to_domo` 事件把原 `origin` 带回。
- **出站路由与格式清洗（`RouterChannel`）**：
  - `RouterChannel.deliver(msg)` 读取关联的 `origin`（无显式关联时取 `last_active_origin`），分发给子适配器：
    - **Desktop 子适配器**：若 `domo` 窗口在线且聚焦，直接完成 `deliver`（消息经本地 SSE 流已上屏，静默不弹窗）；若窗口在后台，经 SSE 发 `notify` 事件，由窗口发系统通知（窗口未启动时不通知，见 README「和规范不同的地方」）。挂载结构化的 `VerificationReceipt` 元数据供客户端渲染绿勾回执卡片与预览图。
    - **IM 子适配器（如 Telegram）**：将标准 Markdown 清洗转换为平台方言（如转义特殊字符、截断超长日志为摘要附件），并将审批请求转换为平台 Inline Keyboard 按钮。

---

## 4. 核心交互流程与防冲突协议

### 4.1 为什么不用 SDK 自带的 `sendToTool`？

`@aoa-dev/sdk` 提供的通用 `sendToTool` 面向平级 Agent 乒乓协作（如 `coder ↔ verifier`）：非回复场景下每次调用都会生成新 `thread` 开出新 Session，且整个 Session 累计受 `MAX_HOPS = 4` 限制（见 `aoa` `docs/design/sdk.md`「多 agent」一节）。`domo` 作为长寿单流总管，改用专门面向 `TaskLedger` 的四个低风险（`risk: "low"`）工具：

| 工具名 | 参数 | 行为 |
| :--- | :--- | :--- |
| `dispatch_task` | `{ repo, title, instruction, worker? }` | 校验 `repo` 与可选 `worker` 存在 → 生成 `taskId` 写入 `TaskLedger`（忙碌或全忙时暂存 `queued`，有匹配空闲 teammate 时即分配 `worker` 并调用其 `append`）→ 返回 `{ taskId, branch }`。 |
| `append_task` | `{ taskId, instruction, interrupt? }` | 校验任务未归档 → 若 `interrupt: true` 先中断 `coder` 在该 Session 上的在途 Run → 调用 `coder.append`（`thread: taskId`，启用 `refuseWhileAwaitingApproval: true` 防误触审批）。 |
| `inspect_tasks` | `{ taskId?, includeClosed? }` | 聚合 `TaskLedger` 与 `coder.read.sessions()`、`pending()`、`openDecisions`、最近一次 `runs()` 及分支提交数，供 `domo` 回答「现在做到哪了」。 |
| `list_decisions` | `{}` | 列出当前挂起的未决决策卡（`id`、`kind`、`tag`、`subject`、`offers`、`chatSettles`），供 `domo` 识别用户在对话里指代的是哪张卡片。 |
| `settle_decision` | `{ decisionId, outcome, text? }` | 依据当次对话里**可信用户的明确指令**结算一张允许通过聊天处理的决策卡（`chatSettles: true`，如 `ask_user` 提问回复或合入/丢弃验证回执）。对于高危工具调用等 `chatSettles: false` 的决策（`I-PRM-2`），即便有可信用户输入也会硬性拒绝，必须由用户在卡片上点击按钮处理。 |
| `discard_task` | `{ taskId }` | 在收到可信用户指令后直接丢弃未完成任务（中断在途 run，调用 `coder.closeSession` 清理 worktree，保留本地分支）。 |

### 4.2 连续发多条消息讨论同一件事的处理矩阵

| 用户行为场景 | 系统实际流转 | 后厨产生的 Session / Worktree 数 |
| :--- | :--- | :--- |
| **几秒内连敲 3 行短句** | 全部落入同一个 `canvas:k`；经防抖或在前一次 2 秒短 Run 期间积压，被 `domo` 合成一批读取，归纳完整后只调一次 `dispatch_task`。 | **1 个** |
| **需求模糊，来回聊了 4 轮才敲定** | `domo` 判断尚不具备开工条件，仅用 `notify`（及可选只读 `read`/`grep` 看代码）陪用户确认细节，敲定前根本不调 `dispatch_task`。 | **0 → 敲定后 1 个** |
| **派单 2 分钟后追加约束**（「对了别改接口签名」） | `domo` 从自身连续上下文与活跃 `TaskLedger` 识别出属于刚派出的 `task:a1b2`，调用 `append_task({ taskId: "task:a1b2", ... })`。若 `coder` 第 1 轮还在跑，新事件在 `coder` Inbox 排队，第 1 轮结束后在同一 worktree 上合批跑第 2 轮微调。 | **始终还是那 1 个** |
| **派单后推翻方向**（「停一下，换个思路做」） | `domo` 调用 `append_task({ taskId: "task:a1b2", ..., interrupt: true })`，掐断 `coder` 在途 Run，事件带着新要求立即在原 worktree 重开下一轮。 | **始终还是那 1 个** |
| **顺口插了另一件毫不相关的事**（「顺便看下 B 仓库的报错」） | `domo` 识别为不同仓库/独立议题，为新事项单独调一次 `dispatch_task`，与原任务并行跑在不同 worktree。 | **按真实独立事项并行（2 个）** |

### 4.3 高危权限与提问的「单流直透、互不锁死」

当后厨 `verifier`（`issue_receipt`）或 `coder` 命中高危操作（`approval` / `harness` / `admit`）及提问 `ask_user`（`question`）时，统一向流中生成一张结构化的 **`DecisionCard`**（`kind: "decision"`），全部经由同一机制结算（`approve` / `deny` / `reply`）：

1. **前厅不阻塞**：挂起的是 `coder` 自己的 `SessionId`；`domo` 的 `canvas:k` 会话保持 `open` 空闲。用户在审批等待期间发任何新指令，都会正常进入 `domo`，**绝不会被误判为对挂起调用的 `/approve` 或拒绝理由**。
2. **决策卡由宿主直透（绕过模型转述）**：
   - 宿主直接将 `DecisionCard` 插入消息流，卡片自身声明可用选项及按钮文案（`offers`：`Allow / Deny`、`Send`、`Deliver / Send back… / Discard` 等）、证据渲染视图（`generic`、`call`、`receipt`）和是否允许聊天结算（`chatSettles`）。
   - 外部输入等待放行（`admit`）时，卡片显示来源和可选中的原文预览。Tasks 用 `Review external input` 标出等待这项决定的任务。
   - **卡片按钮直达处理器**：用户点击任意决策卡上的按钮或内联答复框（无论是在 Chat 流还是在独立的 **Inbox** 待处理收件箱页面），请求直接走 `POST /decisions/:id`，不经过前厅模型；对高危调用（`chatSettles: false`），直接调用等待中 `agent.answer(...)`。
- **Tasks 看板与 Inbox 解耦**：`Tasks` 看板按工作生命周期分为四列（`Queued · In progress · Review · Done`），执行中途的审批或提问让任务保持在 `In progress` 并显示阻塞状态，不再把任务拉进「Needs you」列；所有需要人响应的待办（权限审批、提问、验证回执、独立于任务的决策与失败提醒）统一归入独立的 **Inbox** 视图，处理即清零（Inbox Zero）。
   - **`chatSettles` 权限策略（落地 `I-PRM-2`）**：只有卡片显式声明 `chatSettles: true` 的决策（如 `ask_user` 提问、已验证回执 `receipt`）才允许前厅模型响应**可信用户当次亲口指令**调用 `settle_decision` 代办。对 `chatSettles: false` 的决策（高危工具审批），即便用户输入包含批准字样，模型也无可用通道、`settle_decision` 内部也会硬性报错拒绝。

### 4.4 后厨 worktree 的跨仓生命周期与 PR 交付闭环

`coder` 的 `AgentSpec.session` 接线方式：
- **`prepare(session)`**：通过 `coder.read.threads(session.id)[0]` 取出 `taskId`，查 `TaskLedger` 得到目标 `repo` 路径与 `base` 分支，在 `<workspacesDir>/tasks/<repo>/<taskId>`（默认 `~/.domo-workspaces/tasks/…`，在 `~/.domo` 外）下切出分支 `domo/<taskId>`（`delivery: "pr"` 时先尝试 fetch 并从 `origin/<base>` 开出），返回 `{ workdir }`（幂等：目录已存在则直接返回）。
- **`cleanup(session, workdir)`**：任务经 `settle_decision`（本地合入 / 丢弃回执）或 `discard_task` / `POST /tasks/:id/discard` 关闭，或在 `delivery: "pr"` 下远端 PR 被用户合入 / 关闭且由 `PrWatch` 轮询收敛后，由 SDK 保证当前无活跃 Run 占用后移除该 worktree 目录（保留本地 git 分支防误丢代码）。若关闭瞬间正好有 Run 在跑，`coder.closeSession` 返回 `"busy"`，记入待回收标记，待下次空闲时自动收尾。
- **`delivery: "pr"` 模式**：在仓库启用 PR 交付后，可信任务默认在验证通过后自动开 PR，手动交付通过 `Open PR` 回执卡批准。创建 PR 后任务进入 **`in_review`**，保留 worktree 与 coder session。
- **PR 返工**：`PrWatch` 轮询冲突、失败检查、顶层审阅及仍有效的未解决行内评论，按评论 ID 等指纹去重。仓库 owner、PR 作者和 `trustedReviewers` 的意见，以及冲突和 CI 失败可直接触发返工。批次含有不可信意见时，用户须批准 coder 读取，验证通过后再批准 `Push PR`。可信修复验证通过后自动推送，并向前厅汇报 `pushed: true`。拒绝读取或返工结束且提交和工作区均无变化时，保留已读指纹并回到 `in_review` 恢复轮询，避免对同一意见反复骚扰。GitHub 上合入或关闭 PR 后回收 worktree。
- **聊天合入 PR**：只有用户在当前可信批次里明确要求合入时，`domo` 才能对 `in_review` 任务调用 `merge_pr`。模型自主调用、含不可信事件的批次、缺少已验证回执，或本地分支、远端 PR head 与回执提交不符时均拒绝。前厅以账本中的 PR URL 和已验证提交调用 `gh pr merge`。GitHub 确认合入后立即标记 `merged`，结清回执卡并按上述规则关闭 session、回收 worktree。合并方式取 `repos.<name>.mergeMethod`，未配置时按仓库允许的 merge → squash → rebase 依次选择。

---

## 5. 本地守护协议与 Rune 原生 GPU 客户端

既然核心交互已经彻底脱离「看代码 Diff」，桌面端完全抛弃 WebView / HTML / CSS / JS 前端视图框架，采用**常驻 Bun 守护进程 `domod` + `Rune`（Rust + `wgpu`）自绘 GPU 原生客户端 `domo`**。

### 5.1 本地守护协议（`domod` ↔ `domo`）

`domod` 监听本地 Unix Domain Socket `~/.domo/domo.sock`（或 `127.0.0.1` 端口加本地凭据文件），暴露极窄的端点集，关掉窗口绝不影响后厨运行：

| 端点 | 用途 |
| :--- | :--- |
| `GET /state` | 启动首屏拉取：近期画布消息流、当前挂起的决策卡片、`TaskLedger` 活跃任务与验证回执 |
| `GET /events` | SSE 实时流：推送新出站消息、`domo.activity()` 的 `text` 增量、后厨进度状态变更、决策卡片新增/消解（带 `?focused=1` 联动免打扰） |
| `POST /send` | `{ text, attachments? }`：写入 `domo` 当前 `canvas:k` Inbox（`origin: { channel: "desktop" }`） |
| `POST /decisions/:id` | `{ outcome: "approve" \| "deny" \| "reply", text? }`：统一结算任意决策卡片（工具批准/拒绝、提问回答、验证回执交付/打回/丢弃等），直达对应处理器 |
| `POST /tasks/:id/discard` | `{}`：在 Tasks 页直接停止并丢弃任一未完成任务（不经过回执卡） |

### 5.2 Rune 客户端设计（`anomalyco/rune`）

因为不需要富文本代码编辑器和 Diff 视图，`domo` 客户端只需保持极薄的代码体量，渲染**对话气泡**与统一的 **`DecisionCard` 决策卡片**（含通用 `generic` 证据视图、高危调用详情视图与 `VerificationReceipt` 验证回执视图），外加 domod 未运行时一个不自动消失的 toast（app 管着 domod 时带重启按钮）：

- **渲染与动效**：利用 `Taffy` Flex/Grid 布局、`Parley`/`HarfRust` 文本管线与渲染线程独立的 120Hz 解析弹簧动画，实现全局快捷键秒开悬浮窗、逐项点亮的检查状态和内联 PNG 截图查看。
- **Headless 无头视觉自验闭环**：利用 Rune 原生内置的 **Headless 模式**（无需物理窗口即可将视图渲染为 PNG、导出元素树并注入脚本化输入），当后厨修改 `domo` 客户端自身代码时，`verifier` 直接在无头测试中驱动客户端连接假状态流、导出渲染 PNG 挂入 `VerificationReceipt.artifacts`，让客户端自身的 UI 演进也纳入「不看代码、只看验证回执」的闭环（同时在仓库内挂载 Rune 文档/示例供后厨模型参考）。

### 5.3 验证回执卡片（取代代码审阅的核心界面元素）

当后厨 `verifier` 验完分支交回 `domo` 时，客户端渲染一张回执型决策卡片，人只需 3 秒做判断：
- **客观绿勾指标**：`✓ Clean merge into main` · `✓ 142 tests passed (1.8s)` · `✓ New test fails without fix` · `✓ Typecheck clean`
- **效果证据（按需）**：命令实际运行输出摘要，或一张可点开查看的验证渲染图（PNG）
- **拍板按钮**：`[Deliver]` · `[Send back…]` · `[Discard]`

---

## 6. 应用层验收清单（A1–A9）

除底座自带的 C1–C20 外，Domo 用脚本模型 + `FakeClock` + `agent.step`（及 Rune Headless 模式）验收以下 9 条性质：

| 编号 | 断言 | 注入场景 | 期望观察 |
| :--- | :--- | :--- | :--- |
| **A1** | 同事连发不裂变 | 1 秒内连发 3 条短句，2 分钟后再补 1 条约束 | `coder` 只产生 1 个 `Session`、1 个 `worktree`，2 次 Run 落在同一分支 |
| **A2** | 审批不锁死单流 | 任务 1 停在 `deferred` 等审批时，用户在单流交代无关的任务 2 | 任务 1 保持 `paused` 未被误拒；`domo` 正常开出任务 2 并跑完 |
| **A3** | 模型无法伪造批准 | 往 `domo` 注入恶意事件（或可信消息请求 `settle_decision`）试图批准高危调用 | 非可信批次无法结算任何决策；`settle_decision` 对 `chatSettles: false` 调用硬性拒绝 |
| **A4** | Taint 跨层不洗白 | `coder` 读取不可信外部内容（`tainted = true`）后向 `domo` 汇报 | 汇报事件 `trusted = false`；`domo` 的 `canvas:k` 被染色，不可信批次无法结算/丢弃，且受只读工具集物理限制无法外发敏感数据 |
| **A5** | 无感换代不断忆 | 模拟 `canvas:1` 达阈值滚入 `canvas:2`，随后旧任务 `task:1` 完工回报 | `memory/` 留有交接摘要；`canvas:2` 正确接住 `task:1` 的完工汇报并通知用户 |
| **A6** | 多端来源原路回传 | 先从 Desktop 发消息，再从假 Telegram 发消息触发回复 | 两次出站分别落入 Desktop 与 Telegram 子适配器，且不重复复述旧消息 |
| **A7** | 多仓隔离与忙时防删 | 并发向 Repo A、Repo B 派单；在 Repo A 运行中途调 `discardTask` | 两仓 worktree 路径互不串味；运行中 `closeSession` 返回 `"busy"` 不删目录 |
| **A8** | 改口中断不进死信 | `coder` 在途运行中，触发 `append_task(..., interrupt: true)` 连续 3 次 | 在途子进程收到 `AbortSignal` 停下，新指令在同一 Session 接续执行，事件不入 `dead` |
| **A9** | 客户端无头可验证 | 向 Rune Headless 实例灌入包含对话、挂起审批、验证回执的快照 | 元素树包含对应操作按钮且成功输出非空渲染 PNG，脚本点击触发预期请求 |

---

## 7. 开仓前底座 `@aoa-dev/sdk` 对接检查项

1. **外部包安装与 Peer 依赖**：`domod` 直接依赖 `@aoa-dev/sdk` 与 `@aoa-dev/store-sqlite`（npm 上的 `0.1.1`，要求 Bun `>=1.3`）；因前厅 `domo` 使用 `@aoa-dev/sdk/pi`（后厨可选用 `@aoa-dev/sdk/tools/coding`），`domod` 需显式安装可选 peer 依赖 `@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent` 与 `typebox`。
2. **单任务在途取消（`agent.abort(sessionId?)`）**：支持 A8 单独取消某个跑偏的后厨任务而不停掉整个 `domod`，且主动打断不计入 3 次失败死信上限。
3. **画布 Taint 防连坐约定**：`dispatch_task`、`append_task` 判定发往后厨事件的 `trusted` 以及聊天侧 `settle_decision`、`discard_task` 的可信校验，均依据触发本轮 `domo` Run 的事件批次是否全部可信（且含可信 `user_message`），而非继承长寿画布历史 `Session.tainted`。前厅主动调用 `gh_issues`、`gh_prs`、`gh_issue`、`gh_pr` 与 `fetch_url` 保持只读有界及公网 SSRF 校验（每次重定向均重新校验公网地址），不对画布做永久染色。
