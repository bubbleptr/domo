# domod 本地协议

`domod` 监听 `~/.domo/domo.sock`（权限 `0600`，只有本用户能连）。设了 `DOMO_PORT` 时改为监听 `127.0.0.1:<port>`，每个请求带 `Authorization: Bearer <~/.domo/token>`。HTTP/1.1，正文是 JSON。类型定义在 `daemon/src/protocol.ts`，`client/fixtures/state.json` 是 daemon 测试生成的真实快照（`UPDATE_FIXTURES=1 bun test daemon/test/server.test.ts` 重写），客户端的测试读它，两边的形状靠测试对齐。

| 端点 | 请求 | 响应 |
| --- | --- | --- |
| `GET /state` | | `StateSnapshot`；`feed` 是最新的 200 条 |
| `GET /task-views/:id` | | 按 `task:` 加 8 位小写十六进制 ID 读取单张 `TaskView`，不带实时 `pulse`，不存在返回 `404`。只读，不依赖 MCP 开关 |
| `GET /projects` | | `200 ProjectSummary[]`，含已归档项目 |
| `POST /projects` | `{ name, description?, repo?, rootPath?, constraintsPath?, status? }` | `201 ProjectSummary` |
| `GET /projects/:id` | | `200 ProjectDetail`，仅此端点返回本地路径 |
| `PUT /projects/:id` | `{ expectedRev, name?, description?, repo?, rootPath?, constraintsPath?, status? }` | `200 ProjectSummary` |
| `POST /projects/:id/assign` | `{ workItemId }` | `200 { workItemId, projectId }`，同项目重试幂等；项目或目标不存在 `404`，已归入其他项目或项目已归档 `409` |
| `POST /managed/stop-if-idle` | 仅应用托管的 Unix socket，`X-Domo-Managed` 须匹配启动标记，无正文 | `202` 表示已锁定空闲状态并即将退出。后台命令、任务或会话仍在运行或收尾时返回 `409`。未托管或标记不符返回 `404`。助手只在已确认进程归属且收到 `202` 后等待退出和重新启动，拒绝时不会强制终止。 |
| `GET /feed?before=<seq>&limit=<n>` | | `FeedPage`：可加 `scope=global` 只读全局对话，或 `projectId=<id>` 只读该项目；都不传时兼容旧版混合历史。先过滤再取 `seq < before` 的最近 `limit` 条，旧的在前；不带 `before` 是最新的。`limit` 默认 50，上限 200。范围冲突、重复或无效、分页参数不是正整数返回 `400`，项目不存在返回 `404` |
| `GET /events?focused=1` | | SSE，每帧 `data: <ServerEvent JSON>`；`: keepalive` 注释帧每 8 秒一次 |
| `POST /uploads?name=<文件名>` | 文件原始字节 | `201 Attachment`；存进 `~/.domo/uploads/<id>/<name>`，名字只留最后一段、去掉控制字符。超过 20 MB 是 `413`，空文件或没给 `name` 是 `400` |
| `GET /uploads/:id` | | 文件原始字节，`content-type` 是它的 `mime`，带 `x-content-type-options: nosniff`；不是图片的加 `content-disposition: attachment`。`id` 不是 16 位十六进制或不存在是 `404` |
| `POST /send` | `{ text, projectId?, attachments?, artifactRef? }` | `202 { ok: true }`；`attachments` 是 `/uploads` 返回的 `id`，不认识的 id 是 `400`；带了附件时 `text` 可以为空；`artifactRef` 为用户针对某张 Artifact 或其中段落/行做反馈时携带的结构化引用（`{ id?, rev?, label, path, kind?, anchor?, excerpt? }`），校验不通过返回 `400` |
| `POST /decisions/:id` | `{ outcome: "approve" \| "deny" \| "reply", text? }` | `200` 和结果；`id` 是 `DecisionCard.id`（需做 URL 编码，或直接拼 path）。当前主要用于结算后厨 `ask_user` 提问卡（`reply`）、前厅 `domo_bash` 非阻塞命令审批卡（`approve` / `deny`）及自定义/历史决策卡，直接调用等待中 `agent.answer(...)` 或触发异步命令执行。对正在结算或已解决的卡片、未被 `offers` 提供的 outcome、缺少必填 `text` 的 `reply` 返回 `409 { error }`；结构非法返回 `400` |
| `GET /tasks?includeClosed=1` | | 仅在 `experimental.mcp` 开启时可用（以下三个 MCP 端点同样，关闭时 `409`）。`TasksInspection`：可派单的 teammates（`name` / `runtime` / `description`）和任务明细（状态、summary、artifacts 绝对路径、运行情况、开放决策卡，`Question` 卡带 `question` 原文）；不带 `includeClosed=1` 只列开放任务。供 MCP 客户端查询 |
| `POST /tasks` | `{ title, instruction, worker?, attachments? }` | `201 { taskId, worker }`；MCP 客户端（如 Claude Code）派单，语义同前厅 `dispatch_task`，任务记 `via: "mcp"`：交付时**不**唤醒前厅 `domo`，改为写一条 `In review · <title> · <worker>` notice 并在无聚焦窗口时发系统通知。`title` / `instruction` 为空或 `attachments` 有不认识的 id 是 `400`；不认识的 `worker` 是 `409` |
| `POST /tasks/:id/append` | `{ instruction, interrupt?, attachments? }` | `200 { queued: true, interrupted }`；MCP 客户端追加指令，语义同前厅 `append_task`（可续跑 `in_review` / `completed` / `dead`）；`closed` 或任务正等待审批卡是 `409` |
| `POST /decisions/:id/answer` | `{ text }` | `200` 和结果；MCP 客户端回答 `chatSettles: true` 的卡（后厨 `ask_user` 的 `Question` 卡），与前厅 `settle_decision` 同一道闸门：`chatSettles: false` 的卡（含 `domo_bash` 与后厨审批卡）一律 `409`，只能由用户在卡片上处理；`text` 为空是 `400` |
| `POST /tasks/:id/complete` | `{}` | `200 { status: "completed" }`；在 Tasks 页将处于 `in_review` 的任务验收标记为 `completed`（保留会话与持久化工作区）；不存在或非 `in_review` 态返回 `409 { error }` |
| `POST /tasks/:id/discard` | `{}` | `200 { status: "closed", busy }`；在 Tasks 页直接停止并丢弃任一未完成任务：中断在途 run、清理排队事件、resolve 该任务开放的 `call` 决策、标记为 `closed` 并安排关闭 Session，**保留** teammate 的持久化工作区；任务已结束返回 `409 { error }` |
| `POST /tasks/:id/continue` | `{ instruction? }` | `200 { status: "active", queued: true }`；在 Tasks 页继续一个暂停滞留（`stalled`：无在途 run、无排队事件、无待批决策）的 `active` 任务（可不传请求体或传 `{}`，可选附 `instruction` 补充说明）；任务已结束、非 `active` 态或仍有在途/排队/等待中工作时返回 `409 { error }` |
| `POST /schedules/:id/cancel` | `{}` | `200 { cancelled: true }`；取消一条处于活跃状态的定时提醒或周期日程（`sched:xxxxxxxx`）；不存在或 ID 格式不匹配返 `404`，已完成或已取消返 `409 { error }` |
| `GET /settings` | | `SettingsView` |
| `PUT /settings` | `EditableConfig` | `200 { ok: true, restartRequired: boolean }`；校验不过是 `400 { errors: { path, message }[] }`，文件不动 |
| `PUT /settings/keys` | `{ name, value }` | `200 { ok: true, restartRequired: boolean }`；`value` 为空串时删除这个 key |
| `GET /pi` | | `PiStatus`：本机 `pi` CLI 现在能不能跑、本机配置里有哪些可选模型及默认模型。结果缓存约 10 秒，改了设置或 key 立即失效；设置模式也可用 |
| `GET /codex` | | `CodexStatus`：Codex harness 现在能不能跑、能选哪些模型。结果缓存约 10 秒，改了设置或 key 立即失效；设置模式也可用 |

