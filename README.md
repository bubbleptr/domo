# Domo

一个常驻的编码与事务参谋：你只在一条永不关闭的聊天里说话，`domo`（前厅）把话归并成任务交给后厨的 `coder`，`verifier` 独立跑检查并签发验证回执，你看回执拍板合入。设计见 [docs/spec.md](docs/spec.md)，本地协议见 [docs/protocol.md](docs/protocol.md)。

- `daemon/`：`domod`，Bun + TypeScript，建在 `@aoa-dev/sdk` 上。
- `client/`：`domo` 桌面客户端，Rust + Rune。

## 运行

```bash
bun install
bun run domod
cd client && cargo run   # 桌面窗口 domo，连 $DOMO_HOME/domo.sock；`cargo test` 含 A9，`-- --snap out.png --scene fixture` 不连 domod 渲染夹具
```

`scripts/build-app.sh` 打包成 `~/Applications/Domo.app`，打开时自己拉起 domod。窗口左栏是 Chat · Inbox · Tasks · Schedules · Agents（Inbox 像邮件收件箱一样收拢所有待处理的审批、提问、验证回执和失败提醒，Tasks 按生命周期分 `Queued · In progress · Review · Done` 四列，Schedules 展示活跃的一次性提醒与周期日程并支持一键取消），底部的 Settings（或 ⌘,）在当前页上打开设置对话框；Chat 里 Enter 发送、Shift+Enter 换行（Settings → General 可改成 ⌘↵ 发送、Enter 换行），往上翻会一页 50 条地拉更早的记录；截图可以直接粘贴，文件可以拖进窗口（单个最大 20 MB，存在 `~/.domo/uploads/`）。Agents 选 domo、coder、verifier 各用哪个模型和 coder 并发数，并显示每个 coder 正在做哪个任务；设置对话框分 General（唤起快捷键、发送键）、Computer（`workspacesDir` 与 domod 状态、日志）、Repositories（仓库和检查）、Permissions（classifier）、Vault（所有 key）。两处编辑同一份草稿，多数改动保存即生效，不打断正在跑的任务，改 coder 数、`workspacesDir` 这类才需要重启 domod。key 写进 `~/.domo/env`（0600），Vault 只显示「已保存 / 来自环境 / 缺失」，不回显值。⌃⌥⌘D 从任意应用唤起窗口并聚焦输入框，在 Domo 里再按一次隐藏窗口；General 里可改键或关掉。这两项和侧栏的收起与宽度存在本机 `~/Library/Application Support/dev.domo.app/prefs.json`，不进 domod 的配置。

开机常驻（macOS LaunchAgent，登录时启动、退出自动拉起，日志在 `~/.domo/domod.log`）：

```bash
scripts/launchd.sh save-keys   # 把 config.json 引用的 key 从当前 shell 存进 ~/.domo/env（0600）；launchd 不读你的 shell 配置
scripts/launchd.sh install     # 先停掉手动启动的 domod
scripts/launchd.sh status
```

`restart`、`uninstall` 同理。`install --dry-run` 只打印并校验 plist。

配置在 `~/.domo/config.json`（`DOMO_HOME` 可改目录），Settings / Agents 页编辑的就是它（`rollover`、`debounceMs`、`telegram` 只能手改）：

```json
{
  "repos": {
    "app": { "path": "/Users/me/code/app", "base": "main", "checks": [{ "name": "tests", "cmd": "bun test" }, { "name": "typecheck", "cmd": "bunx tsc --noEmit" }] }
  },
  "teammates": [
    {
      "name": "coder-1",
      "description": "Backend APIs & SQLite",
      "runtime": "pi",
      "model": { "provider": "anthropic", "modelId": "claude-sonnet-5-5", "apiKeyEnv": "ANTHROPIC_API_KEY" }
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
    "domo": { "provider": "anthropic", "modelId": "claude-haiku-5-5", "apiKeyEnv": "ANTHROPIC_API_KEY" },
    "verifier": { "provider": "anthropic", "modelId": "claude-haiku-5-5", "apiKeyEnv": "ANTHROPIC_API_KEY" }
  },
  "telegram": { "tokenEnv": "DOMO_TELEGRAM_TOKEN", "chatId": "123456" }
}
```

