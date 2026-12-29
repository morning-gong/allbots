// Pure idea advice: the caller owns authentication, accounting, durable state and atomic application.
// A model reply is a proposed contract, never an executable instruction or authority.
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { ApprovedPlanning, Config, Output, Task } from "./project.ts";

export type DynamicIntentPolicy = {
  enabled: true;
  maxIdeas: number;
  autoAdd?: { routes: string[]; maxNewTasks: number; maxCallsPerTask: number; maxTotalCalls: number };
};
export const DEFAULT_MAX_IDEAS = 32;
export type UserIdeaRequest = {
  id: string;
  text: string;
  targetTask?: string;
  baseVersion?: number;
  mode: "manager" | "suggestion";
  supersedes?: string[];
  priority?: number;
};
export type IdeaRevision = Pick<Task, "goal" | "outputs"> & {
  input?: string;
  regenerate?: string[];
  dependencies?: string[];
};
export type IdeaTask = Task & { version: number; route?: string; cancelled?: boolean };
export type IdeaGraph = {
  config: Pick<
    Config,
    | "goal"
    | "acceptance"
    | "manager"
    | "routes"
    | "pools"
    | "tokenBudgets"
    | "reviewRoute"
    | "direct"
    | "workspace"
    | "finalReview"
    | "humanAcceptance"
    | "sourceReview"
  > & {
    dynamicIntent?: DynamicIntentPolicy;
    memorySharing?: unknown;
    modelRouting?: unknown;
    inputs?: string;
  };
  tasks: readonly IdeaTask[];
  planningCaps?: ApprovedPlanning["caps"];
};
export type IdeaBasis = {
  fingerprint: string;
  versions: Record<string, number>;
  targetTask?: string;
  targetVersion?: number;
};
export type IdeaConflictOption = { id: string; task: string; baseVersion: number; patch: IdeaRevision; reason: string };
export type IdeaAdvice =
  | { action: "none"; report: string }
  | { action: "add"; report: string; newTask: Task; route: string; affected?: string[]; coding?: true }
  | { action: "revise"; report: string; task: string; baseVersion: number; patch: IdeaRevision; affected?: string[] }
  | { action: "conflict"; report: string; affected: string[]; options: IdeaConflictOption[] };
export type IdeaProposal = {
  advice: IdeaAdvice;
  sha256: string;
  affected: string[];
  autoAddEligible: boolean;
  conflictKind?: "dependency-overlap" | "reported-cross-task";
  evidenceIdeaIds: string[];
};
export type IdeaCounters = { autoTasks: number; autoCalls: number };

const ID = /^[a-z][a-z0-9-]{0,47}$/;
const IDEA_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/;
const FILE = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const CODING_ROUTES = new Set(["codex", "claude", "antigravity"]);
const MANAGED_TEXT_ROUTES = new Set([...CODING_ROUTES, "workbuddy"]);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const only = (v: unknown, keys: readonly string[]): v is Record<string, unknown> =>
  object(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) &&
  Object.keys(v).every((k) => keys.includes(k));
const words = (v: unknown, max = 8000): v is string => typeof v === "string" && !!v.trim() && v.length <= max;
const positive = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= max;
const nonnegative = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
function required(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const unique = (v: readonly string[]) => new Set(v).size === v.length;
const ids = (v: unknown, max = 128): v is string[] =>
  Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string" && ID.test(x)) && unique(v);
const ordered = (v: readonly string[]) => [...v].sort();
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (object(v))
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .filter((k) => v[k] !== undefined)
        .map((k) => [k, canonical(v[k])]),
    );
  return v;
}
const stable = (v: unknown) => JSON.stringify(canonical(v));
const sha = (v: unknown) => createHash("sha256").update(stable(v)).digest("hex");
export const dynamicIdeaLimit = (policy?: DynamicIntentPolicy) => policy?.maxIdeas ?? DEFAULT_MAX_IDEAS;
// Preserve omitted priority in saved inputs and hashes for compatibility with historic proposals.
export const ideaPriority = (request: Pick<UserIdeaRequest, "priority">): number => request.priority ?? 0;
export const supportsCodingRoute = (use: string): boolean => CODING_ROUTES.has(use);

