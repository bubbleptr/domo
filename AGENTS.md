# Domo 开发与自举指南（AGENTS.md）

Domo 是一个常驻的本地个人云电脑与编码/事务参谋。`daemon/` 是守护进程 `domod`（Bun `>= 1.3` + TypeScript，建在 `@aoa-dev/sdk` 与 `@aoa-dev/store-sqlite` 上）。`desktop/` 是默认原生桌面客户端（NSH 0.12.0 + TSX，零 WebView），通过 `desktop/bridge/` 的受限助手连接 `domod`。`client/` 保留旧版 Rust + Rune 实现，供对照和回退。

## 1. 动工前先读

- `README.md` 或 `README.zh-CN.md`（尤其是中文版的「设计要点与实现补充」与「Codex teammate」）
- `docs/spec.md`（架构拓扑、角色分工、不变量与 A1–A9 验收项）
- 改接口/状态/卡片时必读 `docs/protocol.md`
- 改桌面界面时必读 `desktop/README.md` 与 `docs/design-system.md`，动效约定见 `desktop/DESIGN.md`

## 2. 自举与宿主安全禁区（必须遵守）

本仓库经常由运行中的 Domo 实例自己派单迭代（自举）。在 worktree 或工作区里工作时：

- **严禁运行** `scripts/launchd.sh` 或 `scripts/build-app.sh`，也不要重启/杀死宿主机正在运行的 `domod` 或 `Domo.app`。
- **严禁触碰** `~/.domo`（含 `domo.sock`、`domo.db`、`env`、`artifacts`）、`<workspacesDir>/domo`、`<workspacesDir>/.codex-home` 或读取任何 API Key；所有测试必须使用临时目录与临时 socket。
- 不要把 `client/shot.png` 等检查产物或临时文件提交进仓库。

## 3. 构建、测试与自检

在仓库根目录运行 `bun install --frozen-lockfile`，将 NSH CLI `0.12.0` 放入 `PATH`。

- 守护进程的测试和类型检查使用 `bun test daemon`、`bun run typecheck`。
- 桌面客户端按顺序运行 `bun run desktop:check`（生成类型并检查 TSX 与通信助手）、`bun run desktop:test`（含 A9、主题和临时 socket 端到端测试）、`bun run desktop:build`（构建 App.tsx 与 Live.tsx 的发布版字节码）。
- 有图形环境时，`bun run desktop:demo` 打开内存夹具窗口。云端无头截图见 [desktop/README.md](desktop/README.md)。`desktop:live` 会操作实际连接的服务，测试只用临时实例，遵守第 2 节。
- 只在维护旧版或改动共享协议时验证 Rune 回退，运行 `(cd client && cargo test)`。旧版的脚本模型联调见 `scripts/client-live-test.sh`。
- 后厨从自己的工作区根目录定位 Domo：`repos/github.com/bubbleptr/domo/checkout/`。每个任务使用自己的分支，顺序任务复用同一检出、`node_modules` 与相邻的 `target/`。首次准备、追单和并行检出见[后厨仓库与构建缓存](docs/agents/workspace.md)。

## 4. 必须守住的核心不变量