- `workspacesDir`（默认 `~/.domo-workspaces`，设了 `DOMO_HOME` 时是 `$DOMO_HOME-workspaces`）是 agent 干活的地方：`domo/` 是前厅的工作目录，`tasks/<repo>/<id>/` 是 teammate 的 worktree，`verify/<repo>/<id>/` 是 verifier 的。它必须在 `~/.domo` 外，可以放到另一块盘（装 `target/` 这类大构建目录）；改它要重启 domod，有未完成任务时不让改。旧版放在 `~/.domo/worktrees`、`~/.domo/verify` 的 worktree 在 domod 启动时搬过去。
- 检查可以声明 `"artifacts": ["shot.png"]`：命令在工作树里留下的文件（截图、报告）会被复制到 `~/.domo/artifacts/` 并挂到回执上；声明了却没生成，这项检查算失败。例如给 Rune 客户端加一项 `{ "name": "ui", "cmd": "cd client && cargo run --release -- --snap shot.png --scene fixture", "artifacts": ["client/shot.png"] }`。
- 每项检查默认最多跑 5 分钟，超时连同它启动的子进程一起杀掉并判失败；慢的套件给这项设 `"timeoutMs": 900000` 之类（只能手改，Settings 保存时原样保留）。verifier 的 `check_command` 也接受 `timeoutMs`，上限 30 分钟。
- `checks` 是 verifier 在候选提交上跑的命令；只有全部通过且 `git merge-tree` 能无冲突合入 `base`，回执才能是 `verified`。不配 `checks` 的仓库，verifier 得先用 `check_command` 自己记一条检查（比如跑测试或构建）才能签 `verified`。
- 密钥从 `apiKeyEnv` 指的环境变量读出后即从环境里删掉，后厨的子进程拿不到；`codex.auth` 是 `apiKey` 时 `codex.apiKeyEnv` 也一样，在 Settings 里切过去时立即删。没写 `apiKeyEnv` 的 Pi 角色/teammate 由 domod 按 pi-ai 的默认变量名（如 openai 的 `OPENAI_API_KEY`）从 shell 或 `~/.domo/env` 读出 key 显式交给它，所以和 Codex 共用这个变量也不受影响。
- `telegram` 可选：只听 `chatId` 这个会话，消息按用户本人处理；审批和回执卡片变成按钮。
- `teammates`（1–8 位，兼容未设时从旧版 `coders` + `coderRuntime` + `models.coder` 推导）定义每位后厨成员：`name`、`description`（可选，向导给前厅 `domo` 路由用，热生效）、`runtime`（`"pi"` 或 `"codex"`），以及各自的 `model`（Pi）或 `codex: { model?, effort? }`（Codex）。增删改名或切换某人的 `runtime` 需要重启 domod；只改 `description`、换 Pi 模型（已命名 `apiKeyEnv`）或调 Codex 的 `model`/`effort` 立即生效。
- `codex` 是所有 Codex teammate 共用的连接设置：`auth`（`"chatgpt"` 借用本机 `codex login` 的登录，默认；`"apiKey"` 用 `apiKeyEnv` 指的 key，默认 `OPENAI_API_KEY`）、`bin`（codex 的绝对路径，不设就在 domod 的 PATH 上找），以及未单设时的 fallback `model` / `effort`（默认 `high`）。

## 测试

```bash
bun test daemon
bun run typecheck
```

`daemon/test/acceptance.test.ts` 是规范 §6 的 A1–A8，用脚本模型、假时钟和真实的临时 git 仓库；`daemon/test/live.test.ts` 让循环真正跑起来。客户端：

```bash
cd client && cargo test          # 含 A9（Rune 无头）
scripts/client-live-test.sh      # 客户端的 HTTP/SSE 代码和 Settings 页对接一个脚本模型的真 domod
```

