# allbots

**给一个目标，让一位 AI 项目经理拆任务，让你已经在用的 AI 工具分工完成。**

allbots 是一个本地运行的多 Agent 项目调度器。它借鉴类似 Grok Bot 的「经理拆解 → 多 Agent 并行 → 汇总复核」协作方式，但并非 Grok 官方产品，也不要求接入 Grok。重点是把不同 AI 应用里的能力接到同一张任务单上，而不是把任务锁在一个模型或一段聊天里。

[English](README.en.md) · [项目经理使用说明](skills/project-manager/usage.md) · [WorkBuddy 接入](docs/workbuddy-project.md) · [已知局限](docs/known-issues.md) · [上游与许可](#来源与许可)

## 它有什么用？

- **跨 App 分工。** 可以把通过接入检查的模型设为经理，并把子任务交给其他已配置的执行器。例如让 Codex 整理目标与验收标准，让 Antigravity 或 WorkBuddy 起草不同模块，再由经理汇总。支持的是具体适配器和官方入口，不是任意桌面软件或一键共享登录。
- **按依赖并行，不靠来回复制。** 任务可声明前置依赖、允许使用的路线和负责的输出；互不依赖的任务可同时派出，有依赖的任务等前置结果。配置阶段会拒绝循环依赖和未登记依赖。
- **预算能看清。** 同一个订阅下的多条模型路线可以共用调用预算池。规划、执行、失败重试、经理故障决策与模型复核都计入调度账本。计数是 CLI 启动次数，不等于厂商的 Token 或实际扣费。
- **关键步骤有人把关。** 先确认目标、验收、经理和预算，再启动；输出可按文件和内容规则验收，支持经理复核和人工验收。任务可暂停、改优先级、换路线或带条件重试。
- **中断后继续，有据可查。** 版本、尝试和回执分别记录，避免重复接受旧结果。可以从命令行查状态，也可以自愿配置 Gmail，在绑定的邮件线程里看进度、问经理或回复审批。

## 支持哪些接入？

| 接入 | 当前方式 | 边界 |
| --- | --- | --- |
| OpenAI Codex | 官方 Codex CLI；可用作经理或执行者 | 用户自行登录；模型和权限取决于本机配置 |
| Google Antigravity | 已授权的官方 `agy` CLI | 按启动检查确认模型；不是自动控制桌面应用 |
| Tencent WorkBuddy / CodeBuddy | 官方本地 CLI，按模型 ID 建路线 | 不读取桌面登录会话或借用密钥；实际模型和并发取决于账号 |
| Claude Code / 其他适配器 | 继承上游的 Agent 入口和通用协议 | 不代表所有入口都通过 allbots 项目经理端到端验收 |
| Gmail | 可选的项目进度与审批入口 | 需自己配置 Gmail API 和 OAuth，默认不开启 |

**此前 WorkBuddy 本机试验**：单批 18 条显式模型路线收回 18 份结果，观察到本机峰值同时运行 11 路。它是一次环境特定的试验，不是所有账号可用模型数、服务端并发或费用的承诺。

## 从源码开始

运行环境：Node.js 24+、Git，以及已按厂商说明登录的 Agent CLI。首版保留上游的 `agent-autoloop` 命令名和配置语义；本仓库的项目入口如下。

```bash
git clone https://github.com/morning-gong/allbots.git
cd allbots
npm ci
node bin/agent-autoloop.ts project draft my-project codex
node bin/agent-autoloop.ts project status my-project
```

准备实际项目之前，先阅读[项目经理使用说明](skills/project-manager/usage.md)。它包含上手示例、能力检查、修订确认、派单、回收、超时恢复和 Gmail 授权。上游的安装脚本和自动更新默认跟随上游发行版，不会安装本仓库的扩展；体验 allbots 请从本仓库源码启动。

先用非敏感示例和低上限的小任务验证。加入真实资料前，确认每个执行器允许访问的目录与其服务的数据政策；不要把 API 密钥、订阅凭据、OAuth 文件、对话或任务数据库提交进仓库。

## 架构

`kernel/` 负责事件、规则和状态；`host/` 与 `worker/` 管理进程和回执；`plugins/project-manager/` 保存项目任务、路线、额度与验收；各家 Agent 经 `plugins/<provider>/` 接入；`skills/project-manager/` 提供可导入的交互流程。Gmail 是可选入口，不是运行依赖。

项目经理自己的状态在 `AGENT_AUTOLOOP_HOME/projects/<编号>/project.db`。调度顺序是：

1. 经理规划 `@plan`：为每张任务单指定一条已登记路线。
2. 按 DAG 领取已就绪任务：依赖已验收、未暂停、未失败、预算足够、未超过版本调用上限。
3. 执行器交付文件，本地按 `contains` / `excludes` / `firstLine` / `equals` 验收。
4. 全部任务通过后，按配置做联合检查、经理复核 `@review` 和人工验收。

`project status` / `project progress` 会给出每张任务的等待原因，以及 `dispatch.ready`、`dispatch.stalled` 和未关闭的故障事件。

## 跨模型上下文衔接

下游执行器不会拿到整段上游对话。领取任务时，调度器按 DAG 依赖注入一份结构化交接包：

- 本任务输入、可复用产物和上一版产物
- 前置任务的版本、路线、派单理由、是否验收通过、执行报告
- 前置文件的字节数、验收结论和摘录；支持读取文件的路线会以 SHA-256 索引超长原文，WorkBuddy 则通过完整提示词（超长时经 stdin）传输。通用 command 路线保留 8000 字符的有界交接包
- 经理规划报告和各任务分派结果

经理复核拿到的是各任务摘要、交付文件或原文索引和未关闭故障，而不是把所有历史尝试原文拼进提示词。这样后续模型能看到上游结论和关键决策，又不会把长对话整段复制下去。

## 执行器故障回传经理

执行器或适配器如果报错、缺依赖、权限或环境受限、超时、验收失败，或主动返回阻塞 JSON，调度器会记下结构化事件：错误类型、卡点、已尝试动作和建议处理方式。非直接执行的项目里，经理会收到 `@triage` 回合，并据此：

- `retry`：同一路线带改变重试
- `reroute`：改派到任务允许的其他路线
- `human`：停止自动处理，交给负责人审批

经理若给出无法执行的决定，调度器会回退到人工审批，而不是反复空转。直接执行模式没有独立经理回合，失败会直接进入人工质量审批。

执行器阻塞时应返回：

```json
{"blocked":true,"kind":"permission","report":"卡点","tried":"已尝试动作","suggest":"建议处理"}
```

## 防卡死与防抑制派单

- 配置阶段拒绝循环依赖和缺失依赖，避免 DAG 死锁。
- 已就绪且预算、槽位允许的任务优先于经理提问和故障决策，避免经理反复规划却不派单。
- 一张任务失败时，其他无依赖任务继续派发。
- 执行超时会停止该回合，并留下单次尝试记录；超时原因会进入故障事件。
- 质量审批选择 `revise` 后，规划失败会重新进入规划，任务失败会在未达调用上限时重新进入可派发状态。
- `project progress` 会写明等待依赖、等待经理处理故障、预算审批、超时或执行待确认等原因。没有可运行任务且项目未完成时，`dispatch.stalled` 为 true。

## 预算池与调度账本

`pools` 是共享调用上限。同一 `pool` 的路线共用一本账。账本区分：

- `reserved`：已领取尚未结算的尝试
- `spent`：已结束且确认启动过的尝试
- 供应方报告的 Token / 费用；未报告则保持未知

预算不够时，调度器不会偷偷超发，而是创建预算审批。开启最终复核时，若经理与任务共用一池，派发任务会为复核预留 1 次调用。

## 适配器入口

项目路线通过 `use` 选择适配器，例如 `codex`、`antigravity`、`workbuddy`、`command`。`project capabilities` 和 `confirm` 会做登录或模型列表检查。WorkBuddy 必须指定具体模型，不能使用 Auto。通用 `command` 路线适合本地夹具和自定义 CLI，提示词可用 `{prompt}` 传入。

## 已知局限

当前仍保留的边界写在 [docs/known-issues.md](docs/known-issues.md)，包括：无可靠终态证据的待确认执行不会自动重派、直接执行模式需启用 directTriage 才有经理故障回合、通用 command 路线的交接包有长度限制、Windows 真实厂商 CLI 仍需实机复测。

## 来源与许可

allbots 是站在 **数字生命卡兹克（KKKKhazix）** 的 [agent-autoloop](https://github.com/KKKKhazix/agent-autoloop) 及其[同名原始 Skill](https://github.com/KKKKhazix/agent-autoloop/tree/dd4187a/skills/agent-autoloop) 上的独立扩展，基于上游提交 [`dd4187a`](https://github.com/KKKKhazix/agent-autoloop/commit/dd4187a)。上游提供事件调度、运行回执、暂停等待和会话恢复等底座；allbots 的主要扩展是可指定经理的跨 App 项目流程、多模型并行、共享预算和集中验收。

仓库保留上游版权声明与 [MIT 许可证](LICENSE)。项目名称及第三方服务名称只用于说明，不表示官方合作或背书。

需要多个 Agent 修改同一 Git 仓库时，可在可信规则中设置 `isolation: "worktree"`。每轮在独立 Git 工作树和分支运行；默认不自动合并或推送。它不是安全沙箱，仍须配置适当的 Agent 权限。详见[协议](docs/protocol.md#independent-working-copies)。

项目经理模式可由负责人[指定固定提交和允许改代码的任务](skills/project-manager/usage.md#project-coding-worktrees)。项目进度列出每次尝试的工作树供核查；其他任务和经理回合仍只读。
