# Domo 开发与自举指南（AGENTS.md）

Domo 是一个常驻的编码与事务参谋：`daemon/`（`domod`，Bun `>= 1.3` + TypeScript，建在 `@aoa-dev/sdk` 与 `@aoa-dev/store-sqlite` 上）加 `client/`（Rust + `rune` / `rune-kit` 原生桌面客户端，零 WebView）。

## 1. 动工前先读

- `README.md`（尤其是「和规范不同的地方」与「Codex coder」）
- `docs/spec.md`（架构拓扑、角色分工、不变量与 A1–A9 验收项）
- 改接口/状态/卡片时必读 `docs/protocol.md`
- 改 `client/` 界面时必读 `docs/design-system.md`

## 2. 自举与宿主安全禁区（必须遵守）

本仓库经常由运行中的 Domo 实例自己派单迭代（自举）。在 worktree 里工作时：

- **严禁运行** `scripts/launchd.sh` 或 `scripts/build-app.sh`，也不要重启/杀死宿主机正在运行的 `domod` 或 `Domo.app`。
- **严禁触碰** `~/.domo`（含 `domo.sock`、`domo.db`、`env`）、`<workspacesDir>/domo`、`<workspacesDir>/.codex-home` 或读取任何 API Key；所有测试必须使用临时目录与临时 socket。
- 不要把 `client/shot.png` 等检查产物或临时文件提交进仓库。

## 3. 构建、测试与自检

- **在 Domo 后厨运行（可用 `run_repo_checks` 时）**：自测优先直接调用 `run_repo_checks`。它跑在配置好的检查环境里，会自动同步新 worktree 的 `node_modules`、补齐 `~/.cargo/bin` 并复用主目录的 `CARGO_TARGET_DIR`，避免在断网沙箱里手跑 `bun install` 或从零编译 `rune` / `wgpu`。
- **本地命令行手跑**：
  - Daemon 测试与类型检查：`bun test daemon`、`bun run typecheck`
  - Client 测试（含 A9 无头测试）：`cd client && cargo test`
  - UI 渲染快照：`cd client && cargo run --release -- --snap shot.png --scene fixture`
  - 客户端对接脚本模型真 `domod`：`scripts/client-live-test.sh`
- 新 `git worktree` 不含被忽略的 `node_modules` 与 `client/target`；本地非沙箱手跑前可先执行 `bun install --frozen-lockfile`。

## 4. 必须守住的核心不变量

- **依赖边界**：严格通过 `@aoa-dev/sdk` 与 `@aoa-dev/store-sqlite` 公开导出对接，不引用内部路径，不破坏底座 C1–C20 语义。
- **密钥隔离**：`apiKeyEnv`、`codex.apiKeyEnv` 等密钥读出后必须从 `process.env` 删除，后厨子进程（`bash`、`run_checks`、`run_repo_checks`）不得继承；任何 HTTP 端点、SSE、日志、feed 都不得回显密钥值。
- **前厅单流与权限（`I-PRM-2` / A2–A4）**：
  - 前厅 `domo` 只有一个单流画布，不挂载 `ask_user`，不阻塞等答复，也不直接改业务代码。
  - 高危工具审批（`chatSettles: false`）必须由用户在卡片上点击直达 `agent.answer(...)`，前厅模型和不可信事件都绝不能代批。
  - 跨层 taint 不得洗白；不可信输入触发的汇报或任务必须保持 `trusted = false`。
- **验证回执**：`verifier` 不能自证通过；只有 `run_checks`（全部配置检查 + `git merge-tree` 无冲突预检）与 `check_command` 全部通过，且声明的 `artifacts` 均已生成时，`issue_receipt` 才能签发 `verified`。
- **Worktree 与任务生命周期（A7 / A8）**：任务结束前不得删除 worktree；若关闭/丢弃时仍有在途 run，只能标记 `closePending` 待 run 结束后回收，清理 worktree 时保留本地分支。主动打断（`interrupt`）不得导致事件进入死信。

## 5. 协议与 Fixture 同步

- 凡修改本地协议，必须保持三处一致：`daemon/src/protocol.ts`、`docs/protocol.md`、`client/src/protocol.rs`。
- 保持向后兼容：**字段只增不删**，客户端遇到未知字段或未知枚举值必须安全忽略/降级，不得解码失败。
- 协议快照形状变化后，必须运行 `UPDATE_FIXTURES=1 bun test daemon/test/server.test.ts` 重新生成 `client/fixtures/state.json`，再跑 `client` 测试验证。

## 6. 客户端与设计系统约束（`client/`）

- 保持薄客户端定位，不做代码编辑器或逐行 Diff 对比器（`docs/spec.md` §1.2）。
- UI 改动必须复用 `client/src/design.rs` 的 `Theme`、`Tone`、`space`、`layout`、`icons` 及原语组件（见 `docs/design-system.md`），**不得**重新引入 `rune::tok` 或在页面层散落裸色值（`oklch(...)` / `Color::...`）。
- 兼顾 `Monochrome` 与 `WarmPaper` 两套预设的暗色/亮色对比度（由 `design::tests` 校验）。
- 可交互控件必须保持稳定的无头测试 `key` 与可访问 `label`；新增交互或视觉回归尽量在 `client/tests/` 补无头测试。

## 7. 改动与提交习惯

- 尽量补齐针对性回归测试（daemon 用脚本模型 + 临时仓库，client 用 Rune 无头测试）。
- 若改动涉及对外行为或与 `docs/spec.md` 存在刻意差异，同步更新 `README.md`（「和规范不同的地方」）或对应 `docs/*.md`。
- 提交信息遵循仓库现有的 `<type>(<scope>): <summary>` 风格（如 `feat(daemon): ...`、`fix(client): ...`）。

## Agent skills

### Issue tracker

本仓库使用 GitHub Issues（`bubbleptr/domo`）通过 `gh` 管理计划、spec 与待办，详见 [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md)。
