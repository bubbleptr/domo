# domod 本地协议

`domod` 监听 `~/.domo/domo.sock`（权限 `0600`，只有本用户能连）。设了 `DOMO_PORT` 时改为监听 `127.0.0.1:<port>`，每个请求带 `Authorization: Bearer <~/.domo/token>`。HTTP/1.1，正文是 JSON。类型定义在 `daemon/src/protocol.ts`，`client/fixtures/state.json` 是 daemon 测试生成的真实快照（`UPDATE_FIXTURES=1 bun test daemon/test/server.test.ts` 重写），客户端的测试读它，两边的形状靠测试对齐。

| 端点 | 请求 | 响应 |
| --- | --- | --- |
| `GET /state` | | `StateSnapshot`；`feed` 是最新的 200 条 |
| `GET /feed?before=<seq>&limit=<n>` | | `FeedPage`：`seq < before` 的最近 `limit` 条，旧的在前；不带 `before` 是最新的。`limit` 默认 50，超过 200 按 200；参数不是正整数是 `400` |
| `GET /events?focused=1` | | SSE，每帧 `data: <ServerEvent JSON>`；`: keepalive` 注释帧每 8 秒一次 |
| `POST /uploads?name=<文件名>` | 文件原始字节 | `201 Attachment`；存进 `~/.domo/uploads/<id>/<name>`，名字只留最后一段、去掉控制字符。超过 20 MB 是 `413`，空文件或没给 `name` 是 `400` |
| `GET /uploads/:id` | | 文件原始字节，`content-type` 是它的 `mime`，带 `x-content-type-options: nosniff`；不是图片的加 `content-disposition: attachment`。`id` 不是 16 位十六进制或不存在是 `404` |
| `POST /send` | `{ text, attachments? }` | `202 { ok: true }`；`attachments` 是 `/uploads` 返回的 `id`，不认识的 id 是 `400`；带了附件时 `text` 可以为空 |
| `POST /decisions/:id` | `{ outcome: "approve" \| "deny" \| "reply", text? }` | `200` 和结果；`id` 是 `DecisionCard.id`（需做 URL 编码，或直接拼 path）。对正在结算或已解决的卡片、未被 `offers` 提供的 outcome、缺少必填 `text` 的 `reply`，或无法满足的前提（如回执分支已移动、主仓未提交改动冲突、`base` 在其他 worktree 检出）返回 `409 { error }`；结构非法返回 `400`。若回执合入遇到 `base`（或 PR 模式下 `origin/<base>`）往前走导致冲突，任务自动退回 coder rebase 并返回 `{ status: "active", note }`；仓库设了 `delivery: "pr"` 时，首次批准推送分支、调用 `gh pr create` 记录 `prUrl` 并进入 `in_review` |
| `POST /tasks/:id/discard` | `{}` | `200 { status: "closed", busy }`；直接在 Tasks 页停止并丢弃任何未结束任务：中断在途 coder / verifier run、resolve 关联回执决策并安排清理 worktree，保留分支、丢掉 worktree 内未提交改动 |
| `POST /tasks/:id/continue` | `{ instruction? }` | `200 { status: "active" \| "verifying", queued: true }`；在 Tasks 页继续一个暂停滞留（`stalled`：无在途 run、无排队事件、无待批决策）的 `active` 或 `verifying` 任务（可不传请求体或传 `{}`，可选附 `instruction` 补充说明）；任务已结束、非上述两态或仍有在途/排队/审批中工作时返回 `409 { error }` |
| `POST /schedules/:id/cancel` | `{}` | `200 { cancelled: true }`；取消一条处于活跃状态的定时提醒或周期日程（`sched:xxxxxxxx`）；不存在或 ID 格式不匹配返 `404`，已完成或已取消返 `409 { error }` |

| `GET /settings` | | `SettingsView` |
| `PUT /settings` | `EditableConfig` | `200 { ok: true, restartRequired: boolean }`；校验不过是 `400 { errors: { path, message }[] }`，文件不动 |
| `PUT /settings/keys` | `{ name, value }` | `200 { ok: true, restartRequired: boolean }`；`value` 为空串时删除这个 key |
| `GET /codex` | | `CodexStatus`：Codex harness 现在能不能跑、能选哪些模型。结果缓存约 10 秒，改了设置或 key 立即失效；设置模式也可用 |

错误统一是 `{ error: string }`：`400` 请求不对，`404` 没有这个端点，`409` 状态不允许，`413` 文件太大。

## 设置