// Pure eligibility, not an authorization and not a filesystem check. The persisted Project config must
// already have a real pinned Git workspace; prospective and final append revalidate it against Git.
export function codingAdditionAvailable(config: IdeaGraph["config"]): boolean {
  const w = config.workspace;
  return (
    !config.direct &&
    config.sourceReview === true &&
    config.finalReview === true &&
    config.humanAcceptance === true &&
    !!w &&
    words(w.repository) &&
    isAbsolute(w.repository) &&
    typeof w.base === "string" &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(w.base) &&
    Array.isArray(w.tasks) &&
    w.tasks.length > 0 &&
    w.tasks.every((id) => typeof id === "string" && ID.test(id)) &&
    unique(w.tasks) &&
    typeof config.reviewRoute === "string" &&
    config.reviewRoute !== config.manager &&
    config.routes.some(
      (r) => r.id === config.reviewRoute && supportsCodingRoute(r.use) && Object.hasOwn(config.pools, r.pool),
    )
  );
}

export function validateDynamicIntentPolicy(
  policy: unknown,
  config: Pick<Config, "routes" | "reviewRoute" | "pools" | "direct">,
): void {
  if (policy === undefined) return; // explicit owner advice is still possible; automatic add is disabled.
  required(
    only(policy, ["enabled", "maxIdeas", "autoAdd"]) && policy.enabled === true && positive(policy.maxIdeas, 128),
    "Dynamic intent requires an explicit owner policy and maxIdeas 1..128",
  );
  if (policy.autoAdd === undefined) return;
  const auto = policy.autoAdd;
  required(!config.direct, "Direct projects cannot authorize automatic task expansion");
  required(
    only(auto, ["routes", "maxNewTasks", "maxCallsPerTask", "maxTotalCalls"]) &&
      ids(auto.routes, 32) &&
      auto.routes.length > 0 &&
      positive(auto.maxNewTasks, 32) &&
      positive(auto.maxCallsPerTask, 8) &&
      positive(auto.maxTotalCalls, 256) &&
      auto.maxCallsPerTask <= auto.maxTotalCalls,
    "Invalid bounded automatic task policy",
  );
  required(
    auto.routes.every(
      (id) =>
        id !== config.reviewRoute &&
        config.routes.some((r) => r.id === id && Object.hasOwn(config.pools, r.pool) && MANAGED_TEXT_ROUTES.has(r.use)),
    ),
    "Automatic task routes must be registered managed text executor routes",
  );
}

export function validateUserIdea(value: unknown, graph: IdeaGraph): UserIdeaRequest {
  required(
    only(value, ["id", "text", "targetTask", "baseVersion", "mode", "supersedes", "priority"]) &&
      typeof value.id === "string" &&
      IDEA_ID.test(value.id) &&
      words(value.text, 4000) &&
      (value.mode === "manager" || value.mode === "suggestion") &&
      (value.priority === undefined || (nonnegative(value.priority) && value.priority <= 10)),
    "Invalid user idea",
  );
  const target = value.targetTask,
    version = value.baseVersion;
  if (target !== undefined || version !== undefined || value.mode === "suggestion") {
    required(
      typeof target === "string" && ID.test(target) && positive(version),
      "Idea target and baseVersion must be explicit",
    );
    const found = graph.tasks.find((t) => t.id === target);
    required(
      found && !found.cancelled && found.version === version,
      "Idea target is missing, cancelled or changed; use its current version",
    );
  }
  if (value.supersedes !== undefined) {
    required(
      Array.isArray(value.supersedes) &&
        value.supersedes.length <= 8 &&
        value.supersedes.every((x) => typeof x === "string" && IDEA_ID.test(x) && x !== value.id) &&
        unique(value.supersedes),
      "Invalid superseded idea IDs",
    );
  }
  return structuredClone(value) as UserIdeaRequest;
}