## 和规范不同的地方

- 后厨是一组有名字的 teammate（1–8 位，由 `teammates` 配置），各自拥有一个独立 inbox，同一时间最多只跑一个 run，互不阻塞，也各自独立接在 `pi` 或 `codex` harness 底座上。前厅 `dispatch_task` 可带可选 `worker` 指定某位 teammate（工具 schema 会动态列出各 teammate 与其 `description`），或留空由调度器在空闲 teammate 中分配；全忙时未指定任务停在应用层的 `queued` 队列（`worker = null`）等待任一空闲 teammate，指定了 `worker` 的任务则等待该 teammate 空闲而不阻塞其他 teammate 接单。若某位 teammate 停在工具权限审批上，它会保留 2 分钟粘性窗口，避免排队中的新任务趁审批瞬间抢跑，用户批准后能立刻续上原任务（`ask_user` 提问不占保留窗口）。任务全程记着自己的 `worker`，Agents 页按通用 inbox 状态展示各 teammate 与 `verifier`（`running` / `queued` / `idle`）。
- verifier 不能自己宣布通过：`issue_receipt` 只有在 `run_checks`（配置的命令 + 合并预检）和 `check_command` 记下的检查全部通过时才接受 `verified`。任务已有 PR 时，可信修复重新验证通过后会自动推送，前厅收到报告并提醒你去 PR 上 review / 合并。来自不可信输入的修复会显示 `Push PR` 回执卡，等你批准推送。
- `delivery: "pr"` 的仓库默认开启 `autoOpenPr`。任务还没有 PR 时，可信修复验证通过后会自动开 PR，前厅会发来链接，等你在 GitHub 上 review / 合并。修复不可信、仓库设了 `autoOpenPr: false` 或自动开 PR 失败时，仍会显示 `Open PR` 回执卡，等你批准。
- PR 轮询会读取尚未解决且仍适用的行内评论，把文件、行号和意见一起交给 coder。仓库 owner、PR 作者及 `repos.<name>.trustedReviewers` 里的账号属于可信来源，合并冲突和失败的 CI 也可直接触发返工。名单默认为 `[]`，账号匹配忽略大小写及末尾的 `[bot]`。当批次含有其他人的意见时，先由你在卡片上批准 coder 读取。拒绝读取，或本次返工结束时提交和工作区都没有变化，任务会保留已读指纹并回到 `in_review` 恢复轮询，避免对同一意见反复触发。
- 防搁浅与手动续跑：当处于 `active` 或 `verifying` 的任务没有在途 run、没有排队事件且没有待批决策卡（静默退出且未调用 `submit_for_review` / `ask_user` / `issue_receipt`）时，Sync 在短暂缓冲后会按当前 worktree / 提交 / 验证状态自动催促一次（同一轮最多一次，绝不死循环；保留污点状态，不额外洗白）；若催促后仍未交付，则发一次 notice 并在 Tasks 页标记为 `Needs follow-up`（`Retrying` 则单独标出退避重试中的任务），可在卡片或列表直接点击 `Continue`（`POST /tasks/:id/continue`）手动续跑；`verifier` 连续三次失败也会收口为 `dead` 并通知用户。
- 你在聊天里明确说「合入」时，前厅可以用 `gh pr merge` 合入任务在 GitHub 上已打开的 PR。任务须处于 `in_review`，本地分支和 PR 的最新提交都须与已验证回执一致。模型自主发起或批次里含有不可信事件时会被拒绝。GitHub 确认合入后立即关闭任务并回收 worktree；仍有 run 占用时，等它结束再回收。合并方式取 `repos.<name>.mergeMethod`，未配置时按仓库允许的 merge → squash → rebase 依次选择。
- verifier 用只读的 `git_diff`（候选相对 base 的改动，可限定路径）和 `git_show`（某文件在 base 或候选提交的内容）看改动，不弹审批卡、不记进回执；输出超过 6 万字符截断。`check_command` 只用来记回执上的验证证明。
- 换代时，domod 把结论、本 epoch 动过的任务和逐条精简的对话写进 `memory/notes/canvas-<k>.md`。`memory/index.md` 只索引最近 5 个 epoch，更早的交接文件保留在磁盘上，可沿 `Previous:` 逐代回查。新 epoch 的第一个事件带上最近 `rollover.carry` 条对话原文。
- 前厅用 `gh_issues`、`gh_prs` 列出已配置仓库的 issue / PR 摘要，用 `gh_issue`、`gh_pr` 只读查看单条讨论（均限已配置仓库、最多 64 KiB），用 `fetch_url` 在可信用户消息批次里读取公网 HTTP(S) 文档（禁止内网/本机地址与凭据，最多 1 MiB，10 秒超时）。用户在场交互时主动读取这些外部信息不会永久染色画布 session；真正来自外部的不可信事件（webhook、PR 评论反馈、被染色后厨的汇报等）仍按批次隔离并跨层保持 `trusted = false`，不可信批次无法在聊天里结算或丢弃任务。
- 前厅没有 `ask_user`：它会让画布 session 停下等答复，单流就卡住了。前厅用普通消息问。
- 定时提醒与周期例行检查存储在应用层 `domo_schedules` 表中，由 `ScheduleRunner` 在到点后通过 `canvas.append` 投递进当前 `canvas:k`（不绑定单个 `SessionId`，也不会因换代 `closeSession` 被取消，支持本地时区 5 段 cron、休眠合批与防越权校验）；未显式指定渠道时，桌面聚焦回传桌面，否则回传 `last_active_origin`。客户端 `Schedules` 页展示活跃日程并支持一键取消。
- `agent.abort(sessionId)` 是为 A8 加进 aoa SDK 的（bubbleptr/aoa#1）。
- 丢弃（Tasks 页的 Stop、回执卡片的 Discard、`finish_task`）会先中断任务在途的 coder / verifier run，不等它跑完。SDK 中断后会把事件放回 inbox 重跑，没有丢弃事件的接口，所以后厨的 runtime 包了一层：任务已结束时这次 run 直接空跑结束，由同步循环关掉 session、删 worktree。
- 后厨的 `bash` 是中风险：不配 `models.classifier` 时每条 shell 命令（包括 `bun test`）都会变成审批卡片。配上它由 `piClassifier` 先判一遍。coder 自测用 `run_repo_checks`：低风险、不弹卡片，在它的 worktree 里跑仓库配置的 `checks`，跑完删掉检查新生成的未跟踪文件；检查改动的已跟踪文件（格式化、快照）不回滚，只列给 coder。结果不进回执。
- 附件：模型的输入只有文本，图片要等 domo 调 `read_attachment` 才以图片块交给它（缩到 1568 像素以内；模型不收图片时 pi-ai 换成一行占位）。转给 coder 的附件在每次 run 前复制进 worktree 的 `.domo-attachments/`（里面的 `.gitignore` 是 `*`，不会被提交）：后厨碰不到 `~/.domo` 的任何路径，也碰不到前厅的 `<workspacesDir>/domo`，worktree 外的路径要审批。
- `protectHome` 关住 `~/.domo`、`<workspacesDir>/domo` 和 `<workspacesDir>/.codex-home`，按参数里的路径字符串拦截，不是沙箱；`run_checks` 和 `run_repo_checks` 会以低风险执行 coder 写的代码（测试本来就是这样跑的）。
- 系统通知由 Domo.app 自己发（Rune 的 `rune_mac::notify`，UNUserNotificationCenter，带 Domo 的名字和图标），不走 `osascript`：domod 只在没有聚焦窗口连着时往 SSE 推 `notify` 事件。规范说窗口没启动时也要通知，现在 Domo.app 没开就不弹，消息都留在 feed 里。除了 domo 的消息和决策卡片，任务自己结束时也会通知：PR 在 GitHub 上被合并或关闭、任务连续失败三次停下。从 `cargo run` 跑的未打包客户端发不了通知。

