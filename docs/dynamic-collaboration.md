# Living project memory and dynamic collaboration

This page distinguishes the currently implemented local protocol from the longer-term design. Allbots persists authorized inputs, task dependency versions, attempts, receipts, decisions and evidence; creates isolated Git worktrees; passes indexed artifact contents; and exposes progress and a read-only timeline. Cross-project shared subscriptions, automatic source merges and arbitrary vendor-session access are deliberately outside this slice.

## Current implementation and operator workflow

- Shared memory: implemented as the opt-in, bounded, versioned [project memory protocol](project-memory.md). A worker can explicitly read current accepted named evidence with scoped authorization; it cannot browse another worker's unrestricted filesystem, raw chats or an unverified mutable checkout.
- Dynamic ideas: owner-authorized `idea` input is persisted before any manager sees it. One budget-accounted, read-only `@idea:N` manager turn proposes no change, a new task, a revision, or a conflict. With a spare execution slot the manager can work while existing agents continue. Without capacity or budget, the idea waits; it does not silently stop unrelated workers.
- Automatic addition: optional owner policy below authorizes only bounded, independent, text-output tasks on existing managed routes, subject to existing task/call/token limits and the final-review reservation. Without this policy or available capacity, additions and all existing-contract revisions require an exact proposal decision. No arbitrary tool/route/workspace grants.
- Coding addition: a manager may propose an `add` with `coding: true`, but this is only a request for an additional editing task in the existing owner-pinned workspace, never an automatic addition. This requires a managed (non-direct) project with `workspace`, `sourceReview: true`, `finalReview: true`, a separate file-capable registered `reviewRoute` and `humanAcceptance: true`. Only the original local project owner can explicitly authorize the exact proposal on the existing repository/baseline with already registered eligible editing routes (Codex, Claude Code or Antigravity) and remaining limits. An ordinary `idea-decision`, delegated entry or authenticated Gmail reply cannot grant editing authority; they may dismiss it. The proposal is not a merge, permission to access a different checkout, or approval of the resulting source.
- Direct suggestions: an authenticated task-targeted suggestion binds to the exact task version and current known attempt (or, if not running, one next safe attempt). With owner-enabled memory sharing and a supported local managed route, the active worker can poll its own `kind:suggestions` endpoint. This is a read, **not proof of delivery/adoption and not a live vendor-session switch**. A bound suggestion is not silently replayed into another attempt; if the provider cannot read it, the manager can propose a new approved contract version. A stale target or unauthorized/duplicate altered input is refused.
- Conflict handling: a manager can flag overlapping dependencies or reported cross-task incompatibility using the actual earlier owner suggestions and typed alternatives. A pending conflict/revision freezes new dispatch of only the affected closure; unrelated tasks continue, and old in-flight attempts may finish only for their old version. An exact owner choice atomically applies one typed contract revision and invalidates its dependent versions and old acceptance. Multiple coordinated contract changes may require further explicitly validated revisions. The conflict report is advisory, not an automatic semantic proof that every possible inconsistency was found.
- Model routing: implemented as an optional [evidence-based next-attempt router](model-routing.md), with owner-approved scopes, measured/estimated quality and costs, conservative reservations and safe terminal-failure transitions. Do not infer actual installed supplier capability or pricing from a local fixture or catalog response.

Example opt-in in the owner-approved goal envelope or project config (routes/tasks must actually be registered):

```json
{"dynamicIntent":{"enabled":true,"maxIdeas":32,"autoAdd":{"routes":["executor"],"maxNewTasks":3,"maxCallsPerTask":2,"maxTotalCalls":4}},"memorySharing":{"enabled":true}}
```

Use an already-authorized project entry. For CLI, acquire its `project grant` token through the existing owner workflow and use the `AGENT_AUTOLOOP_PROJECT_TOKEN` environment variable. Do not put the token into a message, config or artifact. Submit a JSON input file:

```json
{"kind":"idea","id":"study-option-1","mode":"manager","text":"Add a short independent comparison of alternative approaches."}
```

Or a directed owner suggestion with an exact existing task/version:

```json
{"kind":"idea","id":"design-suggestion-1","mode":"suggestion","targetTask":"design","baseVersion":2,"text":"Please consider the alternative layout while working; keep the current acceptance rules unless separately approved."}
```

`agent-autoloop project input demo owner idea.json` returns the persisted idea key/status. An owner request may also specify integer `priority` from 0 to 10 (default 0) for the manager's idea-analysis queue; this does not authorize more calls or change the priority of a newly added task. The manager cannot assign its own owner priority. Continue `agent-autoloop project run demo --watch` and inspect `project status`, `progress`, or `timeline`. Read the **complete proposed delta** from status, including affected tasks, alternatives and estimated calls. An explicit replacement may name `supersedes` prior authenticated input IDs for the same target; unrelated inputs are never replaced merely because a later message arrived.