Agents 页和设置对话框只改 `~/.domo/config.json` 里的 `repos`、`teammates`（及兼容镜像 `coders` / `coderRuntime`）、`models`、`workspacesDir`、`codex`，其他字段（`rollover`、`debounceMs`、`telegram`）原样保留。key 写进 `~/.domo/env`（`0600`），**值不会再从任何端点返回**，只返回来源。运行中的 domod 写完文件就应用改动，正在跑的 run 用原来的模型跑完，下一次 run 起用新的：

- 立即生效（`restartRequired: false`）：仓库的增删、checks 与 `delivery` 交付方式、各个角色或 Pi teammate 的模型及其显式 `apiKeyEnv` key、teammate 的 `description`（立即更新前厅 `dispatch_task` schema），以及共享 `codex.*`（`auth`、`apiKeyEnv`、`bin`、`model`、`effort`）、各 Codex teammate 的 `codex.model`/`codex.effort`、`codex.auth` 为 `apiKey` 时 `codex.apiKeyEnv` 指的 key。Codex 的设置在每个 Codex teammate 下一次 run 开始时重读。
- 要重启（`restartRequired: true`，内存里一项都不改，文件已写好）：增删或改名 teammate、切换某个 teammate 的 `runtime`（即 `teammates` 拓扑变更），改 `workspacesDir`、加上或去掉 classifier、改 Telegram 的 token、手改过的 `rollover` / `debounceMs` / `telegram`，以及存在未写 `apiKeyEnv` 的 Pi 角色/teammate 时改模型或改 key（它读 provider 默认的变量，只有重启才会重新载入）。客户端在没有任务运行时自己重启 domod，有任务时提示用户。
- 拒绝（`400`）：删改还有未完成任务（含已丢弃、但 run 还没结束、worktree 还没删的任务）的仓库（`repos.<name>` ）、移动 `workspacesDir`（`workspacesDir`），或移除/改名/切换 `runtime` 给正在承担这类任务的 teammate（`teammates` 或 `teammates.<i>.runtime`）。

首次运行时 `config.json` 不存在，或 `models.domo`/`models.verifier` 缺失、`teammates` 为空或有 Pi teammate 缺模型（兼容旧配置时 `coderRuntime` 为 `"pi"` 且缺 `models.coder`），domod 进入设置模式：`/state` 返回空快照并带上 `setupRequired`（原因），客户端据此直接打开 Agents 页（key 在 Settings → Vault），`/events` 只发 keepalive（客户端靠这两个判断 domod 在线），`/settings` 与 `/settings/keys` 照常可用，其余端点返回 409 并提示去设置页。纯 Codex teammate 列表无需 `models.coder`。保存后客户端照常重启 domod，它就以完整模式起来。

```ts
type TeammateCodexConfig = {
  model?: string;                                           // 不设就沿用 codex.model 或 Codex 自己的默认
  effort?: "low" | "medium" | "high" | "xhigh" | "max";     // 不设就沿用 codex.effort（默认 high）
};
type TeammateConfig = {
  name: string;                        // 唯一名与 inbox ID（/^[\w.-]+$/，不能是 domo / verifier）
  description?: string;                // 可选专长/派单说明；空白折算为未设，热生效给前厅 domo
  runtime: "pi" | "codex";             // 该 teammate 的底层 harness
  model?: ModelConfig;                 // runtime == "pi" 时必填
  codex?: TeammateCodexConfig;         // runtime == "codex" 时的单人覆盖设置
};
type EditableConfig = {
  repos: Record<string, { path: string; base: string; delivery?: "local" | "pr"; checks: { name: string; cmd: string; artifacts?: string[]; timeoutMs?: number }[] }>;
  teammates?: TeammateConfig[];        // 1..8 个命名 teammate；未传时兼容从 coders/coderRuntime/models.coder 推导
  coders?: number;                     // 兼容镜像：teammates.length（1..8）
  models: { domo: ModelConfig; coder?: ModelConfig | null; verifier: ModelConfig; classifier?: ModelConfig | null };
  workspacesDir?: string;             // 绝对路径或 ~/…，必须在 home 外（不在里面也不包含它）；视图里未设时给默认的 <home>-workspaces，保存时缺省则不动
  coderRuntime?: "pi" | "codex";      // 兼容镜像：teammates[0]?.runtime；视图里默认 "pi"，保存时缺省则不动
  codex?: {                           // 共享 Codex CLI 连接配置（及 fallback effort/model）；视图里补齐 auth、apiKeyEnv、effort 的默认值
    model?: string;                   // 不设就用 Codex 自己的默认（GET /codex 的 defaultModel）
    effort?: "low" | "medium" | "high" | "xhigh" | "max"; // 推理强度，默认 high；不提供 ultra（自动派子任务，部分模型也不支持）
    auth?: "chatgpt" | "apiKey";      // 默认 chatgpt：借用本机 `codex login` 的登录
    apiKeyEnv?: string;               // 默认 OPENAI_API_KEY；auth 是 apiKey 时它出现在视图的 keys 里
    bin?: string;                     // codex 可执行文件的绝对路径；不设就在 domod 的 PATH 上找
  };
};
type ModelConfig = { provider: string; modelId: string; apiKeyEnv?: string };

type CodexStatus = {
  status: "ready" | "not_logged_in" | "not_found" | "error";
  detail?: string;          // 不是 ready 时的原因：找不到 codex（或它要的 node）、没有登录、哪个变量没设、app-server 报的错
  plan?: string | null;     // ChatGPT 登录时的套餐（"plus" 等）；不会返回邮箱或 token
  models: string[];         // Codex 的 model/list，去掉隐藏的；可以填进 teammate 的 codex.model
  defaultModel: string | null;
};

type SettingsView = {
  config: EditableConfig;
  keys: Record<string, "saved" | "environment" | "missing">;   // saved: 在 ~/.domo/env；environment: domod 启动时环境里有
  providers: { id: string; models: string[]; keyEnv: string }[]; // pi-ai 内置目录；keyEnv 是建议的变量名
};
```

