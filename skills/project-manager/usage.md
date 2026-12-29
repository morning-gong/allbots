# 项目经理使用说明

## 调用 Skill

在 Codex 对话中说“用 project-manager 启动一个项目”。Skill 建立草稿后会问目标、验收、经理和预算。收到答案后回显具体方案，等你确认该版本再派单。需要在新对话中通过 `$project-manager` 发现它时，将 Skill 安装到目标 App 已支持的 skills 目录：

```powershell
node bin/agent-autoloop.ts project install-skill <App的skills目录>
```

App 读取 Skill 后，在 agent-autoloop 源码目录运行 CLI。项目状态与 Skill 安装位置相互独立。

## 启动（手工任务单）

在 agent-autoloop 源码目录使用 Node 24 或以上：

```powershell
$env:AGENT_AUTOLOOP_HOME = Join-Path $HOME '.allbots-data'
node bin/agent-autoloop.ts project draft library-drill codex
node bin/agent-autoloop.ts project capabilities skills/project-manager/example.json
node bin/agent-autoloop.ts project answer library-drill goal ./goal.txt
node bin/agent-autoloop.ts project answer library-drill acceptance ./acceptance.txt
node bin/agent-autoloop.ts project answer library-drill manager ./manager.txt
node bin/agent-autoloop.ts project answer library-drill budget ./budget.txt
node bin/agent-autoloop.ts project prepare library-drill ./library-drill-config.json
node bin/agent-autoloop.ts project confirm library-drill <revision>
node bin/agent-autoloop.ts project run library-drill
node bin/agent-autoloop.ts project status library-drill
```

