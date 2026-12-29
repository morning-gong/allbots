import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { privateDirectory } from "../../host/files.ts";
import type { Job } from "../../protocol/job.ts";
import { chargedTokens, mergeUsage, type Result } from "../../protocol/validate.ts";
import { createWorker } from "../../worker/worker.ts";
import { extractPayload } from "./handoff.ts";
import { questionnaire, readDraft, withIntakeLock } from "./intake.ts";
import { memoryPolicyRequirements, validateMemorySharing, type MemorySharing } from "./memory-view.ts";
import { validateDynamicIntentPolicy, type DynamicIntentPolicy } from "./dynamic-intent.ts";
import { validateModelRoutingPolicy, type ModelRoutingPolicy } from "./model-routing.ts";
import { Project, type Config, type Route, type Task } from "./project.ts";
import { inspectAttempt } from "./recovery.ts";
import { capability, resolveRoutes } from "./run.ts";

export type GoalEnvelope = Omit<Config, "tasks" | "direct" | "directTriage"> & {
  entry: string;
  maxTasks: number;
  maxTaskCalls: number;
  sourceReview?: true;
  memorySharing?: MemorySharing;
  dynamicIntent?: DynamicIntentPolicy;
  modelRouting?: ModelRoutingPolicy;
};
export type ApprovedPlanning = {
  route: Route;
  result: Result;
  at: string;
  revision: string;
  assignments: { id: string; route: string; reason: string }[];
  caps: Pick<GoalEnvelope, "maxTasks" | "maxTaskCalls" | "pools" | "tokenBudgets">;
};
export type GoalAuthorization = ApprovedPlanning;
type GoalConfig = Config & {
  memorySharing?: MemorySharing;
  dynamicIntent?: DynamicIntentPolicy;
  modelRouting?: ModelRoutingPolicy;
};
type Candidate = { config: GoalConfig; approval: ApprovedPlanning };
type Draft = {
  envelope: GoalEnvelope;
  authorization: string;
  generation?: string;
  questionnaireRevision?: string;
  state: "awaiting-authorization" | "claimed" | "unknown" | "failed" | "rejected" | "awaiting-confirmation";
  at?: string;
  candidate?: Candidate;
  result?: Result;
  planningLaunch?: "started" | "unconfirmed" | "not-started";
  error?: string;
};
const file = (root: string) => join(root, "goal-intake.json");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Legacy standalone authorizations are still valid; new generations never resurrect an earlier hash.
const authorizationFor = (d: Pick<Draft, "envelope" | "generation" | "questionnaireRevision">) =>
  d.generation ? digest([d.envelope, d.questionnaireRevision ?? null, d.generation]) : digest(d.envelope);