## Codex coder

选择 `runtime: "codex"` 的 teammate 跑在本机的 `codex app-server` 上（需要 codex-cli 0.154 或更新）。每位 Codex teammate 在 domod 整个生命周期里有一个 runtime，第一次派到任务时才起 app-server；所有 Codex teammate 共用同一套本机 Codex 连接（`codex.auth`、`codex.apiKeyEnv`、`codex.bin` 与 `<workspacesDir>/.codex-home`），并各自按自己的 `codex.model` 与 `codex.effort` 执行。

- 沙箱：codex 自己执行命令和改文件，跑在 domod 钉死的 `domo` 权限配置里：全盘只读、worktree 和临时目录可写、没有网络；`~/.domo`、前厅的 `<workspacesDir>/domo`、Codex 自己的 home 连读都不行。模型和推理强度也一样，这些都用 `-c` 参数钉住，任何配置文件放松不了。
- 登录：worker 用 `<workspacesDir>/.codex-home`（`0700`，空的，不读你的 `~/.codex/config.toml` 和全局 `AGENTS.md`）。ChatGPT 登录时，domod 另起一个 app-server 跑在你自己的 `~/.codex` 上当 token broker，worker 只拿到 access token，刷新也走它，refresh token 只有一份。API key 登录时 key 从 Settings → Vault 或启动时的环境读，不留在 domod 的环境里；codex 会把它写进 `.codex-home/auth.json`（`0600`）。Codex 的沙箱读不到这个目录，pi 的 coder 和 verifier 被 `protectHome` 挡在外面。
- 工具：codex 只拿到 domo 的 `commit`、`run_repo_checks`、`submit_for_review`、`ask_user`。`.git` 在沙箱外，codex 自己 `git commit` 会失败，所以提交只能走 `commit`。仓库的 `AGENTS.md` codex 自己读，domod 只在第一次 run 前补上 `CLAUDE.md`。没有 MCP、web search、ChatGPT apps 和 plugins。
- 审批：codex 要出沙箱时带上追加权限（写某个路径、联网）发请求，变成一张审批卡片，批准只放行那一次。没带追加权限的升级请求（批了也还是在沙箱里跑）和碰到禁区路径的请求不问用户，直接拒掉，再开一轮告诉 codex 为什么；一个 run 最多这样追两轮。classifier 不判 Codex 的请求。
- 找不到 codex：app 启动 domod 时 PATH 是 `<bun 目录>:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`。bun 或 npm 装的 `codex` 是 `#!/usr/bin/env node` 脚本，node 也得在这个 PATH 上，不然在 Settings 里把 `codex.bin` 指到别的 codex。`GET /codex` 会说是哪种情况；这时派给 Codex 的任务 run 失败，带同样的原因。
- 已知限制：沙箱里依赖 macOS 系统信任库的 `curl` 即使批了联网也会证书校验失败；`git`、`bun`、`npm` 用自己的 CA 包，不受影响。
- session 的第一个 run 就被中断（追加指令时打断、停止）时，codex 的 thread 还没记到 session 上（SDK 只在 run 正常结束时记），下一次 run 会开新 thread；事件和 worktree 都还在，丢的只是被打断那一轮 codex 自己的上下文。已经有 thread 的 session 照常续上。

## 还没做

- IM 输入用单独的防抖（规范给 800–1200ms）：前厅只有一个 inbox，现在桌面和 IM 共用 `debounceMs.domo`。
- coder 用 Claude Code / dsh 这类 harness：现在接了 pi 和 Codex。
- Settings 页编辑 Telegram。
- `~/.domo/uploads/` 不会自动清理；Telegram 发来的图片和文件还不收。

## 致谢

客户端界面图标来自 [Lucide](https://lucide.dev)（ISC，部分图标源自 Feather，MIT），许可声明见 `client/LICENSES/lucide.txt`。