For a pending proposal, use the actual approval key, exact SHA-256 and choice shown by the project. The ordinary legacy decision command does not authorize an idea:

```json
{"kind":"idea-decision","id":"owner-choice-1","key":"@idea:1","sha256":"<exact proposal hash>","decision":"adopt"}
```

Use `dismiss` to preserve the old contract, or an exact named conflict option. Do not copy the example hash. Previously applied identical owner input/decision IDs are idempotent; changed text under the same ID, outdated basis, or invalid approval hash cannot repeat a dispatch. A manager receipt or artifact is never itself owner authorization. Real vendor live advice/polling availability remains unverified; offline tests exercise the actual scheduler, local HTTP capability and authenticated input protocol, not a paid provider.

### Explicit local approval for a new coding task

For an `add` proposal marked `coding: true`, the displayed `adopt-code` option is a **local-only** action, not an `idea-decision` option usable through project input or email. First inspect the full current proposal, its permitted route, the existing pinned workspace and limits on calls and tokens. Copy the exact current idea key and proposal SHA-256 into an owner request file, using a unique id (keep the same id on retry of the identical request):

```json
{"id":"authorize-coding-task-1","key":"@idea:1","sha256":"<exact proposal hash>","acknowledgePinnedWorkspace":true}
```

On the original project's local owner CLI, run:

```sh
agent-autoloop project idea-code-adopt demo owner-request.json
```

This exact owner command can authorize the newly named editing task in the existing pinned workspace. It cannot authorize a different repository/base, arbitrary paths or unregistered routes, does not merge or push source, and does not waive subsequent source validation and acceptance gates. If the owner does not want the change, the existing exact `idea-decision ... dismiss` input is sufficient. Do not send the local request JSON as a Gmail decision.

## Design rationale and remaining boundaries

## 1. Project memory + authorized detail retrieval

Maintain a content-addressed, versioned project snapshot, not a broadcast of every model conversation. Include goal/acceptance revisions, role and task ownership, dependencies, current attempt/source identity, validated conclusions, current status, failures/blockers, decisions, open approvals, artifact references and relevant hashes, with provenance and timestamps. Generate from persisted authoritative records; label unresolved model claims separately. Update incrementally on meaningful events; preserve the latest snapshot and references to earlier versions. Do not include hidden chain of thought, credentials, private chats or irrelevant history. Existing `timeline`, task summaries and paged manifests are starting points; this is **not** an event-history or backup replacement.

An executor receives a bounded summary plus task-scoped evidence references. It may request specific authorized evidence from another task via a read-only API with a typed project/target task/attempt/version and logical artifact or source-file locator, not an arbitrary machine path. Validate the authenticated requester, role, project membership, explicit allowed relationship and read scope, then resolve the server-owned manifest and file identity. Reject stale or off-project references, unauthorized paths, path traversal, symlinks/reparse points escaping managed roots, secrets/private session files, oversize or unsupported media, and write requests. Model content is data, not authority. Prefer immutable captured worktree snapshots/review evidence to live mutable directories; if a live read is expressly allowed, label version, bytes and hash and recheck identity before use. Log request ID, requester, grant, scope, result hash/status and time, without duplicating raw private text. Adapter read capability is not an OS sandbox; models must not get broader host access to simulate the API.

Minimal implementation order: (1) reproducible summary view and bounded indexed read of already accepted artifacts; (2) explicit scoped references to immutable same-project Git evidence; (3) append-only access audit and lifecycle/revocation rules. Do not advertise arbitrary worktree or raw vendor-session access until safely supported. Tests: two authorized task roles retrieve an allowed old or current version with exact hash; denied writer, unregistered path, cross-project, escaping symlink, stale-as-current and secret fixtures; duplicate read ID returns the original evidence identity without duplicating an audit action. Actual providers need separate tool-capability verification.

## 2. Incoming ideas and suggestions while agents are running

Use the existing authorized input channel. Each idea or direct-task suggestion has an immutable input ID, owner origin/entry/identity, project, target task or attempt if any, requirement version, scope, time, priority and reference to original text. Persist before a manager or executor sees it, deduplicate by source/id and never interpret ordinary artifact or Agent text as a new owner instruction. Track idea state (`received`, `classified`, `awaiting-decision`, `scheduled`, `applied`, `superseded`, `closed`) and link manager explanation, exact affected versions and task/dispatch/approval IDs to shared memory and timeline.