function bindingCurrent(root: string, d: Draft) {
  const form = readDraft(root);
  return form ? questionnaire(form).revision === d.questionnaireRevision : d.questionnaireRevision === undefined;
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const words = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const positive = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= max;
const id = /^[a-z][a-z0-9-]{0,47}$/;
function requireThat(condition: unknown, error: string): asserts condition {
  if (!condition) throw new Error(error);
}
function only(value: unknown, fields: string[]): value is Record<string, unknown> {
  return object(value) && Object.keys(value).every((k) => fields.includes(k));
}
const envelopeFields = [
  "goal",
  "inputs",
  "acceptance",
  "manager",
  "routes",
  "pools",
  "entries",
  "entry",
  "maxTasks",
  "maxTaskCalls",
  "joint",
  "humanAcceptance",
  "finalReview",
  "reviewRoute",
  "cashBudget",
  "maxConcurrent",
  "workspace",
  "tokenBudgets",
  "sourceReview",
  "memorySharing",
  "dynamicIntent",
  "modelRouting",
];
const routeFields = ["id", "app", "model", "use", "pool", "program", "command", "effort", "timeout"];
const taskFields = ["id", "goal", "input", "dependencies", "outputs", "allowedRoutes", "maxCalls", "route", "reason"];
const managerOf = (e: GoalEnvelope) => e.routes.find((r) => r.id === e.manager)!;
const capsOf = (e: GoalEnvelope) => ({
  maxTasks: e.maxTasks,
  maxTaskCalls: e.maxTaskCalls,
  pools: e.pools,
  tokenBudgets: e.tokenBudgets,
});
function configOf(e: GoalEnvelope, tasks: Task[], pools = e.pools): GoalConfig {
  const { entry: _, maxTasks: __, maxTaskCalls: ___, ...base } = e;
  return { ...base, pools, tasks };
}
function validateOwnerDynamicIntent(e: GoalEnvelope) {
  validateDynamicIntentPolicy(e.dynamicIntent, e);
  const auto = e.dynamicIntent?.autoAdd;
  if (!auto) return;
  // The policy is an extra restriction on the owner's existing envelope, never another source of authority.
  const pools = new Set(e.routes.filter((route) => auto.routes.includes(route.id)).map((route) => route.pool));
  const calls = [...pools].reduce((sum, pool) => sum + e.pools[pool], 0);
  requireThat(
    auto.maxNewTasks <= e.maxTasks && auto.maxCallsPerTask <= e.maxTaskCalls && auto.maxTotalCalls <= calls,
    "Automatic task expansion exceeds owner task or registered call-pool limits",
  );
}
function ownerTaskRoutes(e: GoalEnvelope) {
  const policy = e.modelRouting;
  return e.routes.filter(
    (route) =>
      route.id !== e.reviewRoute &&
      (!policy ||
        (policy.allowedRoutes.includes(route.id) &&
          (!policy.lockedRoute || route.id === policy.lockedRoute) &&
          (!policy.lockedModel || route.model === policy.lockedModel))),
  );
}
function validateOwnerRouting(e: GoalEnvelope) {
  validateModelRoutingPolicy(e.modelRouting, e.routes, e.reviewRoute);
  if (!e.modelRouting || !e.dynamicIntent?.autoAdd) return;
  const allowed = new Set(ownerTaskRoutes(e).map((route) => route.id));
  requireThat(
    e.dynamicIntent.autoAdd.routes.every((route) => allowed.has(route)),
    "Automatic task routes conflict with the owner model-routing allowlist or lock",
  );
}
function planningPrompt(e: GoalEnvelope) {
  // Only expose route identities and capabilities necessary for the plan, not command lines or credentials.
  const memory = memoryPolicyRequirements(e.memorySharing);
  const checkpointOutputs = Object.keys(memory.checkpointOutputs).length ? memory.checkpointOutputs : undefined;
  return [
    "One read-only planning turn. Do not call tools, execute tasks, edit files, or make external actions.",
    "Return just one JSON object: {tasks:[{id,goal,input,dependencies,outputs,allowedRoutes,maxCalls,route,reason}],pools:{poolId:count}}.",
    "Each output is {name,contains?,excludes?,firstLine?,equals?} with machine-checkable requirements. Choose exclusively registered routes and obey workspace task IDs. Do not include new route definitions, program names, permissions, source validation commands or any other fields.",
    checkpointOutputs
      ? "Memory-sharing, dynamic-intent and model-routing policies are owner-controlled; do not return or modify them. Include every requiredMemoryTaskId and assign each requiredCheckpointOutputs name exactly to its specified task as an ordinary checked output."
      : "Dynamic-intent and model-routing policies are owner-controlled; do not return or modify them.",
    "Pools include this call, all proposed task maxCalls and the final review if enabled. Owner confirmation is required before executing any task.",
    JSON.stringify({
      goal: e.goal,
      inputs: e.inputs,
      acceptance: e.acceptance,
      manager: e.manager,
      // Planning and independent-review roles remain fixed. Only expose eligible executor identities for tasks.
      routes: ownerTaskRoutes(e).map(({ id, app, model, use, pool }) => ({ id, app, model, use, pool })),
      caps: capsOf(e),
      finalReview: e.finalReview,
      reviewRoute: e.reviewRoute,
      workspaceTaskIds: e.workspace?.tasks,
      requiredMemoryTaskIds: e.memorySharing ? memory.taskIds : undefined,
      requiredCheckpointOutputs: checkpointOutputs,
      joint: e.joint,
      humanAcceptance: e.humanAcceptance,
    }),
  ].join("\n");
}
function validateEnvelope(value: unknown): GoalEnvelope {
  requireThat(only(value, envelopeFields), "Unexpected goal envelope field");
  const e = value as unknown as GoalEnvelope;
  requireThat(positive(e.maxTasks, 32) && positive(e.maxTaskCalls, 8), "maxTasks must be 1..32 and maxTaskCalls 1..8");
  requireThat(
    object(e.pools) &&
      Object.values(e.pools).every((n) => positive(n, 256)) &&
      Object.values(e.pools).reduce((a, b) => a + b, 0) <= 512,
    "Planning requires bounded call pools",
  );
  requireThat(
    Array.isArray(e.routes) && e.routes.length <= 32 && e.routes.every((r) => only(r, routeFields)),
    "Routes must be fixed owner-approved entries",
  );
  requireThat(
    words(e.entry) && id.test(e.entry) && Array.isArray(e.entries) && e.entries.includes(e.entry),
    "Owner entry is not registered",
  );
  requireThat(
    words(e.goal) && typeof e.inputs === "string" && words(e.acceptance),
    "Goal, inputs, acceptance required",
  );
  const manager = managerOf(e);
  requireThat(
    manager && ["codex", "claude", "antigravity", "workbuddy"].includes(manager.use),
    "Planner must be a registered subscription-capable route",
  );
  requireThat(
    manager.timeout === undefined || positive(manager.timeout, 10),
    "Planner timeout must be at most ten minutes",
  );
  if (e.workspace) {
    requireThat(
      only(e.workspace, ["repository", "base", "tasks"]) &&
        Array.isArray(e.workspace.tasks) &&
        e.workspace.tasks.length <= e.maxTasks,
      "Fixed workspace tasks exceed scope",
    );
  }
  if (e.tokenBudgets)
    requireThat(
      object(e.tokenBudgets) && Object.values(e.tokenBudgets).every((b) => only(b, ["limit", "reserve"])),
      "Token budget contains unknown fields",
    );
  // Validate existing owner-controlled configuration before any model sees it. Placeholder tasks are never dispatched.
  const memory = memoryPolicyRequirements(e.memorySharing);
  const declared = [...new Set([...(e.workspace?.tasks ?? []), ...memory.taskIds])];
  requireThat(declared.length <= e.maxTasks, "Owner-named workspace and memory tasks exceed maxTasks");
  const ids = declared.length ? declared : ["proposal-placeholder"];
  validateOwnerDynamicIntent(e);
  validateOwnerRouting(e);
  const candidateRoutes = ownerTaskRoutes(e)
    .filter((r) => !e.workspace || ["codex", "claude", "antigravity"].includes(r.use))
    .map((r) => r.id);
  const jointNames = e.joint?.map((j) => j.file) ?? [];
  // Place each checkpoint-required output on its actual owner placeholder. Joint references to those same files
  // must not create a second owner. Generated fallback names may never collide (including case) with owner names.
  const checkpointOwner = new Map<string, { task: string; name: string }>();
  for (const [task, outputs] of Object.entries(memory.checkpointOutputs))
    for (const name of outputs) checkpointOwner.set(name.toLowerCase(), { task, name });
  const usedNames = new Set([...checkpointOwner.keys(), ...jointNames.map((name) => name.toLowerCase())]);
  const placeholder = ids.map((task, i) => {
    const outputs = new Set(memory.checkpointOutputs[task] ?? []);
    for (const name of jointNames) {
      const publisher = checkpointOwner.get(name.toLowerCase());
      requireThat(!publisher || publisher.name === name, "Joint and checkpoint output names must agree exactly");
      if ((publisher?.task ?? ids[0]) === task) outputs.add(name);
    }
    if (!outputs.size) {
      let suffix = 0,
        name = `proposal-check-${i}.txt`;
      while (usedNames.has(name.toLowerCase())) name = `proposal-check-${i}-${++suffix}.txt`;
      usedNames.add(name.toLowerCase());
      outputs.add(name);
    }
    return {
      id: task,
      goal: "validate owner envelope",
      input: "",
      dependencies: [],
      allowedRoutes: candidateRoutes,
      outputs: [...outputs].map((name) => ({ name, equals: "ok" })),
    };
  });
  if (e.sourceReview !== undefined)
    requireThat(
      e.sourceReview === true &&
        e.workspace &&
        e.finalReview === true &&
        e.humanAcceptance === true &&
        e.reviewRoute &&
        e.routes.some((r) => r.id === e.reviewRoute && ["codex", "claude", "antigravity"].includes(r.use)),
      "Source review requires an explicitly approved independent route and workspace",
    );
  Project.validate(configOf(e, placeholder));
  const pool = manager.pool;
  requireThat(
    e.pools[pool] >= 1 && (!e.tokenBudgets?.[pool] || e.tokenBudgets[pool].limit >= e.tokenBudgets[pool].reserve),
    "No budget for the single planning call",
  );
  requireThat(
    Buffer.byteLength(planningPrompt(e), "utf8") <= 10000,
    "Planning inputs exceed the bounded transport; shorten the owner brief",
  );
  return e;
}
function seal(e: GoalEnvelope, authorization: string, at: string, result: Result, value: unknown): Candidate {
  requireThat(result.outcome === "done", "Planning did not finish successfully");
  requireThat(
    only(value, ["tasks", "pools"]) && Array.isArray(value.tasks) && object(value.pools),
    "Planner may only return tasks and pools",
  );
  const { tasks: rows, pools } = value;
  requireThat(rows.length >= 1 && rows.length <= e.maxTasks, "Task count exceeds owner envelope");
  requireThat(
    Object.keys(pools).length === Object.keys(e.pools).length &&
      Object.entries(pools).every(([key, n]) => Object.hasOwn(e.pools, key) && positive(n, e.pools[key])),
    "Proposed pools exceed owner-authorized bounds",
  );
  const assigned: ApprovedPlanning["assignments"] = [];
  const ownerRoutes = new Set(ownerTaskRoutes(e).map((route) => route.id));
  const proposed: Task[] = rows.map((row) => {
    requireThat(
      only(row, taskFields) &&
        words(row.id) &&
        words(row.route) &&
        words(row.reason) &&
        positive(row.maxCalls, e.maxTaskCalls) &&
        Array.isArray(row.allowedRoutes) &&
        row.allowedRoutes.includes(row.route),
      "Task route, reason and bounded maxCalls are required; unknown fields forbidden",
    );
    requireThat(
      Array.isArray(row.outputs) &&
        row.outputs.every((o: unknown) => only(o, ["name", "contains", "excludes", "firstLine", "equals"])),
      "Output schema contains unknown fields",
    );
    const { route, reason, ...task } = row;
    requireThat(
      ownerRoutes.has(row.route) && row.allowedRoutes.every((id) => typeof id === "string" && ownerRoutes.has(id)),
      "Unregistered, review-only, or owner model-routing-disallowed route",
    );
    requireThat(reason.length <= 500, "Route reason too long");
    assigned.push({ id: row.id, route, reason });
    return task as unknown as Task;
  });
  const config = configOf(e, proposed, pools as Record<string, number>);
  // The plan must contain every owner-approved reader and target task. Model output cannot extend the policy.
  validateMemorySharing({ tasks: config.tasks, memorySharing: e.memorySharing });
  validateDynamicIntentPolicy(config.dynamicIntent, config);
  validateModelRoutingPolicy(config.modelRouting, config.routes, config.reviewRoute);
  Project.validate(config);
  const needed: Record<string, number> = Object.fromEntries(Object.keys(e.pools).map((k) => [k, 0]));
  const manager = managerOf(e);
  needed[manager.pool]++;
  if (config.finalReview) needed[e.routes.find((r) => r.id === (config.reviewRoute ?? config.manager))!.pool]++;
  for (const a of assigned)
    needed[e.routes.find((r) => r.id === a.route)!.pool] += proposed.find((t) => t.id === a.id)!.maxCalls!;
  for (const pool of Object.keys(needed)) {
    requireThat(
      config.pools[pool] >= needed[pool],
      "Proposed pool does not cover planning, proposed task limits and final review",
    );
    const cap = e.tokenBudgets?.[pool];
    if (cap) {
      const used = pool === manager.pool ? chargedTokens(result.usage, cap.reserve) : 0;
      requireThat(
        used + (needed[pool] - (pool === manager.pool ? 1 : 0)) * cap.reserve <= cap.limit,
        "Proposed tasks exceed registered Token reservation budget",
      );
    }
  }
  const receipt: Omit<ApprovedPlanning, "revision"> = {
    route: manager,
    result,
    at,
    assignments: assigned,
    caps: capsOf(e),
  };
  const revision = digest([authorization, config, receipt]);
  return { config, approval: { ...receipt, revision } };
}
function read(root: string): Draft | undefined {
  return existsSync(file(root)) ? (JSON.parse(readFileSync(file(root), "utf8")) as Draft) : undefined;
}
export function goalStarted(root: string) {
  const dbPath = join(root, "project.db");
  if (!existsSync(dbPath)) return false;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='project'").get();
    return !!table && !!db.prepare("SELECT id FROM project WHERE id=1").get();
  } finally {
    db.close();
  }
}
export function hasGoalDraft(root: string) {
  return existsSync(file(root));
}
function save(root: string, draft: Draft) {
  const tmp = file(root) + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(draft), { mode: 0o600, flag: "wx" });
  renameSync(tmp, file(root));
}
function view(d: Draft, root: string) {
  const stale = !bindingCurrent(root, d);
  const manual = readDraft(root);
  return {
    status: stale ? "stale-authorization" : d.state,
    authorization: d.authorization,
    authorizationConsumed: d.state !== "awaiting-authorization",
    questionnaireRevision: d.questionnaireRevision,
    ...(manual && { questionnaire: questionnaire(manual) }),
    entry: d.envelope.entry,
    manager: d.envelope.manager,
    caps: capsOf(d.envelope),
    memorySharing: d.envelope.memorySharing,
    dynamicIntent: d.envelope.dynamicIntent,
    modelRouting: d.envelope.modelRouting,
    callsAuthorized: 1,
    goal: d.envelope.goal,
    acceptance: d.envelope.acceptance,
    routes: d.envelope.routes.map(({ id, app, model, use, pool }) => ({ id, app, model, use, pool })),
    ...(d.result && { planningUsage: d.result.usage ?? "unknown" }),
    ...(d.planningLaunch && { planningLaunch: d.planningLaunch }),
    ...(!stale && d.state === "awaiting-confirmation" && d.candidate
      ? {
          revision: d.candidate.approval.revision,
          config: d.candidate.config,
          assignments: d.candidate.approval.assignments,
          planningUsage: d.candidate.approval.result.usage ?? "unknown",
        }
      : {}),
    error: stale
      ? d.state === "awaiting-authorization"
        ? "Questionnaire changed. Prepare a new envelope and authorize its new hash."
        : "Questionnaire changed after planning was authorized. The old proposal is invalid; the consumed planning record remains. Use a new project ID for a separately authorized plan."
      : d.error,
  };
}
export function goalStatus(root: string) {
  const d = read(root);
  return d && view(d, root);
}
export function prepareGoal(root: string, value: unknown) {
  // A standalone owner envelope is still supported. A four-question project owns the entry, goal
  // and acceptance verbatim, and the structured envelope only supplies explicit owner-approved limits.
  if (!existsSync(root)) {
    validateEnvelope(value);
    privateDirectory(root);
  }
  return withIntakeLock(root, () => {
    requireThat(!existsSync(join(root, "project.db")), "Project already started");
    const manual = readDraft(root);
    const form = manual && questionnaire(manual);
    let raw = value;
    if (form) {
      requireThat(form.pending.length === 0, "Complete all four questionnaire answers first");
      requireThat(object(value), "Owner envelope must be an object");
      const exact = { entry: form.entry, goal: form.answers.goal, acceptance: form.answers.acceptance };
      for (const [key, answer] of Object.entries(exact))
        requireThat(
          !Object.hasOwn(value, key) || value[key] === answer,
          "Owner envelope field disagrees with the current questionnaire: " + key,
        );
      raw = { ...value, ...exact, inputs: value.inputs ?? "" };
    }
    const e = validateEnvelope(raw);
    const cfg = configOf(e, []);
    resolveRoutes(cfg);
    e.routes = cfg.routes;
    validateEnvelope(e);
    const prior = read(root);
    const binding = form?.revision;
    if (prior && prior.questionnaireRevision === binding && digest(prior.envelope) === digest(e))
      return view(prior, root);
    requireThat(
      !prior || prior.state === "awaiting-authorization",
      "A planning authorization was already consumed; use a new project ID",
    );
    const d: Draft = {
      envelope: e,
      authorization: "",
      generation: randomUUID(),
      questionnaireRevision: binding,
      state: "awaiting-authorization",
    };
    d.authorization = authorizationFor(d);
    save(root, d);
    return view(d, root);
  });
}
function verified(root: string, authorization: string) {
  const d = read(root);
  requireThat(
    d && d.authorization === authorization && authorizationFor(d) === authorization,
    "Goal authorization hash mismatch",
  );
  return d;
}
function finish(
  root: string,
  authorization: string,
  result: Result,
  value: unknown,
  uncertain = false,
  launch?: Draft["planningLaunch"],
) {
  return withIntakeLock(root, () => {
    const d = verified(root, authorization);
    if (d.state !== "claimed" && d.state !== "unknown") return d;
    result = {
      ...result,
      session: result.session ?? d.result?.session,
      usage: mergeUsage(result.usage, d.result?.usage),
    };
    d.planningLaunch = d.planningLaunch === "started" ? "started" : (launch ?? d.planningLaunch);
    if (uncertain) {
      const next: Draft = {
        ...d,
        state: "unknown",
        result,
        error: "Planning outcome unconfirmed; do not replay this authorization",
      };
      save(root, next);
      return next;
    }
    if (result.outcome !== "done") {
      const next: Draft = {
        ...d,
        state: "failed",
        result,
        error:
          "Planning failed; this authorization cannot be replayed" +
          (result.error ? `: ${result.error.slice(0, 400)}` : ""),
      };
      save(root, next);
      return next;
    }
    try {
      const candidate = seal(d.envelope, authorization, d.at!, result, value);
      const next: Draft = { ...d, state: "awaiting-confirmation", candidate, result, error: undefined };
      save(root, next);
      return next;
    } catch (error) {
      const next: Draft = { ...d, state: "rejected", result, error: String(error).slice(0, 500) };
      save(root, next);
      return next;
    }
  });
}
export function goalProposal(root: string, revision?: string) {
  const d = read(root);
  if (!d || d.state !== "awaiting-confirmation" || !d.candidate) return;
  requireThat(bindingCurrent(root, d), "Questionnaire changed; old goal proposal cannot be confirmed");
  const { config, approval } = d.candidate;
  const { revision: saved, ...receipt } = approval;
  requireThat(
    d.authorization === authorizationFor(d) && saved === digest([d.authorization, config, receipt]),
    "Stored goal proposal hash mismatch",
  );
  requireThat(revision === undefined || revision === saved, "Goal proposal revision mismatch");
  requireThat(
    JSON.stringify(config.memorySharing) === JSON.stringify(d.envelope.memorySharing),
    "Stored memory-sharing policy differs from the owner-authorized envelope",
  );
  validateMemorySharing({ tasks: config.tasks, memorySharing: config.memorySharing });
  validateOwnerDynamicIntent(d.envelope);
  requireThat(
    JSON.stringify(config.dynamicIntent) === JSON.stringify(d.envelope.dynamicIntent),
    "Stored dynamic-intent policy differs from the owner-authorized envelope",
  );
  validateDynamicIntentPolicy(config.dynamicIntent, config);
  validateOwnerRouting(d.envelope);
  requireThat(
    JSON.stringify(config.modelRouting) === JSON.stringify(d.envelope.modelRouting),
    "Stored model-routing policy differs from the owner-authorized envelope",
  );
  validateModelRoutingPolicy(config.modelRouting, config.routes, config.reviewRoute);
  // Confirmation is a local check, not another planning call. Reconstruct the candidate from the original
  // authorized envelope and the already recorded assignments. A rehashed file still cannot install new routes,
  // broaden owner locks or budget caps, or change other owner-controlled configuration.
  requireThat(
    approval.assignments.length === config.tasks.length &&
      new Set(approval.assignments.map((a) => a.id)).size === config.tasks.length,
    "Stored goal assignments are incomplete or duplicated",
  );
  const rows = config.tasks.map((task) => {
    const assignment = approval.assignments.find((a) => a.id === task.id);
    requireThat(assignment, "Stored goal assignment is missing");
    return { ...task, route: assignment.route, reason: assignment.reason };
  });
  const resealed = seal(d.envelope, d.authorization, approval.at, approval.result, {
    tasks: rows,
    pools: config.pools,
  });
  requireThat(
    resealed.approval.revision === saved,
    "Stored goal candidate changed owner-authorized fields or assignments",
  );
  return { revision: saved, config, entry: d.envelope.entry };
}
export function readApprovedPlanning(root: string, revision: string): ApprovedPlanning | undefined {
  if (!hasGoalDraft(root)) return;
  requireThat(goalProposal(root, revision), "Goal planning receipt has not been approved for confirmation");
  return read(root)!.candidate!.approval;
}
export async function planGoal(root: string, authorization: string) {
  requireThat(existsSync(file(root)), "Prepare the owner envelope first");
  const claim = withIntakeLock(root, () => {
    requireThat(!existsSync(join(root, "project.db")), "Project already started");
    const d = verified(root, authorization);
    requireThat(
      bindingCurrent(root, d) || d.state === "claimed" || d.state === "unknown",
      "Questionnaire changed; prepare a current goal authorization",
    );
    if (d.state !== "awaiting-authorization") return { d, fresh: false };
    const next: Draft = { ...d, state: "claimed", at: new Date().toISOString() };
    save(root, next);
    return { d: next, fresh: true };
  });
  const d = claim.d,
    route = managerOf(d.envelope),
    area = join(root, "goal-planning"),
    runs = join(area, "runs");
  if (!claim.fresh) {
    // A later caller can prove completion from the durable output, but can never launch another planner.
    if (d.state === "claimed" || d.state === "unknown") {
      const inspected = await inspectAttempt(join(runs, "1-1"), { task: "@plan", route, input: "{}" }, extractPayload);
      if (inspected.receipt)
        return view(
          finish(
            root,
            authorization,
            inspected.receipt.result,
            inspected.receipt.payload,
            false,
            inspected.receipt.launch,
          ),
          root,
        );
      if (inspected.observation)
        return view(
          finish(root, authorization, inspected.observation.result, undefined, true, inspected.observation.launch),
          root,
        );
      return bindingCurrent(root, d)
        ? { ...view(d, root), status: "unknown", error: "No authoritative planning receipt yet; do not replay" }
        : view(d, root);
    }
    return view(d, root);
  }
  try {
    const available = await capability(route);
    if (!available.available)
      return view(finish(root, authorization, { outcome: "failed", error: available.reason }, undefined), root);
    const cwd = join(area, "workspace");
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const job: Job = {
      run: 1,
      attempt: 1,
      token: authorization,
      rule: { name: "goal-plan", cwd, prompt: planningPrompt(d.envelope) },
      agent: { ...route, name: route.app, access: "read", timeout: route.timeout ?? 5 },
      session: null,
      askFirst: [],
      context: { events: [], answers: [], timers: [], waiting: [], open: [], decided: [] },
    };
    let offered = false,
      settled = false;
    const worker = createWorker({
      name: "goal-planner",
      capacity: 1,
      managed: {
        runs,
        excludedEnv: /^(OPENAI|ANTHROPIC|GOOGLE|GEMINI|AGY)_(API_KEY|BASE_URL|AUTH_TOKEN|API_BASE)$/i,
        async complete(_run, _token, result, evidence) {
          const inspected = await inspectAttempt(
            join(runs, "1-1"),
            { task: "@plan", route, input: "{}" },
            extractPayload,
            { result, launch: evidence.launch, uncertain: evidence.uncertain },
          );
          if (inspected.receipt)
            finish(
              root,
              authorization,
              inspected.receipt.result,
              inspected.receipt.payload,
              false,
              inspected.receipt.launch,
            );
          else
            finish(
              root,
              authorization,
              inspected.observation?.result ?? { ...result, outcome: "nothing" },
              undefined,
              true,
              inspected.observation?.launch,
            );
          settled = true;
          return undefined;
        },
      },
      hub: {
        async work({ capacity }) {
          if (!capacity || offered) return {};
          const current = withIntakeLock(root, () => verified(root, authorization));
          if (!bindingCurrent(root, current)) {
            finish(root, authorization, { outcome: "failed" }, undefined);
            settled = true;
            return {};
          }
          offered = true;
          return { job };
        },
        async started() {},
        async result() {
          throw new Error("Managed receipt required");
        },
      },
    });
    const end = Date.now() + (job.agent.timeout! + 1) * 60000;
    while (!settled && Date.now() < end) {
      await worker.tick();
      if (!settled) await setTimeout(120);
    }
    if (!settled) finish(root, authorization, { outcome: "failed" }, undefined, true);
    return view(verified(root, authorization), root);
  } catch {
    return view(finish(root, authorization, { outcome: "failed" }, undefined, true), root);
  }
}