`draft` 返回需要你回答的四个问题。每答一项，用 `answer` 保存 UTF-8 文本。回来时用 `status` 继续未答项。四项答齐后，若已准备好任务单，将答案按样例写入配置，再运行 `prepare`。若希望经理自动拆任务，请用本文下方的[目标驱动规划](#goal-first-bounded-planning-and-code-review)，先明确授权一次规划，再另行确认候选 DAG。手工方案首次确认列出全部内容，后续只列变化。核对终端列出的方案并把返回的 `revision` 填给 `confirm`。再次运行 `prepare` 会生成当前方案的确认编号。旧编号不能确认改过的方案。等待期间用 `status` 查看草稿或待确认方案。手工任务单的自动化仍可用原来的 `project start <项目> <已确认配置.json> <入口>`，不能用它绕过已消费的目标规划授权。

Codex 启动入口可用 PATH 上的 `codex.exe`、配置中的绝对 `program` 路径，或当前 Codex 桌面会话提供的 CLI 路径。Antigravity 使用已登录的 `agy`。模型选择将 `manager` 指向 `routes` 的路线编号。可用模型先看 `agy models`，启动检查会核对所指定的 Antigravity 模型。调用上限写在 `pools`，共用订阅额度的路线填写同一个 `pool`。测试版的预算只支持 `cashBudget: 0`。用量字段里的 `null` 代表供应方未提供。调用计数是本机 Agent CLI 的启动尝试，供应方内部的请求、缓存和订阅扣减可能采用不同的口径。经理规划、最终模型复核、尝试失败后的再次启动都使用同一账本。

任务单的 `outputs` 同时限定文件归属和验证方式，支持 `contains`、`excludes`、`firstLine` 和 `equals`。联合验收可检查多个文件的固定内容，`finalReview` 启用模型复核并预留一次调用；默认由经理复核，也可配置独立的 `reviewRoute`，要求真实原文证据覆盖当前产物。`humanAcceptance` 提交人工验收。现有项目数据库和调度进程文件位于 `AGENT_AUTOLOOP_HOME/projects/<编号>`。Worker 终态输出由项目落账后才释放。同一尝试的迟到回执不会重复结算或合入。一次运行遇到新审批、任务暂停或执行待确认，其他可运行任务继续。参见[独立复核](../../docs/independent-review.md)。

## Gmail 会话

每个项目绑定一个自己的 Gmail 邮箱和一个邮件会话。使用 Gmail 网页或手机 App 回复同一线程。通道只接受绑定账号从 Gmail「已发送」发往自己的邮件，并按 Gmail 消息编号去重。进度、审批和经理答复都发回这个线程。

### 授权与启动

在 Google Cloud 项目启用 Gmail API，创建 OAuth **桌面应用**客户端并下载 JSON。如果同意屏幕处于测试状态，把使用的 Gmail 加为测试用户。终端在同一台电脑运行，按提示在浏览器完成授权。客户端 JSON 和授权凭据保存在本机，不进项目配置和聊天。电脑上的后台需要这套 OAuth 授权，Codex 对话中的 Gmail 连接是另一个授权入口。

```powershell
node bin/agent-autoloop.ts project gmail login 'D:/path/to/client_secret.json'
node bin/agent-autoloop.ts project gmail check
node bin/agent-autoloop.ts project gmail open library-drill
node bin/agent-autoloop.ts project gmail watch library-drill
```

`open` 向授权邮箱自己发送项目欢迎邮件。该命令将 Gmail 登记为项目入口。此后 `watch` 同时处理项目任务和邮件，一般每 15 秒检查一次邮箱。需要单次检查时使用 `project gmail sync library-drill`。关闭电脑上的监听后可以重新启动，原邮件会话和处理记录会保留。

### 邮件回复

| 回复正文 | 结果 |
| --- | --- |
| `状态` 或 `进度` | 程序直接回报各任务和等待原因，使用零模型调用。 |
| `问 还有哪些验收风险？` | 指定的经理模型答复，使用同项目预算池。普通提问也会交给经理。 |
| `审批 3 increase` | 使用进度邮件里的审批编号和选项。 |
| 第一行 `修改 checkin 1`，后续正文为修订 JSON | 使用当前任务版本。JSON 格式与本说明中的 `patch` 一致，旧版本进入冲突审批。 |
| `idea <想法>` | 在项目额度内请求经理分析新想法。 |
| `suggest <任务编号> <当前版本> <建议>` | 保存针对准确任务版本的建议，不保证运行中的模型已读取。 |
| `idea-decision <@idea:n> <准确提案SHA256> <选项>` | 从当前进度复制允许邮件回复的完整决策命令；先用本地 `status` 检查完整提案，普通审批不能代替此项。编码新增只能本机 `idea-code-adopt` 授权，邮件可关闭但不能采纳。 |

在修改、审批选项或任务状态出现实质变化时，监听器发送进度摘要。回复正文放在引用历史上方，引用历史和转发内容不产生新授权。普通提问与动态想法是独立入口；项目修改由命令解析和版本检查处理。发送回执丢失时，程序先用固定邮件编号在「已发送」核查，待核实的邮件在 `sync` 输出中可见。详见[Gmail 动态想法协议](../../docs/project-idea-gmail.md)。

相关官方说明：[Gmail API 发送邮件](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send) · [Google 桌面应用 OAuth](https://developers.google.com/identity/protocols/oauth2/native-app)

## 通信和等待

`project progress <项目>` 显示各任务的等待原因、依赖、审批编号、最近进展、执行期限及回执下次重试时间。经理规划、故障决策、复核和执行者交付都用独立 CLI 回合。调度器根据任务、尝试和版本匹配结果，程序自己完成轮询和回收。路线认证探测各有 20 秒上限。执行回合默认 5 分钟，可按路线设置 `timeout`（分钟）。超时先查终态证据和原会话，再结束或报告待确认。自动重送的是原回执。

下游任务收到前置依赖的结构化摘要、验收结论和产物。可读取文件的路线对超长原文建立索引，WorkBuddy 保留完整提示词并在超长时使用 stdin；通用 command 路线保留有界摘录。执行器若无法继续，应返回 `blocked` JSON，而不是假装交付成功。非直接执行项目里，这类故障会先交给经理做 `retry`、`reroute` 或提交人工；经理决定无效时再逐项进入质量审批。直接执行项目默认人工处理，显式启用 `directTriage: true` 后可为每版任务增加一次有界诊断。质量审批选择 `revise` 后，未达调用上限的失败任务会重新进入可派发状态。

项目默认有两个执行槽，`maxConcurrent` 可配置。已完成的回执独立排队，等待回写时执行槽可交给其他任务。回写失败从 0.5 秒开始退避，最高 15 秒。执行中与待交回执合计不超过槽位的两倍，达到上限时暂停新派单。一次 `project run <项目> --tick` 推进一步并返回 `queue.active`（正在执行）、`queue.receipts`（待交回执）及上限。每份待交回执还会列出尝试编号、失败原因和下次回写时间。普通 `run` 遇到仅剩退避回执或已有调度器时会返回当前状态。长期运行使用独立终端中的 `--watch`，另一入口可以同时查看状态及提交指令。

## 第二入口

先通过 `project grant` 从本机同一操作系统用户发放入口密钥。将返回值设置给那个入口的环境变量，避免把值放进提示词或项目资料。该入口通过同一 CLI 执行，有文件系统写权限的同机用户属于信任边界以内。桌面消息自动转发需要单独接好授权连接器。

```powershell
$env:AGENT_AUTOLOOP_PROJECT_TOKEN = (node --disable-warning=ExperimentalWarning bin/agent-autoloop.ts project grant library-drill antigravity).Trim()
node bin/agent-autoloop.ts project input library-drill antigravity update.json
Remove-Item Env:AGENT_AUTOLOOP_PROJECT_TOKEN
node bin/agent-autoloop.ts project run library-drill
node bin/agent-autoloop.ts project export library-drill ./library-drill-delivery
```

`update.json` 例子：

```json
{
  "id": "move-start-to-0910",
  "kind": "update",
  "task": "checkin",
  "version": 1,
  "patch": {
    "goal": "开始时间改为 09:10，其他要求沿用。",
    "outputs": [
      {"name": "checkin.txt", "firstLine": "Library outage drill", "contains": [ "09:10", "纸", "柜台负责人"], "excludes": ["09:00", "# Library outage drill", "请经理", "Codex", "Antigravity"]},
      {"name": "privacy.txt", "firstLine": "Library outage drill", "contains": [ "个人信息", "遮盖"], "excludes": ["# Library outage drill", "请经理", "Codex", "Antigravity"]}
    ]
  }
}
```

其他指令示例：

| 用途 | 指令 JSON |
| --- | --- |
| 审批 | `{"id":"approve-1","kind":"decision","approval":1,"decision":"increase"}` |
| 优先级 | `{"id":"raise","kind":"priority","task":"checkin","value":10}` |
| 暂停、恢复或取消 | `{"id":"pause","kind":"pause","task":"checkin"}`。恢复和取消分别用 `resume`、`cancel`，各用独立编号。暂停阻止新派单，取消请求停止本机进程树。 |
| 带改变的重试 | `{"id":"retry","kind":"retry","task":"checkin","value":{"route":"codex","change":"缩小任务，聚焦验收未通过的责任人和日期"}}` |
| 资料 | `{"id":"reference-a","kind":"reference","text":"供项目记录使用的引用内容"}` |

任务修订保留文件归属，增加需求版本。修改资料时同时提供 `patch.input`。要求发生语义变化但机器检查保持相同，可在 `patch.regenerate` 列出必须重做的文件。传递依赖变动会带动下游任务更新。按新检查条件复用已通过的文件，剩余部分在下次受控的派发中交付。发生版本冲突时，审批证据保留当前版本和候选修改。可在调度器执行期间提交命令。未决回执保留原尝试编号和日志路径，调度器会查看已有终态日志。仍待确认时，负责人检查原会话后用 `reconcile` 提交 `run`、`evidence` 和 `resolution`，可选 `recover` 并附原 `payload`／`session`，或 `not-executed` 并说明证据。日志目录按 `runs/<尝试编号>-1/` 查阅。

经理失败或需要更换时，提交 `{"id":"change-manager","kind":"manager","route":"agy-flash","change":"按更小的任务范围重新规划"}`。所填路线必须已登记并通过登录检查。

## Project coding worktrees

普通项目仍只交付文本。若要让执行者改同一仓库，在**负责人确认的本机项目配置**中增加下列字段。这里是配置片段：替换为实际的绝对仓库根、`git rev-parse HEAD` 返回的完整提交号、已有任务和路线编号。

```json
{
  "workspace": {
    "repository": "C:/src/my-project",
    "base": "0123456789abcdef0123456789abcdef01234567",
    "tasks": ["frontend", "backend"]
  },
  "humanAcceptance": true
}
```

- 每个列出的任务必须在自己的 `allowedRoutes` 明确列出可编辑路线。现有适配器中支持 `codex`（workspace-write）、`claude`（acceptEdits）、`antigravity`（accept-edits）；这是适配器的本地权限模式，不是对厂商订阅的实测保证。WorkBuddy 禁用工具，通用 command 不能约束编辑模式，这两种都不能用为编码路线。计划、诊断、答疑、复核，以及未列入的任务照常只读，即使与执行者共用一个路线。
- 项目状态目录放在原仓库之外。每次**新尝试**有独立的工作树和分支，始于同一固定提交，不复制原目录中未提交的改动。重启恢复同一次尝试不切换工作树；新的尝试不会继承上一轮未集成的改动。依赖传递的是验收文本，不会自动叠加 Git 改动。无法验证基线、创建或核对工作树就不启动编码 CLI，不回退到原目录。
- `project progress <项目>` 的 `worktrees` 按尝试列出 `run/task/version/path/branch/base`。`present` 只是目标位置是否还在，不表示代码已审核。任务的 `outputs` 仍是受检查的文本凭据；普通经理复核和 `project export` 不会代替源码审核，也不会导出或合并工作树。代码项目须另经人工确认。如需独立复核真实源码差异和真实集成测试，须显式启用 `sourceReview: true`、`finalReview: true`、独立 `reviewRoute` 及人工验收，从负责人控制的另一份干净集成 worktree 用 `project code-validate` 提交测试证据，见[源码复核](../../docs/source-review.md)。
- 在每个 `path` 下运行 `git status --short --untracked-files=all`、`git diff --no-ext-diff <base> --`、`git log --oneline <base>..HEAD`。逐项查看未跟踪文件（不在普通 diff 内），核对是否越出职责，再跑适当测试。确认后只提交选中的文件，按依赖顺序在单独的集成分支手动应用审核过的提交，解决同名文件冲突，并测试组合结果。之后再批准交付。程序不自动合并、推送或清理。需要清理时，在保存有用成果之后显式使用 Git 的 `worktree remove` 和 `branch -d`；不要用强制删除清掉未审改动。
- 工作树隔离普通相对路径写入，**不是安全沙箱**。Git 对象、配置和引用仍共享；绝对路径、符号链接、插件、工具和其他操作系统权限需要另行限制。只使用可信仓库、可信本机配置和愿意授予上述权限的程序，不为项目提升到 full。

## 接入下一个 App

使用 `plugins/<名字>/agent.ts` 实现已有 Worker 的命令和结果读取接口。至少要能从官方入口接收提示词、留下稳定的终态、报告真实会话编号，并区分已启动、成功和失败。复用 Worker 的进程监督和持久回执。将官方选择模型和核对订阅登录的探测接入 `plugins/project-manager/run.ts` 的 `capability`，在项目配置登记共享额度池。使用同一个入口完成选型、启动、回收、取消及重启恢复实验，确认缺失的能力仍显示未知。企业 WorkBuddy 已有订阅则先验证其官方 CLI 或已有 Agent 的 ACP 入口以及准确的模型返回，再接入项目调度。

## 复现真机检查

```powershell
node scripts/project-manager-demo.ts ./autoloop-multi --run
node scripts/project-manager-demo.ts ./autoloop-single --run --single
```

两个命令都要求新的目标目录，会消费已登录的订阅。第二入口用独立密钥重现授权提交，脚本模拟负责人批准演示的调用上限增加。调度器在 Worker 保存终态后、项目接收回执前注入失败，再重开数据库和调度器。验收结果在新目录的 `delivery` 和 `evidence.json`。

## Scheduling resilience and larger inputs

- Each project attempt uses its own working directory. Read-capable routes get content-addressed UTF-8 source files for strings over 8,000 characters, with SHA-256, byte and line counts, Markdown headings and a labelled excerpt. If the combined index is too long, the prompt points to an `allbots-context-v1` manifest. Follow `pages` by their inclusive JSON Pointer ranges (`firstKey` to `lastKey`); leaf `entries` keep the logical keys, typed values and source-file references. All child paths are relative to the manifest's directory. For final review, read every page and source file; a missing source is not evidence of acceptance. WorkBuddy remains tool-disabled and receives the full prompt, using stdin for long prompts.
- For an unknown attempt the scheduler reads at most 2 MiB of complete stdout, never a splice of a log head and tail. An explicit nonzero exit can establish failure even if stdout is unavailable or oversized. Zero or a missing exit alone cannot establish what the task returned. Without a trustworthy task response or terminal failure the original reservation stays held, without launching it again; check the original session and use manual `reconcile` if needed.
- Existing direct projects remain unchanged; opt in with `"directTriage": true`. After a failed task, one manager diagnosis per task version may prescribe a changed retry under existing task and pool limits. It cannot declare the artifact accepted, change the model, or replay an unknown attempt. If diagnosis fails, ordinary approval remains.
- Optional `"tokenBudgets": {"pool-id": {"limit": 100000, "reserve": 10000}}` adds a token reservation gate to the existing call limit. Known input + output counts are charged once; incomplete measurements retain at least the reservation estimate. Cached input is reported separately, not counted twice. Provider-reported USD is accounting evidence, not a cash charge or a spending authorization. The estimate cannot guarantee that a single launch never exceeds the token limit; subsequent launches require approval when the limit is reached.
- After initial planning, an authenticated project input with `kind: "add-task"`, a complete `task` and a registered `route` adds a task. An authenticated update may include `patch.dependencies`. The graph is validated within the state transaction, including cycles and missing dependencies; changed dependencies invalidate old outputs and downstream work. Direct mode is still single-task. This is an owner-authorized dynamic task extension, not unrestricted model-generated splitting.


### 持久化运行时间线

用 agent-autoloop project timeline <项目> 查看按 run 编号整理的当前持久化快照：任务版本、路线、依赖版本、预留/未知/终态、终态回执结果及未决审批。它不包含完整提示词、交付物或原始日志，也不启动模型、执行网络请求、补记回执或更改项目状态。预留并不等于模型正在运行；未知状态不要在无法核实原会话及终态证据时直接重派。

设计参考：[T3 Code 子代理时间轴](https://t3.codes/docs/subagents)（[MIT](https://github.com/pingdotgg/t3code)）和 [Orca 调度尝试与终态区分](https://orca.dev/docs/cli/orchestration)（[MIT](https://github.com/stablyai/orca)）。这里独立实现简化的 CLI 快照，不复制外部代码，也不声称提供实时推送、完整事件溯源或自动恢复。
## Goal-first bounded planning and code review

For projects starting with an owner goal instead of prewritten task cards, see [goal proposals](../../docs/goal-proposals.md). The owner-prepared envelope, one-shot planning authorization, and exact proposal confirmation are separate gates.

#### 同一个四问草稿自动生成 DAG

四问保存完成后，不必手工编写任务清单，也无需改项目号或入口。原手工 prepare/confirm 路径继续可用；如果选择自动拆分，执行以下流程：

1. 用 project status 查看原草稿答案。创建 owner-envelope.json，填写经负责人确认的 entries、manager、routes（实际登记的 App/模型/程序）、pools、maxTasks（1–32）、maxTaskCalls（1–8）及可选 reviewRoute、finalReview、humanAcceptance、workspace、sourceReview、tokenBudgets、memorySharing、dynamicIntent、modelRouting。不要填 tasks；goal、acceptance、entry 可省略并从原四问逐字继承，若填写必须完全一致。inputs 可写额外的资料范围，未填写为空。manager 和 budget 四问的自由文本会绑定授权版本，但不会自动转换成路线或数值权限；负责人必须确认这份结构化 envelope。
2. `project goal-prepare <原项目> <owner-envelope.json>` 只保存授权边界和哈希，不调用模型。向负责人呈报授权边界、预留的一次规划调用及适用的 Token 预算（不是厂商硬 Token 上限）。取得负责人对该授权哈希的明确同意后，再执行 `project goal-plan <原项目> <authorization>`。
3. 经理只返回候选 DAG 与预算；展示 config、assignments、planningUsage 和新 revision。负责人检查全部任务、依赖、验收和预算，另一次明确确认 revision 后执行 `project confirm <原项目> <revision>`。规划回执已计入任务池；确认不会再发一次 @plan。旧的授权哈希不能用于确认。
4. 修改任何四问答案（即使改回原文）或未消费授权 envelope 都会使旧授权和候选失效。若还未消费规划授权，可在原项目重新 goal-prepare。若授权已消费，则保留该调用及回执，不允许同一项目重复规划或转向手工 prepare 绕过计账；新的规划须使用新的项目编号和单独用户授权。回执不明时，只可使用旧哈希恢复已有终态证据，不自动重发，恢复出的过期候选也不能确认。

源码独立复核项目若显示等待负责人联合验证，须在负责人自己控制的集成 checkout 汇总并审查各隔离分支，再按使用说明提交真实的 code-validate 请求（含明确本地代码运行确认）。模型输出的通过报告不能代替这一步。

To require an independent review of actual Git differences and an owner-run integrated test rather than only textual task receipts, use the opt-in procedure in [source review](../../docs/source-review.md). No workflow automatically merges or pushes.


### 共享项目记忆（默认关闭）

负责人需要允许指定任务读取其他任务的已验收证据时，可在 owner envelope 或手工配置里明确填写 memorySharing 策略，或在没有活跃尝试时从本地 owner CLI 显式启用。可再指定 `summaries: true` 允许项目内共享少量附准确文件、生产者版本及哈希的短原文摘录（不是模型隐藏推理或独立事实验证）。经理只能沿用该权限，不能扩大授权。查看 [共享项目记忆与审计](../../docs/project-memory.md)。真实厂商 CLI 读取能力仍需验证。

需要参考另一并行任务的未验收草稿时，负责人还可显式登记 `checkpointPublishers` 及对应 `readers` 的 `checkpoints: true`，分别限定发布者的准确声明产物名与读取范围。当前尝试使用独立发布凭据主动提交有界、不可变的文本草稿，读取者按确切轮次、版本、checkpoint ID 和内容哈希查询；不扩大文件系统权限，不自动注入、释放依赖或通过验收，也与 `summaries` 授权相互独立。禁用记忆后，原本机负责人仍可用 `project memory-audit`、`project checkpoint-list` 查看历史审计和草稿元数据，不提供历史草稿原文或恢复权限。详见[临时检查点协议](../../docs/project-memory.md#optional-active-provisional-checkpoints)。

配置中的 `memorySharing` 对象可写为（替换成实际任务编号和该发布任务已声明的普通输出名）。在已有项目中追加此类权限，仅允许原本机启动负责人在活跃或待核实尝试全部结算后执行 `project memory-enable <项目> <owner-policy.json>`，不能从 Gmail 或委托入口授权：

```json
{"enabled":true,"checkpointPublishers":{"research-a":["notes.txt"]},"readers":{"research-b":{"tasks":["research-a"],"checkpoints":true}}}
```

发布者和读取者必须是有对应授权的当前活跃尝试，且在支持受限本地访问的已登记管理路线运行。发布使用独立 `AGENT_AUTOLOOP_MEMORY_PUBLISH_URL/TOKEN`，JSON POST 仅含 `{id,name,text}`（每条文本 ≤8 KiB，每轮最多 8 条）。读取用原只读凭据先请求 `{id,kind:"checkpoint-index",targetTask,run,version}`，再按返回的准确 `checkpointId`、`name` 和 `expectedSha256` 提交 `kind:"checkpoint"`（同时保留目标任务、轮次、版本）。不要打印、传送令牌或在草稿内放置秘密。真实厂商能否实际主动发布或读取仍未验证。

### 动态想法、冲突与模型路线

- [动态协作](../../docs/dynamic-collaboration.md)：授权入口的 `kind: "idea"`（`mode: "manager"` 或 `mode: "suggestion"`），可用 `priority`（0–10，默认 0）调整意图分析队列；用 `kind: "idea-decision"` 的当前提案哈希确认普通变更。自动新增仅限明确有界 `autoAdd` 策略允许的独立文本任务。新增编码任务只针对已有固定 workspace、独立源码复核及人工验收的项目，原本机负责人须另用 `project idea-code-adopt <项目> <owner-request.json>` 精确授权；不能通过邮件或普通决定采纳，也不会自动合并源码。见[本机编码新增授权](../../docs/dynamic-collaboration.md#explicit-local-approval-for-a-new-coding-task)。建议的读取机会不是厂商实时采纳的证明。
- [模型路由](../../docs/model-routing.md)：显式启用 `modelRouting` 才按真实可得的能力/认证证据、项目验收样本、用量与预算选择下一次尝试。通过 `model-refresh` / `model-route` 查看能力和候选，或用已认证的 `route-next` 请求在安全边界选择指定允许路线。不热切换现有模型，不把未确认的运行或未知费用当成零。
- 本地测试使用模拟厂商 CLI；真实账号认证、模型、effort、订阅扣费和服务端停止须单独验收，参见 [Windows CLI 验证](../../docs/windows-cli-validation.md)。