- **依赖边界**：严格通过 `@aoa-dev/sdk` 与 `@aoa-dev/store-sqlite` 公开导出对接，不引用内部路径，不破坏底座 C1–C20 语义；前厅 `domo` 使用 `daemon/src/front/` 定制 Pi SDK `KernelRuntime`（不得再引入 `@aoa-dev/sdk/pi` 或 `@aoa-dev/sdk/tools/coding`），后厨统一走 `HarnessRuntime`（本机 `pi --mode rpc` 与 `codex app-server`，详见 `docs/adr/0001-separate-front-pi-and-kitchen-harnesses.md`）。
- **密钥隔离**：前厅与分类器密钥（`models.domo.apiKeyEnv`、`models.classifier.apiKeyEnv`）及 `codex.apiKeyEnv` 读出后必须从 `process.env` 删除，后厨子进程不得继承；后厨 `pi` teammate 默认继承本机 `~/.pi`（不再要求每人的 `model.apiKeyEnv`）。任何 HTTP 端点、SSE、日志、feed 都不得回显密钥值。
- **两层权限与自我保护边界（`sandbox` / `denyList` / `outsideWorkspaceGuard` / 桥接扩展 / `domo_bash`）**：
  - 后厨 `pi`（本机 `pi --mode rpc` + 桥接扩展，macOS 经 `sandbox-exec` 在进程层约束，写白名单限定在当前工作区、`.pi-sessions` 与 `tmpdir`，扩展 `tool_call` 拦截工作区外写与读取 `~/.pi/agent/auth.json`）与 `codex` 严格限定在各自持久化工作区 `<workspacesDir>/agents/<workspace>/`（及 `tmpdir`）内读写、执行命令与默认联网（零命令审批弹窗），必须硬性阻断工作区外写及所有对 `~/.domo`（`config.home`）、`<workspacesDir>/domo`、`<workspacesDir>/.codex-home`（及用户 `~/.codex`）的访问，以及产物收集越界读取。
  - 前厅 `domo` 可运行短等待自动转后台 `bash`（`bash` / `bash_status` / `bash_kill`），以非登录 shell `zsh -fc` + macOS `sandbox-exec` 执行层与 `protectBrowseHome` 硬阻断 `~/.domo` 与 `.codex-home`，并由带超时与取消保护的安全分类器（`models.classifier`，默认沿用 `models.domo`）把关；分类器判 `unsure`、超时或异常时只发非阻塞 `domo_bash` `Approval` 卡片（`chatSettles: false`），绝不暂停前厅单流。
- **前厅单流与非阻塞提问（`I-PRM-2` / A2–A3）**：
  - 前厅 `domo` 保持同一身份，全局与各项目各用一个单流画布。隔离 Session、SDK 收件箱、模型记忆、流式输出和换代原话，共享任务与决策事实。不挂载 `ask_user` / `write` / `edit`，不阻塞等答复，也不直接改业务代码。
  - 仅后厨 `ask_user` 生成 `Question` 决策卡（`chatSettles: true`）暂停任务等待用户答复；等待期间前厅单流保持畅通。`Question` 卡可由用户本人、前厅 `settle_decision` 或用户驱动的 MCP 客户端（`POST /decisions/:id/answer`）答复。任何 `chatSettles: false` 卡片（含 `domo_bash` `Approval` 卡）绝不可由前厅模型通过 `settle_decision` 或 MCP 客户端代批。
- **持久化工作区、一等产物与任务生命周期（A6 / A7 / A8）**：
  - 每位 teammate 拥有跨任务持久化工作区 `<workspacesDir>/agents/<workspace>/`（`0700`；新建分配 `<slug>-<8位hex>`，旧配置兼容 `agents/<name>/`，名字保存后锁定），任务结束、失败、丢弃或移除队友时**不得删除**该工作区目录；丢弃时中止在途 run、清理排队事件、标记 `closed` 并关闭关联任务 Session。已结单的链接工作树和 Cargo 调试缓存在队友空闲时按[工作区约定](docs/agents/workspace.md)回收。
  - 后厨仅调用 `submit_for_review` 提交本轮交付与产物进入 `in_review`，不得自行将任务置为 `completed`；`submit_for_review` 必须将声明产物快照复制到 `~/.domo/artifacts/<taskHex>/`（校验存在、常规文件、`<= 20 MB`、不在自我保护禁区且未越界出当前 teammate 工作区）并同步传至 `TaskView.artifacts` 与 `domo` 回复的 `FeedItem.artifacts`（MCP 派出的 `via: "mcp"` 任务不唤醒 `domo`，只进 `TaskView` 与 `GET /tasks`），防止后续轮次或任务覆盖历史交付。`domo` 是默认验收方：收到某任务的受信任 `task_report` 后，可在同一轮对**该任务**调用 `complete_task` 结单，或留在 `in_review` 并说明原因升级给用户（主观判断、对外/不可逆动作、未验证或失败、偏离指令、用户要求亲审时必须升级）；用户也可通过前厅受信任用户轮次的 `complete_task` 或客户端 `Complete`（`POST /tasks/:id/complete`）结单。定时器轮次一律不得结单，一个 `task_report` 不能结别的任务（见 [ADR-0002](docs/adr/0002-model-decided-task-completion.md)）。
  - `append_task` 既可向开放任务（`queued` / `active` / `awaiting_user` / `in_review`）追补指令或返工意见，也必须支持在原 Session 与原工作区续跑 `completed` / `dead` 任务；主动打断（`interrupt: true`）不得导致事件进入死信。