错误统一是 `{ error: string }`：`400` 请求不对，`401` 未携带或错误 Bearer Token，`404` 没有这个端点，`409` 状态不允许，`413` 文件太大。

## 项目登记

- `id` 为 `proj:` 加 UUID，改名不变；路径中可原样使用或 URL 编码。`name` 去掉首尾空白后为 1–80 个字符，全局唯一（含归档）。默认 `status: "active"`，`rev` 从 1 开始，时间戳为 Unix 毫秒。`repo` 只接受 `host/owner/repo`，不接受协议、凭据、查询串或片段。
- `PUT` 在同一事务中核对正整数 `expectedRev` 并将 `rev` 加一。省略的字段保留，`description`、`repo`、`rootPath`、`constraintsPath` 可用 `null` 清空，未设置的字段在响应中省略。归档用 `status: "archived"`；归档后只允许 `{ expectedRev, status: "active" }` 恢复，不支持删除。输入非法返回 `400`，项目不存在返回 `404`，同名、版本过期或编辑归档项目返回 `409`。
- 登记或更改路径时，`rootPath` 必须是存在的绝对目录，`constraintsPath` 必须是相对该目录的普通文件；禁止 `..` 路径段、符号链接越界、多重硬链接及自我保护区。保存和读取详情只检查元数据。清空目录同时清空文档路径。离线时保留配置和历史，详情用 `rootOffline` 和 `constraintsOffline` 提示重新定位。每次成功写入后 SSE 发送完整摘要列表。
- 每轮项目对话、每次新派单分别读取当时的名称、简介、主仓库、本机目录与约束。登记时固定目录的真实路径（旧记录在首次成功使用时固定），符号链接改指其他目录按离线处理。读取前重新校验路径和文件身份，最多带入前 16 KiB 的完整 UTF-8 字符，截断或不可用时明确提示。项目资料不授权操作；后厨按 `repos/<repo>/checkout` 在自己的工作区核对仓库，不挂载本机目录。建单时冻结实际要求和来源，重试、追单、改配置或认领均不重写。任务视图只返回当时的状态，不附加正文或本机路径。