校验错误的 `path` 指向字段，例如 `teammates`、`teammates.0.name`、`teammates.0.description`、`teammates.0.runtime`、`teammates.0.model.modelId`、`teammates.0.codex.effort`、`coders`、`repos.app.path`、`repos.app.base`（分支不存在）、`repos.app.delivery`（须为 `"local"` 或 `"pr"`）、`repos.app.checks.0.artifacts.1`、`models.domo.modelId`、`workspacesDir`、`coderRuntime`、`codex.auth`、`codex.effort`（`low` 到 `max` 之一）、`codex.apiKeyEnv`（要是变量名）、`codex.bin`（要是绝对路径）。

`GET /codex` 在 `chatgpt` 登录下问 token broker（一个跑在用户自己 `~/.codex` 上的 app-server）：`account/read` 给登录状态和套餐，`model/list` 给模型。`apiKey` 登录下只看 key 有没有设（Settings → Vault 或 domod 启动时的环境），模型来自一个空 `CODEX_HOME` 的临时 app-server。找不到 codex、或它是 `#!/usr/bin/env node` 的脚本而 PATH 上没有 node，是 `not_found`；端点本身不会报错。

## 数据

```ts
type StateSnapshot = { feed: FeedItem[]; openDecisions?: FeedItem[]; tasks: TaskView[]; schedules?: ScheduleView[]; typing: string; activity?: string; setupRequired?: string };
// openDecisions：所有尚未处理的决策卡（无论是否落出 feed 最近 200 条窗口），供 Inbox 页直接展示；旧版 domod 可省略
// schedules：所有活跃日程（按 nextRunAt 升序）；旧版 domod 或设置模式可省略
// activity：domo 正在做的一步（同 activity 事件），没有就不出现；setupRequired 只在设置模式出现

type FeedItem = {
  seq: number;              // 单调递增，客户端按它排序、去重
  at: number;               // 毫秒时间戳
  kind: "user" | "domo" | "decision" | "notice";
  body: string;             // Markdown；卡片的一句话说明
  data: DecisionCard | null;
  origin: { channel: string; replyTo?: string } | null;
  resolved: boolean;        // 卡片已处理（approve / deny / reply、discard 或被新指令作废）
  attachments?: Attachment[]; // 用户消息带的文件；没有就不出现
};

type Attachment = { id: string; name: string; mime: string; size: number };  // 字节在 GET /uploads/:id；domod 那边的路径不出现在协议里

type DecisionOutcome = "approve" | "deny" | "reply";
type DecisionTone = "pass" | "attention" | "active" | "danger" | "muted";

type DecisionOffer = { label: string };
type DecisionReplyOffer = { label: string; submitLabel?: string; optional?: boolean };
type DecisionOffers = { approve?: DecisionOffer; deny?: DecisionOffer; reply?: DecisionReplyOffer };

type DecisionCard = {
  id: string;                      // 稳定决策 ID（例如 "call:<callId>"、"receipt:<taskId>:<commit12>" 或自定义 ID）
  kind: string;                    // 领域路由键："call" | "receipt" | 自定义类型
  tag: string;                     // 卡片状态胶囊文案（"Approval"、"Question"、"Verified" 等）
  tone: DecisionTone;
  subject: string;                 // 决策一句话主题 / 任务标题
  agent: string;                   // 发起方（coder-i、codex-i、verifier 或 domo）
  taskId: string | null;
  repo: string | null;
  subtitle?: string | null;        // 头部等宽副标题（如 "app · coder-2" 或 "app · domo/c57a3762 · 2349f56"）
  offers: DecisionOffers;          // 本张卡片提供哪些 outcome 及其按钮文案（如 Allow / Deny、Deliver / Send back… / Discard）
  chatSettles: boolean;            // 是否允许前厅 domo 通过 settle_decision 代办；高危调用固定 false（I-PRM-2）
  evidence: DecisionEvidence;
};

type EvidenceRow = { label: string; value: string; mono?: boolean };

type DecisionEvidence =
  | { kind: "generic"; summary?: string; rows?: EvidenceRow[]; artifacts?: Artifact[] }
  | { kind: "call"; callKind: "approval" | "harness" | "admit"; tool: string; args: unknown }
  | { kind: "receipt"; branch: string; receipt: VerificationReceipt };
// Codex 要出沙箱时 evidence.kind == "call" 且 callKind == "harness"，args 原样显示：
//   bash        { command, cwd?, permissions? }    permissions 是要追加的权限，如 { network: { enabled: true } }、{ fileSystem: { write: ["/path"] } }
//   patch       { paths, moves?, sha256 }          改动的文件（绝对路径）、改名的去向、内容哈希
//   permissions { permissions }                    本轮剩下的命令都要的追加权限
// 卡片的 body 给 bash 带上权限摘要，如 "bash curl … (+ network, + write /path)"。
// 旧库里的 kind: "approval" / "receipt" 行会在 domod 启动 migrate(db) 时自动原地升级为 kind: "decision"。

type Artifact = { label: string; path: string };

type VerificationReceipt = {
  commit: string; cleanMerge: boolean;
  base?: string;       // 本次 preflight 与 diff 参照的目标 ref（如 "main" 或 "origin/main"）
  baseCommit?: string; // 验证时刻的目标提交 SHA，用于算 pulse.baseAhead（"base +N commits"）
  diff?: { changed: number; added: number; removed: number; files: { path: string; added: number | null; removed: number | null }[] };
  checks: { name: string; passed: boolean; summary: string; durationMs: number }[];
  artifacts: Artifact[];
  verdict: "verified" | "rejected"; summary: string;
};

type TaskView = { id; repo; title; status; branch; prUrl?: string; receipt; worker: string | null; createdAt; updatedAt; pulse?: TaskPulse }; // worker: 分配到的 teammate 名字（无指定排队中时为 null；指定锁定 teammate 排队时保留该名字）
// status: queued | active | verifying | awaiting_user | ready_to_merge | in_review | merged | closed | dead
// pulse 只在未结束的任务上（queued | active | verifying | awaiting_user | ready_to_merge | in_review）

type TaskPulse = {
  runs: number;                 // teammate 和 verifier 跑过的 run 数，含在途的
  commits: number | null;       // 分支领先 base 的提交数；还没数过是 null
  baseAhead?: number;           // ready_to_merge 时目标基线相比 receipt.baseCommit 往前走的提交数；为 0 时省略
  runStartedAt: number | null;  // 在途 run 的开始时间（毫秒）；空闲是 null。已过时长由客户端算
  doing: string | null;         // 在途的那一步，短标签（"Reading src/app.ts"、"Running the checks"），不含命令原文
  lastError: string | null;     // 上一个 run 失败的原因；被中断不算失败
  runningOn?: string | null;    // 当前正在跑该任务 run 的 agent inbox（某个 teammate 名或 "verifier"）；无在途 run 时省略
  queuedOn?: string | null;     // 非在途时在某 agent inbox 排队等待执行的任务指向（指定到忙碌 teammate、"verifier" 或非阻塞 pending 批次）；无时省略
  retrying?: boolean;           // 上次失败后正在等待退避重试；未重试时省略
  stalled?: boolean;            // active / verifying 下无在途 run、无待执行事件且无阻塞决策卡；未停滞时省略
};

type ScheduleView = {
  id: string;                 // "sched:" + 8 hex
  title: string;
  prompt: string;
  kind: "once" | "interval" | "cron";
  cadence?: string;           // 周期日程的易读短语（如 "Weekdays at 09:00"、"Every 2h"）；一次性日程省略
  tz?: string;                // cron 日程使用的 IANA 时区
  nextRunAt: number;          // 下次触发时间戳（毫秒）
  lastFiredAt: number | null; // 上次触发时间戳（毫秒）
  createdAt: number;
};

type FeedPage = { feed: FeedItem[]; more: boolean };   // more：这页之前还有更早的

type ServerEvent =
  | { type: "feed"; item: FeedItem }      // 新条目
  | { type: "resolved"; seq: number }     // 某张卡片已处理
  | { type: "typing"; delta: string }     // domo 正在写的文字增量
  | { type: "typing_end" }
  | { type: "tasks"; tasks: TaskView[] } // 任务列表变了，整份替换
  | { type: "schedules"; schedules: ScheduleView[] } // 活跃日程变了，整份替换
  | { type: "activity"; label: string | null } // domo 在途的一步（读哪个文件、派什么任务）；null 是结束了或开始回话了
  | { type: "notify"; id: string; title: string; body: string }; // 要弹的系统通知，只在没有聚焦窗口连着时发；id 每条不同、各窗口相同
```