export function captureIdeaBasis(graph: IdeaGraph, targetTask?: string): IdeaBasis {
  const tasks = [...graph.tasks].sort((a, b) => a.id.localeCompare(b.id));
  const versions = Object.fromEntries(tasks.map((t) => [t.id, t.version]));
  const target = targetTask === undefined ? undefined : tasks.find((t) => t.id === targetTask);
  required(targetTask === undefined || target, "Idea target not registered");
  const c = graph.config;
  const fingerprint = sha({
    contract: {
      goal: c.goal,
      inputs: c.inputs,
      acceptance: c.acceptance,
      manager: c.manager,
      // Owner-approved route definitions are hashed internally, never sent back as a model proposal.
      routes: [...c.routes].sort((a, b) => a.id.localeCompare(b.id)),
      pools: Object.keys(c.pools).sort(),
      tokenReserves: Object.fromEntries(Object.entries(c.tokenBudgets ?? {}).map(([k, v]) => [k, v.reserve])),
      reviewRoute: c.reviewRoute,
      direct: !!c.direct,
      workspace: c.workspace,
      finalReview: c.finalReview,
      humanAcceptance: c.humanAcceptance,
      sourceReview: c.sourceReview,
      dynamicIntent: c.dynamicIntent,
      memorySharing: c.memorySharing,
      modelRouting: c.modelRouting,
      planningCaps: graph.planningCaps,
    },
    tasks: tasks.map((t) => ({
      id: t.id,
      version: t.version,
      goal: t.goal,
      input: t.input,
      outputs: t.outputs,
      dependencies: ordered(t.dependencies),
      allowedRoutes: t.allowedRoutes && ordered(t.allowedRoutes),
      maxCalls: t.maxCalls,
      route: t.route,
      cancelled: !!t.cancelled,
    })),
  });
  return { fingerprint, versions, ...(target && { targetTask: target.id, targetVersion: target.version }) };
}
export function ideaBasisCurrent(basis: IdeaBasis, graph: IdeaGraph): boolean {
  try {
    const current = captureIdeaBasis(graph, basis.targetTask);
    return DIGEST.test(basis.fingerprint) && stable(basis) === stable(current);
  } catch {
    return false;
  }
}