## 目标归属

- `/state` 和 `tasks` 事件包含所有开放单，另按创建顺序为每个项目和未归属组各保留最近 50 张已结束的单。聊天卡跳转时，桌面按 ID 补读窗口外的执行单，不把它重复放进 Inbox。Inbox 和任务卡上的产物反馈跟随交付目标的归属，未归属时发往全局，不取侧栏选择。
- 新派单在同一事务创建目标与首张执行单，首版一目标一单。目标只允许从未归属认领一次，认领后通过 `tasks` 事件更新。旧单以 `legacy:<taskId>` 作为稳定目标 ID，首次认领才写入目标。不改执行单 ID、会话或旧聊天；追补、打断、结单仍用 `taskId`。
- `/send` 将发送时的 `projectId` 写入用户事件，项目不存在返回 `404`，归档返回 `409`。派单继承该事件的归属，异步报告按执行单反查，合批来源归属不唯一时拒绝派单。未指定项目和 MCP 派单默认未归属。Tasks 可按项目或未归属筛选，Inbox 始终全局。
- 项目中有 `queued`、`active`、`awaiting_user` 或 `in_review` 单时，归档返回 `409`。归档后保留历史，恢复前禁止派单、认领和续跑，包括 MCP 追补。

## 项目对话

- 全局 Domo Chat 只显示无 `projectId` 的条目；每个项目只显示自己的对话。各自独立维护会话、草稿、流式回复和换代记忆，共享项目、工作项、执行单和 Inbox。用户消息以发送时的项目为准，后厨决策和报告按执行单查归属，后台命令和日程沿用发起时的范围。认领不回填历史。MCP 任务报告不唤醒前厅。
- `/state.feed` 仍是各范围合计最新 200 条，`openDecisions` 覆盖所有范围。`projectChat: true` 只表示支持项目历史；`projectStreams` 存在（含 `{}`）才表示会话隔离。旧服务缺少该字段时，桌面端不发送项目对话。重连时从快照恢复各自的流，项目历史用 `/feed?projectId=…` 补齐；归档项目仍可读。`more` 只计算查询范围内的更早条目。实时 `feed` 按范围过滤、按全局 `seq` 去重；`resolved` 同步更新同一张卡。

## 设置

Agents 页和设置对话框（`General · Computer · Vault`，其中 `General` 存在客户端本机 `prefs.json`）只编辑 `~/.domo/config.json` 里的 `teammates`（及兼容镜像 `coders` / `coderRuntime`）、`models`、`workspacesDir`、`pi`、`codex`、`experimental`；其他手改字段（如 `rollover`、`debounceMs`）原样保留。Agents 页 `Domo` 卡片可配置前厅 `models.domo`（含可选思考强度 `thinking`）及可选的 `models.classifier`（前厅 `bash` 安全分类器模型，缺省时默认沿用 `models.domo`；客户端开启时填写，关闭时传 `null` 清除，旧版或未修改时省略则保留原配置）；旧版配置里遗留的未知字段（如 `repos`、`telegram`、`verifier`、顶层 `classifier`）安全忽略、不阻断读取与保存。key 写进 `~/.domo/env`（`0600`），**值不会再从任何端点返回**，只返回来源。运行中的 `domod` 写完文件就应用改动，正在跑的 run 用原来的模型跑完，下一次 run 起用新的：

