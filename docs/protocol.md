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
| `POST /answer` | `{ callId, verdict: "approve" \| "deny", text? }` | `200`；已经答过是 `409` |
| `POST /tasks/:id/act` | `{ action: "merge" \| "discard" \| "rework", note? }` | `200` 和结果；`base` 往前走了、合不进去时不报错：任务退回 coder 去 rebase，返回 `{ status: "active", note }`。做不了（没有通过的回执、分支已经动过、主仓里没提交的改动碰到合并要改的文件、`base` 在另一个 worktree 里检出）是 `409 { error }`。`merge` 不在主仓里做合并：合并提交由 `git merge-tree` / `commit-tree` 生成；主仓检出着 `base` 时只做 fast-forward，没检出时只移动 `base` 分支。`discard` 对任何未结束的任务都行，会中断正在跑的 coder / verifier run，不再重跑；分支保留，worktree 里没提交的改动丢掉 |

| `GET /settings` | | `SettingsView` |
| `PUT /settings` | `EditableConfig` | `200 { ok: true, restartRequired: boolean }`；校验不过是 `400 { errors: { path, message }[] }`，文件不动 |
| `PUT /settings/keys` | `{ name, value }` | `200 { ok: true, restartRequired: boolean }`；`value` 为空串时删除这个 key |
| `GET /codex` | | `CodexStatus`：Codex coder 现在能不能跑、能选哪些模型。结果缓存约 10 秒，改了设置或 key 立即失效；设置模式也可用 |

错误统一是 `{ error: string }`：`400` 请求不对，`404` 没有这个端点，`409` 状态不允许，`413` 文件太大。

## 设置

Agents 页和设置对话框只改 `~/.domo/config.json` 里的 `repos`、`coders`、`models`、`workspacesDir`、`coderRuntime`、`codex`，其他字段（`rollover`、`debounceMs`、`telegram`）原样保留。key 写进 `~/.domo/env`（`0600`），**值不会再从任何端点返回**，只返回来源。运行中的 domod 写完文件就应用改动，正在跑的 run 用原来的模型跑完，下一次 run 起用新的：

- 立即生效（`restartRequired: false`）：仓库的增删和检查、模型、这些模型用到的 key；`coderRuntime` 和 `codex.*`，以及 `codex.auth` 是 `apiKey` 时 `codex.apiKeyEnv` 指的 key。Codex 的设置在每个 Codex coder 下一次 run 开始时读，设置变了就换一个 app-server。
- 要重启（`restartRequired: true`，内存里一项都不改，文件已写好）：`coders`、`workspacesDir`、加上或去掉 classifier、Telegram 的 token、手改过的 `rollover` / `debounceMs` / `telegram`，以及有角色没写 `apiKeyEnv` 时改模型或改 key（它读 provider 默认的变量，只有重启才会重新载入）。客户端在没有任务运行时自己重启 domod，有任务时提示用户。
- 拒绝（`400`，`path` 是 `repos.<name>`）：删掉还有未完成任务（含已丢弃、但 run 还没结束、worktree 还没删的任务）的仓库，或改它的 `path` / `base`；有这样的任务时改 `workspacesDir`（`path` 是 `workspacesDir`）。

首次运行时 `config.json` 不存在，或 `models` 缺 domo/coder/verifier 中任何一个，domod 进入设置模式：`/state` 返回空快照并带上 `setupRequired`（原因），客户端据此直接打开 Agents 页（key 在 Settings → Vault），`/events` 只发 keepalive（客户端靠这两个判断 domod 在线），`/settings` 与 `/settings/keys` 照常可用，其余端点返回 409 并提示去设置页。保存后客户端照常重启 domod，它就以完整模式起来。