function outputs(value: unknown): Output[] {
  required(
    Array.isArray(value) && value.length > 0 && value.length <= 32,
    "Idea requires bounded machine-checkable outputs",
  );
  for (const o of value) {
    required(
      only(o, ["name", "contains", "excludes", "firstLine", "equals"]) &&
        typeof o.name === "string" &&
        FILE.test(o.name) &&
        !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(o.name) &&
        !o.name.endsWith(".") &&
        (o.equals === undefined || words(o.equals)) &&
        (o.firstLine === undefined || (words(o.firstLine) && !/[\r\n]/.test(o.firstLine))) &&
        (o.contains === undefined ||
          (Array.isArray(o.contains) && o.contains.length <= 32 && o.contains.every((x) => words(x)))) &&
        (o.excludes === undefined ||
          (Array.isArray(o.excludes) && o.excludes.length <= 32 && o.excludes.every((x) => words(x)))) &&
        (o.equals !== undefined || o.firstLine !== undefined || (Array.isArray(o.contains) && o.contains.length > 0)),
      "Idea output must use the registered text-check schema",
    );
  }
  required(unique(value.map((o) => o.name.toLowerCase())), "Duplicate idea output name");
  return structuredClone(value) as Output[];
}
function acyclic(taskRows: readonly { id: string; dependencies: readonly string[] }[]): void {
  const byId = new Map(taskRows.map((t) => [t.id, t]));
  required(byId.size === taskRows.length, "Duplicate task ID");
  const done = new Set<string>(),
    active = new Set<string>();
  const visit = (id: string) => {
    if (done.has(id)) return;
    required(!active.has(id), "Idea introduces a dependency cycle");
    const task = byId.get(id);
    required(task, "Idea references an unregistered dependency");
    active.add(id);
    for (const dep of task.dependencies) visit(dep);
    active.delete(id);
    done.add(id);
  };
  for (const t of taskRows) visit(t.id);
}
function closure(tasks: readonly IdeaTask[], root: string): string[] {
  const affected = new Set([root]);
  for (let old = 0; old !== affected.size;) {
    old = affected.size;
    for (const t of tasks) if (t.dependencies.some((id) => affected.has(id))) affected.add(t.id);
  }
  return ordered([...affected]);
}
function exactAffected(value: unknown, expected: string[], mandatory = false): void {
  if (value === undefined && !mandatory) return;
  required(
    ids(value) && stable(ordered(value)) === stable(ordered(expected)),
    "Affected tasks must match the exact dependency closure",
  );
}
function patchFor(value: unknown, target: IdeaTask, graph: IdeaGraph): IdeaRevision {
  required(
    only(value, ["goal", "input", "outputs", "regenerate", "dependencies"]) &&
      words(value.goal) &&
      (value.input === undefined || (typeof value.input === "string" && value.input.length <= 16000)),
    "Invalid idea revision; no authority fields",
  );
  const proposedOutputs = outputs(value.outputs);
  required(
    stable(ordered(proposedOutputs.map((o) => o.name))) === stable(ordered(target.outputs.map((o) => o.name))),
    "Idea revision cannot change file ownership",
  );
  if (value.regenerate !== undefined)
    required(
      Array.isArray(value.regenerate) &&
        value.regenerate.length <= 32 &&
        value.regenerate.every((n) => typeof n === "string" && proposedOutputs.some((o) => o.name === n)) &&
        unique(value.regenerate),
      "Idea regenerate names must belong to the same task",
    );
  if (value.dependencies !== undefined) {
    required(
      ids(value.dependencies) &&
        !value.dependencies.includes(target.id) &&
        value.dependencies.every((id) => graph.tasks.some((t) => t.id === id && !t.cancelled)),
      "Unknown, cancelled or self dependency",
    );
    acyclic(
      graph.tasks.map((t) => ({
        id: t.id,
        dependencies: t.id === target.id ? (value.dependencies as string[]) : t.dependencies,
      })),
    );
  }
  return { ...structuredClone(value), outputs: proposedOutputs } as IdeaRevision;
}
function taskAt(graph: IdeaGraph, idValue: unknown, version: unknown): IdeaTask {
  required(
    typeof idValue === "string" && ID.test(idValue) && positive(version),
    "Suggestion must identify a task and baseVersion",
  );
  const found = graph.tasks.find((t) => t.id === idValue);
  required(found && !found.cancelled && found.version === version, "Stale or unregistered idea target");
  return found;
}
function checkNew(value: unknown, route: unknown, graph: IdeaGraph, coding = false): Task {
  const c = graph.config;
  required(!c.direct, "Direct project cannot expand tasks");
  required(
    only(value, ["id", "goal", "input", "dependencies", "outputs", "allowedRoutes", "maxCalls"]) &&
      typeof value.id === "string" &&
      ID.test(value.id) &&
      !graph.tasks.some((t) => t.id === value.id) &&
      words(value.goal) &&
      typeof value.input === "string" &&
      value.input.length <= 16000 &&
      ids(value.dependencies) &&
      positive(value.maxCalls, Math.min(graph.planningCaps?.maxTaskCalls ?? 8, 8)) &&
      ids(value.allowedRoutes, 32) &&
      value.allowedRoutes.length > 0 &&
      typeof route === "string" &&
      value.allowedRoutes.includes(route),
    "Invalid proposed new task schema or owner scope",
  );
  required(!graph.planningCaps || graph.tasks.length < graph.planningCaps.maxTasks, "Idea exceeds owner task ceiling");
  required(
    value.allowedRoutes.every((id) => id !== c.reviewRoute && c.routes.some((r) => r.id === id)),
    "Idea route is unregistered or reviewer-only",
  );
  required(!c.workspace?.tasks.includes(value.id), "Proposed task is already listed in workspace scope");
  if (coding) {
    required(
      codingAdditionAvailable(c),
      "Coding addition requires the existing pinned workspace and independent source review",
    );
    required(
      value.allowedRoutes.every((id) =>
        c.routes.some((r) => r.id === id && supportsCodingRoute(r.use) && Object.hasOwn(c.pools, r.pool)),
      ),
      "Coding addition requires only registered editing-capable routes",
    );
  }
  const deps = value.dependencies;
  required(
    deps.every((id) => id !== value.id && graph.tasks.some((t) => t.id === id && !t.cancelled)),
    "Idea references an unknown dependency",
  );
  const proposedOutputs = outputs(value.outputs);
  const owned = new Set(graph.tasks.flatMap((t) => t.outputs.map((o) => o.name.toLowerCase())));
  required(
    proposedOutputs.every((o) => !owned.has(o.name.toLowerCase())),
    "Idea output collides with registered file ownership",
  );
  acyclic([...graph.tasks, { id: value.id, dependencies: deps }]);
  return { ...structuredClone(value), outputs: proposedOutputs } as Task;
}
function allowAutoAdd(
  advice: Extract<IdeaAdvice, { action: "add" }>,
  graph: IdeaGraph,
  counters?: IdeaCounters,
): boolean {
  const auto = graph.config.dynamicIntent?.autoAdd,
    t = advice.newTask;
  if (
    advice.coding === true ||
    !auto ||
    !counters ||
    !nonnegative(counters.autoTasks) ||
    !nonnegative(counters.autoCalls) ||
    graph.config.direct
  )
    return false;
  return (
    t.dependencies.length === 0 &&
    !graph.config.workspace?.tasks.includes(t.id) &&
    auto.routes.includes(advice.route) &&
    !!t.allowedRoutes?.every((r) => auto.routes.includes(r)) &&
    counters.autoTasks < auto.maxNewTasks &&
    t.maxCalls! <= auto.maxCallsPerTask &&
    counters.autoCalls + t.maxCalls! <= auto.maxTotalCalls
  );
}