- 立即生效（`restartRequired: false`）：前厅或 `models.classifier` 的模型、`thinking` 及其显式 `apiKeyEnv` key、teammate 的 `description`（立即更新前厅 `dispatch_task` schema），共享 `pi.*`（`bin`、`model`、`thinking`）及各 Pi teammate 的 `pi.model` / `pi.thinking`（或兼容字段 `model`），以及共享 `codex.*`（`auth`、`apiKeyEnv`、`bin`、`model`、`effort`）、各 Codex teammate 的 `codex.model`/`codex.effort`、`codex.auth` 为 `apiKey` 时 `codex.apiKeyEnv` 指的 key，以及 `experimental.*`（如 MCP 开关）。Pi 与 Codex 的设置在各自 teammate 下一次 run 开始时重读。
- 要重启（`restartRequired: true`，内存里一项都不改，文件已写好）：增删或改名 teammate、切换某个 teammate 的 `runtime`（即 `teammates` 拓扑变更），改 `workspacesDir`、手改过的 `rollover` / `debounceMs`，以及前厅/分类器未写 `apiKeyEnv` 时改模型或改 key（它读 provider 默认的变量，只有重启才会重新载入）。客户端在没有任务运行时自己重启 `domod`，有任务时提示用户。
- 拒绝（`400`）：在仍有开放任务（`queued` / `active` / `awaiting_user` / `in_review`）或 `closePending` 任务时移动 `workspacesDir`，或者移除、改名、切换 `runtime` 给正在承担这类任务的 teammate（`teammates` 或 `teammates.<i>.runtime`）。

首次运行时 `config.json` 不存在，或 `models.domo` 缺失、`teammates` 为空，`domod` 进入设置模式：`/state` 返回空快照并带上 `setupRequired`（原因），客户端据此直接打开 Agents 页（key 在 Settings → Vault），`/events` 只发 keepalive（客户端靠这两个判断 `domod` 在线），`/settings`、`PUT /settings/keys`、`GET /pi` 与 `GET /codex` 照常可用，其余端点返回 `409` 并提示去设置页。Pi teammate 默认继承本机 `~/.pi` 配置，保存前厅 `models.domo` 后客户端重启 `domod`，它就以完整模式起来。

```ts
type PiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type TeammatePiConfig = {
  model?: string;                                           // 本机 Pi provider/modelId；不设就沿用 pi.model 或 ~/.pi 默认
  thinking?: PiThinkingLevel;                               // 不设就沿用 pi.thinking 或 ~/.pi 默认
};
type TeammateCodexConfig = {
  model?: string;                                           // 不设就沿用 codex.model 或 Codex 自己的默认
  effort?: "low" | "medium" | "high" | "xhigh" | "max";     // 不设就沿用 codex.effort（默认 high）
};
type TeammateConfig = {
  name: string;                        // 唯一展示/派单名与 inbox ID（1..32 字符，支持中文与空格，禁 / \ 控制符及 domo，忽略大小写不重名）；保存后不可改名
  workspace?: string;                  // 持久工作区目录名（agents/<workspace>/）：创建时生成 <slug>-<8位hex>；旧配置缺省回落为 name（非 ASCII 则加 hash）
  description?: string;                // 可选专长/派单说明；空白折算为未设，热生效给前厅 domo
  runtime: "pi" | "codex";             // 该 teammate 的底层 harness
  pi?: TeammatePiConfig;               // runtime == "pi" 时的单人覆盖设置（默认完整继承本机 ~/.pi）
  model?: ModelConfig;                 // 兼容旧配置保留；仅当未设 pi.model 时作为 model 覆盖回退
  codex?: TeammateCodexConfig;         // runtime == "codex" 时的单人覆盖设置
};
type EditableConfig = {
  teammates?: TeammateConfig[];        // 1..8 个命名 teammate；未传时兼容从 coders/coderRuntime/models.coder 推导
  coders?: number;                     // 兼容镜像：teammates.length（1..8）
  models: { domo: ModelConfig; coder?: ModelConfig | null; classifier?: ModelConfig | null };
  workspacesDir?: string;              // 绝对路径或 ~/…，必须在 home 外（不在里面也不包含它）；视图里未设时给默认的 <home>-workspaces，保存时缺省则不动
  coderRuntime?: "pi" | "codex";       // 兼容镜像：teammates[0]?.runtime；视图里默认 "pi"，保存时缺省则不动
  pi?: {                               // 共享本机 Pi CLI 连接配置（及 fallback model/thinking）；默认继承本机 ~/.pi
    model?: string;                    // 不设就用 ~/.pi 自己的默认模型（GET /pi 的 defaultModel）
    thinking?: PiThinkingLevel;        // 思考强度；不设就用 ~/.pi 默认
    bin?: string;                      // pi 可执行文件的绝对路径；不设就在 domod 的 PATH / ~/.local/bin 上找
  };
  codex?: {                            // 共享 Codex CLI 连接配置（及 fallback effort/model）；视图里补齐 auth、apiKeyEnv、effort 的默认值
    model?: string;                    // 不设就用 Codex 自己的默认（GET /codex 的 defaultModel）
    effort?: "low" | "medium" | "high" | "xhigh" | "max"; // 推理强度，默认 high；不提供 ultra
    auth?: "chatgpt" | "apiKey";       // 默认 chatgpt：借用本机 `codex login` 的登录
    apiKeyEnv?: string;                // 默认 OPENAI_API_KEY；auth 是 apiKey 时它出现在视图的 keys 里
    bin?: string;                      // codex 可执行文件的绝对路径；不设就在 domod 的 PATH 上找
  };
  experimental?: {                     // 实验性开关，视图里全部补齐（默认 false）；保存时缺省则不动
    mcp?: boolean;                     // 开启后 GET /tasks、POST /tasks、POST /tasks/:id/append、POST /decisions/:id/answer 才可用；关闭时它们返回 409
  };
};
type ModelConfig = { provider: string; modelId: string; apiKeyEnv?: string; thinking?: PiThinkingLevel };

type PiStatus = {
  status: "ready" | "not_found" | "error";
  detail?: string;          // 不是 ready 时的原因：找不到 pi（或 node）、--list-models 报错等
  models: string[];         // 本机 `pi --list-models` 报告的可选 `provider/modelId` 列表
  defaultModel: string | null; // 从 `~/.pi/agent/settings.json` 读取的默认模型
};

type CodexStatus = {
  status: "ready" | "not_logged_in" | "not_found" | "error";
  detail?: string;          // 不是 ready 时的原因：找不到 codex（或它要的 node）、没有登录、哪个变量没设、app-server 报的错
  plan?: string | null;     // ChatGPT 登录时的套餐（"plus" 等）；不会返回邮箱或 token
  models: string[];         // Codex 的 model/list，去掉隐藏的；可以填进 teammate 的 codex.model
  defaultModel: string | null;
};

type SettingsView = {
  config: EditableConfig;
  keys: Record<string, "saved" | "environment" | "missing">;      // saved: 在 ~/.domo/env；environment: domod 启动时环境里有
  providers: { id: string; models: string[]; keyEnv: string }[]; // pi-ai 内置目录；keyEnv 取 pi-ai 规范变量名（如 GEMINI_API_KEY、GOOGLE_CLOUD_API_KEY），无映射时回退 <PROVIDER>_API_KEY
};
```