```ts
type EditableConfig = {
  repos: Record<string, { path: string; base: string; checks: { name: string; cmd: string; artifacts?: string[]; timeoutMs?: number }[] }>;
  coders: number;                     // 1..8
  models: { domo: ModelConfig; coder: ModelConfig; verifier: ModelConfig; classifier?: ModelConfig | null };
  workspacesDir?: string;             // 绝对路径或 ~/…，必须在 home 外（不在里面也不包含它）；视图里未设时给默认的 <home>-workspaces，保存时缺省则不动
  coderRuntime?: "pi" | "codex";      // 新任务交给哪个 coder 池；视图里默认 "pi"，保存时缺省则不动
  codex?: {                           // 视图里补齐 auth、apiKeyEnv 的默认值；保存时缺省则不动
    model?: string;                   // 不设就用 Codex 自己的默认（GET /codex 的 defaultModel）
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
  models: string[];         // Codex 的 model/list，去掉隐藏的；可以填进 codex.model
  defaultModel: string | null;
};

type SettingsView = {
  config: EditableConfig;
  keys: Record<string, "saved" | "environment" | "missing">;   // saved: 在 ~/.domo/env；environment: domod 启动时环境里有
  providers: { id: string; models: string[]; keyEnv: string }[]; // pi-ai 内置目录；keyEnv 是建议的变量名
};
```

校验错误的 `path` 指向字段，例如 `coders`、`repos.app.path`、`repos.app.base`（分支不存在）、`repos.app.checks.0.artifacts.1`、`models.coder.modelId`、`workspacesDir`、`coderRuntime`、`codex.auth`、`codex.apiKeyEnv`（要是变量名）、`codex.bin`（要是绝对路径）。

`GET /codex` 在 `chatgpt` 登录下问 token broker（一个跑在用户自己 `~/.codex` 上的 app-server）：`account/read` 给登录状态和套餐，`model/list` 给模型。`apiKey` 登录下只看 key 有没有设（Settings → Vault 或 domod 启动时的环境），模型来自一个空 `CODEX_HOME` 的临时 app-server。找不到 codex、或它是 `#!/usr/bin/env node` 的脚本而 PATH 上没有 node，是 `not_found`；端点本身不会报错。

## 数据

```ts
type StateSnapshot = { feed: FeedItem[]; tasks: TaskView[]; typing: string; activity?: string; setupRequired?: string };
// activity：domo 正在做的一步（同 activity 事件），没有就不出现；setupRequired 只在设置模式出现

type FeedItem = {
  seq: number;              // 单调递增，客户端按它排序、去重
  at: number;               // 毫秒时间戳
  kind: "user" | "domo" | "approval" | "receipt" | "notice";
  body: string;             // Markdown；卡片的一句话说明
  data: ApprovalCard | ReceiptCard | null;
  origin: { channel: string; replyTo?: string } | null;
  resolved: boolean;        // 卡片已处理（答复、合入、丢弃或被新指令作废）
  attachments?: Attachment[]; // 用户消息带的文件；没有就不出现
};

type Attachment = { id: string; name: string; mime: string; size: number };  // 字节在 GET /uploads/:id；domod 那边的路径不出现在协议里

type ApprovalCard = {
  callId: string; agent: string;   // agent：coder-i（pi）、codex-i（Codex）或 verifier
  kind: "approval" | "question" | "harness" | "admit";   // question 要文字答复，其余是批准 / 拒绝
  tool: string; args: unknown;
  taskId: string | null; title: string | null; repo: string | null;
};
// Codex 要出沙箱时是 kind: "harness"，args 原样显示：
//   bash        { command, cwd?, permissions? }    permissions 是要追加的权限，如 { network: { enabled: true } }、{ fileSystem: { write: ["/path"] } }
//   patch       { paths, moves?, sha256 }          改动的文件（绝对路径）、改名的去向、内容哈希
//   permissions { permissions }                    本轮剩下的命令都要的追加权限
// 卡片的 body 给 bash 带上权限摘要，如 "bash curl … (+ network, + write /path)"。

type ReceiptCard = { taskId: string; title: string; repo: string; branch: string; receipt: VerificationReceipt };

type VerificationReceipt = {
  commit: string; cleanMerge: boolean;
  diff?: { changed: number; added: number; removed: number; files: { path: string; added: number | null; removed: number | null }[] };
  checks: { name: string; passed: boolean; summary: string; durationMs: number }[];
  artifacts: { label: string; path: string }[];
  verdict: "verified" | "rejected"; summary: string;
};

type TaskView = { id; repo; title; status; branch; receipt; worker; createdAt; updatedAt; pulse?: TaskPulse }; // worker: 负责它的 coder（pi 的 coder-1..N 或 Codex 的 codex-1..N）
// status: active | verifying | awaiting_user | ready_to_merge | merged | closed | dead
// pulse 只在未结束的任务上（active | verifying | awaiting_user | ready_to_merge）

type TaskPulse = {
  runs: number;                 // coder 和 verifier 跑过的 run 数，含在途的
  commits: number | null;       // 分支领先 base 的提交数；还没数过是 null
  runStartedAt: number | null;  // 在途 run 的开始时间（毫秒）；空闲是 null。已过时长由客户端算
  doing: string | null;         // 在途的那一步，短标签（"Reading src/app.ts"、"Running the checks"），不含命令原文
  lastError: string | null;     // 上一个 run 失败的原因；被中断不算失败
};

type FeedPage = { feed: FeedItem[]; more: boolean };   // more：这页之前还有更早的

type ServerEvent =
  | { type: "feed"; item: FeedItem }      // 新条目
  | { type: "resolved"; seq: number }     // 某张卡片已处理
  | { type: "typing"; delta: string }     // domo 正在写的文字增量
  | { type: "typing_end" }
  | { type: "tasks"; tasks: TaskView[] } // 任务列表变了，整份替换
  | { type: "activity"; label: string | null }; // domo 在途的一步（读哪个文件、派什么任务）；null 是结束了或开始回话了
```