export function validateManagerIdeaAdvice(
  value: unknown,
  request: UserIdeaRequest,
  basis: IdeaBasis,
  graph: IdeaGraph,
  counters?: IdeaCounters,
): IdeaProposal {
  validateDynamicIntentPolicy(graph.config.dynamicIntent, graph.config);
  const idea = validateUserIdea(request, graph);
  required(
    ideaBasisCurrent(basis, graph) && basis.targetTask === idea.targetTask && basis.targetVersion === idea.baseVersion,
    "Idea basis changed; do not apply obsolete advice",
  );
  required(
    object(value) && words(value.report, 2000) && stable(value).length <= 64000,
    "Invalid or oversized manager idea advice",
  );
  let advice: IdeaAdvice,
    affected: string[] = [],
    conflictKind: IdeaProposal["conflictKind"];
  if (value.action === "none") {
    required(only(value, ["action", "report"]), "No-change advice cannot contain instructions");
    advice = { action: "none", report: value.report };
  } else if (value.action === "add") {
    required(
      idea.mode === "manager" &&
        !idea.targetTask &&
        only(value, ["action", "report", "newTask", "route", "affected", "coding"]),
      "Suggestion or targeted idea cannot expand tasks",
    );
    required(
      value.coding === undefined || value.coding === true,
      "Coding grant is an explicit true-only proposal marker",
    );
    const newTask = checkNew(value.newTask, value.route, graph, value.coding === true);
    affected = [newTask.id];
    exactAffected(value.affected, affected);
    advice = {
      action: "add",
      report: value.report,
      newTask,
      route: value.route as string,
      ...(value.coding === true && { coding: true as const }),
      ...(value.affected !== undefined && { affected }),
    };
  } else if (value.action === "revise") {
    required(
      only(value, ["action", "report", "task", "baseVersion", "patch", "affected"]),
      "Revision advice contains unknown fields",
    );
    const target = taskAt(graph, value.task, value.baseVersion);
    required(!idea.targetTask || idea.targetTask === target.id, "Targeted idea cannot revise another task");
    const patch = patchFor(value.patch, target, graph);
    affected = closure(graph.tasks, target.id);
    exactAffected(value.affected, affected);
    advice = {
      action: "revise",
      report: value.report,
      task: target.id,
      baseVersion: target.version,
      patch,
      ...(value.affected !== undefined && { affected }),
    };
  } else if (value.action === "conflict") {
    required(
      only(value, ["action", "report", "affected", "options"]) &&
        Array.isArray(value.options) &&
        value.options.length >= 2 &&
        value.options.length <= 4,
      "Conflict requires two to four typed alternatives",
    );
    const choices: IdeaConflictOption[] = value.options.map((option) => {
      required(
        only(option, ["id", "task", "baseVersion", "patch", "reason"]) &&
          typeof option.id === "string" &&
          ID.test(option.id) &&
          words(option.reason, 500),
        "Invalid conflict option",
      );
      const target = taskAt(graph, option.task, option.baseVersion);
      return {
        id: option.id,
        task: target.id,
        baseVersion: target.version,
        patch: patchFor(option.patch, target, graph),
        reason: option.reason,
      };
    });
    required(
      unique(choices.map((o) => o.id)) && unique(choices.map((o) => stable([o.task, o.baseVersion, o.patch]))),
      "Conflict alternatives must be distinct",
    );
    required(
      !idea.targetTask || choices.some((o) => o.task === idea.targetTask),
      "Conflict must include the specified target",
    );
    const closures = choices.map((o) => closure(graph.tasks, o.task));
    affected = ordered([...new Set(closures.flat())]);
    exactAffected(value.affected, affected, true);
    const overlap = closures.some((a, i) => closures.some((b, j) => i < j && a.some((id) => b.includes(id))));
    conflictKind = overlap ? "dependency-overlap" : "reported-cross-task";
    advice = { action: "conflict", report: value.report, affected, options: choices };
  } else throw new Error("Invalid manager idea action");
  const evidenceIdeaIds = [idea.id, ...(idea.supersedes ?? [])];
  return {
    advice,
    affected,
    sha256: sha({ idea, basis: basis.fingerprint, advice, affected, conflictKind, evidenceIdeaIds }),
    autoAddEligible: advice.action === "add" && allowAutoAdd(advice, graph, counters),
    conflictKind,
    evidenceIdeaIds,
  };
}