校验错误的 `path` 指向字段，例如 `teammates`、`teammates.0.name`、`teammates.0.workspace`、`teammates.0.description`、`teammates.0.runtime`、`teammates.0.pi.model`、`teammates.0.pi.thinking`、`teammates.0.codex.effort`、`coders`、`models.domo.modelId`、`models.domo.thinking`、`models.classifier.modelId`、`models.classifier.thinking`、`workspacesDir`、`coderRuntime`、`pi.model`、`pi.thinking`、`pi.bin`（要是绝对路径）、`codex.auth`、`codex.effort`（`low` 到 `max` 之一）、`codex.apiKeyEnv`（要是变量名）、`codex.bin`（要是绝对路径）。

`GET /pi` 通过本机 `pi --list-models`（带 10 秒超时与非登录 PATH 探测，包含 `~/.local/bin`）探测 `pi` CLI 可用性与本机 `~/.pi` 可选模型列表，并读取 `~/.pi/agent/settings.json` 的默认模型。找不到 `pi` 或所需 `node` 时返回 `not_found`；端点本身不会报错。

`GET /codex` 在 `chatgpt` 登录下问 token broker（一个跑在用户自己 `~/.codex` 上的 app-server）：`account/read` 给登录状态和套餐，`model/list` 给模型。`apiKey` 登录下只看 key 有没有设（Settings → Vault 或 `domod` 启动时的环境），模型来自一个空 `CODEX_HOME` 的临时 app-server。找不到 `codex`、或它是 `#!/usr/bin/env node` 的脚本而 PATH 上没有 `node`，是 `not_found`；端点本身不会报错。

## 数据

