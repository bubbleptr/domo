# ADR-0001: 分离前厅定制 Pi 与后厨统一 Harness 架构

- Status: Accepted
- Date: 2026-11-21

## Problem

前厅总管 `domo`（System 1：单流画布、长期记忆、只读查证、派单追话与分类器把关的 `bash`）与后厨 `pi` 队友（System 2：持久化工作区内自主调研、改码、测试与交付）长期共用 `@aoa-dev/sdk/pi` 这一套 `KernelRuntime` 适配器。

这种共用带来了三处结构性割裂：

1. `@aoa-dev/sdk/pi` 为对齐通用内核而关闭了 Pi 内置工具与资源发现（`fixedResources`），后厨 `pi` 无法使用自身原生扩展、skills、MCP 与会话能力，只能在应用层拼装一组简化 coding tools 再塞回给 Pi；
2. 后厨 `codex` 已按外部 CLI `HarnessRuntime` 接入，只需注入 `ask_user` 与 `complete_task`，而同处后厨的 `pi` 却仍走 `KernelRuntime` 与特殊工具映射分支，使后厨契约无法统一；
3. 前厅与后厨的模型构建、密钥注入和热更新生命周期耦合在一起，前厅无法围绕 Pi SDK 独立定制自身资源与上下文演化能力。

## Decision

1. **前厅保留 Inbox 内核模型，但脱离 `@aoa-dev/sdk/pi`**：前厅 `domo` 继续作为 `@aoa-dev/sdk` `Host` 上的常驻 Agent 运行，保留持久化 Inbox、Rolling Epoch Session、工具 Journal、Policy 与 Outbox 语义及 C1–C20 不变量，但改由应用层直接基于 Pi SDK 实现专属 `KernelRuntime` 与分类器补全客户端，独立装载前厅自身配置目录的 skills、上下文字典与上下文管理策略（不扫描本机全局用户 `~/.pi`）。
2. **后厨彻底统一为 `HarnessRuntime`，将 `pi` 作为本机 CLI Harness 接入**：后厨所有队友（`pi` 与 `codex`）统一只注入 `ask_user` 与 `complete_task` 两个域工具。后厨 `pi` 改以独立子进程 `pi --mode rpc` 运行，默认完整继承本机 `~/.pi` 的认证、自定义模型/provider、skills、extensions 与 MCP；通过注入的桥接扩展将域工具回调 `domod`，并以与 `codex` 对称的状态探测端点对外暴露本机可用模型与就绪状态。

## Alternatives

- **继续共用 `@aoa-dev/sdk/pi`**：无需改动现有运行时，但后厨 `pi` 与 `codex` 的工具、沙箱与配置割裂长期存在，前厅也受限于上游适配器的固定资源模型。
- **后厨 `pi` 改用进程内 Pi SDK `HarnessRuntime`**：实现更简单、API Key 可纯留在进程内存，但无法直接复用用户本机 `pi` CLI 版本、OAuth 登录态、自定义模型配置与已安装扩展/MCP 生态，且在隔离形态上仍与外部进程式的 `codex` 不对称。
- **首期即在 `domod` 侧为本机 `pi` 实现独立凭证代理（Token Broker）**：可像 Codex 一样在 OS 层完全隔离凭证文件，但需适配 Pi 多种 OAuth/自定义 provider 刷新协议，复杂度过高；保留作后续按需加固项。

## Consequences

- **职责与边界清晰**：前厅专注交互式总管体验与本地分类器 `bash`，后厨形成统一且可扩展的外部 Harness 契约，后续接入其他编码 Agent 时无需改写后厨编排逻辑。
- **后厨能力与状态对齐**：后厨 `pi` 与 `codex` 对称管理本机 CLI 就绪状态与模型列表，默认不再强制要求用户在 Domo Vault 重复维护后厨 API Key（历史 Vault 配置保持兼容降级）。
- **明确接受的安全权衡**：后厨 `pi` 子进程需可读本机 `~/.pi` 以加载登录态、扩展与配置，因此 OS 沙箱将其写入权限严格锁死在各自持久化工作区、Pi 会话目录与系统临时目录（`~/.pi` 在 OS 层为只读，无法被篡改），同时对 `~/.domo`、前厅工作区及 Codex 凭证目录保持读写硬阻断；针对 `~/.pi/agent/auth.json` 的读取防护在首期依赖注入扩展的 `tool_call` 拦截而非 OS 层独立凭证代理。
- **无头模式防御**：后厨 `pi --mode rpc` 运行期间，非 Domo 域工具桥接用途的交互式扩展 UI 弹窗请求会被宿主页直接取消，避免交互扩展阻塞后台任务。