The manager classifies a new idea: non-binding reference, independent extra task, targeted change, or cross-task/goal change. Within an explicitly authorized reversible scope and remaining call/token ceilings, validate bounded task/route/output ownership/DAG changes and queue or launch the next idle permitted slot. For new substantial scope, unclear acceptance, higher budget, permission or external effects, present an exact proposed delta with costs/consequences and wait for owner approval. Apply changes atomically; only affected tasks and dependency descendants get revised versions. Preserve unrelated work, in-flight reservations, and original evidence; never authorize unbounded self-expansion.

Direct suggestions sent to a non-manager executor should use a task-addressed typed mailbox. A reference suggestion has no authority to edit the task contract. If the adapter supports **verified** live steering of the precise session/attempt/task version, deliver it once with explicit receipt and notify the manager. Otherwise queue to the next safe checkpoint or new version; report “waiting for safe delivery,” not “live steer delivered.” Changes to acceptance or scope go through the existing versioned update/approval mechanism instead of silently mutating a running task. Reconcile uncertain delivery using stable message/attempt IDs before any replay. Other independent agents continue. Test two active tasks, direct suggestion to one only, delivered vs queued status, restart dedupe, stale suggestions rejected for a new version, plus a third approved independent idea scheduled without stopping existing tasks.

## 3. Resolve contradictory user interventions without flattening decisions

Every authenticated suggestion to a non-manager worker also reaches the project inbox. Detect conflict in task contracts, output/file ownership, shared interface/data versions, requirements, acceptance and budget. Compatible suggestions stay local or become referential context; a precise superseding instruction can replace the matching previous requirement when within authority. Do not use timestamps alone to overwrite unrelated decisions. Two workers must never silently write each other's worktree or settle incompatible outcomes.

For ambiguous or genuinely conflicting instructions, manager creates a conflict case with both original authorized inputs and version references, common goal, affected tasks/dependencies, retained usable work, options and quality/time/budget differences. Freeze only the conflict-related tasks/dependents and preserve their old evidence and worktrees. Unrelated tasks continue. After owner chooses, atomically record a single idempotent decision, update the relevant task versions/edges/checks, revoke stale approvals, and schedule only affected work; unresolved old attempts retain reservations and cannot pass the new version. Keep the manager's resolution and source evidence in shared memory. Test two conflicting direct interventions during parallel edits while a third independent task continues, one valid decision after restart, old receipt rejection for revised versions, and non-conflicting suggestions without unnecessary approvals.

## 4. Evidence-based model routing and safe switching

Register each permitted App/model/effort and its actual capability status, authorization and subscription/cash budget. Distinguish measured vendor receipts and repeatable local tests from catalog probes or unknown. Quality and tool permissions are hard constraints; preserve a user-locked model and final-review reserves. Within those constraints choose routes by measured task-specific pass/repair rates, expected latency, queue load, remaining token/call ceilings, retry costs and context/session handoff losses. Optimize end-to-end time and cost subject to the acceptance threshold instead of assuming the lowest-price or highest-tier model always wins. Unknown usage remains conservative, not zero; do not invent benchmarks or subscription charges.

During work the manager uses observable progress, failure/timeout, quality signals and projected remaining cost/time to propose a model, effort or App change. Only a genuinely verified session-transition/steer feature may change an existing provider session; otherwise wait for a safe checkpoint, preserve attempt outcome, bounded context and source evidence, and launch a distinct versioned attempt after old execution is known stopped or complete. Avoid repeated switches and unconfirmed concurrent replays. Record reason, route, actual reported model, version, before/after expectation versus measured results, reservations and settlement; keep approval for changing user-locked models, permissions or exceeding authorized budgets. Track effectiveness over repeated comparable tasks, including unsuccessful tries. Initial tests: permitted routing only; low-capability attempt promoted on hard task; efficient low-cost assignment for easy task; independent parallel critical paths; unknown pool blocks appropriately; unsupported live switch safely queues; restart preserves exactly one settlement per provider attempt. Existing T3 Code session-transition ideas and Paperclip budget/receipt ideas inform this design, not copied external code.

## Acceptance and dependencies

First retain the completed reliability baseline: coherent terminal receipts, bound source attempts, conservative usage, one-shot goal planning, actionable gates, real offline combined review and export. Then implement the smallest project-memory view and read API, followed by message/idea intake and conflict orchestration as one consistent mechanism. Reuse existing `Project.addTask`, `update`, approvals and authenticated input IDs; never grant planner/worker new authority just because it produced a suggestion. Cross-project quotas, verified adapter session handoff, real remote provider steering and automatic integration candidates need separate design and explicit validation rather than partial claims.