```ts
type StateSnapshot = {
  feed: FeedItem[];
  projectChat?: boolean;
  projectStreams?: Record<string, { typing: string; activity?: string }>; // 仅列出有在途文字或活动的项目
  openDecisions?: FeedItem[]; // 所有尚未处理的决策卡（无论是否落出 feed 最近 200 条窗口），供 Inbox 页直接展示
  tasks: TaskView[];
  projects?: ProjectSummary[]; // 含归档；旧版 domod 或设置模式可省略
  schedules?: ScheduleView[]; // 所有活跃日程（按 nextRunAt 升序）；旧版 domod 或设置模式可省略
  typing: string;             // 顶层 typing 和 activity 仅属全局对话
  activity?: string;          // domo 正在做的一步（同 activity 事件），没有就不出现
  setupRequired?: string;     // 只在设置模式出现
};

type Attachment = { id: string; name: string; mime: string; size: number };  // 字节在 GET /uploads/:id；domod 那边的路径不出现在协议里
type ArtifactKind = "image" | "document" | "table" | "file";
type Artifact = {
  id?: string;          // 稳定逻辑 ID（如 "art:plan-1a2b3c"），跨轮迭代复用
  rev?: number;         // 版本号（v1, v2, ...）
  kind?: ArtifactKind;  // 缺省时由客户端按扩展名推断，兼容旧快照
  label: string;
  path: string;         // domod 本机快照路径（~/.domo/artifacts/<taskHex>/… 或 ~/.domo/artifacts/canvas/…）
};
type ArtifactComment = { quote: string; body: string };
type ArtifactRef = {
  id?: string;
  rev?: number;
  label: string;
  path: string;
  kind?: ArtifactKind;
  anchor?: string;             // 如 Markdown 划词引用摘要 / 锚点、表格行号
  excerpt?: string;            // 选中内容摘要
  comments?: ArtifactComment[]; // Notion 式文档内联划词批注列表（单条或批量提交）
};

type FeedItem = {
  projectId?: string;         // 缺省时只在全局时间线显示
  seq: number;                // 单调递增，客户端按它排序、去重
  at: number;                 // 毫秒时间戳
  kind: "user" | "domo" | "decision" | "notice";
  body: string;               // Markdown；卡片的一句话说明
  data: DecisionCard | null;
  origin: { channel: string; replyTo?: string } | null;
  resolved: boolean;          // 卡片已处理（approve / deny / reply、discard 或被新指令作废）
  attachments?: Attachment[]; // 用户消息带的文件；没有就不出现
  artifacts?: Artifact[];     // domo 回复携带的任务结果或前厅呈交的产物；没有就不出现
  artifactRef?: ArtifactRef;  // 用户消息针对某张 Artifact/锚点反馈时携带的上下文引用；没有就不出现
  tasks?: { id: string; title: string }[]; // domo 回复所汇报交付的任务（来自同批 task_report）；客户端对仍在 in_review 的任务在气泡上给出 Complete；没有就不出现
};

type DecisionOutcome = "approve" | "deny" | "reply";
type DecisionTone = "pass" | "attention" | "active" | "danger" | "muted";

type DecisionOffer = { label: string };
type DecisionReplyOffer = { label: string; submitLabel?: string; optional?: boolean };
type DecisionOffers = { approve?: DecisionOffer; deny?: DecisionOffer; reply?: DecisionReplyOffer };

type DecisionCard = {
  id: string;                      // 稳定决策 ID（例如 "call:<callId>"、"domo-bash:<jobId>" 或自定义 ID）
  kind: string;                    // 领域路由键："call"、"domo_bash" 或自定义类型
  tag: string;                     // 卡片状态胶囊文案（如 "Question"）
  tone: DecisionTone;
  subject: string;                 // 决策一句话主题 / 任务标题
  agent: string;                   // 发起方（teammate 名或 domo）
  taskId: string | null;
  repo?: string | null;            // 旧数据兼容字段；新卡片可省略或为 null
  subtitle?: string | null;        // 头部等宽副标题（如 teammate 名 "coder-2"）
  offers: DecisionOffers;          // 本张卡片提供哪些 outcome 及其按钮文案（如 { reply: { label: "Send" } }）
  chatSettles: boolean;            // 是否允许前厅 domo 通过 settle_decision 代办
  evidence: DecisionEvidence;
};

type EvidenceRow = { label: string; value: string; mono?: boolean };

type DecisionEvidence =
  | { kind: "generic"; summary?: string; rows?: EvidenceRow[]; artifacts?: Artifact[] }
  | { kind: "call"; callKind: string; tool: string; args: unknown } // 历史数据宽容保留
  | { kind: "receipt"; branch: string; receipt: unknown };          // 历史数据宽容保留

type TaskStatus = "queued" | "active" | "awaiting_user" | "in_review" | "completed" | "closed" | "dead";

type TaskPulse = {
  runs: number;                 // 该任务累计跑过的 run 数，含在途的
  runStartedAt: number | null;  // 在途 run 的开始时间（毫秒）；空闲是 null。已过时长由客户端算
  doing: string | null;         // 在途的那一步，短标签（"Reading src/app.ts"、"Running a command"），不含命令原文
  lastError: string | null;     // 上一个 run 失败的原因；被中断不算失败
  runningOn?: string | null;    // 当前正在跑该任务 run 的 teammate inbox；无在途 run 时省略
  queuedOn?: string | null;     // 非在途时在某 teammate inbox 排队等待执行的指向；无时省略
  retrying?: boolean;           // 上次失败后正在等待退避重试；未重试时省略
  stalled?: boolean;            // active 下无在途 run、无待执行事件且无阻塞决策卡；未停滞时省略
};

type TaskView = {
  id: string;
  workItemId?: string;          // 旧服务可缺省
  projectId?: string;           // 由目标派生，未归属时省略
  constraintsStatus?: "included" | "truncated" | "offline"; // 派单时的约束文档状态；未配置、旧任务省略
  title: string;
  status: TaskStatus;
  worker: string | null;        // 分配到的 teammate 名字（无指定排队中时为 null；指定锁定 teammate 排队时保留该名字）
  summary: string | null;       // submit_for_review 交付的最新一轮结果摘要；未提交时为 null
  artifacts: Artifact[];        // submit_for_review 交付的一等产物列表
  createdAt: number;
  updatedAt: number;
  pulse?: TaskPulse;            // 只在开放任务上出现（queued | active | awaiting_user | in_review）
  via?: "mcp";                  // 只在 MCP 客户端经 POST /tasks 派出的任务上出现
};

// GET /tasks：给 MCP 客户端的任务明细，与前厅 inspect_tasks 同源
type TasksInspection = { teammates: TeammateInfo[]; tasks: TaskInspection[] };
type TeammateInfo = { name: string; runtime: "pi" | "codex"; description: string | null };
type TaskInspection = {
  taskId: string;
  workItemId?: string;
  projectId?: string;
  title: string;
  status: TaskStatus;
  worker: string | null;
  summary: string | null;
  artifacts: Artifact[];        // ~/.domo/artifacts/<taskHex>/ 下的快照绝对路径
  createdAt: number;
  updatedAt: number;            // 与 TaskView 同源；MCP Tasks 的 createdAt / lastUpdatedAt 由此换算
  runs: number;
  running: boolean;
  waitingOn: { kind: string; tool: string } | null;
  openDecisions: { id: string; tag: string; subject: string; question?: string; offers: string[]; chatSettles: boolean }[];
  stalled: boolean;
  needsFollowUp: boolean;       // 自动催促一次后仍停滞、已升级给用户；需要 append_task 或 Continue 才会再动
  lastRun: { startedAt: number; end: { kind: string } | null; error: string | null } | null;
};

type ProjectSummary = {
  id: string;
  name: string;
  status: "active" | "archived";
  createdAt: number;
  updatedAt: number;
  rev: number;
  description?: string;
  repo?: string;
};
type ProjectDetail = ProjectSummary & {
  rootPath?: string;
  constraintsPath?: string;
  rootOffline?: boolean;
  constraintsOffline?: boolean; // 已配置的文档是否缺失或路径不安全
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
  | { type: "typing"; delta: string; projectId?: string }
  | { type: "typing_end"; projectId?: string }
  | { type: "tasks"; tasks: TaskView[] }         // 任务列表变了，整份替换
  | { type: "projects"; projects: ProjectSummary[] } // 项目列表变了，整份替换
  | { type: "schedules"; schedules: ScheduleView[] } // 活跃日程变了，整份替换
  | { type: "activity"; label: string | null; projectId?: string } // null 表示这一步结束
  | { type: "notify"; id: string; title: string; body: string }; // 要弹的系统通知，只在没有聚焦窗口连着时发；id 每条不同、各窗口相同
```