## 5. 协议与 Fixture 同步

- 修改本地协议必须同步 `daemon/src/protocol.ts`、`docs/protocol.md` 和旧版 `client/src/protocol.rs`。`desktop/` 使用 `import type` 引用 daemon 协议类型，需同时核对 `desktop/src/state.ts`、`desktop/src/live.ts` 和 `desktop/bridge/` 的映射与请求白名单。
- 保持向后兼容：**字段只增不删**，客户端遇到未知字段、未知状态或历史卡片形态（如旧版 `receipt` / `call` / `approval`）必须安全忽略或宽容降级，不得解码失败。
- 协议快照形状变化后，必须运行 `UPDATE_FIXTURES=1 bun test daemon/test/server.test.ts` 重新生成共享的 `client/fixtures/state.json`，再跑 `bun run desktop:test` 与 `(cd client && cargo test)` 验证。

## 6. 客户端与设计系统约束

- 保持薄客户端定位，不做代码编辑器或逐行 Diff 对比器（`docs/spec.md` §1.2）。
- `desktop/` 界面复用 `desktop/src/design/` 的 `theme()`、`tone()`、`space`、图标和材质，以及 `desktop/src/components.tsx` 中的共享组件。页面层禁止散落裸色值。旧版 `client/` 继续复用 `client/src/design.rs` 的 `Theme`、`Tone`、`space`、`layout`、`icons` 及原语组件，**不得**重新引入 `rune::tok` 或在页面层散落 `oklch(...)` / `Color::...`。
- 三套预设共四种外观。默认主题 `Default` 跟随系统明暗，`Pixel Glow` 固定深色，`Aqua` 固定浅色。对比度与主题切换见 `desktop/src/design/design.test.tsx`，旧版对比度继续由 `design::tests` 校验。
- 界面结构约束：左栏为 `Chat · Inbox · Tasks · Schedules · Agents`，`Tasks` 看板固定为 4 列（`Queued · In progress · In review · Done`），`Settings` 对话框固定为 `General · Computer · Vault` 三栏，`Agents` 页配置 `Domo` 与 `Teammates`（无 `Verifier`）；`domo` 气泡、Inbox 审阅卡与任务卡内联渲染 `artifacts`。
- 可交互控件必须保持稳定的 `testID` 与可访问的 `accessibilityLabel`。新增交互或视觉回归在 `desktop/` 补 `nsh/test` 测试。旧版保留 `key` 与 `label`，测试放在 `client/tests/`。

## 7. 改动与提交习惯

- 尽量补齐针对性回归测试（daemon 用脚本模型 + 临时目录，desktop 用 NSH 无头测试与 Bun 助手测试）。
- 若改动涉及对外行为或与 `docs/spec.md` 存在刻意差异，同步更新 `README.md`、`README.zh-CN.md` 或对应 `docs/*.md`。
- 提交信息遵循仓库现有的 `<type>(<scope>): <summary>` 风格（如 `feat(daemon): ...`、`fix(client): ...`、`docs: ...`）。

## Agent skills

### Issue tracker

本仓库使用 GitHub Issues（`bubbleptr/domo`）通过 `gh` 管理计划、spec 与待办，详见 [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md)。