## 客户端约定

- 启动先 `GET /state`，再连 `/events`；断线重连后再拉一次 `/state`，按 `seq` 合并。
- 往上翻到最旧的几条时用 `GET /feed?before=<最旧的 seq>` 拉前一页，按 `seq` 合并，屏幕上的内容不跳；`more: false` 后不再拉。
- 粘贴的图片、粘贴或拖进窗口的文件先 `POST /uploads`，发送时把 id 放进 `/send` 的 `attachments`；上传还没完成时不发。用户消息上的图片（png/jpeg/gif/webp）用 `GET /uploads/:id` 取来显示缩略图，点开时取到临时文件、用默认看图程序打开；其他文件只显示名字和大小。
- 消息正文是 Markdown：代码块等宽显示、带复制按钮，不按语言着色（包括 diff）；链接只打开 `http`/`https`/`mailto`，本机绝对路径在 Finder 里显示出来，不打开；其他链接点了没反应。用户自己的消息按原样显示。
- 窗口聚焦时用 `?focused=1` 连接：此时 domod 不发系统通知。焦点变化时重连。
- `typing` 增量在下一条 `kind: "domo"` 的 `feed` 到达时清空。
- `activity` 是聊天里 domo 回话前的一行临时状态，收到 `label: null` 或 `kind: "domo"` 的 `feed` 时清掉。
- 不认识的事件类型、字段照常忽略：协议只加不删。
- `tasks` 只在列表 JSON 变了时发：pulse 在工具调用开始、结束和 run 结束时变，不随 token 变；提交数只在提交或 run 结束后重数。
- 审批卡片的按钮调 `/answer`，直接交给等待的后厨 agent，不经过前厅模型。`question` 卡片带输入框，`verdict` 填 `approve`，答案放 `text`。
- `receipt.artifacts[].path` 是 domod 所在机器上的本地文件（`~/.domo/artifacts/…`），由仓库配置里检查的 `artifacts` 或 verifier 的 `check_command` 产出，模型不能自己指定。图片（png/jpg/gif/webp）在卡片上内联显示，点开看原图；其他文件列出标签。
- `receipt.diff` 是候选提交相对 `base` 的 diffstat（`git diff --numstat base...commit`）：`changed`、`added`、`removed` 计全部文件，`files` 按路径排序、最多 50 个；二进制文件的行数是 `null`。之前签发的回执没有这个字段。`checks[].summary` 是命令输出的最后 12 行（超时时以 `timed out after …` 开头），卡片上点检查行展开。
- 回执卡片（`kind: "receipt"`、`resolved: false`）的三个按钮：合入 → `merge`，打回 → `rework`（`note` 是补充说明），丢弃 → `discard`。
