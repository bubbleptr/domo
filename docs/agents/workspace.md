# 后厨仓库与构建缓存

从队友的持久化工作区根目录起步。按远端主机与完整仓库路径定位仓库，例如 GitHub 的 `bubbleptr/domo` 对应 `repos/github.com/bubbleptr/domo/`。目录名与任务标题、分支无关。以下命令以 Domo 为例。

## 首次准备

```sh
slot="$PWD/repos/github.com/bubbleptr/domo"
mkdir -p "$slot/.cargo"
git clone https://github.com/bubbleptr/domo.git "$slot/checkout"
```

在 `$slot/.cargo/config.toml` 的 `[build]` 节设置下列值。Cargo 从运行目录向上查找配置，因此在 `checkout/client` 或同级并行工作树内运行 Cargo，都写入 `$slot/target`。如果调用方显式传入 `CARGO_TARGET_DIR`，将它指向同一个绝对路径。

```toml
[build]
target-dir = "target"
```

## 接单与追单

1. 在已有的 `checkout` 中核对 `git remote get-url origin`、`git status --short --branch` 和 `git worktree list`。顺序任务优先复用这个固定路径：主检出干净且没有其他开放任务占用时，即使留在旧分支，也直接在这里 fetch 并从用户指定的基线切到新分支。固定源码路径让 Cargo 复用同一套编译产物。默认先 `git fetch origin`，然后 `git switch --no-track -c task/<任务编号> origin/HEAD`。任务编号取 `task:` 后的值。
2. 追单沿用原分支。若该分支已经检出，进入对应工作树继续。若检出干净且空闲，可直接 `git switch task/<任务编号>`。提交保存在任务分支，供交付或续跑。
3. 主检出有其他任务的未提交改动、仍在使用或归属不明时，保留现场。在同一仓库下用 `git worktree add --no-track -b task/<任务编号> "$slot/worktrees/<任务编号>" origin/HEAD` 开新分支；已有分支用 `git worktree add "$slot/worktrees/<任务编号>" task/<任务编号>`。Git 对象与 Cargo 缓存继续共用。任务编号是 `task:` 后的八位十六进制字符。提交审阅后保留工作树供返工。验收或丢弃后，domod 在队友空闲时自动回收临时工作树，保留本地分支。
4. 顺序任务沿用检出内的 `node_modules`，依据当前分支的锁文件运行 `bun install --frozen-lockfile`。需要可写的 Bun 下载缓存时设 `BUN_INSTALL_CACHE_DIR="$slot/bun-cache"`；独立工作树各自安装匹配其锁文件的依赖。

## 空闲维护

- 草稿与临时文件放进仓库的 `.tmp/`，或在 `submit_for_review` 前清理。要交付的文件通过 `artifacts` 提交快照。
- domod 在队友没有在途 run 或排队事件时回收已结单的链接工作树。验收时遵循 Git 的干净检查，保留已暂存、已修改或未跟踪的文件。Git 忽略的文件可能随工作树删除，重要文件请提交或作为产物保存。丢弃任务允许强制移除有改动的工作树。主检出、任务分支和队友工作区继续保留。追单时可重新检出原分支。
- domod 每小时在空闲时检查各仓库的 `target/debug`，先取得 Cargo 构建锁，再清理超过 14 天的编译单元及增量缓存。按文件大小累计超过 6 GiB 时，从最旧的单元开始回收；同一哈希的指纹、构建脚本输出与依赖产物一起失效。顶层构建输出计入预算并保留。如果仅保留的输出就超过预算，domod 在日志中记录剩余字节数。其他构建配置（如 `release`）不参与清理。
- 文件扫描使用系统 Python 3 的目录文件描述符和非阻塞文件锁。Git 回收在 macOS 的 Seatbelt 或 Linux 支持 `--bind-fd` 的 bubblewrap 中运行。工具缺失或维护失败时，domod 记录错误，任务状态照常更新。
