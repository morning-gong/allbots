# allbots

A local, cross-app AI project orchestrator. Give one manager a goal, fan out independent tasks to configured agents, and bring the results back for review.

[简体中文（完整说明）](README.md) · [Project manager guide](skills/project-manager/usage.md) · [WorkBuddy adapter](docs/workbuddy-project.md) · [Known issues](docs/known-issues.md)

- Assign a configured AI as manager and delegate tasks across Codex, Antigravity and WorkBuddy CLI routes.
- Schedule by dependencies, control concurrency, limit attempts through shared subscription pools, and validate deliverables with machine and human checks.
- Pass structured DAG handoff packets downstream: upstream summaries, decisions, acceptance results and complete indexed evidence on file-capable routes. WorkBuddy receives complete prompts via stdin when long; generic command routes retain bounded excerpts.
- Send executor failures and blocks back to the manager as structured incidents so the manager can retry, reroute, or escalate to a human.
- Prefer ready tasks over extra manager planning, reject cyclic dependencies, and expose stall reasons in `project progress`.
- Retain task revisions and receipts across interruptions. Gmail is an optional project-control channel.

This is a Grok Bot-style coordination pattern, not an official Grok integration. Listed providers depend on their own official CLI support, authentication and account entitlements.


## Try the offline multi-agent demo

With the repository already checked out and **Node.js 24+**, run:

```sh
npm run demo
```

Or run `node --disable-warning=ExperimentalWarning scripts/offline-project-demo.ts` directly. No installed vendor CLI, model/API key or Gmail login is needed. It executes four existing regression/acceptance fixtures:

1. **Model routing:** real local CLI doubles exercise fast/strong route selection, failure recovery on the next attempt, and call/token accounting without restarting an unaffected peer.
2. **Two inputs and scoped live suggestions:** the original owner starts a project; a separately authenticated entry sends a targeted suggestion and a manager idea while the original workers run. An independently bounded task is added without restarting them.
3. **Budget gates:** the persisted Project state-machine fixture checks that an exhausted manager budget does not stall unrelated work, and that auto-add cannot exceed existing commitments.
4. **Provisional checkpoints:** three concurrent local CLI workers use real loopback HTTP, separate publication/read authorization, precise draft evidence, denial of an unauthorized peer, and expiry after terminal receipt or revocation.

The stages run **separate temporary fixture projects**, not one continuous vendor session. Each prints actual test results; any failure exits nonzero, and the demo cleans its temporary data. Fixture model names, usage and responses are synthetic, so this does not establish any real vendor's availability, cost, latency or quality. Configure and explicitly authorize real provider runs separately.


The default is the quick mode (typically tens of seconds, depending on system load). With local Git installed, run the full demo:

```sh
npm run demo -- --full
```

Full mode runs the four stages above plus the existing end-to-end coding acceptance fixture (typically a few minutes; its outer test timeout is ten minutes for busy machines). It creates a real temporary Git repository, completes the original coding task, records an exact local owner adoption of a new coding idea, uses a separate pinned worktree without replacing the old accepted edit, runs a fresh combined Node test, gets an independent review of actual source evidence, and records the simulated owner's final approval. Git, local Node validation and scheduler operations are real; only the model replies are fixtures. Your repository remains untouched and no real provider is contacted.

[Windows test permissions](docs/windows-test-capabilities.md)

## Run from source

Requires Node.js 24+, Git, and a provider CLI configured according to that provider's documentation.

```sh
git clone https://github.com/morning-gong/allbots.git
cd allbots
npm ci
node bin/agent-autoloop.ts project draft my-project codex
```

See the project manager guide before dispatching real work. Inherited installers target upstream releases, not this fork.

## Architecture

`plugins/project-manager/` stores tasks, routes, shared call budgets and acceptance. The manager first writes a dispatch plan, then the scheduler claims ready tasks whose dependencies have passed. Shared pools count local CLI launches; optional token budgets account for reported usage and reserve capacity before dispatch. Missing vendor usage remains unknown. After every task passes, optional joint checks, manager review and human acceptance run.

## Known limitations

Unconfirmed attempts without authoritative terminal evidence still need owner reconciliation and are not relaunched automatically. Direct-mode triage is opt-in via directTriage. Generic command routes retain bounded excerpts; real model routes use indexed evidence or full stdin transport. Real vendor CLI behavior and cancellation should be verified on Windows before unattended long runs. Details: [docs/known-issues.md](docs/known-issues.md).

## Attribution

Based on [KKKKhazix/agent-autoloop](https://github.com/KKKKhazix/agent-autoloop), the original [agent-autoloop Skill](https://github.com/KKKKhazix/agent-autoloop/tree/dd4187a/skills/agent-autoloop), and upstream commit `dd4187a`. allbots adds cross-app project management, model routing, shared budgets, and project-level acceptance. Distributed with the original [MIT license and copyright notice](LICENSE).

For concurrent edits to a trusted Git repository, set `isolation: "worktree"` on a rule. Each attempt works in an independent checkout and branch; work is retained for explicit integration. This is not a security sandbox. See the [protocol](docs/protocol.md#independent-working-copies).

For managed projects, the owner can instead [authorize coding tasks on a pinned commit](skills/project-manager/usage.md#project-coding-worktrees). Progress locates each proposed change for review; other tasks and manager turns stay read-only.
