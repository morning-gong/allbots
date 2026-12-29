# Goal-first planning with two owner gates

Use `goal-prepare` instead of a manually prepared task list when you want the manager to propose a bounded dependency graph. The owner chooses the goal, acceptance criteria, registered routes, budgets, maximum number of tasks, per-task call limit and optional code-edit permissions. The manager can propose tasks, dependencies, deterministic text checks, allowed registered routes, assignments and a call-budget proposal within those limits; it cannot propose new tools, credentials, executable programs, routes or permissions.

An owner envelope (omit `tasks`):

```json
{
  "goal": "Compare two local research summaries and synthesize a recommendation",
  "inputs": "Use only the owner-provided research material.",
  "acceptance": "Two independent summaries and a recommendation justified by both",
  "entry": "owner",
  "entries": ["owner"],
  "manager": "manager",
  "routes": [
    { "id": "manager", "app": "Claude", "use": "claude", "pool": "planning" },
    { "id": "reader", "app": "Antigravity", "use": "antigravity", "pool": "execution" },
    { "id": "qa", "app": "Codex", "use": "codex", "pool": "review" }
  ],
  "pools": { "planning": 2, "execution": 6, "review": 1 },
  "maxTasks": 4,
  "maxTaskCalls": 2,
  "maxConcurrent": 2,
  "cashBudget": 0,
  "finalReview": true,
  "reviewRoute": "qa",
  "humanAcceptance": true
}
```

1. `agent-autoloop project goal-prepare example owner-envelope.json` saves the authorization envelope and prints its hash **without launching any model**. Verify the routes, bounds, input, and acceptance requirements.
2. `agent-autoloop project goal-plan example <authorization-hash>` explicitly approves **one** manager planning turn under that envelope. If an earlier attempt is unconfirmed, it only checks its persisted receipt, never blindly launches again. A rejected or uncertain consumed envelope cannot automatically be retried. The manager returns a proposal, not a running project.
3. `agent-autoloop project status example` shows the validated proposed graph, exact candidate hash and planning usage. Inspect tasks, dependencies, checks, routes and budget; invalid or cyclic graphs and excess budgets never become confirmable.
4. `agent-autoloop project confirm example <proposal-hash>` explicitly approves the exact latest candidate. It verifies routes, contents and hash again. The authorized planning receipt is already counted in the project ledger; an approved plan starts with initial assignments, not a second model planning request.
5. `agent-autoloop project run example` (or `--watch` when you want to keep a local scheduler open) dispatches dependency-ready tasks under the approved pools. Subsequent automatic triage/retries remain bounded. A budget proposal above the owner's cap needs a new project authorization; model output cannot grant additional calls. Later owner intervention is still subject to the project limits.

Token limits, if provided, are reservations and recorded provider usage; the program cannot guarantee a provider will enforce a physical per-turn token ceiling. Unknown usage is retained rather than recorded as zero. Real provider calls may consume the selected subscription.

For coding work add the existing `workspace` specification with a trusted absolute repository, fixed commit and explicit allowed task IDs; keep it in the owner envelope. Planning can only propose work compatible with those named editing tasks and registered routes. To require actual Git differences and owner-run combined tests at independent acceptance, additionally set `sourceReview: true` and follow [source review](source-review.md).