### 历史数据升级与兼容

- `domod` 启动时在 `migrate(db)` 中将旧库 `domo_tasks` 里的历史状态原地迁移：`merged`、`ready_to_merge` → `completed`（若 `summary` 为空则从历史 `receipt` JSON 回填 `summary` 与 `artifacts`）；`verifying` → `active`；`in_review` 作为现行待验收态原样保留。旧库 `domo_feed` 的 `approval` / `receipt` 行已统一升级为 `kind: "decision"`。
- 客户端对协议解码保持向后兼容：若遇到旧版状态（`verifying` 视作 `active`，`ready_to_merge` / `merged` 视作 `completed`，`in_review` 对应 `InReview`，其余未知值落入 `other`）、历史 `FeedKind`（`approval` / `receipt`）或历史 `DecisionEvidence`（`call` / `receipt` 或未知 `other`）以及旧版残留字段（`repo`、`branch`、`prUrl`、`receipt`、`commits`、`baseAhead`），均安全忽略或宽容降级渲染，不触发解码失败。

## 客户端约定

- 启动先 `GET /state`，再连 `/events`；断线重连后再拉一次 `/state`，按 `seq` 合并。
- 聊天只画最新的 200 条（快照不足 200 条即全部历史）；顶部的「Load earlier」先多画手里已有的 50 条，没有了再用 `GET /feed?before=<最旧的 seq>` 拉前一页，按 `seq` 合并，屏幕上的内容不跳；`more: false` 后不再拉。
- 粘贴的图片、粘贴或拖进窗口的文件先 `POST /uploads`，发送时把 id 放进 `/send` 的 `attachments`；上传还没完成时不发。用户消息上的图片（png/jpeg/gif/webp）用 `GET /uploads/:id` 取来显示缩略图，点开时取到临时文件、用默认看图程序打开；其他文件只显示名字和大小。
- 消息正文是 Markdown：代码块等宽显示、带复制按钮，不按语言着色（包括 diff）；链接只打开 `http`/`https`/`mailto`，本机绝对路径在 Finder 里显示出来，不打开；其他链接点了没反应。用户自己的消息按原样显示。
- `FeedItem.artifacts`、`TaskView.artifacts` 与 `DecisionEvidence.artifacts` 中的路径均为 `domod` 所在机器上的快照文件（`~/.domo/artifacts/...`）：图片（png/jpg/gif/webp）在 `domo` 聊天气泡、Tasks 卡片与决策卡片内直接内联显示缩略图并可点击进 Lightbox 或系统程序；`document`（Markdown + 内联 Mermaid）与 `table`（CSV/TSV/JSON）在聊天气泡内显示轻量版本卡并可点开右侧 Stage 检视、切换版本与选中段落/行回传 `artifactRef`；其他文件列出标签并支持点击打开。
- 窗口聚焦时用 `?focused=1` 连接：此时 `domod` 不发 `notify`。焦点变化时重连。
- `notify` 由窗口以 `Domo.app` 的身份发成系统通知（macOS 是 UNUserNotificationCenter，第一次会请求权限），通知标识用事件的 `id`，同一个 app 开了几个窗口也只弹一条；点通知把窗口带到前台、切到 Chat。`domod` 自己不弹通知：没有窗口连着时没人收，消息都在 feed 里。会发 `notify` 的有：`domo` 的消息、决策卡片（如 `Question`）、连续失败三次后停下的任务。
- `typing`、`activity`、`typing_end` 缺少 `projectId` 时只更新全局。`kind: "domo"` 的 `feed` 只清空同范围的流；一轮 run 结束（含失败、打断）时若仍有未成气泡的文字，推同范围 `typing_end` 并清空相应的 `typing`。
- `activity` 是聊天里 `domo` 回话前的一行临时状态，收到 `label: null` 或 `kind: "domo"` 的 `feed` 时清掉。
- 不认识的事件类型、字段照常忽略：协议只加不删。
- `tasks` 只在列表 JSON 变了时发：`pulse` 在工具调用开始、结束和 run 结束时变，不随 token 变。
- 同一前厅轮次的决策卡按触发顺序发布。事件排队时，卡片最多等 8 秒启动；轮次开始后，卡片可等待模型完成长时间思考。该次运行的第一条 `notify` 进入发件箱后，另计 8 秒投递期限：气泡一旦写入 feed 即发布卡片，投递超时也会放行。静默结束、失败或中止会立即放行仍在等该次运行回复的卡片，重启后也会放行失去运行归属的卡片。无关的就绪卡片可独立发布。卡片发布后才出现在 `openDecisions`、Inbox 和 `list_decisions`。
- 全部交互卡片统一走 `kind: "decision"`（`POST /decisions/:id`）。按钮文案直接渲染 `offers.{approve,deny,reply}` 声明的 `label`（如 `ask_user` 提问卡的内联输入与 `Send`）。回复输入框在 `chatSettles: true` 时显示 `"What should change? Or just tell domo."`，否则显示 `"What should change?"`。
- Chat 在派活时显示 `Dispatched` 或 `Queued`。`domo` 或用户验收使任务从 `in_review` 进入 `completed` 时，Chat 写入一条 `Done · 标题 · 耗时`。耗时从派活或最近一次重新打开任务算到验收，包含本轮排队和等待审阅的时间。
- Tasks 页按 4 列看板（`Queued · In progress · In review · Done`）展示，Inbox 页同步展示所有 `in_review` 任务卡（不再有已读状态；旧版 `POST /tasks/:id/read` 与 `TaskView.reviewRead` 已退役），提供 `Complete`、`Reply`（纯客户端：切到 Chat、在输入框前置任务标题与 id 并聚焦）与 `Show in Tasks`；在 Inbox、Tasks 页或 Chat 交付气泡（`FeedItem.tasks` 中仍为 `in_review` 的任务）点击 `Complete` 调用 `POST /tasks/:id/complete`；对未完成任务点击 `Stop` / `Discard` 直接调用 `POST /tasks/:id/discard`；对处于 `Needs follow-up`（`stalled`）的任务点击 `Continue` 直接调用 `POST /tasks/:id/continue`。区分未开跑排队（`Queued` / `Queued for <worker>`）与已绑定工作区、等待队友上一轮结束接续的 `active` 排队（`Waiting for <worker>`）。
