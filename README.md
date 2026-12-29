# allbots

**给一个目标，让 AI 项目经理组织你已经在用的 AI 应用，一起完成一个持续推进的项目。**

allbots 是一个本地运行的跨 App 多 Agent 项目调度器。它借鉴类似 Grok Bot 的「经理拆解 → 多 Agent 并行 → 汇总复核」协作方式，但并非 Grok 官方产品，也不需要 Grok。它的核心不是提供更多模型，也不是把同一句提示词广播给几个聊天机器人，而是让用户已经登录、明确授权的不同 Agent CLI 围绕**同一目标、任务依赖、预算、项目记忆和验收证据**协作。

[English overview](README.en.md) · [项目经理使用说明](skills/project-manager/usage.md) · [已知局限](docs/known-issues.md) · [上游与许可](#来源与许可)

## 为什么需要 allbots？

假设你同时用 Codex、Claude Code、Antigravity 和 WorkBuddy。做一个有前后依赖的复杂项目时，通常要自己在不同 App 之间搬运上下文、分派任务、追问进度、处理失败、合并成果和检查遗漏。allbots 尝试把这些工作变成一个可以检查、暂停、恢复和重新验收的项目流程。

- **跨 App 协作，而不是绑定一家模型。** 负责人选择经理、执行路线和独立复核路线；实际可用的工具、模型、账号和权限以每条登记路线及本机检查为准。各 Agent 在不同回合承担不同职责，不共享桌面登录会话。
- **目标驱动，按 DAG 并行。** 经理可以在负责人事先批准的任务数、路线和预算边界内拆解目标。无前置依赖的任务同时推进，有依赖的任务等待前置产物通过检查。需求版本、输出归属和验收条件统一记录。
- **协作写代码时有物理隔离。** 多 Agent 可以从同一个固定 Git 提交出发，在各自的工作树和分支内修改代码，即使同时编辑同一个文件也不会直接覆盖彼此的工作副本。负责人组织集成，独立复核读真实差异和真实组合测试证据。
- **进展与上下文能接续。** Agent 不必共享完整聊天；交接包、原文索引和可选的版本化项目记忆帮助后续任务找到前置产物、责任人、决策、错误和已验收证据。负责人可从 CLI 或经授权的 Gmail 入口查看并补充想法。
- **预算、异常与交付都有记录。** 规划、执行、重试、故障诊断和复核都受项目账本控制。失败任务不必拖停无关任务；未确定终态的尝试不会被盲目重发。交付需要通过配置的检查和验收门槛。

例如，做一项软件改造，可以让经理明确接口和验收标准，让两条已授权编码路线并行实现不同模块（各自 Git worktree），让另一条不参与生产的路线检查真实源码差异、独立集成分支的测试日志和最终产物。中途提出一个新想法后，经理可以分析它影响哪些任务，而不用把整个项目从头启动。对于调研和报告任务，多个 Agent 则可各自完成资料分析，后续汇总者按授权读取已验收的原文证据。是否采用某个 App 或模型，由负责人选择，而不是由这个例子指定。

## 一个项目如何工作？

```mermaid
flowchart TD
    O[负责人: 目标 / 验收 / 经理 / 预算] --> A[确认一次规划的授权哈希]
    A --> M[经理: 候选 DAG 与预算]
    M --> C[确认候选方案的准确版本]
    C --> T1[执行 Agent A]
    C --> T2[执行 Agent B]
    T1 --> T3[依赖任务 / 汇总]
    T2 --> T3
    T3 --> R[输出检查 / 可选独立复核]
    R --> H[人工验收 / 导出]
    I[CLI 或授权 Gmail: 新想法 / 定向建议] --> Q[经理分析 / 有界调度 / 精确决策]
    Q --> T3
```

### 1. 从目标开始，而不是先手写所有任务

使用 `project-manager` Skill 或 `project draft`，先回答四个问题：**目标是什么、如何验收、谁担任经理、允许多少预算**。已有任务单的负责人也可以继续使用原有的手工 `prepare` 流程。

自动拆分时，负责人先准备结构化 owner envelope（登记的 routes、pools、任务数上限、单任务调用上限及可选授权），`goal-prepare` 生成不耗模型调用的授权哈希；负责人确认后 `goal-plan` 才消耗一次经理规划调用。经理只提出候选 DAG、已登记路线上的分派、输出验证和预算建议，不能自行增设账号、程序、编辑权限或额度。负责人核对完整候选方案并确认另一个准确的 proposal hash；确认不会再次调用经理规划。已消费或待确认的旧授权不能被悄悄重放。详见[目标驱动规划](docs/goal-proposals.md)。

### 2. 按任务依赖并行执行，并隔离编码工作副本

调度器检查依赖版本、任务允许路线、调用/Token 预算、并发槽和回执队列，再领取可运行任务。配置与运行期修改都会检查 DAG、缺失依赖及输出归属，不因一个独立任务失败停止其他无关工作。

普通任务返回文本产物，按 `contains`、`excludes`、`firstLine`、`equals` 等机器规则检查。编码项目由负责人在 `workspace` 固定仓库、完整 base commit 和允许编辑的任务；每次新尝试使用独立 Git 工作树及分支，经理、诊断、复核和其他任务不自动获得编辑权限。新尝试从固定基线出发，不继承上一尝试未集成的改动；依赖传递不等于自动合并 Git 分支。

工作树不是 OS 安全沙箱，Git 对象、配置和引用仍可能共享，绝对路径与其他操作系统权限需要额外限制。只使用可信仓库及本机配置。详见[项目编码工作树](skills/project-manager/usage.md#project-coding-worktrees)。

### 3. 长上下文交接和可选共享项目记忆

常规 DAG 交接包含任务目标、输入、依赖版本、验收结果、产物摘录/索引和必要的分派报告。对可读取文件的路线，超过 8,000 字符的长原文保存为带 SHA-256、字节/行数和分层索引的 UTF-8 文件；索引过长可进一步分页。WorkBuddy 的工具关闭，保留完整提示词，超长时经 stdin 传递；通用 `command` 路线普通任务保留有界交接包。独立复核必须有完整证据，不能以截断的摘录冒充原文。

`memorySharing` 默认关闭。负责人启用后，项目可维护可查历史版本的结构化快照，记录目标、任务版本、分工、依赖、尝试状态、故障、决策和已验收产物的精确索引（含来源与哈希），而不是广播完整聊天、密钥或私有推理。

- `readers` 精确指定能够读取其他哪些任务的已验收原文；源码另需 `source: true`。通过任务尝试级授权的本地只读接口按名称、版本和哈希查询，不是任意目录/文件系统访问，读取结果有审计记录。
- 可另行授权 `summaries: true`，共享少量真正来自已验收产物的短摘录。每份终态最多 4 条，每条 16–240 个 Unicode 字符（更短文件须全文），绑定产物和摘录 SHA-256，省略不安全、过期或来源不明的内容；整份快照最多 64 KiB，并标明省略数量。摘录证明来自哪份文件，不证明该文件内结论的事实正确性。

详细的权限、撤销、快照和读取命令见[共享项目记忆与审计](docs/project-memory.md)。真实厂商能否使用所提供的本地读取入口仍需单独验证。

### 4. 工作进行中，负责人仍能提出新想法

通过已认证的项目入口提交 `kind: "idea"`，经理在原项目额度内做一次有界分析，可提出独立新任务、既有任务修订、冲突方案或仅记录建议。直接向某个执行者提交 `mode: "suggestion"` 的想法（Gmail 中为 `suggest`）时，绑定的是**准确任务版本和尝试**，不是把一条新消息广播给整个团队。

只在有读取条件的当前尝试上提供建议入口，否则保存到安全执行节点；提供读取机会不代表厂商模型实际看到或采纳，也不是实时热切换会话。经理提议变更需求或解决冲突时，负责人查看完整方案，再通过认证的 `idea-decision` 输入选择当前 `@idea:n`、精确 SHA-256 和一个明确选项；只冻结受影响任务及其依赖链的后续派发，无关任务继续。旧尝试的回执不冒充新版产物，未决想法会暂缓最终复核/验收。

负责人可通过 `dynamicIntent.autoAdd` 事先授权少量互不依赖的**文本输出**任务，限制登记路线、任务数、单任务调用数和总调用数；仍受已有预算和复核预留制约。未获此权限的新增任务及既有需求变更须另行确认。动态建议不会自动赋予新任务源码编辑权限，也不会由 Agent 自由拆分出无限任务。

详见[动态协作与冲突处理](docs/dynamic-collaboration.md)及 [Gmail 动态想法入口](docs/project-idea-gmail.md)。

### 5. 可选模型路线选择与失败恢复

默认遵循负责人登记的派单路线。显式启用 `modelRouting` 后，可给合适的已登记 App / 模型 / effort 组合设允许列表、质量门槛、实际测量样本要求及延迟、Token、调用次数的权重。可锁定具体路线或模型；负责人提供的先验估计必须与实际测量区分。路由器基于已取得的有效能力/认证证据、相容任务的验收/失败记录、用量与剩余额度比较**下一次**尝试，不把目录中的模型名字当作可用证明，也不会编造质量或费用。

技术失败或超时只有在旧尝试权威结算后，才可能走符合质量、权限和预算的新路线。已有执行中的模型不会被程序偷偷切换，待确认尝试不能重复派发。权限、环境与其他阻塞仍交给经理或负责人。`model-refresh` 检查路线、`model-route` 查询候选及原因、经认证的 `project input` 可提交 `kind: "route-next"` 请求下一次尝试。详见[证据驱动的模型路由](docs/model-routing.md)。

### 6. 真的完成了，才进入交付

已开启 `finalReview` 时，默认可由经理做最终复核；配置独立的 `reviewRoute` 则由不承担生产任务、不同于经理的独立路线复核，并为复核预留预算。独立复核必须用原始证据中的准确摘录覆盖每个当前验收的输出。不同路线 ID 和执行回合不保证不同厂商、账号、基础模型或语义正确性。

编码项目可进一步开启 `sourceReview: true`（同时要求 `workspace`、`finalReview`、独立复核和人工验收）：负责人手工在同一仓库另一份干净、已登记的集成 Git worktree 里审查并组合改动，解决冲突，提交目标代码和已跟踪的 Node 测试文件。再使用 `project code-validate` 明确授权本机运行该测试；调度器记录真实退出状态、stdout/stderr、集成差异和源码哈希，不拿模型自述替代测试。测试代码以本机负责人的权限执行，不在安全沙箱内，必须先审查它。独立复核读取真实源码、集成差异及验证记录；任何绑定的证据改变都会使旧验收失效。

详见[独立项目复核](docs/independent-review.md)和[源码与真实集成测试验收](docs/source-review.md)。allbots 不自动合并、推送或删除工作树，也不把文本导出当作 Git 源码发布。`project export` 导出已通过配置门槛的文本交付物。

## 支持哪些接入？

| 接入 | 当前方式 | 边界 |
| --- | --- | --- |
| OpenAI Codex | 官方 Codex CLI，可作经理或执行者 | 用户自行登录；模型、effort 和权限须以实际本机证据为准 |
| Claude Code | 已登记的 Claude Code CLI 适配器 | 可用模式受账号与配置约束；须单独验证真实厂商回执 |
| Google Antigravity | 已获授权的官方 `agy` CLI | 不操作桌面 App；目录能列模型不代表订阅和运行能力通过验证 |
| Tencent WorkBuddy / CodeBuddy | 官方本地 CLI，按具体模型 ID 建路线 | WorkBuddy 禁用工具，不作为编码 worktree 路线；不读取桌面登录或借用密钥 |
| 通用 `command` / 其他上游适配器 | 自定义 CLI 或上游已有 Agent 协议 | 适合本地夹具与扩展；不能假定具备所有项目经理能力或安全编辑权限 |
| Gmail | 可选项目进度、提问、审批和想法入口 | 需自己配置 Gmail API/OAuth，默认关闭，仅接受已绑定的账号发给自己的线程消息 |

这里的“支持”指已实现相应适配器和本地调度协议，不保证所有厂商版本、账号、模型或额度已经实测。WorkBuddy 详见[接入说明](docs/workbuddy-project.md)，其他扩展见[插件协议](docs/plugins.md)。

## 从源码开始

运行环境：Node.js 24+、Git，以及已按厂商说明登录并授权的 Agent CLI。仓库保留上游的 `agent-autoloop` 命令名和配置语义。

```bash
git clone https://github.com/morning-gong/allbots.git
cd allbots
npm ci
node bin/agent-autoloop.ts project draft my-project codex
node bin/agent-autoloop.ts project status my-project
```

在 Codex 等支持 Skill 的 App 中也可以说“用 project-manager 启动一个项目”。若需要发现 Skill，使用：

```text
node bin/agent-autoloop.ts project install-skill <App 的 skills 目录>
```

按[使用说明](skills/project-manager/usage.md)回答四问、确认结构化边界和项目方案；以下都是从同一仓库执行的 CLI 命令前缀：`node bin/agent-autoloop.ts`。

| 命令 | 用途 |
| --- | --- |
| `project capabilities <配置.json>` | 检查登记路线的本地接入能力 |
| `project goal-prepare <项目> <owner-envelope.json>` | 保存目标规划授权边界，不调用模型 |
| `project goal-plan <项目> <授权哈希>` | 按明确授权进行一次候选规划 |
| `project confirm <项目> <方案版本>` | 准确确认负责人已检查的方案 |
| `project run <项目> --watch` | 在独立终端持续调度；可在另一入口干预 |
| `project progress <项目>` / `project timeline <项目>` | 查看任务等待原因、审批、尝试状态或可核对时间线 |
| `project memory <项目>` / `project memory-audit <项目>` | 查询已启用的共享记忆及读取审计 |
| `project code-validate <项目> <owner-test-request.json>` | 负责人明确授权运行独立集成 worktree 中已跟踪的 Node 测试 |
| `project export <项目> <目录>` | 导出通过门槛的文本交付物 |

上游安装脚本和自动更新默认跟随上游发行版，不会安装本仓库的扩展；体验 allbots 请从本仓库源码启动。先用非敏感示例和较低预算验证，不要把 API Key、订阅凭据、OAuth 文件、原始会话或任务数据库提交进仓库。

## 预算、并发与中断之后

同一个订阅下的路线可填写相同 `pool` 共享调用上限，记录 `reserved`（已保留未结算）与 `spent`（已确认启动的尝试）。一次规划、执行、失败后的再启动、经理诊断、答疑和复核都记入项目账本。默认并发槽为 2，可配置；并行还受待交回执队列约束。

可选 `tokenBudgets` 为每个共享池增加 Token 预留与限额。可信完整用量按实际记录，缓存输入不双计；缺失或部分用量不会填成零，预算计算至少保留相应估计。供应方报告的美元费用是账本证据，不等于订阅扣费；`cashBudget` 当前只支持 `0` 或省略，并不保证真实 CLI 不消耗用户订阅或产生费用。调用数是本机启动次数，不是厂商内部调用次数；Token 预留也非供应方硬性的单次上限。预算不足会进入审批或保留硬上限，而不继续无限派发。

执行器遇到超时、错误、依赖缺失、环境权限或主动 `blocked` JSON 时，形成结构化故障事件。非直接执行项目的 `@triage` 经理回合可以提出同路线带改变重试、换到已允许的路线或转人工；`direct: true` 默认人工处理，可明确开启 `directTriage: true` 让同一任务每版最多一次有界诊断。无效经理决定回退人工，不反复空转。多任务同时故障时逐项处理；无关任务继续。

例如，执行者被权限阻塞时可明确报告，而不是伪造交付：

```json
{"blocked":true,"kind":"permission","report":"卡点","tried":"已尝试动作","suggest":"建议处理"}
```

调度器依靠持久回执、attempt/run 及任务版本恢复工作。未确定终态的 `unknown` 先核对已有权威终态、完整有界日志或可信退出失败证据；仍无法确定时保留原尝试和预算，不盲目重启。负责人核查原会话后可 `reconcile`。Windows 本地进程树监督负责到期收尾，但真实厂商服务端是否停止计算须另有证据。见[恢复与调度说明](skills/project-manager/usage.md)及 [Windows CLI 验证边界](docs/windows-cli-validation.md)。

## 架构与验证范围

- `kernel/`：事件、规则和状态。`host/` / `worker/`：进程监督、回执和结算。
- `plugins/project-manager/`：项目 DAG、需求/尝试版本、路由、预算、审批、记忆和验收。
- `plugins/<provider>/`：各 Agent 适配器。`skills/project-manager/`：可导入的项目交互流程。
- 项目持久状态位于 `AGENT_AUTOLOOP_HOME/projects/<编号>/project.db`，应作为私人本地资料保护。Gmail 只是可选入口，不是运行依赖。

已有 Windows 和 Linux 的离线专项验证使用本地厂商 CLI 替身，覆盖实际调度、持久回执、Git 隔离/集成、本地 Node 测试、预算与认证入口等相关流程；不能据此宣称已经通过全部真实厂商验收、真实模型并发/effort、订阅剩余额度或准确现金账单。Windows 离线进程树停止和超长内容传输亦不等价于真实服务端取消验证。真实 CLI、模型、权限或用量不可核实时，应如实标为阻塞或未知。[Windows 验收指南](docs/windows-cli-validation.md)区分了这两类验证；其他持续边界见[已知局限](docs/known-issues.md)。

## 来源与许可

allbots 是站在 **数字生命卡兹克（KKKKhazix）** 的 [agent-autoloop](https://github.com/KKKKhazix/agent-autoloop) 及其[同名原始 Skill](https://github.com/KKKKhazix/agent-autoloop/tree/dd4187a/skills/agent-autoloop) 上的独立扩展，基于上游提交 [`dd4187a`](https://github.com/KKKKhazix/agent-autoloop/commit/dd4187a)。上游提供事件调度、运行回执、暂停等待和会话恢复等底座；allbots 的主要扩展是负责人可指定经理的跨 App 项目协作、多 Agent 任务编排、共享预算、证据交接与集中验收。

仓库保留上游版权声明与 [MIT 许可证](LICENSE)。项目名称及第三方服务名称只用于说明，不表示官方合作或背书。

上游兼容的通用工作轮次仍可在可信规则中设置 `isolation: "worktree"`；与上文项目经理的 `workspace` 是不同入口。详见[协议](docs/protocol.md#independent-working-copies)。默认不自动合并或推送，也不提供 OS 沙箱级安全承诺。
