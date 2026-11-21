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

1. 在已有的 `checkout` 中核对 `git remote get-url origin`、`git status --short --branch` 和 `git worktree list`。新任务从用户指定的基线起分支。默认先 `git fetch origin`，然后 `git switch --no-track -c task/<任务编号> origin/HEAD`。任务编号取 `task:` 后的值。
2. 追单沿用原分支。若该分支已经检出，进入对应工作树继续。若检出干净且空闲，可直接 `git switch task/<任务编号>`。提交保存在任务分支，供交付或续跑。
3. 主检出有其他任务的未提交改动、仍在使用或归属不明时，保留现场。在同一仓库下用 `git worktree add --no-track -b task/<任务编号> "$slot/worktrees/<任务编号>" origin/HEAD` 开新分支；已有分支用 `git worktree add "$slot/worktrees/<任务编号>" task/<任务编号>`。Git 对象与 Cargo 缓存继续共用。交付并确认临时工作树干净且无人使用后，用 `git worktree remove` 回收该检出，保留分支。
4. 顺序任务沿用检出内的 `node_modules`，依据当前分支的锁文件运行 `bun install --frozen-lockfile`。需要可写的 Bun 下载缓存时设 `BUN_INSTALL_CACHE_DIR="$slot/bun-cache"`；独立工作树各自安装匹配其锁文件的依赖。
