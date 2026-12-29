# allbots

**给一个目标，让一位 AI 项目经理拆任务，让你已经在用的 AI 工具分工完成。**

allbots 是一个本地运行的多 Agent 项目调度器。它借鉴类似 Grok Bot 的「经理拆解 → 多 Agent 并行 → 汇总复核」协作方式，但并非 Grok 官方产品，也不要求接入 Grok。重点是把不同 AI 应用里的能力接到同一张任务单上，而不是把任务锁在一个模型或一段聊天里。

[English](README.en.md) · [项目经理使用说明](skills/project-manager/usage.md) · [WorkBuddy 接入](docs/workbuddy-project.md) · [上游与许可](#来源与许可)

## 它有什么用？

- **跨 App 分工。** 可以把通过接入检查的模型设为经理，并把子任务交给其他已配置的执行器。例如让 Codex 整理目标与验收标准，让 Antigravity 或 WorkBuddy 起草不同模块，再由经理汇总。支持的是具体适配器和官方入口，不是任意桌面软件或一键共享登录。
- **按依赖并行，不靠来回复制。** 任务可声明前置依赖、允许使用的路线和负责的输出；互不依赖的任务可同时派出，有依赖的任务等前置结果。
- **预算能看清。** 同一个订阅下的多条模型路线可以共用调用预算池。规划、执行、失败重试与模型复核都计入调度账本。计数是 CLI 启动次数，不等于厂商的 Token 或实际扣费。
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

## 首版验证与限制

当前公开版为预览。Windows 类型检查通过，项目经理 / Gmail / WorkBuddy 定向测试 11/12 通过；两次运行都未通过「到期停止模型且不重复发起」这条 Windows 测试。它不代表线上已发生重复执行，但在修复和复测前，不要依赖该行为无人值守运行长任务。

## 来源与许可

allbots 是站在 **数字生命卡兹克（KKKKhazix）** 的 [agent-autoloop](https://github.com/KKKKhazix/agent-autoloop) 及其[同名原始 Skill](https://github.com/KKKKhazix/agent-autoloop/tree/dd4187a/skills/agent-autoloop) 上的独立扩展，基于上游提交 [`dd4187a`](https://github.com/KKKKhazix/agent-autoloop/commit/dd4187a)。上游提供事件调度、运行回执、暂停等待和会话恢复等底座；allbots 的主要扩展是可指定经理的跨 App 项目流程、多模型并行、共享预算和集中验收。

仓库保留上游版权声明与 [MIT 许可证](LICENSE)。项目名称及第三方服务名称只用于说明，不表示官方合作或背书。

需要多个 Agent 修改同一 Git 仓库时，可在可信规则中设置 `isolation: "worktree"`。每轮在独立 Git 工作树和分支运行；默认不自动合并或推送。它不是安全沙箱，仍须配置适当的 Agent 权限。详见[协议](docs/protocol.md#independent-working-copies)。

项目经理模式可由负责人[指定固定提交和允许改代码的任务](skills/project-manager/usage.md#project-coding-worktrees)。项目进度列出每次尝试的工作树供核查；其他任务和经理回合仍只读。
