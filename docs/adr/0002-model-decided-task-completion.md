# ADR-0002: 任务默认由 domo 验收结单，只把例外升级给人

- Status: Proposed
- Date: 2026-11-25

## Problem

现行规则是：后厨 `submit_for_review` 之后任务停在 `in_review`，只有用户本人能把它结单为 `completed`。可以在前厅受信任用户轮次里让 `domo` 调 `complete_task`，也可以在客户端点 `Complete`（AGENTS.md §4，`docs/spec.md` A6–A7）。落到实现上有两道闸：

- `daemon/src/app/domo-tools.ts` 的 `complete_task` 要求本批里有用户亲自发的受信任消息，且整批受信（`batchTrusted`），否则拒绝执行；工具描述也写着 "only after the user explicitly confirms"；
- 前厅系统提示词写着 "Only call complete_task after the user explicitly confirms the task succeeded."

结果是每一单都要人点一次验收，哪怕测试全绿、产物就是派单时要的东西。`in_review` 卡因此堆在 Inbox 和 Tasks 里，大多数只是走个过场，真正需要人判断的那几单反而被淹没了。

这道闸当初是为了防止误结单。但结单本来就可以撤回：`append_task` 能在原 Session 和原工作区续跑 `completed` 任务（A7）。误结单的代价只是用户说一句「这个不对」，用每单一次的人工确认去防它，代价太高。

## Decision

1. **`domo` 是默认的验收方，干活的 teammate 不是。** 收到 `task_report` 后，`domo` 拿交付去对照派单指令里的目标和期望产物，二选一：
   - **结单**：本轮调用 `complete_task`，并用 `notify` 说明做完了什么、附上产物，邀请用户「不对就说」；
   - **升级**：任务留在 `in_review`，`notify` 里写清楚为什么需要用户看。

   teammate 不得自行结单（`submit_for_review` 的语义不变），避免自己给自己打分。

2. **必须升级给人的情形**（写进前厅提示词，作为判断标准）：
   - 验收需要主观判断：视觉、文案、交互手感、产品取舍；
   - 交付包含对外或不可逆的动作，或者在等这类动作：推送、合并、发布、删除数据、动账户或配置；
   - 交付没有验证过，或者验证失败：测试没跑、跑不了、有失败，或者摘要自己写明了未完成项；
   - 偏离了派单指令，或者做了指令里没有的关键假设；
   - 用户在派单时说过要亲自验收这一单。

   拿不准时升级。

3. **放宽 `complete_task` 的闸，但只放宽到「本批有对应交付」。** 整批受信（`batchTrusted`）这一条保持不变；在此基础上，本批满足以下任一条件时，`complete_task(taskId)` 可以执行：
   - 本批有用户亲自发的受信任消息（与现状相同）；
   - 本批有该 `taskId` 自己的受信任 `task_report`。

   定时器触发的轮次仍然一律禁止结单。一个 `task_report` 只授权结它自己那一单，不能顺带结别的任务。

4. **MCP 派出的任务（`via: "mcp"`）不变。** 它们不唤醒 `domo`，没有人替它们判断，仍由发起方的 MCP 客户端或用户结单。

5. **人对结单保留完整否决权。** 用户在 Chat、Tasks 或 Inbox 对任何 `completed` 任务提意见，`domo` 会照常 `append_task` 续跑。客户端的 `Complete`（Inbox 卡、Tasks 卡、Chat 交付气泡）继续服务被升级的任务。

## Alternatives

- **维持「只有人能结单」**：最保守，但正是现在的问题所在：人工确认的成本远高于它防住的风险。
- **teammate 在 `submit_for_review` 里自报 `done` 或 `needsReview`**：实现最简单，但这是自己判自己，而且 teammate 看不到用户在前厅说过的偏好，比如「这一单我要亲自看」。可以作为给 `domo` 的输入信号，以后再加，不作为决定方。
- **引入独立 verifier 角色**：早期设计里有过，后来移除了（`docs/spec.md` 开篇「不再维护 `verifier`」，Agents 页「无 `Verifier`」）。`domo` 本来就读每份 `task_report`，再多一个角色只会增加编排成本，判断质量也不会更好。
- **超时自动结单**（`in_review` 若干小时无人理就结单）：不看交付内容，只看时间，该升级的也会被静默结单，不可取。

## Consequences

- **Inbox 和 `in_review` 回归本义**：留在 `in_review` 的只有 `domo` 认为需要你的单，而且 `domo` 给出了原因。#150 让 Inbox 卡一直留到处理完，这条语义因此更有分量。
- **结单会出现在没有人在场的轮次里**：`Done · <title>` notice 照常写入 feed。用户回来后从 Chat 气泡看到结果，有异议直接回复续跑。
- **新的信任面**：`task_report` 的摘要由 teammate 撰写，理论上可能写出诱导 `domo` 结单的内容。接受这个风险的理由有三：结单可撤回；授权只覆盖这一单；对外和不可逆的动作本来就要升级。
- **文档与不变量同步**：AGENTS.md §4「仅用户本人可……验收结单」、`docs/spec.md` A6–A7 与 Inbox 描述、README「设计要点」、`docs/protocol.md` 中 `complete_task` 的说明都要改成本 ADR 的规则。
- **测试**：daemon 侧用脚本模型覆盖三条路径：`task_report` 轮次结本单成功；`task_report` 轮次结别的单被拒；定时器轮次结单被拒。

## Open questions

- 升级原因要不要结构化（比如 `TaskView.reviewReason`），让 Inbox 卡直接显示「为什么要你看」？首期先只写在 `domo` 的 `notify` 里。
- 要不要给用户一个「这类任务一律给我看」的长期偏好，比如按 teammate 或按仓库区分？首期靠派单时说一句，再加上 `domo` 的长期记忆。