## 客户端约定

- 启动先 `GET /state`，再连 `/events`；断线重连后再拉一次 `/state`，按 `seq` 合并。
- 聊天只画最新的 200 条（快照不足 200 条即全部历史）；顶部的「Load earlier」先多画手里已有的 50 条，没有了再用 `GET /feed?before=<最旧的 seq>` 拉前一页，按 `seq` 合并，屏幕上的内容不跳；`more: false` 后不再拉。
- 粘贴的图片、粘贴或拖进窗口的文件先 `POST /uploads`，发送时把 id 放进 `/send` 的 `attachments`；上传还没完成时不发。用户消息上的图片（png/jpeg/gif/webp）用 `GET /uploads/:id` 取来显示缩略图，点开时取到临时文件、用默认看图程序打开；其他文件只显示名字和大小。
- 消息正文是 Markdown：代码块等宽显示、带复制按钮，不按语言着色（包括 diff）；链接只打开 `http`/`https`/`mailto`，本机绝对路径在 Finder 里显示出来，不打开；其他链接点了没反应。用户自己的消息按原样显示。
- 窗口聚焦时用 `?focused=1` 连接：此时 domod 不发 `notify`。焦点变化时重连。
- `notify` 由窗口以 Domo.app 的身份发成系统通知（macOS 是 UNUserNotificationCenter，第一次会请求权限），通知标识用事件的 `id`，同一个 app 开了几个窗口也只弹一条；点通知把窗口带到前台、切到 Chat。domod 自己不弹通知：没有窗口连着时没人收，消息都在 feed 里。会发 `notify` 的有：domo 的消息、决策卡片、自己结束的任务（PR 在 GitHub 上被合并或关闭、任务连续失败三次后停下）。
- `typing` 增量在下一条 `kind: "domo"` 的 `feed` 到达时清空。
- `activity` 是聊天里 domo 回话前的一行临时状态，收到 `label: null` 或 `kind: "domo"` 的 `feed` 时清掉。
- 不认识的事件类型、字段照常忽略：协议只加不删。
- `tasks` 只在列表 JSON 变了时发：pulse 在工具调用开始、结束和 run 结束时变，不随 token 变；提交数只在提交或 run 结束后重数。
- 全部交互卡片统一走 `kind: "decision"`（`POST /decisions/:id`）。按钮文案直接渲染 `offers.{approve,deny,reply}` 声明的 `label`（例如工具调用的 `Allow / Deny`、验证回执的 `Deliver / Send back… / Discard`、提问卡的内联输入与 `Send`）。回复输入框在 `chatSettles: true` 时显示 `"What should change? Or just tell domo."`，否则显示 `"What should change?"`。
- `evidence.artifacts[].path` 与 `receipt.artifacts[].path` 均为 `domod` 所在机器上的本地文件（`~/.domo/artifacts/…`），由仓库配置检查的 `artifacts`、verifier 的 `check_command` 或域内决策提供方产出，图片（png/jpg/gif/webp）在卡片上内联显示、点开看原图；其他文件列出标签。
- `receipt.diff` 是候选提交相对 `base` 的 diffstat（`git diff --numstat base...commit`）：`changed`、`added`、`removed` 计全部文件，`files` 按路径排序、最多 50 个；二进制文件的行数是 `null`。之前签发的回执没有这个字段。`checks[].summary` 是命令输出的最后 12 行（超时时以 `timed out after …` 开头），卡片上点检查行展开。
- Tasks 页对未完成任务点击 Stop / Discard 直接调用 `POST /tasks/:id/discard`，对处于 `Needs follow-up`（`stalled`）的任务点击 `Continue` 直接调用 `POST /tasks/:id/continue`。客户端同时保留对旧版 `kind: "approval"` / `"receipt"` 数据的宽容解码映射，确保旧数据仍可渲染。
