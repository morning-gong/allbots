import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chargedTokens, mergeUsage, usageMeasured, usageReported, type Result } from "../../protocol/validate.ts";
import { normalizeReceipt } from "./receipt.ts";
import { checkedReviewEvidence, type ReviewEvidence } from "./review-evidence.ts";
import {
  classifyFailure,
  clip,
  compactPacket,
  digestFile,
  executorPacket,
  reviewPacket,
  type IncidentKind,
} from "./handoff.ts";
import { validateWorkspace, type ProjectWorkspace } from "./project-workspace.ts";
import {
  bindCodeValidation,
  captureCodeInputs,
  codeReviewFiles,
  codingTask,
  codingDependencyRuns,
  sameCodingDependencies,
  acceptedCodingAttempt,
  type CodeValidationBinding,
  type CodeValidationPreparation,
} from "./source-review.ts";
import { captureSourceEvidence, verifySourceEvidence } from "./source-evidence.ts";
import { localActor } from "./local-actor.ts";
import {
  recommendModelRoute,
  routeFingerprint,
  validateModelRoutingPolicy,
  type ModelRoutingPolicy,
  type RoutingCapability,
  type RoutingDecision,
} from "./model-routing.ts";
import { evidenceIndex } from "./memory-evidence.ts";
import { validateMemoryClaims, type MemoryClaim } from "./memory-claims.ts";
import {
  assertCheckpointScope,
  assertCheckpointTarget,
  checkpointHash,
  checkpointName,
  MemoryCheckpointError,
  storeCheckpoint,
  storedCheckpoint,
  storedCheckpointHistory,
  storedCheckpointIndex,
  type MemoryCheckpointDescriptor,
  type MemoryCheckpointEvidence,
  type MemoryCheckpointPublish,
  type MemoryCheckpointRead,
  type MemoryCheckpointScope,
  type MemoryCheckpointTarget,
} from "./memory-checkpoint.ts";
import {
  captureIdeaBasis,
  codingAdditionAvailable,
  dynamicIdeaLimit,
  ideaBasisCurrent,
  ideaPriority,
  supportsCodingRoute,
  validateDynamicIntentPolicy,
  validateManagerIdeaAdvice,
  validateUserIdea,
  type DynamicIntentPolicy,
  type IdeaBasis,
  type IdeaProposal,
  type UserIdeaRequest,
} from "./dynamic-intent.ts";
import {
  validateMemorySharing,
  storeProjectMemory,
  readProjectMemory,
  listProjectMemoryRevisions,
  type MemorySharing,
} from "./memory-view.ts";

export type Route = {
  id: string;
  app: string;
  model?: string;
  use: string;
  pool: string;
  program?: string;
  command?: string[];
  effort?: string;
  timeout?: number;
};
export type Output = { name: string; contains?: string[]; excludes?: string[]; firstLine?: string; equals?: string };
export type Task = {
  id: string;
  goal: string;
  input: string;
  dependencies: string[];
  outputs: Output[];
  allowedRoutes?: string[];
  maxCalls?: number;
};
export type Config = {
  goal: string;
  inputs: string;
  acceptance: string;
  manager: string;
  routes: Route[];
  pools: Record<string, number>;
  entries: string[];
  tasks: Task[];
  joint?: { file: string; contains: string }[];
  humanAcceptance?: boolean;
  finalReview?: boolean;
  /** Optional dedicated reviewer route. Never assigned a planning or executor turn. */
  reviewRoute?: string;
  cashBudget?: 0;
  maxConcurrent?: number;
  direct?: boolean;
  directTriage?: boolean;
  workspace?: ProjectWorkspace;
  /** Owner opt-in: independent review must cover real source differences and an owner-run validation record. */
  sourceReview?: true;
  /** Owner opt-in to a bounded shared projection and task-scoped evidence reads. */
  memorySharing?: MemorySharing;
  /** Explicit owner policy; without it ideas are advisory and automatic task expansion is disabled. */
  dynamicIntent?: DynamicIntentPolicy;
  /** Owner opt-in; only confirmed next executor attempts may change route. */
  modelRouting?: ModelRoutingPolicy;
  tokenBudgets?: Record<string, { limit: number; reserve: number }>;
};
export type ApprovedPlanning = {
  route: Route;
  result: Result;
  at: string;
  revision: string;
  assignments: { id: string; route: string; reason: string }[];
  caps: {
    maxTasks: number;
    maxTaskCalls: number;
    pools: Record<string, number>;
    tokenBudgets?: Config["tokenBudgets"];
  };
};
type Revision = Pick<Task, "goal" | "outputs"> & { input?: string; regenerate?: string[]; dependencies?: string[] };
export type Source = { entry: string; actor: string; id: string };
type Input = Source & { at: string; kind: string; task?: string; version?: number; data?: unknown };
type RoutingBudgetBinding = {
  routeId: string;
  taskVersion: number;
  tokenReservation?: number;
  basisSha256: string;
};
type Approval = {
  id: number;
  kind: "budget" | "conflict" | "quality" | "acceptance" | "idea";
  task: string;
  question: string;
  evidence: unknown;
  options: { id: string; quality: string; calls: number; tokens?: number }[];
  recommendation: string;
  /** A routed producer budget is never reinterpreted as a generic current-route approval. */
  routingBudget?: RoutingBudgetBinding;
  decision?: string;
};
type Retry = { reason: string; change: string };
export type RoutingOptions = { allowOfflineFixture?: true; now?: number };
type RoutingRecord = RoutingDecision & { omittedCandidates: number };
type PendingRoute = {
  version: number;
  route: string;
  reason: string;
  kind: "owner" | "automatic";
  decision?: RoutingRecord;
};
type Work = Task & {
  version: number;
  priority: number;
  route?: string;
  reason?: string;
  paused?: boolean;
  cancelled?: boolean;
  accepted?: Record<string, string>;
  /** For coding tasks, all accepted outputs came from this single current-version checkout. */
  acceptedRun?: number;
  reuse?: Record<string, string>;
  regenerateFrom?: Record<string, number>;
  retry?: Retry;
  problem?: string;
  routing?: RoutingRecord;
  pendingRoute?: PendingRoute;
  versions: { version: number; goal: string; outputs: Output[] }[];
};
export type Attempt = {
  run: number;
  task: string;
  version: number;
  route: Route;
  reason: string;
  outputs: Output[];
  status: "reserved" | "unknown" | "done";
  at: string;
  finished?: string;
  result?: Result;
  artifact?: Record<string, string>;
  /** Owner-opted literal excerpts only, checked against that invocation's accepted artifact bytes. */
  memoryClaims?: MemoryClaim[];
  retry?: Retry;
  dependencyVersions: Record<string, number>;
  /** Coding dependencies bind their exact accepted attempts as well as requirement versions. */
  dependencyRuns?: Record<string, number>;
  /** Captured locally from this worktree when its full current-version receipt passed. */
  sourceSha256?: string;
  goal: string;
  input: string;
  report?: string;
  reviewEvidence?: ReviewEvidence[];
  codeReviewBinding?: string;
  launch?: "unconfirmed" | "started" | "not-started";
  routing?: RoutingRecord;
  /** Explicit offline test dispatch/evaluation only; normal ticks never authorize probes marked as fixtures. */
  routingFixture?: true;
  /** Conservative per-attempt token reservation for incomplete accounting. */
  tokenReservation?: number;
  /** Original failure-time selection evidence, before the selected next route is rechecked as a short-lived lock. */
  routingBasis?: RoutingRecord;
};
export type Incident = {
  id: number;
  task: string;
  run: number;
  version: number;
  route: string;
  kind: IncidentKind;
  error: string;
  report?: string;
  tried: string;
  suggest: string;
  status: "open" | "triaging" | "resolved" | "human";
  at: string;
};
export type IdeaRecord = {
  key: string;
  request: UserIdeaRequest;
  source: Source;
  basis: IdeaBasis;
  receivedAt: string;
  status: "queued" | "reviewing" | "awaiting-decision" | "applied" | "dismissed" | "noted" | "stale" | "failed";
  targetRun?: number;
  attempt?: number;
  proposal?: IdeaProposal;
  related?: string[];
  decision?: string;
  detail?: string;
  automatic?: { calls: number; task: string };
};
type State = {
  config: Config;
  inputs: Input[];
  tasks: Work[];
  attempts: Attempt[];
  approvals: Approval[];
  incidents: Incident[];
  status: "planning" | "working" | "awaiting-acceptance" | "accepted" | "blocked";
  managerRetry?: Retry;
  questions?: { key: string; text: string; cancelled?: boolean }[];
  ideas?: IdeaRecord[];
  delivery?: Record<string, string>;
  evidence?: string[];
  review?: boolean;
  confirmed?: boolean;
  codeValidation?: CodeValidationBinding;
  planningCaps?: ApprovedPlanning["caps"];
  routingCapabilities?: RoutingCapability[];
};

const PLAN = "@plan";
const FINAL = "@review";
const TRIAGE = "@triage";
const ACCEPT = "@accept";
const ID = /^[a-z][a-z0-9-]{0,47}$/;
const FILE = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const MODEL = /^[a-z0-9][a-z0-9_.:-]{0,99}$/i;
const words = (value: unknown): value is string => typeof value === "string" && !!value.trim();
function producerAllowed(c: Config, task: Task | undefined, id: string) {
  const r = c.routes.find((each) => each.id === id);
  if (
    !r ||
    id === c.reviewRoute ||
    (task?.allowedRoutes && !task.allowedRoutes.includes(id)) ||
    (c.direct && id !== c.manager)
  )
    return false;
  const p = c.modelRouting;
  return (
    !p ||
    (p.allowedRoutes.includes(id) &&
      (!p.lockedRoute || p.lockedRoute === id) &&
      (!p.lockedModel || p.lockedModel === r.model))
  );
}
function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const unique = (items: string[]) => new Set(items).size === items.length;
const passes = (o: Output, text: unknown): text is string =>
  words(text) &&
  (o.equals === undefined || text === o.equals) &&
  (o.firstLine === undefined || text.split(/\r?\n/, 1)[0] === o.firstLine) &&
  (o.contains ?? []).every((part) => text.includes(part)) &&
  (o.excludes ?? []).every((part) => !text.includes(part));

function checkOutputs(outputs: Output[]) {
  requireThat(
    Array.isArray(outputs) &&
      outputs.length &&
      outputs.every(
        (item) =>
          item &&
          FILE.test(item.name) &&
          !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(item.name) &&
          !/\.$/.test(item.name) &&
          (item.equals === undefined || words(item.equals)) &&
          (item.firstLine === undefined || (words(item.firstLine) && !/[\r\n]/.test(item.firstLine))) &&
          (item.contains === undefined || (Array.isArray(item.contains) && item.contains.every(words))) &&
          (item.excludes === undefined || (Array.isArray(item.excludes) && item.excludes.every(words))) &&
          (item.equals !== undefined || item.firstLine !== undefined || item.contains?.length),
      ) &&
      unique(outputs.map((item) => item.name.toLowerCase())),
    "交付文件必须有唯一文件名和可执行的内容检查",
  );
}

function checkDependencies(tasks: Task[]) {
  const seen = new Set<string>();
  const visiting = new Set<string>();
  const visit = (task: Task) => {
    if (seen.has(task.id)) return;
    requireThat(!visiting.has(task.id), "任务依赖存在循环");
    visiting.add(task.id);
    for (const id of task.dependencies) {
      const depended = tasks.find((item) => item.id === id);
      requireThat(depended, `任务 ${task.id} 的依赖 ${id} 未登记`);
      visit(depended);
    }
    visiting.delete(task.id);
    seen.add(task.id);
  };
  for (const task of tasks) {
    visit(task);
  }
}

function checkConfig(c: Config) {
  requireThat(
    c.maxConcurrent === undefined || (positive(c.maxConcurrent) && c.maxConcurrent <= 32),
    "项目并发上限必须为 1 到 32",
  );
  requireThat(words(c.goal) && typeof c.inputs === "string" && words(c.acceptance), "需要目标、输入和验收说明");
  requireThat(c.cashBudget === undefined || c.cashBudget === 0, "此入口只支持现金预算为零的连接");
  requireThat(
    Array.isArray(c.entries) && c.entries.length && c.entries.every((e) => ID.test(e)) && unique(c.entries),
    "需要已授权的入口编号",
  );
  requireThat(
    object(c.pools) && Object.entries(c.pools).every(([k, v]) => ID.test(k) && positive(v)),
    "调用次数上限需为正整数",
  );
  requireThat(
    Array.isArray(c.routes) &&
      c.routes.length &&
      c.routes.every(
        (r) =>
          r &&
          ID.test(r.id) &&
          ID.test(r.use) &&
          words(r.app) &&
          Object.hasOwn(c.pools, r.pool) &&
          (r.model === undefined || MODEL.test(r.model)) &&
          (r.use !== "workbuddy" || !!r.model) &&
          (r.program === undefined || words(r.program)) &&
          (r.command === undefined || (Array.isArray(r.command) && r.command.length && r.command.every(words))) &&
          (r.effort === undefined || /^[a-z]+$/.test(r.effort)) &&
          (r.timeout === undefined || positive(r.timeout)),
      ) &&
      unique(c.routes.map((r) => r.id)),
    "运行路线、模型或预算池无效",
  );
  requireThat(
    c.routes.some((r) => r.id === c.manager),
    "指定的经理路线未登记",
  );
  requireThat(
    c.reviewRoute === undefined ||
      (c.finalReview === true && c.reviewRoute !== c.manager && c.routes.some((r) => r.id === c.reviewRoute)),
    "Independent reviewer must be a registered non-manager route with finalReview enabled",
  );
  requireThat(
    Array.isArray(c.tasks) &&
      c.tasks.length &&
      c.tasks.every(
        (t) =>
          t &&
          ID.test(t.id) &&
          words(t.goal) &&
          typeof t.input === "string" &&
          Array.isArray(t.dependencies) &&
          (t.maxCalls === undefined || positive(t.maxCalls)),
      ) &&
      unique(c.tasks.map((t) => t.id)),
    "任务编号、目标、输入、依赖或尝试上限无效",
  );
  requireThat(
    c.directTriage === undefined || (typeof c.directTriage === "boolean" && !!c.direct),
    "Direct triage requires direct mode",
  );
  requireThat(
    c.tokenBudgets === undefined ||
      (object(c.tokenBudgets) &&
        Object.entries(c.tokenBudgets).every(
          ([id, budget]) =>
            Object.hasOwn(c.pools, id) &&
            object(budget) &&
            positive(budget.limit) &&
            positive(budget.reserve) &&
            budget.reserve <= budget.limit,
        )),
    "Invalid token budget",
  );
  requireThat(
    !c.direct || (c.routes.filter((r) => r.id !== c.reviewRoute).length === 1 && c.tasks.length === 1),
    "直接执行仅支持一个任务、一条执行路线",
  );
  for (const task of c.tasks) {
    requireThat(
      task.allowedRoutes === undefined ||
        (Array.isArray(task.allowedRoutes) &&
          task.allowedRoutes.length &&
          task.allowedRoutes.every((id) => id !== c.reviewRoute && c.routes.some((r) => r.id === id))),
      "任务指定的允许路线无效",
    );
  }
  checkDependencies(c.tasks);
  validateMemorySharing(c);
  validateDynamicIntentPolicy(c.dynamicIntent, c);
  validateWorkspace(c);
  validateModelRoutingPolicy(c.modelRouting, c.routes, c.reviewRoute);
  if (c.modelRouting) {
    requireThat(c.modelRouting.allowedRoutes.length <= 128, "Model routing allowlist exceeds bounded size");
    requireThat(
      c.tasks.every((t) => c.routes.some((r) => producerAllowed(c, t, r.id))),
      "A task has no owner-authorized model route",
    );
    requireThat(
      (c.dynamicIntent?.autoAdd?.routes ?? []).every((id) => producerAllowed(c, undefined, id)),
      "Automatic task routes cannot exceed the model routing policy",
    );
  }
  requireThat(
    c.sourceReview === undefined ||
      (c.sourceReview === true &&
        !!c.workspace &&
        !!c.reviewRoute &&
        c.finalReview === true &&
        c.humanAcceptance === true &&
        c.routes.some((route) => route.id === c.reviewRoute && ["codex", "claude", "antigravity"].includes(route.use))),
    "Source review requires pinned worktrees, a distinct file-capable read-only reviewer and human acceptance",
  );
  for (const task of c.tasks) checkOutputs(task.outputs);
  const names = c.tasks.flatMap((t) => t.outputs.map((o) => o.name));
  requireThat(unique(names.map((name) => name.toLowerCase())), "每个交付文件只能由一张任务单负责");
  requireThat(
    c.joint === undefined ||
      (Array.isArray(c.joint) && c.joint.every((j) => j && names.includes(j.file) && words(j.contains))),
    "联合检查引用了无效的交付文件",
  );
}

function approve(s: State, input: Omit<Approval, "id" | "decision">) {
  if (s.approvals.some((a) => a.task === input.task && a.kind === input.kind && !a.decision)) return;
  s.approvals.push({ ...input, id: s.approvals.length + 1 });
}

function hold(s: State, task: string) {
  return (
    s.approvals.some((a) => a.task === task && !a.decision) ||
    !!s.ideas?.some(
      (idea) =>
        (idea.status === "awaiting-decision" && idea.proposal?.affected.includes(task)) ||
        ([FINAL, ACCEPT].includes(task) && ["queued", "reviewing", "awaiting-decision"].includes(idea.status)),
    )
  );
}

/** Recheck the authenticated transport scope against the authoritative current project, never a cached view. */
function currentCheckpointAttempt(s: State, scope: MemoryCheckpointScope) {
  assertCheckpointScope(scope);
  const policy = s.config.memorySharing;
  if (policy?.enabled !== true) throw new MemoryCheckpointError("unauthorized");
  if (scope.policyHash !== checkpointHash(policy)) throw new MemoryCheckpointError("stale");
  const tasks = s.tasks.filter((t) => t.id === scope.task);
  const task = tasks.length === 1 ? tasks[0] : undefined;
  const attempts = s.attempts.filter((a) => a.run === scope.run);
  const attempt = attempts.length === 1 ? attempts[0] : undefined;
  const registered = s.config.routes.find((r) => r.id === scope.route);
  if (
    !task ||
    !attempt ||
    !registered ||
    task.version !== scope.version ||
    task.route !== scope.route ||
    attempt.task !== scope.task ||
    attempt.version !== scope.version ||
    attempt.status !== "reserved" ||
    attempt.launch === "not-started" ||
    attempt.route.id !== scope.route ||
    checkpointHash(attempt.route) !== scope.routeHash ||
    checkpointHash(registered) !== scope.routeHash ||
    task.accepted !== undefined ||
    task.paused ||
    task.cancelled ||
    task.problem ||
    hold(s, task.id) ||
    s.attempts.some((a) => a.task === task.id && a.run > attempt.run) ||
    Object.keys(attempt.dependencyVersions).length !== new Set(task.dependencies).size ||
    !task.dependencies.every((id) =>
      s.tasks.some(
        (dep) =>
          dep.id === id &&
          dep.version === attempt.dependencyVersions[id] &&
          !!dep.accepted &&
          !dep.cancelled &&
          !hold(s, id),
      ),
    ) ||
    (codingTask(s.config, task.id) && !sameCodingDependencies(s.config, s.tasks, task, attempt))
  )
    throw new MemoryCheckpointError("stale");
  // The low-level trusted callback cannot grant provisional publishing/reading to a route whose
  // managed adapter never receives the checkpoint capability, even if the rest of its scope matches.
  if (!["codex", "claude", "antigravity"].includes(attempt.route.use)) throw new MemoryCheckpointError("unauthorized");
  return { task, attempt, policy };
}
function currentCheckpointNames(current: ReturnType<typeof currentCheckpointAttempt>): string[] {
  const { task, attempt, policy } = current;
  const grant =
    policy.checkpointPublishers && Object.hasOwn(policy.checkpointPublishers, task.id)
      ? policy.checkpointPublishers[task.id]
      : undefined;
  if (!Array.isArray(grant) || !grant.length || !grant.every(checkpointName))
    throw new MemoryCheckpointError("unauthorized");
  // Owner registration is necessary but not sufficient: a reused/unassigned output is not
  // automatically writable by this specific attempt, and an obsolete contract's name is not current.
  const allowed = grant.filter(
    (name) =>
      task.outputs.filter((o) => o.name === name).length === 1 &&
      attempt.outputs.filter((o) => o.name === name).length === 1,
  );
  if (!allowed.length) throw new MemoryCheckpointError("unauthorized");
  return allowed;
}
function checkpointReadContext(s: State, readerScope: MemoryCheckpointScope, target: MemoryCheckpointTarget) {
  const reader = currentCheckpointAttempt(s, readerScope);
  const grant =
    reader.policy.readers && Object.hasOwn(reader.policy.readers, readerScope.task)
      ? reader.policy.readers[readerScope.task]
      : undefined;
  if (
    target.targetTask === readerScope.task ||
    grant?.checkpoints !== true ||
    !Array.isArray(grant.tasks) ||
    !grant.tasks.includes(target.targetTask)
  )
    throw new MemoryCheckpointError("unauthorized");
  const candidates = s.attempts.filter((a) => a.run === target.run);
  const attempt = candidates.length === 1 ? candidates[0] : undefined;
  if (!attempt || attempt.task !== target.targetTask || attempt.version !== target.version)
    throw new MemoryCheckpointError("stale");
  const publisherScope: MemoryCheckpointScope = {
    task: target.targetTask,
    run: target.run,
    version: target.version,
    route: attempt.route.id,
    routeHash: checkpointHash(attempt.route),
    policyHash: readerScope.policyHash,
  };
  return { scope: publisherScope, names: currentCheckpointNames(currentCheckpointAttempt(s, publisherScope)) };
}

function ideaCounters(s: State) {
  const used = (s.ideas ?? []).flatMap((i) => (i.automatic ? [i.automatic] : []));
  return { autoTasks: used.length, autoCalls: used.reduce((sum, i) => sum + i.calls, 0) };
}
const controlActive = (s: State) => s.attempts.some((a) => a.task.startsWith("@") && a.status !== "done");
function refreshIdeas(s: State) {
  let changed = false;
  for (const i of s.ideas ?? []) {
    if (i.status === "awaiting-decision" && !ideaBasisCurrent(i.basis, s)) {
      i.status = "stale";
      i.detail = "Task requirements/routes changed after advice; submit a fresh idea for the current contract.";
      for (const a of s.approvals) if (a.task === i.key && !a.decision) a.decision = "superseded";
      changed = true;
    }
  }
  return changed;
}
function currentSuggestions(s: State, task: string, version: number) {
  return (s.ideas ?? []).filter(
    (i) =>
      i.request.mode === "suggestion" &&
      i.request.targetTask === task &&
      i.request.baseVersion === version &&
      !["dismissed", "stale", "applied"].includes(i.status),
  );
}
function validateTaskAppend(s: State, task: Task, routeId: string, coding?: true): Route {
  requireThat(!s.config.direct && s.status !== "planning", "Cannot add tasks before planning or in direct mode");
  if (s.planningCaps)
    requireThat(
      s.tasks.length < s.planningCaps.maxTasks && (task.maxCalls ?? 2) <= s.planningCaps.maxTaskCalls,
      "New task exceeds owner-approved planning caps",
    );
  const selected = route(s, routeId);
  requireThat(selected.id !== s.config.reviewRoute, "A reviewer-only route cannot produce artifacts");
  requireThat(!task.allowedRoutes || task.allowedRoutes.includes(selected.id), "Route not permitted");
  requireThat(producerAllowed(s.config, task, selected.id), "Route conflicts with the owner model routing policy");
  let workspace = s.config.workspace;
  if (coding === true) {
    requireThat(
      workspace && codingAdditionAvailable(s.config) && supportsCodingRoute(selected.use),
      "Coding addition requires the owner's existing pinned workspace and independent source/human review",
    );
    // The proposal cannot provide a repository, base or a new route. Validate the entire prospective
    // project (including pinnedRoot and every allowed editing route) before exposing an approval.
    workspace = { ...workspace, tasks: [...workspace.tasks, task.id] };
  }
  checkConfig({ ...s.config, tasks: [...s.tasks, task], workspace });
  return selected;
}
function appendTask(s: State, task: Task, routeId: string, reason: string, coding?: true) {
  const selected = validateTaskAppend(s, task, routeId, coding);
  s.config.tasks.push(task);
  s.tasks.push({
    ...task,
    priority: 0,
    version: 1,
    route: selected.id,
    reason,
    versions: [{ version: 1, goal: task.goal, outputs: task.outputs }],
  });
  if (coding === true) s.config.workspace = { ...s.config.workspace!, tasks: [...s.config.workspace!.tasks, task.id] };
  for (const a of s.approvals.filter((a) => [FINAL, ACCEPT].includes(a.task) && !a.decision)) a.decision = "superseded";
  delete s.review;
  delete s.confirmed;
  delete s.delivery;
  delete s.evidence;
  delete s.codeValidation;
  s.status = "working";
}
function autoIdeaBudgetFits(s: State, task: Task, routeId: string, options: RoutingOptions = {}) {
  const selected = route(s, routeId),
    pool = tally(s)[selected.pool];
  const committed = s.tasks
    .filter((t) => t.route && !t.cancelled && !t.accepted && route(s, t.route).pool === selected.pool)
    .reduce((sum, t) => sum + Math.max(0, (t.maxCalls ?? 2) - usedCalls(s, t)), 0);
  const review = s.config.finalReview && route(s, roleRoute(s, FINAL)).pool === selected.pool ? 1 : 0;
  const total = committed + (task.maxCalls ?? 2) + review;
  const baseFits =
    pool.spent + pool.reserved + total <= pool.limit &&
    (!pool.tokenBudget ||
      pool.tokenBudget.spent + pool.tokenBudget.reserved + total * pool.tokenBudget.reserve <= pool.tokenBudget.limit);
  if (!baseFits || !s.config.modelRouting) return baseFits;

  // Check the actual next producer on an isolated, prospective graph. Appending a task invalidates
  // prior final acceptance/review, so reserve a fresh review without touching the real graph.
  const prospective: State = {
    ...s,
    config: { ...s.config, tasks: [...s.config.tasks, task] },
    tasks: [
      ...s.tasks,
      {
        ...task,
        version: 1,
        priority: 0,
        route: routeId,
        versions: [{ version: 1, goal: task.goal, outputs: task.outputs }],
      },
    ],
    status: "working",
    review: undefined,
  };
  const decision = routingDecision(prospective, task.id, options);
  const candidate = decision.candidates.find((c) => c.eligible && c.routeId === decision.selectedRouteId);
  if (
    decision.status !== "recommended" ||
    !candidate?.budget ||
    !s.config.dynamicIntent?.autoAdd?.routes.includes(candidate.routeId)
  )
    return false;

  // The route chosen by the real router may belong to a different pool than the proposal. Keep
  // the existing assigned/pending commitments there too, not just the proposal's pool.
  const existing = s.tasks.flatMap((t) => {
    if (t.cancelled || t.accepted) return [];
    const ids = [
      ...new Set([t.route, t.pendingRoute?.version === t.version ? t.pendingRoute.route : undefined]),
    ].filter((id): id is string => !!id && route(s, id).pool === candidate.pool);
    return ids.length ? [{ task: t, ids, calls: Math.max(0, (t.maxCalls ?? 2) - usedCalls(s, t)) }] : [];
  });
  const newCalls = task.maxCalls ?? 2;
  const neededCalls = existing.reduce((sum, t) => sum + t.calls, newCalls);
  if (!Number.isSafeInteger(neededCalls) || neededCalls > candidate.budget.poolRemaining) return false;
  const tokens = candidate.budget.tokens;
  if (!tokens) return true;
  const reserve = tally(s)[candidate.pool].tokenBudget!.reserve;
  // Use the new attempt's actual conservative prediction (including the route's current prior/measurements),
  // not merely the configured base reserve. Retain the base and any known larger predictions for old work.
  const neededTokens = existing.reduce((sum, entry) => {
    const previous = entry.task.routing?.version === entry.task.version ? entry.task.routing.candidates : [];
    const committed = Math.max(
      reserve,
      ...entry.ids.map((id) =>
        Math.max(
          id === candidate.routeId && !codingTask(s.config, entry.task.id) ? tokens.nextReservation : 0,
          s.config.modelRouting?.priors?.[id]?.tokens ?? 0,
          previous.find((c) => c.routeId === id)?.budget?.tokens?.nextReservation ?? 0,
        ),
      ),
    );
    return sum + entry.calls * Math.ceil(committed);
  }, newCalls * tokens.nextReservation);
  return Number.isSafeInteger(neededTokens) && neededTokens <= tokens.remaining;
}

function tally(s: State) {
  return Object.fromEntries(
    Object.entries(s.config.pools).map(([id, limit]) => {
      const attempts = s.attempts.filter((a) => a.route.pool === id);
      const counted = attempts.filter((a) => a.status === "done" && a.launch !== "not-started");
      const reserved = attempts.filter((a) => a.status !== "done").length;
      const tokenBudget = s.config.tokenBudgets?.[id];
      const reservedFor = (a: Attempt) => Math.max(tokenBudget?.reserve ?? 0, a.tokenReservation ?? 0);
      const tokenSpent = counted.reduce((sum, a) => sum + chargedTokens(a.result?.usage, reservedFor(a)), 0);
      const actual = (field: "input" | "output" | "cached" | "cost") => {
        if (!counted.length) return null;
        const known = counted.flatMap((a) => usageReported(a.result?.usage, field) ?? []);
        const measured = counted.filter((a) => usageMeasured(a.result?.usage, field)).length;
        const partial = known.length - measured;
        return {
          reported: known.length ? known.reduce((x, y) => x + y, 0) : null,
          unknownAttempts: counted.length - measured,
          ...(partial > 0 && { partialAttempts: partial }),
        };
      };
      return [
        id,
        {
          limit,
          reserved,
          spent: counted.length,
          subscription: null,
          ...(tokenBudget && {
            tokenBudget: {
              ...tokenBudget,
              spent: tokenSpent,
              reserved: attempts
                .filter((a) => a.status !== "done")
                .reduce((sum, a) => sum + Math.max(reservedFor(a), chargedTokens(a.result?.usage, reservedFor(a))), 0),
              estimatedAttempts: counted.filter(
                (a) => !usageMeasured(a.result?.usage, "input") || !usageMeasured(a.result?.usage, "output"),
              ).length,
            },
          }),
          inputTokens: actual("input"),
          outputTokens: actual("output"),
          cachedInputTokens: actual("cached"),
          reportedUsd: actual("cost"),
          cashUsd: null,
        },
      ];
    }),
  );
}

function routingDecision(s: State, id: string, options: RoutingOptions = {}): RoutingDecision {
  const task = s.tasks.find((t) => t.id === id);
  const policy = s.config.modelRouting;
  if (policy && hold(s, id))
    return {
      status: "blocked",
      task: id,
      version: task?.version,
      currentRoute: task?.route,
      reasons: ["task-held"],
      explanation: "Current owner approval or dynamic idea holds this task.",
      candidates: [],
    };
  const effective =
    policy && task && task.pendingRoute?.version === task.version
      ? { ...policy, lockedRoute: task.pendingRoute.route }
      : policy;
  return recommendModelRoute({ ...s, budget: tally(s) }, id, effective, s.routingCapabilities ?? [], options);
}

// Keep the current decision and launch snapshot bounded and independent of CLI program paths / probe stdout.
function routingRecord(decision: RoutingDecision): RoutingRecord {
  const { candidates, ...base } = decision;
  const record: RoutingRecord = { ...base, candidates: [], omittedCandidates: candidates.length };
  const labels = (value: string | undefined) =>
    value === undefined || /^[\p{L}\p{N} ._+()-]{1,160}$/u.test(value) ? value : "registered-app";
  const ordered = candidates
    .slice()
    .sort(
      (a, b) =>
        Number(b.routeId === decision.selectedRouteId) - Number(a.routeId === decision.selectedRouteId) ||
        Number(b.eligible) - Number(a.eligible) ||
        (a.routeId < b.routeId ? -1 : a.routeId > b.routeId ? 1 : 0),
    );
  for (const c of ordered) {
    if (record.candidates.length >= 16) break;
    const entry = {
      ...c,
      app: labels(c.app)!,
      ...(c.capability && { capability: { ...c.capability, defaultIdentity: labels(c.capability.defaultIdentity) } }),
    };
    record.candidates.push(entry);
    if (Buffer.byteLength(JSON.stringify(record)) > 16 * 1024) {
      record.candidates.pop();
      break;
    }
    record.omittedCandidates--;
  }
  return record;
}

function sourceInput(s: State, source: Source, kind: string, details: Omit<Input, keyof Source | "kind" | "at"> = {}) {
  requireThat(s.config.entries.includes(source.entry) && words(source.actor) && words(source.id), "入口或身份未经授权");
  const prior = s.inputs.find((item) => item.entry === source.entry && item.id === source.id);
  if (prior) {
    requireThat(
      prior.actor === source.actor &&
        prior.kind === kind &&
        JSON.stringify([prior.task, prior.version, prior.data]) ===
          JSON.stringify([details.task, details.version, details.data]),
      "同一个输入编号已用于另一条指令",
    );
    return false;
  }
  s.inputs.push({ ...source, ...details, kind, at: new Date().toISOString() });
  return true;
}
function originalLocalOwner(s: State, source: Source) {
  const starts = s.inputs.filter((input) => input.kind === "start");
  const start = starts.length === 1 ? starts[0] : undefined;
  return !!start && source.entry === start.entry && source.actor === start.actor && source.actor === localActor();
}

function route(s: State, id: string) {
  const found = s.config.routes.find((r) => r.id === id);
  requireThat(found, `路线未登记：${id}`);
  return found;
}

function roleRoute(s: State, id: string) {
  if (id === FINAL) return s.config.reviewRoute ?? s.config.manager;
  return s.tasks.find((t) => t.id === id)?.route ?? s.config.manager;
}

function affected(s: State, root: Work) {
  const ids = new Set([root.id]);
  for (let previous = 0; ids.size !== previous;) {
    previous = ids.size;
    for (const task of s.tasks) if (task.dependencies.some((id) => ids.has(id))) ids.add(task.id);
  }
  return s.tasks.filter((task) => ids.has(task.id));
}

function revise(s: State, task: Work, patch: Revision) {
  for (const item of affected(s, task)) {
    const independent = item === task;
    if (independent) {
      const graphChanged =
        patch.dependencies !== undefined &&
        JSON.stringify([...item.dependencies].sort()) !== JSON.stringify([...patch.dependencies].sort());
      const reusable = graphChanged ? {} : { ...item.reuse, ...item.accepted };
      item.goal = patch.goal;
      if (patch.dependencies !== undefined) {
        requireThat(Array.isArray(patch.dependencies) && unique(patch.dependencies), "Invalid dependencies");
        checkDependencies(s.tasks.map((t) => (t.id === item.id ? { ...t, dependencies: patch.dependencies! } : t)));
        item.dependencies = patch.dependencies;
      }
      if (patch.input !== undefined) item.input = patch.input;
      item.regenerateFrom = {
        ...item.regenerateFrom,
        ...Object.fromEntries(
          (graphChanged ? item.outputs.map((o) => o.name) : (patch.regenerate ?? [])).map((name) => [
            name,
            item.version + 1,
          ]),
        ),
      };
      item.outputs = patch.outputs;
      item.reuse = Object.fromEntries(
        item.outputs.flatMap((o) =>
          !patch.regenerate?.includes(o.name) && passes(o, reusable[o.name]) ? [[o.name, reusable[o.name]]] : [],
        ),
      );
      if (codingTask(s.config, item.id)) delete item.reuse;
    } else {
      delete item.reuse;
    }
    item.version++;
    item.versions.push({ version: item.version, goal: item.goal, outputs: item.outputs });
    delete item.accepted;
    delete item.acceptedRun;
    delete item.problem;
    delete item.retry;
    delete item.routing;
    delete item.pendingRoute;
    for (const approval of s.approvals.filter((a) => a.task === item.id && !a.decision))
      approval.decision = "superseded";
    for (const incident of s.incidents.filter((entry) => entry.task === item.id && entry.status !== "resolved"))
      incident.status = "resolved";
  }
  for (const a of s.approvals.filter((a) => [FINAL, ACCEPT].includes(a.task) && !a.decision)) a.decision = "superseded";
  delete s.delivery;
  delete s.evidence;
  delete s.confirmed;
  delete s.review;
  delete s.codeValidation;
  s.status = s.status === "planning" ? "planning" : "working";
}

function hydrate(state: State): State {
  state.incidents ??= [];
  return state;
}

function usedCalls(s: State, task: Work) {
  return s.attempts.filter((a) => a.task === task.id && a.version === task.version && a.launch !== "not-started")
    .length;
}

function diagnose(s: State) {
  const tasks = s.tasks.map((task) => {
    const running = s.attempts.some((a) => a.task === task.id && a.status !== "done");
    const dependencies = task.dependencies.filter((id) => !s.tasks.find((item) => item.id === id)?.accepted);
    const failedDependencies = dependencies.filter((id) => s.tasks.find((item) => item.id === id)?.problem);
    const incident = s.incidents.find(
      (item) => item.task === task.id && (item.status === "open" || item.status === "triaging"),
    );
    let reason = "queued";
    if (task.cancelled) reason = "cancelled";
    else if (task.accepted) reason = "passed";
    else if (running) reason = "running";
    else if (hold(s, task.id)) reason = "approval";
    else if (task.paused) reason = "paused";
    else if (incident) reason = "triage";
    else if (task.problem) reason = "failed";
    else if (dependencies.length) reason = "dependency";
    else if (!task.route) reason = "planning";
    else if (task.routing?.version === task.version && task.routing.status === "blocked") reason = "routing";
    return { task: task.id, reason, dependencies, failedDependencies };
  });
  const ready = tasks.filter((item) => item.reason === "queued").map((item) => item.task);
  const unfinished = tasks.filter((item) => item.reason !== "passed" && item.reason !== "cancelled");
  const active = s.attempts.some((a) => a.status !== "done");
  return {
    ready,
    tasks,
    stalled:
      !active &&
      unfinished.length > 0 &&
      ready.length === 0 &&
      s.status !== "accepted" &&
      s.status !== "awaiting-acceptance" &&
      s.status !== "planning",
    incidents: s.incidents.filter((item) => item.status !== "resolved"),
  };
}

function planSummary(s: State) {
  const plan = s.attempts.findLast((a) => a.task === PLAN && a.status === "done");
  return {
    report: plan?.report,
    assignments: s.tasks.map((task) => ({ id: task.id, route: task.route, reason: task.reason })),
  };
}

function upstreamSummary(s: State, task: Work) {
  const latest = s.attempts.findLast((a) => a.task === task.id && a.report);
  return {
    id: task.id,
    version: task.version,
    route: task.route,
    reason: task.reason,
    accepted: !!task.accepted,
    report: latest?.report,
    files: task.outputs.map((output) =>
      digestFile(output.name, task.accepted?.[output.name], task.accepted?.[output.name] ? "passed" : "missing"),
    ),
  };
}

function evaluate(s: State) {
  if (s.status === "planning" || (s.status === "blocked" && !s.tasks.every((t) => t.route))) return;
  // Historic records without a bound coding run cannot silently be treated as current source. Invalidate
  // those records and their dependents; changing a coding version always requires a new complete checkout.
  for (const task of s.tasks.filter((t) => codingTask(s.config, t.id))) {
    delete task.reuse;
    if (task.accepted && !acceptedCodingAttempt(s.config, s.tasks, s.attempts, task)) {
      for (const item of affected(s, task)) {
        delete item.accepted;
        delete item.acceptedRun;
        delete item.reuse;
      }
      delete s.codeValidation;
      delete s.review;
      delete s.confirmed;
      for (const a of s.approvals.filter((a) => [FINAL, ACCEPT].includes(a.task) && !a.decision))
        a.decision = "superseded";
    }
  }
  for (const task of s.tasks) {
    if (
      !codingTask(s.config, task.id) &&
      !task.accepted &&
      !task.cancelled &&
      !hold(s, task.id) &&
      !s.attempts.some((a) => a.task === task.id && a.status !== "done") &&
      task.dependencies.every((id) => s.tasks.find((t) => t.id === id)?.accepted) &&
      task.outputs.every((o) => passes(o, task.reuse?.[o.name]))
    )
      task.accepted = task.reuse;
    if (task.accepted || task.cancelled) delete task.pendingRoute;
  }
  if (!s.tasks.every((t) => t.accepted && !t.cancelled && !hold(s, t.id))) {
    delete s.delivery;
    delete s.evidence;
    s.status = "working";
    return;
  }
  if (s.ideas?.some((i) => ["queued", "reviewing", "awaiting-decision"].includes(i.status))) {
    // Existing workers can finish, but do not deliver a version while an authenticated new request is unresolved.
    for (const a of s.approvals) if (a.task === ACCEPT && !a.decision) a.decision = "superseded";
    delete s.delivery;
    delete s.evidence;
    s.status = "working";
    return;
  }
  const files = Object.assign({}, ...s.tasks.map((t) => t.accepted)) as Record<string, string>;
  const missing = (s.config.joint ?? []).filter((j) => !files[j.file]?.includes(j.contains));
  if (missing.length) {
    s.status = "blocked";
    approve(s, {
      kind: "quality",
      task: ACCEPT,
      question: "联合检查失败。哪些任务需要修改？",
      evidence: missing,
      options: [{ id: "revise", quality: "按原验收条件修改相关任务", calls: 1 }],
      recommendation: "revise",
    });
    return;
  }
  if (s.config.finalReview && s.review !== true) {
    s.status = s.review === false ? "blocked" : "working";
    return;
  }
  if (s.config.humanAcceptance && !s.confirmed) {
    s.status = "awaiting-acceptance";
    approve(s, {
      kind: "acceptance",
      task: ACCEPT,
      question: "各项检查已通过，是否接受交付？",
      evidence: s.config.sourceReview
        ? {
            files: Object.keys(files),
            codeValidation: s.codeValidation?.id,
            sourceBinding: s.codeValidation?.sha256,
            validationProof: s.codeValidation?.proofSha256,
          }
        : Object.keys(files),
      options: [
        { id: "accept", quality: "接受当前交付", calls: 0 },
        { id: "revise", quality: "保留证据并修改相关任务", calls: 1 },
      ],
      recommendation: "accept",
    });
    return;
  }
  s.delivery = files;
  s.evidence = [
    ...s.tasks.flatMap((t) => t.outputs.map((o) => `${t.id} v${t.version} / ${o.name} 通过内容检查`)),
    ...(s.config.joint ?? []).map((j) => `${j.file} 通过联合检查`),
    ...(s.review ? ["经理复核通过"] : []),
    ...(s.confirmed ? ["负责人确认通过"] : []),
  ];
  s.status = "accepted";
}

export class Project {
  db: DatabaseSync;
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, "project.db"));
    this.db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS project (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)",
    );
  }
  close() {
    this.db.close();
  }
  create(config: Config, source: Source, planning?: ApprovedPlanning) {
    checkConfig(config);
    if (planning) {
      requireThat(
        !config.direct &&
          planning.revision === source.id &&
          /^[a-f0-9]{64}$/.test(planning.revision) &&
          planning.result.outcome === "done" &&
          JSON.stringify(planning.route) === JSON.stringify(config.routes.find((r) => r.id === config.manager)) &&
          !Number.isNaN(Date.parse(planning.at)) &&
          Array.isArray(planning.assignments) &&
          planning.assignments.length === config.tasks.length &&
          unique(planning.assignments.map((a) => a.id)) &&
          planning.assignments.every(
            (a) =>
              words(a.reason) &&
              a.route !== config.reviewRoute &&
              config.routes.some((r) => r.id === a.route) &&
              config.tasks.some(
                (t) => t.id === a.id && t.allowedRoutes?.includes(a.route) && producerAllowed(config, t, a.route),
              ),
          ),
        "Pre-approved planning receipt does not match the authorized project configuration",
      );
      const { caps } = planning;
      requireThat(
        caps &&
          positive(caps.maxTasks) &&
          config.tasks.length <= caps.maxTasks &&
          positive(caps.maxTaskCalls) &&
          config.tasks.every((t) => (t.maxCalls ?? 2) <= caps.maxTaskCalls) &&
          Object.keys(config.pools).length === Object.keys(caps.pools).length &&
          Object.entries(config.pools).every(([pool, n]) => positive(caps.pools[pool]) && n <= caps.pools[pool]) &&
          JSON.stringify(config.tokenBudgets ?? {}) === JSON.stringify(caps.tokenBudgets ?? {}),
        "Project exceeds the owner planning caps",
      );
      const required: Record<string, number> = { [planning.route.pool]: 1 };
      const reserve = (id: string, n: number) => {
        required[id] = (required[id] ?? 0) + n;
      };
      for (const a of planning.assignments)
        reserve(
          config.routes.find((r) => r.id === a.route)!.pool,
          config.tasks.find((t) => t.id === a.id)!.maxCalls ?? 2,
        );
      if (config.finalReview)
        reserve(config.routes.find((r) => r.id === (config.reviewRoute ?? config.manager))!.pool, 1);
      requireThat(
        Object.entries(required).every(([pool, count]) => count <= config.pools[pool]),
        "Approved budget cannot cover the planned initial tasks, planning and review",
      );
    }
    const s: State = {
      config,
      inputs: [],
      status: config.direct || planning ? "working" : "planning",
      attempts: [],
      approvals: [],
      incidents: [],
      tasks: config.tasks.map((task) => ({
        ...task,
        priority: 0,
        version: 1,
        ...(config.direct && { route: config.manager, reason: "负责人指定直接执行" }),
        versions: [{ version: 1, goal: task.goal, outputs: task.outputs }],
      })),
    };
    if (planning) {
      s.planningCaps = planning.caps;
      for (const task of s.tasks) {
        const a = planning.assignments.find((item) => item.id === task.id)!;
        task.route = a.route;
        task.reason = a.reason.slice(0, 500);
      }
      s.attempts.push({
        run: 1,
        task: PLAN,
        version: 1,
        route: planning.route,
        reason: "Owner-approved goal decomposition",
        outputs: [],
        status: "done",
        launch: "started",
        at: planning.at,
        finished: new Date().toISOString(),
        result: planning.result,
        dependencyVersions: {},
        goal: config.goal,
        input: JSON.stringify({ revision: planning.revision, assignments: planning.assignments }),
        report: "Goal proposal approved; planning already accounted for",
      });
      const totals = tally(s);
      for (const pool of Object.values(totals))
        requireThat(
          pool.spent <= pool.limit && (!pool.tokenBudget || pool.tokenBudget.spent <= pool.tokenBudget.limit),
          "Planning already exceeded approved budget",
        );
      const needed: Record<string, number> = {};
      const add = (id: string, n: number) => {
        needed[id] = (needed[id] ?? 0) + n;
      };
      for (const task of s.tasks) add(route(s, task.route!).pool, task.maxCalls ?? 2);
      if (config.finalReview) add(route(s, roleRoute(s, FINAL)).pool, 1);
      for (const [id, count] of Object.entries(needed)) {
        const pool = totals[id];
        requireThat(
          pool.spent + count <= pool.limit &&
            (!pool.tokenBudget || pool.tokenBudget.spent + count * pool.tokenBudget.reserve <= pool.tokenBudget.limit),
          "Actual pre-planning usage left insufficient approved budget for the configured work and review",
        );
      }
    }
    sourceInput(s, source, "start", { version: 1, ...(planning && { data: { planningRevision: planning.revision } }) });
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO project VALUES (1, ?)").run(JSON.stringify(s));
      if (s.config.memorySharing) storeProjectMemory(this.db, s, (id) => evidenceIndex(s, id));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  static validate(config: Config) {
    checkConfig(config);
  }
  private stored() {
    const row = this.db.prepare("SELECT state FROM project WHERE id=1").get();
    requireThat(row, "项目尚未创建");
    return String(row.state);
  }
  private read(): State {
    return hydrate(JSON.parse(this.stored()));
  }
  private change<T>(step: (s: State) => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const before = this.stored();
      const state: State = hydrate(JSON.parse(before));
      const result = step(state);
      if (refreshIdeas(state)) evaluate(state);
      const after = JSON.stringify(state);
      if (before !== after) {
        this.db.prepare("UPDATE project SET state=? WHERE id=1").run(after);
        if (state.config.memorySharing) storeProjectMemory(this.db, state, (id) => evidenceIndex(state, id));
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Serialize scope checks and private receipt operations with scheduler mutations. Unlike change(),
   * this never refreshes ideas, writes project state, updates memory projections, or evaluates delivery. */
  private checkpointTransaction<T>(step: (s: State) => T): T {
    let started = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      started = true;
      const result = step(this.read());
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (started) {
        try {
          this.db.exec("ROLLBACK");
        } catch {}
      }
      if (error instanceof MemoryCheckpointError) throw error;
      // Storage corruption/SQL errors must not expose raw database state or checkpoint content.
      throw new MemoryCheckpointError("integrity");
    }
  }
  state() {
    const s = this.read();
    // Persisted projects from before attempt binding may have accepted code without any proof. Never export such
    // a legacy snapshot; the next mutating scheduler tick invalidates the unsupported acceptance in storage.
    if (
      s.tasks.some(
        (t) => codingTask(s.config, t.id) && t.accepted && !acceptedCodingAttempt(s.config, s.tasks, s.attempts, t),
      )
    ) {
      delete s.delivery;
      delete s.evidence;
      s.status = "blocked";
    }
    return {
      ...s,
      budget: tally(s),
      dispatch: diagnose(s),
      ...(s.config.sourceReview && {
        codeReviewGate: {
          status:
            s.status === "accepted"
              ? "snapshot-accepted"
              : s.codeValidation
                ? "validation-registered"
                : s.tasks.every((t) => t.accepted)
                  ? "awaiting-owner-combined-validation"
                  : "awaiting-task-worktrees",
          validationId: s.codeValidation?.id,
          sourceBinding: s.codeValidation?.sha256,
        },
      }),
    };
  }
  /** Trusted local host operation: CLI/authenticated owner is responsible for probe provenance, not worker output. */
  registerRoutingCapabilities(source: Source, reports: readonly RoutingCapability[]) {
    return this.change((s) => {
      requireThat(s.config.modelRouting?.enabled, "Owner has not enabled model routing");
      requireThat(Array.isArray(reports) && reports.length <= 128, "Invalid bounded routing capability report list");
      const seen = new Set<string>(),
        now = Date.now();
      const allowedFields = new Set([
        "route",
        "provenance",
        "available",
        "cash",
        "checkedAt",
        "exactModel",
        "exactEffort",
        "defaultIdentity",
        "edit",
      ]);
      const routeFields = new Set(["id", "app", "model", "use", "pool", "program", "command", "effort", "timeout"]);
      const entries: readonly RoutingCapability[] = reports;
      const normalized = entries
        .map((report) => {
          requireThat(
            object(report) &&
              Object.keys(report).every((k) => allowedFields.has(k)) &&
              object(report.route) &&
              Object.keys(report.route).every((k) => routeFields.has(k)),
            "Unknown routing capability field",
          );
          const registered = s.config.routes.find((r) => r.id === report.route.id);
          requireThat(
            registered && !seen.has(registered.id) && routeFingerprint(registered) === routeFingerprint(report.route),
            "Capability route is unregistered, duplicate or changed",
          );
          seen.add(registered.id);
          requireThat(
            ["live", "offline-fixture"].includes(report.provenance) &&
              typeof report.available === "boolean" &&
              ["subscription", "unknown"].includes(report.cash) &&
              (report.checkedAt === undefined
                ? report.provenance === "offline-fixture"
                : positive(report.checkedAt) && report.checkedAt <= now) &&
              (report.exactModel === undefined ||
                (typeof report.exactModel === "string" && MODEL.test(report.exactModel))) &&
              (report.exactEffort === undefined ||
                (typeof report.exactEffort === "string" && /^[a-z]{1,64}$/.test(report.exactEffort))) &&
              (report.defaultIdentity === undefined ||
                (typeof report.defaultIdentity === "string" && report.defaultIdentity.length <= 256)) &&
              (report.edit === undefined || typeof report.edit === "boolean"),
            "Invalid routing capability identity or timestamp",
          );
          return {
            route: registered,
            provenance: report.provenance,
            available: report.available,
            cash: report.cash,
            checkedAt: report.checkedAt,
            exactModel: report.exactModel,
            exactEffort: report.exactEffort,
            defaultIdentity: report.defaultIdentity,
            edit: report.edit,
          };
        })
        .sort((a, b) => (a.route.id < b.route.id ? -1 : a.route.id > b.route.id ? 1 : 0));
      const data = normalized.map(({ route, ...details }) => ({
        routeId: route.id,
        registration: createHash("sha256").update(routeFingerprint(route)).digest("hex"),
        ...details,
      }));
      if (sourceInput(s, source, "routing-capabilities", { data })) s.routingCapabilities = normalized;
      return { count: normalized.length };
    });
  }
  routingCapabilitiesFresh(now = Date.now()) {
    const s = this.read(),
      policy = s.config.modelRouting;
    if (!policy) return true;
    return (
      Number.isFinite(now) &&
      policy.allowedRoutes.every((id) => {
        const registered = s.config.routes.find((r) => r.id === id);
        const reports = (s.routingCapabilities ?? []).filter((r) => r.route.id === id);
        const cap = reports.length === 1 ? reports[0] : undefined;
        return (
          !!registered &&
          !!cap &&
          cap.provenance === "live" &&
          routeFingerprint(cap.route) === routeFingerprint(registered) &&
          typeof cap.checkedAt === "number" &&
          Number.isFinite(cap.checkedAt) &&
          cap.checkedAt <= now &&
          now - cap.checkedAt <= (policy.capabilityMaxAgeMs ?? 600000)
        );
      })
    );
  }
  routing(taskId: string, options: RoutingOptions = {}) {
    return routingDecision(this.read(), taskId, options);
  }
  /** Owner-local policy change only at an authoritative idle boundary. No prior receipt or acceptance is rewritten. */
  setModelRouting(source: Source, policy: ModelRoutingPolicy | undefined) {
    return this.change((s) => {
      const result = { enabled: policy !== undefined };
      if (!sourceInput(s, source, "model-routing-policy", { data: policy ?? null })) return result;
      requireThat(
        !s.attempts.some((a) => a.status !== "done"),
        "Wait for every active/unconfirmed attempt before changing model routing policy",
      );
      checkConfig({ ...s.config, tasks: s.tasks, modelRouting: policy });
      const wasRouting = !!s.config.modelRouting;
      if (policy !== undefined) s.config.modelRouting = policy;
      else delete s.config.modelRouting;
      delete s.routingCapabilities;
      // Pending producer approvals were calculated under the previous routing policy.
      for (const approval of s.approvals)
        if (
          (wasRouting || policy !== undefined) &&
          approval.kind === "budget" &&
          !approval.decision &&
          s.tasks.some((t) => t.id === approval.task)
        )
          approval.decision = "superseded";
      for (const task of s.tasks) {
        delete task.routing;
        delete task.pendingRoute;
      }
      return result;
    });
  }
  requestRoute(source: Source, taskId: string, version: number, routeId: string, reason: string) {
    return this.change((s) => {
      const task = s.tasks.find((t) => t.id === taskId);
      requireThat(
        s.config.modelRouting?.enabled && task && words(reason) && reason.length <= 500,
        "An enabled model policy, known task and bounded reason are required",
      );
      const result = { status: "queued" as const, task: taskId, version, route: routeId };
      if (!sourceInput(s, source, "route-next", { task: taskId, version, data: { route: routeId, reason } }))
        return result;
      requireThat(
        task.version === version && !task.accepted && !task.cancelled && producerAllowed(s.config, task, routeId),
        "Route request is stale, task finished, or route is outside the owner locks",
      );
      task.pendingRoute = { version, route: routeId, reason, kind: "owner" };
      return result;
    });
  }
  memory(revision?: string) {
    requireThat(this.read().config.memorySharing?.enabled, "Project memory sharing is not enabled by the owner");
    const snapshot = readProjectMemory(this.db, revision);
    requireThat(snapshot, "Requested project memory snapshot is not available");
    return snapshot;
  }
  sharedMemory(revision?: string) {
    const snapshot = this.memory(revision);
    // Historical content-addressed snapshots cannot be silently redacted under their original identity.
    // Enforce the current owner sharing authority independently of the owner's private history inspection.
    requireThat(
      this.read().config.memorySharing?.summaries === true || !snapshot.takeaways?.length,
      "Current owner policy does not authorize historical memory excerpts",
    );
    return snapshot;
  }
  memoryHistory() {
    requireThat(this.read().config.memorySharing?.enabled, "Project memory sharing is not enabled by the owner");
    return listProjectMemoryRevisions(this.db);
  }
  publishCheckpoint(scope: MemoryCheckpointScope, request: MemoryCheckpointPublish): MemoryCheckpointDescriptor {
    return this.checkpointTransaction((s) => {
      const names = currentCheckpointNames(currentCheckpointAttempt(s, scope));
      if (!request || !checkpointName(request.name)) throw new MemoryCheckpointError("invalid");
      if (!names.includes(request.name)) throw new MemoryCheckpointError("unauthorized");
      return storeCheckpoint(this.db, scope, request);
    });
  }
  readCheckpointIndex(
    readerScope: MemoryCheckpointScope,
    target: MemoryCheckpointTarget,
  ): MemoryCheckpointDescriptor[] {
    return this.checkpointTransaction((s) => {
      assertCheckpointTarget(target);
      const publisher = checkpointReadContext(s, readerScope, target);
      return storedCheckpointIndex(this.db, publisher.scope, publisher.names);
    });
  }
  readCheckpoint(
    readerScope: MemoryCheckpointScope,
    target: MemoryCheckpointRead,
  ): MemoryCheckpointEvidence | undefined {
    return this.checkpointTransaction((s) => {
      assertCheckpointTarget(target, true);
      const publisher = checkpointReadContext(s, readerScope, target);
      return storedCheckpoint(this.db, publisher.scope, publisher.names, target);
    });
  }
  /** Local owner audit only; not a worker memory view. Includes historic metadata after policy revocation. */
  checkpointHistory(): MemoryCheckpointDescriptor[] {
    return this.checkpointTransaction(() => storedCheckpointHistory(this.db));
  }
  enableMemory(source: Source, policy: MemorySharing) {
    this.change((s) => {
      requireThat(
        !s.attempts.some((a) => a.status !== "done"),
        "Wait for all active or unconfirmed attempts before changing shared-memory permissions",
      );
      validateMemorySharing({ ...s.config, tasks: s.tasks, memorySharing: policy });
      requireThat(policy?.enabled === true, "Explicit owner opt-in required");
      if (
        Object.hasOwn(policy, "checkpointPublishers") ||
        Object.values(policy.readers ?? {}).some((r) => r.checkpoints === true)
      )
        requireThat(
          originalLocalOwner(s, source),
          "Provisional checkpoint grants require the original local project owner",
        );
      if (!sourceInput(s, source, "memory-sharing", { data: policy })) return;
      s.config.memorySharing = policy;
    });
  }
  disableMemory(source: Source) {
    this.change((s) => {
      if (!sourceInput(s, source, "memory-disabled")) return;
      delete s.config.memorySharing;
    });
  }
  prepareCodeValidation(checkout: string, expectedHead: string, argv: string[]): CodeValidationPreparation {
    const s = this.read();
    requireThat(
      s.config.sourceReview &&
        s.tasks.every((t) => t.accepted && !t.cancelled && !hold(s, t.id)) &&
        !s.attempts.some((a) => a.status !== "done"),
      "Code validation requires finished current coding tasks and no active review",
    );
    return captureCodeInputs(this.root, s.config, s.tasks, s.attempts, checkout, expectedHead, argv);
  }
  registerCodeValidation(source: Source, preparation: CodeValidationPreparation, id: string) {
    this.change((s) => {
      requireThat(
        s.config.sourceReview &&
          s.tasks.every((t) => t.accepted && !t.cancelled && !hold(s, t.id)) &&
          !s.attempts.some((a) => a.status !== "done"),
        "Current coding tasks must be finished before recording integration evidence",
      );
      const binding = bindCodeValidation(this.root, preparation, id);
      if (
        !sourceInput(s, source, "code-validation", {
          data: { id, sha256: preparation.sha256, proofSha256: binding.proofSha256 },
        })
      )
        return;
      codeReviewFiles(this.root, s.config, s.tasks, s.attempts, binding);
      s.codeValidation = binding;
      for (const approval of s.approvals.filter((a) => [FINAL, ACCEPT].includes(a.task) && !a.decision))
        approval.decision = "superseded";
      delete s.confirmed;
      delete s.review;
      delete s.delivery;
      delete s.evidence;
      s.managerRetry = {
        reason: "Source/validation evidence registered",
        change: "Review the exact saved code candidate",
      };
      s.status = "working";
    });
  }
  private invalidateCodeReview(s: State) {
    delete s.codeValidation;
    delete s.confirmed;
    delete s.review;
    delete s.delivery;
    delete s.evidence;
    s.managerRetry = {
      reason: "Source or validation changed",
      change: "Owner must register fresh combined validation",
    };
    for (const approval of s.approvals.filter((a) => [FINAL, ACCEPT].includes(a.task) && !a.decision))
      approval.decision = "superseded";
    s.status = "working";
  }
  addTask(source: Source, task: Task, routeId: string) {
    this.change((s) => {
      if (!sourceInput(s, source, "add-task", { data: { task, routeId } })) return;
      appendTask(s, task, routeId, "Owner added task");
      evaluate(s);
    });
  }
  idea(source: Source, request: UserIdeaRequest) {
    return this.change((s) => {
      requireThat(request && request.id === source.id, "Idea input ID must match its authenticated source ID");
      const list = (s.ideas ??= []);
      if (!sourceInput(s, source, "idea", { task: request.targetTask, version: request.baseVersion, data: request })) {
        const old = list.find((i) => i.source.entry === source.entry && i.source.id === source.id);
        requireThat(old, "Previously registered idea is unavailable");
        return old;
      }
      const validated = validateUserIdea(request, s);
      requireThat(list.length < dynamicIdeaLimit(s.config.dynamicIntent), "Project idea limit reached");
      const now = new Date().toISOString();
      const previous = (validated.supersedes ?? []).map((id) => {
        const matches = list.filter((i) => i.request.id === id || i.key === id);
        requireThat(matches.length === 1, "Superseded idea must resolve to one existing authenticated input");
        const i = matches[0];
        requireThat(
          i.request.targetTask === validated.targetTask,
          "An unrelated target is not superseded by a newer input",
        );
        return i;
      });
      for (const i of previous) {
        if (["queued", "reviewing", "awaiting-decision", "noted", "failed"].includes(i.status)) {
          i.status = "stale";
          i.detail = "Superseded by an explicit authenticated replacement.";
          for (const a of s.approvals) if (a.task === i.key && !a.decision) a.decision = "superseded";
        }
      }
      const active =
        validated.mode === "suggestion" &&
        s.attempts.findLast(
          (a) => a.task === validated.targetTask && a.version === validated.baseVersion && a.status === "reserved",
        );
      if (validated.mode === "suggestion") {
        const peers = currentSuggestions(s, validated.targetTask!, validated.baseVersion!);
        requireThat(
          Buffer.byteLength(validated.text) <= 8192 &&
            peers.length < 32 &&
            peers.reduce((n, i) => n + Buffer.byteLength(i.request.text), 0) + Buffer.byteLength(validated.text) <=
              96 * 1024,
          "Target suggestion queue exceeds bounded delivery size",
        );
      }
      const item: IdeaRecord = {
        key: `@idea:${list.length + 1}`,
        request: validated,
        source,
        basis: captureIdeaBasis(s, validated.targetTask),
        receivedAt: now,
        status: "queued",
        ...(active && { targetRun: active.run }),
      };
      list.push(item);
      evaluate(s);
      return item;
    });
  }
  suggestions(scope: { task: string; run: number; version: number; route: string }) {
    const s = this.read();
    const t = s.tasks.find((t) => t.id === scope.task);
    const a = s.attempts.find((a) => a.run === scope.run);
    if (
      !t ||
      !a ||
      a.task !== scope.task ||
      a.status !== "reserved" ||
      a.version !== scope.version ||
      t.version !== scope.version ||
      a.route.id !== scope.route ||
      t.route !== scope.route ||
      t.cancelled ||
      t.paused
    )
      return [];
    return currentSuggestions(s, scope.task, scope.version)
      .filter((i) => i.targetRun === undefined || i.targetRun === scope.run)
      .map((i) => ({
        id: i.key.slice(1),
        text: i.request.text,
        targetTask: scope.task,
        version: scope.version,
        submittedAt: i.receivedAt,
        mode: "suggestion" as const,
      }));
  }
  ideaDecision(source: Source, key: string, sha256: string, decision: string) {
    return this.change((s) => {
      const item = s.ideas?.find((i) => i.key === key);
      requireThat(item && item.proposal, "Unknown idea proposal");
      requireThat(
        item.proposal.advice.action !== "add" || item.proposal.advice.coding !== true || decision === "dismiss",
        "Coding additions require the original local owner, exact proposal hash and pinned-workspace acknowledgement",
      );
      if (!sourceInput(s, source, "idea-decision", { task: key, data: { sha256, decision } })) return item;
      requireThat(
        item.status === "awaiting-decision" && item.proposal.sha256 === sha256 && ideaBasisCurrent(item.basis, s),
        "Idea proposal is stale or not the exact current hash",
      );
      const approval = s.approvals.find((a) => a.task === key && a.kind === "idea" && !a.decision);
      requireThat(approval && approval.options.some((o) => o.id === decision), "Unregistered idea decision");
      if (decision === "dismiss") {
        item.status = "dismissed";
        item.decision = decision;
        approval.decision = decision;
        evaluate(s);
        return item;
      }
      const checked = validateManagerIdeaAdvice(item.proposal.advice, item.request, item.basis, s, ideaCounters(s));
      requireThat(checked.sha256 === sha256, "Idea proposal changed");
      const advice = checked.advice;
      if (advice.action === "add" && decision === "adopt")
        appendTask(s, advice.newTask, advice.route, "Owner approved dynamic idea " + key);
      else if (advice.action === "revise" && decision === "adopt")
        revise(
          s,
          s.tasks.find((t) => t.id === advice.task)!,
          advice.patch,
        );
      else if (advice.action === "conflict") {
        const chosen = advice.options.find((o) => o.id === decision);
        requireThat(chosen, "Choose an exact conflict resolution");
        revise(
          s,
          s.tasks.find((t) => t.id === chosen.task)!,
          chosen.patch,
        );
      } else throw new Error("Invalid idea decision");
      item.status = "applied";
      item.decision = decision;
      approval.decision = decision;
      evaluate(s);
      return item;
    });
  }
  /** Only the original local project's owner can explicitly extend its already pinned coding scope. */
  adoptCodingIdea(source: Source, key: string, sha256: string, acknowledgePinnedWorkspace: true) {
    return this.change((s) => {
      // The first configured entry can be a delegate. Bind the trusted local operation to the
      // actual immutable start record and local actor metadata, not the name of an entry/connector.
      requireThat(originalLocalOwner(s, source), "Coding additions require the original local project owner");
      requireThat(acknowledgePinnedWorkspace === true, "Explicit pinned-workspace acknowledgement required");
      requireThat(
        typeof source.id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(source.id),
        "Invalid stable local approval ID",
      );
      const item = s.ideas?.find((i) => i.key === key);
      requireThat(
        item?.proposal?.advice.action === "add" && item.proposal.advice.coding === true,
        "Unknown coding addition proposal",
      );
      if (!sourceInput(s, source, "idea-code-adopt", { task: key, data: { sha256, acknowledgePinnedWorkspace } }))
        return item;
      requireThat(
        item.status === "awaiting-decision" && item.proposal.sha256 === sha256 && ideaBasisCurrent(item.basis, s),
        "Coding idea proposal is stale or not the exact current hash",
      );
      const approval = s.approvals.find((a) => a.task === key && a.kind === "idea" && !a.decision);
      requireThat(
        approval && approval.options.some((o) => o.id === "adopt-code"),
        "Unregistered local coding approval",
      );
      const checked = validateManagerIdeaAdvice(item.proposal.advice, item.request, item.basis, s, ideaCounters(s));
      requireThat(
        checked.sha256 === sha256 &&
          !checked.autoAddEligible &&
          checked.advice.action === "add" &&
          checked.advice.coding === true,
        "Coding idea proposal changed or is not explicitly local-only",
      );
      // Revalidate the full prospective pinned config inside this transaction. No worktree is
      // created here and no budget is expanded; the ordinary claim/worker gate owns dispatch.
      appendTask(
        s,
        checked.advice.newTask,
        checked.advice.route,
        "Local owner approved pinned coding idea " + key,
        true,
      );
      item.status = "applied";
      item.decision = "adopt-code";
      approval.decision = "adopt-code";
      evaluate(s);
      return item;
    });
  }
  note(source: Source, data: string) {
    this.change((s) => sourceInput(s, source, "reference", { data }));
  }
  update(source: Source, id: string, version: number, patch: Revision) {
    this.change((s) => {
      const task = s.tasks.find((t) => t.id === id);
      requireThat(task, "任务未登记");
      requireThat(
        words(patch.goal) && (patch.input === undefined || typeof patch.input === "string"),
        "需要新的任务目标，输入可选",
      );
      checkOutputs(patch.outputs);
      requireThat(
        patch.regenerate === undefined ||
          (Array.isArray(patch.regenerate) &&
            patch.regenerate.every((name) => patch.outputs.some((o) => o.name === name))),
        "重做文件必须属于该任务",
      );
      requireThat(
        JSON.stringify(task.outputs.map((o) => o.name).sort()) ===
          JSON.stringify(patch.outputs.map((o) => o.name).sort()),
        "修订须沿用任务的交付文件归属",
      );
      if (!sourceInput(s, source, "update", { task: id, version, data: patch })) return;
      if (task.version !== version) {
        const existing = s.approvals.find((a) => !a.decision && a.task === id && a.kind === "conflict");
        if (existing) {
          const evidence = existing.evidence as {
            pending: { option: string; patch: Revision; source: Source; baseVersion: number }[];
          };
          const option = `apply-${evidence.pending.length + 1}`;
          evidence.pending.push({ option, patch, source, baseVersion: version });
          existing.options.push({ id: option, quality: "采用这份修改并重新检查", calls: 1 });
          evaluate(s);
          return;
        }
        approve(s, {
          kind: "conflict",
          task: id,
          question: "当前要求与另一入口提交的旧版本修改冲突。保留哪份？",
          evidence: { current: task.version, pending: [{ option: "apply-1", patch, source, baseVersion: version }] },
          options: [
            { id: "keep", quality: "保留当前要求", calls: 0 },
            { id: "apply-1", quality: "采用修改并重新检查", calls: 1 },
          ],
          recommendation: "keep",
        });
        evaluate(s);
        return;
      }
      revise(s, task, patch);
      evaluate(s);
    });
  }
  decide(source: Source, id: number, decision: string, routingOptions: RoutingOptions = {}) {
    const fresh = this.change((s) => {
      const approval = s.approvals.find((a) => a.id === id);
      requireThat(approval && approval.options.some((o) => o.id === decision), "审批编号或决定无效");
      if (!sourceInput(s, source, "decision", { task: approval.task, data: { id, decision } })) return;
      requireThat(approval.kind !== "idea", "Use idea-decision with the exact current proposal SHA");
      requireThat(!approval.decision, "此审批已结束");
      if (
        approval.kind === "budget" &&
        (approval.routingBudget || (s.config.modelRouting && s.tasks.some((t) => t.id === approval.task)))
      ) {
        // Recheck the exact route, version, prediction and authorization while holding the same write
        // transaction as the budget increase; a newly eligible alternate makes this request obsolete.
        const latest = this.routingBudgetApproval(s, approval.task, routingOptions, approval.id);
        if (!approval.routingBudget || !latest || !this.sameBudgetApproval(approval, latest)) {
          s.inputs.pop();
          approval.decision = "superseded";
          if (latest) approve(s, latest);
          return "routing-budget-stale";
        }
      }
      if (decision === "accept" && s.config.sourceReview) {
        try {
          const binding = s.codeValidation;
          requireThat(
            binding &&
              s.review === true &&
              s.attempts.findLast((a) => a.task === FINAL)?.codeReviewBinding === binding.proofSha256,
            "No matching code review",
          );
          codeReviewFiles(this.root, s.config, s.tasks, s.attempts, binding);
        } catch {
          s.inputs.pop();
          this.invalidateCodeReview(s);
          return false;
        }
      }
      if (decision === "accept" && s.config.workspace && !s.config.sourceReview) {
        // Even the legacy/manual source-review mode must not use an old human approval for a different tree.
        const workspace = s.config.workspace;
        const stale = s.tasks.find((t) => {
          if (!workspace.tasks.includes(t.id)) return false;
          const attempt = acceptedCodingAttempt(s.config, s.tasks, s.attempts, t);
          return !attempt || !verifySourceEvidence(this.root, workspace, attempt, attempt.sourceSha256!);
        });
        if (stale) {
          s.inputs.pop();
          this.invalidateCodeReview(s);
          for (const task of affected(s, stale)) {
            delete task.accepted;
            delete task.acceptedRun;
            delete task.reuse;
          }
          stale.problem =
            "The accepted worktree changed; submit a new requirement version and re-run it from the pinned base.";
          approve(s, {
            kind: "quality",
            task: stale.id,
            question: "Coding source changed after its accepted attempt. Submit a new task version before delivery.",
            evidence: { reason: stale.problem },
            options: [{ id: "pause", quality: "Preserve old worktree and await an explicit task revision", calls: 0 }],
            recommendation: "pause",
          });
          return false;
        }
      }
      approval.decision = decision;
      if (decision === "increase") {
        const selected = route(s, approval.routingBudget?.routeId ?? roleRoute(s, approval.task));
        const { pool, deficit, dimension } = approval.evidence as {
          pool: string;
          deficit: number;
          dimension?: "tokens";
        };
        requireThat(pool === selected.pool, "预算池已改变，请重新核对审批");
        const shortage = this.shortage(s, selected, approval.task, approval.routingBudget?.tokenReservation);
        if (dimension === "tokens") {
          requireThat(s.config.tokenBudgets?.[pool], "Token budget no longer exists");
          const required = approval.routingBudget ? Math.ceil(shortage.tokenDeficit) : shortage.tokenDeficit;
          const increase = Math.min(deficit, Math.max(0, required));
          if (s.planningCaps)
            requireThat(
              s.config.tokenBudgets[pool].limit + increase <= (s.planningCaps.tokenBudgets?.[pool]?.limit ?? 0),
              "Token increase exceeds owner-approved project ceiling; a new authorization is required",
            );
          s.config.tokenBudgets[pool].limit += increase;
        } else {
          const increase = Math.min(deficit, Math.max(0, shortage.deficit));
          if (s.planningCaps)
            requireThat(
              s.config.pools[pool] + increase <= s.planningCaps.pools[pool],
              "Call increase exceeds owner-approved project ceiling; a new authorization is required",
            );
          s.config.pools[pool] += increase;
        }
      }
      const task = s.tasks.find((t) => t.id === approval.task);
      if (decision === "pause" && task) task.paused = true;
      if (decision === "pause" && !task) {
        const idea = s.ideas?.find((i) => i.key === approval.task && i.status === "queued");
        if (idea) {
          idea.status = "dismissed";
          idea.detail = "Owner paused the advisory budget";
          evaluate(s);
          return;
        }
        const triageTask = approval.task.startsWith("@triage:")
          ? s.tasks.find((t) => t.id === approval.task.slice("@triage:".length))
          : undefined;
        if (triageTask) {
          triageTask.paused = true;
          return;
        }
        const question = s.questions?.find((item) => item.key === approval.task);
        if (question) question.cancelled = true;
        else s.status = "blocked";
      }
      if (decision.startsWith("apply-") && task) {
        const { pending } = approval.evidence as { pending: { option: string; patch: Revision }[] };
        revise(s, task, pending.find((item) => item.option === decision)!.patch);
      }
      if (decision === "accept") s.confirmed = true;
      if (approval.kind === "acceptance" && decision === "revise") {
        s.status = "blocked";
        return;
      }
      if (decision === "revise" && approval.kind === "quality") this.resumeAfterRevise(s, approval, task);
      if (decision !== "pause") evaluate(s);
    });
    requireThat(
      fresh !== "routing-budget-stale",
      "Routing budget approval is stale; review the current recommendation",
    );
    requireThat(
      fresh !== false,
      "Source/validation evidence changed; register a fresh validation and repeat review before accepting",
    );
  }
  control(
    source: Source,
    id: string,
    action: "pause" | "resume" | "cancel" | "priority" | "retry",
    value?: number | { route: string; change: string },
  ) {
    this.change((s) => {
      const task = s.tasks.find((t) => t.id === id);
      requireThat(task && ["pause", "resume", "cancel", "priority", "retry"].includes(action), "任务或操作无效");
      if (!sourceInput(s, source, action, { task: id, version: undefined, data: value })) return;
      if (action === "priority") {
        requireThat(typeof value === "number" && Number.isSafeInteger(value), "优先级需为整数");
        task.priority = value;
      } else if (action === "cancel") {
        for (const item of affected(s, task)) item.cancelled = true;
        delete s.delivery;
        delete s.evidence;
        s.status = "working";
      } else if (action === "retry") {
        requireThat(
          task.problem &&
            !s.attempts.some((item) => item.task === task.id && item.status !== "done") &&
            object(value) &&
            words(value.route) &&
            words(value.change),
          "重试需有上次失败原因、可用路线和本次改变",
        );
        route(s, value.route);
        requireThat(value.route !== s.config.reviewRoute, "A reviewer-only route cannot produce artifacts");
        requireThat(!task.allowedRoutes || task.allowedRoutes.includes(value.route), "这条路线不在任务单允许范围内");
        requireThat(producerAllowed(s.config, task, value.route), "Retry route conflicts with the owner model lock");
        requireThat(usedCalls(s, task) < (task.maxCalls ?? 2), "本版本已达到任务调用上限");
        requireThat(
          !s.attempts.some(
            (a) =>
              a.task === id &&
              a.version === task.version &&
              a.retry?.change === value.change &&
              a.route.id === value.route,
          ),
          "这项重试调整已经用过",
        );
        const approval = s.approvals.find((a) => a.task === id && a.kind === "quality" && !a.decision);
        if (approval) approval.decision = "retry";
        this.releaseTask(s, task, value.route, task.problem, value.change);
        if (s.config.modelRouting)
          task.pendingRoute = {
            version: task.version,
            route: value.route,
            reason: value.change.slice(0, 500),
            kind: "owner",
          };
      } else {
        task.paused = action === "pause";
      }
      evaluate(s);
    });
  }
  private shortage(s: State, r: Route, id: string, tokenReservation?: number) {
    const pool = tally(s)[r.pool];
    const final =
      s.config.finalReview &&
      route(s, roleRoute(s, FINAL)).pool === r.pool &&
      id !== FINAL &&
      s.review !== true &&
      !s.attempts.some((a) => a.task === FINAL && a.version === this.finalVersion(s) && a.status !== "done")
        ? 1
        : 0;
    const deficit = pool.reserved + pool.spent + final + 1 - pool.limit;
    const tokenDeficit = pool.tokenBudget
      ? pool.tokenBudget.spent +
        pool.tokenBudget.reserved +
        final * pool.tokenBudget.reserve +
        Math.max(pool.tokenBudget.reserve, tokenReservation ?? 0) -
        pool.tokenBudget.limit
      : 0;
    return { pool, deficit, final, tokenDeficit };
  }
  private budgetApproval(
    s: State,
    r: Route,
    id: string,
    routingBudget?: RoutingBudgetBinding,
  ): Omit<Approval, "id" | "decision"> | undefined {
    const { pool, deficit, final, tokenDeficit } = this.shortage(s, r, id, routingBudget?.tokenReservation);
    const calls = Math.max(0, deficit),
      tokens = Math.max(0, routingBudget ? Math.ceil(tokenDeficit) : tokenDeficit);
    if (!calls && !tokens) return;
    if (
      routingBudget &&
      (!Number.isSafeInteger(pool.limit + calls) ||
        (pool.tokenBudget && !Number.isSafeInteger(pool.tokenBudget.limit + tokens)))
    )
      return; // Cannot safely represent the proposed authorization; keep routing blocked.
    const callCap = s.planningCaps?.pools[r.pool];
    const tokenCap = s.planningCaps?.tokenBudgets?.[r.pool]?.limit;
    const callHard = !!calls && callCap !== undefined && pool.limit + calls > callCap;
    const tokenHard = !!tokens && tokenCap !== undefined && pool.tokenBudget!.limit + tokens > tokenCap;
    // If either dimension cannot be raised, do not offer a meaningless increase in the other.
    const dimension = callHard ? "calls" : tokenHard || tokens ? "tokens" : "calls";
    const missing = dimension === "tokens" ? tokens : calls;
    const hard = callHard || tokenHard;
    const unit = dimension === "tokens" ? "Token" : "次调用";
    const evidence = {
      pool: r.pool,
      ...(routingBudget && {
        routeId: routingBudget.routeId,
        taskVersion: routingBudget.taskVersion,
        tokenReservation: routingBudget.tokenReservation,
      }),
      dimension,
      deficit: missing,
      hardCeiling: hard,
      authorizedCeiling: dimension === "tokens" ? tokenCap : callCap,
      used: dimension === "tokens" ? pool.tokenBudget!.spent : pool.spent,
      reserved: dimension === "tokens" ? pool.tokenBudget!.reserved : pool.reserved,
      limit: dimension === "tokens" ? pool.tokenBudget!.limit : pool.limit,
      final,
      reserve: dimension === "tokens" ? pool.tokenBudget!.reserve : 1,
      unknownAttempts: dimension === "tokens" ? (pool.tokenBudget?.estimatedAttempts ?? 0) : 0,
      unconfirmedAttempts: s.attempts.filter((a) => a.route.pool === r.pool && a.status === "unknown").length,
    };
    return {
      kind: "budget",
      task: id,
      question: hard
        ? `${id} 超出负责人原授权硬上限，需新授权；当前只能暂停。`
        : `${id} 尚缺 ${missing} ${unit}，是否在授权范围内增加？`,
      evidence,
      options: [
        ...(!hard
          ? [
              {
                id: "increase",
                quality: `在授权范围内增加 ${missing} ${unit}`,
                calls: dimension === "calls" ? missing : 0,
                ...(dimension === "tokens" && { tokens: missing }),
              },
            ]
          : []),
        { id: "pause", quality: "保留现有证据和预留，暂停此项", calls: 0 },
      ],
      recommendation: hard ? "pause" : "increase",
      ...(routingBudget && {
        routingBudget,
        question: hard
          ? `${id} v${routingBudget.taskVersion}: route ${r.id} reached its hard authorized ceiling; pause or seek new authorization.`
          : `${id} v${routingBudget.taskVersion}: route ${r.id} needs ${missing} additional ${dimension}; approve only this budget increase?`,
      }),
    };
  }
  private sameBudgetApproval(a: Approval, b: Omit<Approval, "id" | "decision">) {
    return (
      JSON.stringify(a.routingBudget) === JSON.stringify(b.routingBudget) &&
      JSON.stringify(a.evidence) === JSON.stringify(b.evidence) &&
      JSON.stringify(a.options) === JSON.stringify(b.options)
    );
  }
  /** An otherwise verified route can ask to expand an existing pool, never quality/capability/cash authority. */
  private routingBudgetApproval(
    s: State,
    id: string,
    options: RoutingOptions,
    ignoreApprovalId?: number,
  ): Omit<Approval, "id" | "decision"> | undefined {
    const task = s.tasks.find((t) => t.id === id);
    if (!s.config.modelRouting || !task || task.problem) return;
    // Ignore exactly this approval, not other approvals or dynamic idea holds.
    const view =
      ignoreApprovalId === undefined ? s : { ...s, approvals: s.approvals.filter((a) => a.id !== ignoreApprovalId) };
    const decision = routingDecision(view, id, options);
    if (decision.status !== "blocked") return;
    const approvals: { approval: Omit<Approval, "id" | "decision">; score: number }[] = [];
    for (const c of decision.candidates) {
      if (!c.budget || !c.reasons.length || !c.reasons.every((r) => r === "pool-calls" || r === "pool-tokens"))
        continue;
      const selected = route(s, c.routeId);
      if (!producerAllowed(s.config, task, selected.id)) continue;
      const amount =
        c.budget.tokens?.nextReservation ?? (c.tokens.value === undefined ? undefined : Math.ceil(c.tokens.value));
      if (amount !== undefined && (!Number.isSafeInteger(amount) || amount < 0)) continue;
      // The pure router computes the objective only for affordable candidates. Do not request an
      // increase for a candidate that would still fail that finite-objective check afterward.
      const probability = c.quality.value!;
      const weights = s.config.modelRouting.weights;
      const expectedCalls = 1 / probability;
      const expectedDelay = c.latency.value === undefined ? undefined : c.latency.value * expectedCalls;
      const expectedTokens = c.tokens.value === undefined ? undefined : c.tokens.value * expectedCalls;
      const score =
        weights.calls * expectedCalls +
        (weights.delayPerSecond * (expectedDelay ?? 0)) / 1000 +
        (weights.tokensPer1000 * (expectedTokens ?? 0)) / 1000;
      if (!Number.isFinite(score)) continue;
      // The current evidence is bound to policy, registration, trusted capability, task route/version,
      // and prediction. A changed measurement/report needs a fresh owner decision, not silent reuse.
      const basisSha256 = createHash("sha256")
        .update(
          JSON.stringify([
            s.config.modelRouting,
            task.route,
            task.allowedRoutes,
            task.maxCalls,
            task.pendingRoute,
            routeFingerprint(selected),
            s.routingCapabilities?.find((cap) => cap.route.id === selected.id),
            c.quality,
            c.latency,
            c.tokens,
            c.budget,
            s.planningCaps?.pools[selected.pool],
            s.planningCaps?.tokenBudgets?.[selected.pool],
          ]),
        )
        .digest("hex");
      const approval = this.budgetApproval(s, selected, id, {
        routeId: selected.id,
        taskVersion: task.version,
        tokenReservation: amount,
        basisSha256,
      });
      if (approval) approvals.push({ approval, score });
    }
    // Prefer a recoverable option over a hard-ceiling pause; otherwise keep the current/pinned route
    // when qualified, then use the same weighted estimate and stable route-ID tie-break.
    const preferred = task.pendingRoute?.route ?? task.route;
    return approvals.sort(
      (a, b) =>
        Number(b.approval.recommendation === "increase") - Number(a.approval.recommendation === "increase") ||
        Number(b.approval.routingBudget!.routeId === preferred) -
          Number(a.approval.routingBudget!.routeId === preferred) ||
        a.score - b.score ||
        (a.approval.routingBudget!.routeId < b.approval.routingBudget!.routeId
          ? -1
          : a.approval.routingBudget!.routeId > b.approval.routingBudget!.routeId
            ? 1
            : 0),
    )[0]?.approval;
  }
  private reserve(s: State, r: Route, id: string) {
    const approval = this.budgetApproval(s, r, id);
    if (!approval) return true;
    approve(s, approval);
    return false;
  }
  enableGmail(source: Source) {
    this.change((s) => {
      if (!sourceInput(s, source, "gmail-enabled")) return;
      if (!s.config.entries.includes("gmail")) s.config.entries.push("gmail");
    });
  }
  ask(source: Source, text: string) {
    return this.change((s) => {
      requireThat(words(text) && text.length <= 1600, "给经理的问题需为 1 至 1600 字符");
      const list = (s.questions ??= []);
      const key = `@ask:${source.entry}:${source.id}`;
      if (!sourceInput(s, source, "ask-manager", { task: key, data: text })) return key;
      requireThat(
        list.filter((q) => !q.cancelled && !s.attempts.some((a) => a.task === q.key && a.status === "done")).length <
          10,
        "待答问题已达上限",
      );
      list.push({ key, text });
      return key;
    });
  }
  changeManager(source: Source, id: string, change: string) {
    this.change((s) => {
      route(s, id);
      requireThat(id !== s.config.reviewRoute, "A reviewer-only route cannot be the project manager");
      requireThat(words(change) && !s.config.direct && s.status !== "accepted", "更换经理需要理由和未完成的经理项目");
      if (!sourceInput(s, source, "manager", { data: { id, change } })) return;
      requireThat(!controlActive(s), "经理尝试还未确认，先核实原会话");
      const prior = s.attempts.findLast((a) => [PLAN, FINAL].includes(a.task));
      requireThat(
        id !== s.config.manager || (s.status === "blocked" && prior?.retry?.change !== change),
        "需要不同路线或不同的失败处理方案",
      );
      s.managerRetry = { reason: prior?.report ?? prior?.result?.error ?? "负责人调整经理", change };
      s.config.manager = id;
      delete s.review;
      // A replacement review is not the one the owner previously inspected. Bind human acceptance
      // to the newly completed review rather than letting a stale approval silently carry forward.
      delete s.confirmed;
      delete s.delivery;
      delete s.evidence;
      for (const a of s.approvals.filter((a) => [PLAN, FINAL, ACCEPT].includes(a.task) && !a.decision))
        a.decision = "superseded";
      s.status = s.tasks.every((t) => t.route) ? "working" : "planning";
    });
  }
  private finalVersion(s: State) {
    return s.tasks.reduce((n, t) => n + t.version, 0);
  }
  private claimIdea(s: State, options: RoutingOptions): Attempt | undefined {
    if (s.status === "planning" || controlActive(s)) return;
    let stale = false;
    // Stable sort on the append-only receipt order gives FIFO ties without changing the durable
    // history or interrupting an already reserved/unconfirmed control or executor attempt.
    for (const item of [...(s.ideas ?? [])].sort((a, b) => ideaPriority(b.request) - ideaPriority(a.request))) {
      if (item.status !== "queued" || hold(s, item.key)) continue;
      const target = item.request.targetTask && s.tasks.find((t) => t.id === item.request.targetTask);
      if (item.request.targetTask && (!target || target.cancelled || target.version !== item.request.baseVersion)) {
        item.status = "stale";
        item.detail = "The specified target version changed before manager dispatch.";
        stale = true;
        continue;
      }
      const manager = route(s, s.config.manager);
      if (!this.reserve(s, manager, item.key)) continue;
      item.basis = captureIdeaBasis(s, item.request.targetTask);
      item.status = "reviewing";
      const related = (s.ideas ?? [])
        .filter(
          (i) =>
            i.key !== item.key &&
            i.status !== "dismissed" &&
            i.request.targetTask !== undefined &&
            i.request.baseVersion === s.tasks.find((t) => t.id === i.request.targetTask)?.version,
        )
        .slice(-8);
      item.related = related.map((i) => i.key);
      const attempt: Attempt = {
        run: s.attempts.length + 1,
        task: item.key,
        version: 1,
        route: manager,
        reason: "Assess authenticated user idea; propose but do not execute changes",
        outputs: [],
        status: "reserved",
        at: new Date().toISOString(),
        // A manager can assess offline fixtures only when the trusted test claim explicitly opted in.
        ...(s.config.modelRouting && options.allowOfflineFixture === true && { routingFixture: true as const }),
        dependencyVersions: {},
        goal: s.config.goal,
        input: JSON.stringify({
          idea: item.request,
          basis: item.basis,
          related: related.map((i) => ({
            id: i.request.id,
            key: i.key,
            targetTask: i.request.targetTask,
            baseVersion: i.request.baseVersion,
            text: i.request.text,
            receivedAt: i.receivedAt,
          })),
          goal: s.config.goal,
          acceptance: s.config.acceptance,
          tasks: s.tasks.map((t) => ({
            id: t.id,
            version: t.version,
            goal: t.goal,
            outputs: t.outputs,
            dependencies: t.dependencies,
            allowedRoutes: t.allowedRoutes,
            route: t.route,
            cancelled: t.cancelled,
            accepted: !!t.accepted,
            workspace: s.config.workspace?.tasks.includes(t.id),
          })),
          routes: s.config.routes
            .filter((r) => r.id !== s.config.reviewRoute)
            .map(({ id, app, model, pool }) => ({ id, app, model, pool })),
          pools: tally(s),
          policy: s.config.dynamicIntent,
          planningCaps: s.planningCaps,
          codingAddition: {
            available: codingAdditionAvailable(s.config),
            editableRoutes: s.config.routes
              .filter((r) => producerAllowed(s.config, undefined, r.id) && supportsCodingRoute(r.use))
              .map((r) => r.id),
            localOwnerApprovalRequired: true,
          },
        }),
      };
      item.attempt = attempt.run;
      s.attempts.push(attempt);
      return attempt;
    }
    if (stale) evaluate(s);
  }
  claim(options: RoutingOptions = {}) {
    return this.change((s) => {
      if (
        s.tasks.some(
          (t) => codingTask(s.config, t.id) && t.accepted && !acceptedCodingAttempt(s.config, s.tasks, s.attempts, t),
        )
      )
        evaluate(s);
      for (const approval of s.approvals.filter((a) => a.kind === "budget" && !a.decision)) {
        if (approval.routingBudget || (s.config.modelRouting && s.tasks.some((t) => t.id === approval.task))) {
          const latest = this.routingBudgetApproval(s, approval.task, options, approval.id);
          if (!approval.routingBudget || !latest || !this.sameBudgetApproval(approval, latest)) {
            approval.decision = "superseded";
            if (latest) approve(s, latest);
          }
          continue;
        }
        const selected = route(s, roleRoute(s, approval.task));
        const latest = this.budgetApproval(s, selected, approval.task);
        if (!latest) approval.decision = "superseded";
        else if (JSON.stringify(latest.evidence) !== JSON.stringify(approval.evidence)) {
          approval.decision = "superseded";
          approve(s, latest);
        }
      }
      const idea = this.claimIdea(s, options);
      if (idea) return idea;
      let id: string | undefined;
      let task: Work | undefined;
      let chosenRouting:
        | { route: Route; record: RoutingRecord; tokenReservation?: number; fixture?: true; basis?: RoutingRecord }
        | undefined;
      const nextExecutor = (t: Work) => {
        if (!s.config.modelRouting) return this.reserve(s, route(s, t.route!), t.id);
        const decision = routingDecision(s, t.id, options);
        t.routing = routingRecord(decision);
        if (decision.status !== "recommended" || !decision.selectedRouteId) {
          const approval = this.routingBudgetApproval(s, t.id, options);
          if (approval) approve(s, approval);
          return false;
        }
        const selected = route(s, decision.selectedRouteId);
        const candidate = decision.candidates.find((c) => c.routeId === selected.id && c.eligible);
        if (!candidate || !producerAllowed(s.config, t, selected.id)) return false;
        const amount =
          candidate.budget?.tokens?.nextReservation ??
          (candidate.tokens.value === undefined ? undefined : Math.ceil(candidate.tokens.value));
        if (amount !== undefined && (!Number.isSafeInteger(amount) || amount < 0)) return false;
        // The policy evaluator already applies hard caps and reserves for review. Recheck the actual state ledger
        // inside this same transaction before creating the new attempt that consumes the reservation.
        const shortage = this.shortage(s, selected, t.id, amount);
        if (shortage.deficit > 0 || shortage.tokenDeficit > 0) {
          t.routing = routingRecord({
            ...decision,
            status: "blocked",
            selectedRouteId: undefined,
            reasons: [shortage.deficit > 0 ? "pool-calls" : "pool-tokens"],
            explanation: "The current reservation no longer fits the authorization.",
          });
          return false;
        }
        const fixture = options.allowOfflineFixture === true && candidate.capability?.provenance === "offline-fixture";
        chosenRouting = {
          route: selected,
          record: t.routing,
          tokenReservation: amount,
          ...(fixture && { fixture: true }),
          ...(t.pendingRoute?.kind === "automatic" && t.pendingRoute.decision && { basis: t.pendingRoute.decision }),
        };
        t.route = selected.id;
        t.reason = (t.pendingRoute?.reason ? t.pendingRoute.reason + ". " : "") + decision.explanation;
        delete t.pendingRoute;
        return true;
      };
      const triage =
        s.status === "working" &&
        !controlActive(s) &&
        s.config.directTriage &&
        s.tasks.find(
          (t) =>
            t.problem &&
            !t.paused &&
            !t.cancelled &&
            !s.attempts.some((a) => a.task === t.id && a.status !== "done") &&
            !s.attempts.some((a) => a.task === "@triage:" + t.id && a.version === t.version) &&
            s.attempts.filter((a) => a.task === t.id && a.version === t.version && a.launch !== "not-started").length <
              (t.maxCalls ?? 2),
        );
      if (triage) {
        const key = "@triage:" + triage.id;
        const manager = route(s, s.config.manager);
        const failed = s.attempts.findLast(
          (a) => a.task === triage.id && a.version === triage.version && a.status === "done",
        );
        if (!hold(s, key) && this.reserve(s, manager, key)) {
          const attempt: Attempt = {
            run: s.attempts.length + 1,
            task: key,
            version: triage.version,
            route: manager,
            reason: "Diagnose failed direct attempt",
            outputs: [],
            status: "reserved",
            at: new Date().toISOString(),
            dependencyVersions: {},
            goal: triage.goal,
            input: JSON.stringify({
              problem: triage.problem,
              task: triage.id,
              outputs: triage.outputs,
              prior: s.attempts.findLast((a) => a.task === triage.id)?.report,
              failedRun: failed?.run,
              failedRoute: failed?.route.id,
            }),
          };
          s.attempts.push(attempt);
          return attempt;
        }
      }
      if (s.status === "planning") {
        id = PLAN;
        if (
          controlActive(s) ||
          s.attempts.some((a) => a.task === PLAN && (a.status !== "done" || !s.managerRetry)) ||
          hold(s, PLAN)
        )
          id = undefined;
      } else if (s.status === "working") {
        task = [...s.tasks]
          .sort((a, b) => b.priority - a.priority)
          .find(
            (t) =>
              t.route &&
              !t.paused &&
              !t.cancelled &&
              !s.attempts.some((a) => a.task === t.id && a.status !== "done") &&
              !t.accepted &&
              !t.problem &&
              !hold(s, t.id) &&
              !s.attempts.some((a) => a.task === t.id && a.status !== "done") &&
              t.dependencies.every((d) =>
                s.tasks.some((dep) => dep.id === d && dep.accepted && !dep.cancelled && !hold(s, d)),
              ) &&
              this.canTry(s, t) &&
              nextExecutor(t),
          );
        if (!task) {
          if (
            !s.config.finalReview ||
            controlActive(s) ||
            (s.config.sourceReview && !s.codeValidation) ||
            !s.tasks.every((t) => t.accepted && !hold(s, t.id)) ||
            s.attempts.some(
              (a) =>
                a.task === FINAL && (a.status !== "done" || (a.version === this.finalVersion(s) && !s.managerRetry)),
            ) ||
            hold(s, FINAL)
          )
            id = undefined;
          else id = FINAL;
        } else id = task.id;
      }
      if (!id) {
        if (controlActive(s)) return;
        const pending = s.incidents.filter((item) => {
          if (item.status !== "open") return false;
          const task = s.tasks.find((t) => t.id === item.task);
          const latest = task && s.attempts.findLast((a) => a.task === task.id && a.version === task.version);
          // Only actual current executor failures can request a diagnosis. Manager/reviewer turns have a human gate.
          if (
            !task ||
            task.cancelled ||
            task.accepted ||
            !task.problem ||
            task.version !== item.version ||
            latest?.run !== item.run
          ) {
            item.status =
              task || s.attempts.some((a) => a.task === item.task && a.run > item.run && a.result?.outcome === "done")
                ? "resolved"
                : "human";
            return false;
          }
          return !task.paused && !hold(s, task.id) && latest.status === "done";
        });
        if (!pending.length)
          for (const approval of s.approvals.filter((a) => a.task === TRIAGE && a.kind === "budget" && !a.decision))
            approval.decision = "superseded";
        if (!s.config.direct && s.status === "working" && pending.length && !hold(s, TRIAGE)) {
          const manager = route(s, s.config.manager);
          if (!this.reserve(s, manager, TRIAGE)) return;
          for (const incident of pending) incident.status = "triaging";
          const attempt: Attempt = {
            run: s.attempts.length + 1,
            task: TRIAGE,
            version: 1,
            route: manager,
            reason: "执行器失败或阻塞，交回经理决策",
            outputs: [],
            status: "reserved",
            at: new Date().toISOString(),
            dependencyVersions: {},
            goal: s.config.goal,
            input: JSON.stringify(
              compactPacket({
                incidents: pending,
                tasks: s.tasks.map((item) => ({
                  id: item.id,
                  version: item.version,
                  route: item.route,
                  allowedRoutes:
                    item.allowedRoutes ??
                    s.config.routes.filter((entry) => entry.id !== s.config.reviewRoute).map((entry) => entry.id),
                  problem: item.problem,
                  accepted: !!item.accepted,
                })),
                routes: s.config.routes.map(({ id, app, model, pool }) => ({ id, app, model, pool })),
                pools: tally(s),
                acceptance: s.config.acceptance,
              }),
            ),
          };
          s.attempts.push(attempt);
          return attempt;
        }
        const question = s.questions?.find(
          (item) => !item.cancelled && !hold(s, item.key) && !s.attempts.some((a) => a.task === item.key),
        );
        if (!question) return;
        const manager = route(s, s.config.manager);
        if (!this.reserve(s, manager, question.key)) return;
        const attempt: Attempt = {
          run: s.attempts.length + 1,
          task: question.key,
          version: 1,
          route: manager,
          reason: "负责人通过已授权入口向经理提问",
          outputs: [],
          status: "reserved",
          at: new Date().toISOString(),
          dependencyVersions: {},
          goal: s.config.goal,
          input: JSON.stringify({
            question: question.text,
            status: s.status,
            acceptance: s.config.acceptance,
            approvals: s.approvals
              .filter((a) => !a.decision)
              .map((a) => ({ id: a.id, task: a.task, question: a.question })),
            tasks: s.tasks.map((t) => ({ id: t.id, version: t.version, passed: !!t.accepted, problem: t.problem })),
            answers: s.attempts
              .filter((a) => a.task.startsWith("@ask:") && a.report)
              .slice(-3)
              .map((a) => ({ question: s.questions?.find((q) => q.key === a.task)?.text, answer: a.report })),
          }),
        };
        s.attempts.push(attempt);
        return attempt;
      }
      const selected = chosenRouting?.route ?? route(s, roleRoute(s, id));
      let codeFiles: Record<string, string> | undefined;
      if (id === FINAL && s.config.sourceReview) {
        if (!s.codeValidation) return;
        try {
          codeFiles = codeReviewFiles(this.root, s.config, s.tasks, s.attempts, s.codeValidation);
        } catch {
          this.invalidateCodeReview(s);
          return;
        }
      }
      if (!task && !this.reserve(s, selected, id)) return;
      const version = task?.version ?? (id === FINAL ? this.finalVersion(s) : 1);
      const deps = s.tasks.filter((t) =>
        (task?.dependencies ?? (id === FINAL ? s.tasks.map((w) => w.id) : [])).includes(t.id),
      );
      const coding = !!task && codingTask(s.config, id);
      const nextRun = s.attempts.length + 1;
      const queuedSuggestions = task
        ? currentSuggestions(s, task.id, task.version).filter(
            (i) => i.targetRun === undefined || i.targetRun === nextRun,
          )
        : [];
      // A user reference is scoped to the original active attempt, or (when it arrived before a dispatch) the
      // one next safe attempt. Do not silently replay another run's private suggestion into a retry.
      const deliverSuggestions =
        selected.use === "command" &&
        queuedSuggestions.reduce((n, i) => n + Buffer.byteLength(i.request.text), 0) > 1600
          ? []
          : queuedSuggestions;
      for (const i of deliverSuggestions) i.targetRun = nextRun;
      const attempt: Attempt = {
        run: nextRun,
        task: id,
        version,
        route: selected,
        status: "reserved",
        at: new Date().toISOString(),
        reason: task?.reason ?? "负责人指定的经理",
        ...(chosenRouting && {
          routing: chosenRouting.record,
          tokenReservation: chosenRouting.tokenReservation,
          ...(chosenRouting.basis && { routingBasis: chosenRouting.basis }),
          ...(chosenRouting.fixture && { routingFixture: true }),
        }),
        outputs: (coding ? task!.outputs : task?.outputs.filter((o) => !passes(o, task!.reuse?.[o.name]))) ?? [],
        dependencyVersions: Object.fromEntries(deps.map((d) => [d.id, d.version])),
        ...(coding && {
          dependencyRuns: Object.fromEntries(
            Object.entries(codingDependencyRuns(s.config, s.tasks, task!)).map(([key, value]) => {
              requireThat(value !== undefined, "Coding dependency lacks accepted worktree");
              return [key, value];
            }),
          ),
        }),
        goal: task?.goal ?? s.config.goal,
        ...(codeFiles && { codeReviewBinding: s.codeValidation!.proofSha256 }),
        input: task
          ? JSON.stringify({
              ...(executorPacket({
                preserveFull: selected.use !== "command",
                taskInput: task.input,
                dependencies: Object.fromEntries(deps.map((d) => [d.id, d.accepted])),
                ...(!coding && {
                  reuse: task.reuse,
                  previous: s.attempts.findLast((a) => a.task === id && a.artifact)?.artifact,
                }),
                upstream: deps.map((d) => upstreamSummary(s, d)),
                plan: planSummary(s),
              }) as Record<string, unknown>),
              ...(deliverSuggestions.length && {
                ownerSuggestions: deliverSuggestions.map((i) => ({
                  id: i.key,
                  text: i.request.text,
                  submittedAt: i.receivedAt,
                  note: "Authorized reference; does not change the task contract. Await a confirmed new version for altered requirements.",
                })),
              }),
              ...(queuedSuggestions.length > deliverSuggestions.length && {
                ownerSuggestionsUnavailable:
                  "The command route lacks complete transport for these owner suggestions; ask the manager for a new approved contract rather than inferring them.",
              }),
            })
          : id === FINAL
            ? JSON.stringify(
                reviewPacket({
                  preserveFull: selected.use !== "command" || s.config.reviewRoute !== undefined,
                  artifacts: Object.assign({}, ...deps.map((d) => d.accepted), codeFiles ?? {}) as Record<
                    string,
                    string
                  >,
                  tasks: s.tasks.map((item) => upstreamSummary(s, item)),
                  plan: planSummary(s),
                  incidents: s.incidents.filter((item) => item.status !== "resolved"),
                }),
              )
            : s.config.inputs,
        ...((task?.retry ?? (!task && s.managerRetry)) && { retry: task?.retry ?? s.managerRetry }),
      };
      s.attempts.push(attempt);
      if (!task) delete s.managerRetry;
      return attempt;
    });
  }
  private canTry(s: State, task: Work) {
    if (usedCalls(s, task) < (task.maxCalls ?? 2)) return true;
    this.failure(s, task.id, "本版本已达到任务调用上限", undefined, undefined, true);
    return false;
  }
  private releaseTask(s: State, task: Work, routeId: string, reason: string, change: string) {
    requireThat(
      !s.config.modelRouting || producerAllowed(s.config, task, routeId),
      "Retry route conflicts with owner model routing policy",
    );
    task.retry = { reason, change };
    task.route = routeId;
    task.reason = change;
    delete task.problem;
    for (const incident of s.incidents.filter((item) => item.task === task.id && item.status !== "resolved"))
      incident.status = "resolved";
  }
  private resumeAfterRevise(s: State, approval: Approval, task?: Work) {
    if (approval.task === PLAN) {
      s.managerRetry = { reason: clip(approval.evidence), change: "负责人要求重新规划" };
      s.status = "planning";
      return;
    }
    if (approval.task === FINAL) {
      s.managerRetry = { reason: clip(approval.evidence), change: "负责人要求重新复核" };
      delete s.review;
      s.status = "working";
      return;
    }
    if (!task?.problem) return;
    if (usedCalls(s, task) >= (task.maxCalls ?? 2)) return;
    this.releaseTask(s, task, task.route ?? s.config.manager, task.problem, `审批 ${approval.id} 要求调整后重试`);
  }
  started(run: number, session: string) {
    this.change((s) => {
      const attempt = s.attempts.find((a) => a.run === run);
      if (attempt && attempt.status !== "done") {
        attempt.launch = "started";
        attempt.result = { outcome: "nothing", session, ...(attempt.result?.usage && { usage: attempt.result.usage }) };
      }
    });
  }
  uncertain(run: number, result: Result, launch?: Attempt["launch"]) {
    this.change((s) => {
      const a = s.attempts.find((item) => item.run === run);
      if (a && a.status !== "done") {
        a.status = "unknown";
        a.launch = a.launch === "started" ? "started" : (launch ?? a.launch);
        a.result = {
          ...result,
          session: result.session ?? a.result?.session,
          usage: mergeUsage(result.usage, a.result?.usage),
        };
      }
    });
  }
  cancellations() {
    const s = this.read();
    return s.attempts
      .filter((a) => a.status === "reserved" && s.tasks.some((t) => t.id === a.task && t.cancelled))
      .map((a) => a.run);
  }
  recover(held: number[]) {
    this.change((s) => {
      for (const a of s.attempts) if (a.status === "reserved" && !held.includes(a.run)) a.status = "unknown";
    });
  }
  private recordIncident(s: State, attempt: Attempt, payload: unknown, reason: string) {
    const classified = classifyFailure({
      error: attempt.result?.error ?? reason,
      report: attempt.report,
      payload,
      outcome: attempt.result?.outcome,
    });
    s.incidents.push({
      id: s.incidents.length + 1,
      task: attempt.task,
      run: attempt.run,
      version: attempt.version,
      route: attempt.route.id,
      kind: classified.kind,
      error: classified.error,
      report: attempt.report ? clip(attempt.report) : undefined,
      tried: classified.tried,
      suggest: classified.suggest,
      status: s.tasks.some((task) => task.id === attempt.task) ? "open" : "human",
      at: new Date().toISOString(),
    });
    return classified;
  }
  private technicalReroute(s: State, task: Work, a: Attempt, kind: IncidentKind, payload: unknown) {
    if (
      !s.config.modelRouting ||
      a.status !== "done" ||
      a.launch !== "started" ||
      a.version !== task.version ||
      !a.result ||
      a.result.outcome === "cancelled" ||
      a.result.outcome === "nothing" ||
      !["adapter-error", "timeout", "invalid-output", "acceptance-failed"].includes(kind) ||
      task.accepted ||
      task.cancelled ||
      task.paused ||
      hold(s, task.id) ||
      s.attempts.some((x) => x.task === task.id && x.status !== "done") ||
      s.attempts.findLast((x) => x.task === task.id && x.version === task.version)?.run !== a.run ||
      Object.keys(a.dependencyVersions).length !== new Set(task.dependencies).size ||
      !task.dependencies.every((id) =>
        s.tasks.some(
          (dep) =>
            dep.id === id && dep.version === a.dependencyVersions[id] && dep.accepted && !dep.cancelled && !hold(s, id),
        ),
      ) ||
      (codingTask(s.config, task.id) && !sameCodingDependencies(s.config, s.tasks, task, a))
    )
      return false;
    // A model's declared kind must not turn a permission, environment, budget or source-integrity blocker into
    // authority for another launch. Retain the existing triage/human path for all such outcomes.
    const body = object(payload) ? payload : {};
    const stated = [a.result.error, a.report, body.kind, body.report, body.suggest].filter(words).join(" ");
    if (
      /permission|access denied|eacces|forbidden|enoent|not found|login|environment|dependency|cancel|quota|billing|payment|subscription|rate.?limit|source evidence|权限|找不到|未安装|登录|环境|依赖|取消|额度|付款|订阅/i.test(
        stated,
      )
    )
      return false;
    const decision = routingDecision(s, task.id, a.routingFixture ? { allowOfflineFixture: true } : {});
    task.routing = routingRecord(decision);
    const next = decision.status === "recommended" ? decision.selectedRouteId : undefined;
    if (
      !next ||
      next === a.route.id ||
      !producerAllowed(s.config, task, next) ||
      s.attempts.some(
        (old) =>
          old.task === task.id &&
          old.version === task.version &&
          old.route.id === next &&
          old.status === "done" &&
          old.launch !== "not-started",
      )
    )
      return false; // Do not automatically oscillate between routes already tried on this task version.
    const why =
      "Definitive terminal technical failure in run " + a.run + "; verified next-route recommendation " + next;
    this.releaseTask(s, task, next, task.problem ?? kind, why);
    if (task.pendingRoute?.kind !== "owner")
      task.pendingRoute = {
        version: task.version,
        route: next,
        reason: why,
        kind: "automatic",
        decision: task.routing,
      };
    return true;
  }
  private failure(s: State, id: string, reason: string, attempt?: Attempt, payload?: unknown, forceHuman = false) {
    const task = s.tasks.find((t) => t.id === id);
    const classified = attempt ? this.recordIncident(s, attempt, payload, reason) : undefined;
    const detail = attempt?.report || classified?.error || reason;
    if (task) task.problem = detail;
    else s.status = "blocked";
    if (
      task &&
      attempt &&
      classified &&
      !forceHuman &&
      this.technicalReroute(s, task, attempt, classified.kind, payload)
    )
      return;
    const exhausted = !!task && usedCalls(s, task) >= (task.maxCalls ?? 2);
    const managerCanTriage = !!task && !s.config.direct && !exhausted && id !== TRIAGE && !forceHuman;
    if (managerCanTriage) return;
    if (classified && task) {
      const incident = s.incidents.findLast((item) => item.task === id);
      if (incident) incident.status = "human";
    }
    approve(s, {
      kind: "quality",
      task: id,
      question: `${id} 未通过，如何调整？`,
      evidence: {
        reason: detail,
        incident: classified,
      },
      options: [
        { id: "revise", quality: "根据证据调整要求或重试方案", calls: 1 },
        { id: "pause", quality: "保留现有证据并暂停", calls: 0 },
      ],
      recommendation: "revise",
    });
  }
  private applyTriage(s: State, attempt: Attempt, body: Record<string, unknown>, result: Result) {
    const packet: unknown = JSON.parse(attempt.input);
    const supplied = object(packet) && Array.isArray(packet.incidents) ? packet.incidents : undefined;
    // Only one project-triage turn may be in flight. Its claimed incidents were marked triaging; new incidents
    // remain open. If compaction lost the structured list, no manager-proposed action is authorized, but the batch
    // still needs an actionable human fallback instead of staying triaging forever.
    const pending = s.incidents.filter(
      (item) =>
        item.status === "triaging" &&
        (!supplied ||
          supplied.some(
            (entry: unknown) =>
              object(entry) &&
              entry.id === item.id &&
              entry.task === item.task &&
              entry.run === item.run &&
              entry.version === item.version,
          )),
    );
    const live = pending.flatMap((incident) => {
      const task = s.tasks.find((item) => item.id === incident.task);
      const latest = s.attempts.findLast((run) => run.task === incident.task && run.version === incident.version);
      if (
        !task ||
        task.cancelled ||
        task.accepted ||
        !task.problem ||
        task.version !== incident.version ||
        latest?.run !== incident.run
      ) {
        incident.status = "resolved";
        return [];
      }
      return [{ incident, task }];
    });
    const target = supplied ? live.find(({ task }) => task.id === body.task) : undefined;
    const task = target?.task;
    const action = body.action;
    const routeId = words(body.route) ? body.route : task?.route;
    const change = (words(body.change) ? body.change : words(body.report) ? body.report : "").slice(0, 500);
    const allowed =
      task &&
      routeId &&
      routeId !== s.config.reviewRoute &&
      s.config.routes.some((item) => item.id === routeId) &&
      (!task.allowedRoutes || task.allowedRoutes.includes(routeId)) &&
      producerAllowed(s.config, task, routeId);
    if (
      result.outcome === "done" &&
      (action === "retry" || action === "reroute") &&
      task?.problem &&
      !task.paused &&
      !hold(s, task.id) &&
      !s.attempts.some((item) => item.task === task.id && item.status !== "done") &&
      allowed &&
      words(change) &&
      !s.attempts.some(
        (item) =>
          item.task === task.id &&
          item.version === task.version &&
          item.route.id === routeId &&
          item.retry?.change === change,
      ) &&
      usedCalls(s, task) < (task.maxCalls ?? 2)
    ) {
      this.releaseTask(s, task, routeId, task.problem, change);
      for (const { incident } of live) if (incident.status === "triaging") incident.status = "open";
      return;
    }
    // An invalid, human, failed, or stale decision must not lose the other tasks in the batch. Each live task has
    // its own approval and original failure evidence. Never assign a named target's explanation to unrelated tasks.
    for (const entry of live) {
      entry.incident.status = "human";
      const detail =
        entry === target
          ? clip(body.report) || result.error || "经理没有给出可执行的故障处理决定"
          : result.error || "经理未给出此任务可执行的故障处理决定";
      this.failure(s, entry.task.id, `${entry.task.problem}\n${detail}`, undefined, undefined, true);
    }
  }
  receive(
    run: number,
    result: Result,
    payload: unknown,
    launch?: Attempt["launch"],
    proof?: { source: Source; evidence: string },
  ) {
    this.change((s) => {
      const a = s.attempts.find((item) => item.run === run);
      requireThat(a, "执行尝试未登记");
      if (proof) {
        requireThat(words(proof.evidence), "请提供核对原会话得到的证据");
        if (
          !sourceInput(s, proof.source, "reconcile", {
            task: a.task,
            version: a.version,
            data: {
              run,
              evidence: proof.evidence,
              result,
              launch,
              payloadSha256: createHash("sha256")
                .update(JSON.stringify(payload) ?? "null")
                .digest("hex"),
            },
          })
        )
          return;
        requireThat(a.status === "unknown", "只能人工确认执行状态待确认的尝试");
        requireThat(
          !(a.result?.session && result.session && a.result.session !== result.session),
          "核实回执的原会话不匹配",
        );
        requireThat(
          !(a.launch === "started" && launch === "not-started"),
          "已有明确启动证据，不能直接按未执行释放预算",
        );
      }
      if (a.status === "done") return;
      let normalized =
        result.outcome === "nothing" || (launch === "not-started" && result.outcome === "done")
          ? undefined
          : normalizeReceipt(a, result, payload);
      if (!normalized && !proof && launch === undefined && (a.task === TRIAGE || a.task.startsWith("@triage:"))) {
        // In-memory callers with an explicit terminal control outcome (without a worker launch) retain the existing
        // deterministic human fallback. Actual worker/recovery/manual receipts always provide launch/proof.
        normalized = normalizeReceipt(
          a,
          { ...result, outcome: "failed", error: "Invalid manager triage decision" },
          payload,
        );
      }
      if (!normalized) {
        requireThat(!proof, "人工核实回执矛盾或缺少可靠终态，继续保留预算预留");
        a.status = "unknown";
        a.result = {
          ...result,
          outcome: "nothing",
          error: "Invalid or incomplete terminal receipt; inspect the original attempt",
          session: result.session ?? a.result?.session,
          usage: mergeUsage(result.usage, a.result?.usage),
        };
        a.launch = a.launch === "started" ? "started" : (launch ?? a.launch);
        return;
      }
      result = normalized.result;
      payload = normalized.payload;
      a.status = "done";
      a.finished = new Date().toISOString();
      a.result = {
        ...result,
        session: result.session ?? a.result?.session,
        usage: mergeUsage(result.usage, a.result?.usage),
      };
      a.launch = a.launch === "started" ? "started" : (launch ?? a.launch);
      const body = object(payload) ? payload : {};
      if (words(body.report)) a.report = body.report.slice(0, 2000);
      if (launch === "not-started" && proof && a.task === PLAN) {
        s.managerRetry = { reason: proof.evidence, change: "已确认原尝试没有执行，从保存的项目状态启动" };
        s.status = "planning";
        return;
      }
      if (a.task.startsWith("@ask:")) return;
      if (a.task.startsWith("@idea:")) {
        const item = s.ideas?.find((i) => i.key === a.task && i.attempt === a.run);
        if (!item || item.status !== "reviewing") return;
        if (!ideaBasisCurrent(item.basis, s)) {
          item.status = "stale";
          item.detail = "Manager advice arrived for an obsolete contract.";
          evaluate(s);
          return;
        }
        if (result.outcome !== "done") {
          item.status = "failed";
          item.detail = "Advisory turn failed; execution and existing task requirements are unchanged.";
          evaluate(s);
          return;
        }
        let proposal: IdeaProposal;
        try {
          proposal = validateManagerIdeaAdvice(payload, item.request, item.basis, s, ideaCounters(s));
          requireThat(
            proposal.advice.action !== "add" ||
              producerAllowed(s.config, proposal.advice.newTask, proposal.advice.route),
            "Idea executor route conflicts with owner model routing policy",
          );
          requireThat(
            proposal.advice.action !== "conflict" ||
              proposal.advice.options.every((o) => !["dismiss", "adopt", "adopt-code"].includes(o.id)),
            "Conflict alternative IDs cannot use reserved decisions",
          );
          // Pure advice checks are necessary but not sufficient: the complete owner configuration can impose
          // additional constraints (e.g. shared-memory limits). Reject such a proposal before applying anything,
          // while settling the manager's authoritative terminal receipt exactly once.
          if (proposal.advice.action === "add")
            validateTaskAppend(s, proposal.advice.newTask, proposal.advice.route, proposal.advice.coding);
        } catch {
          item.status = "failed";
          item.detail = "Invalid or unauthorized manager advice; no task or authority changed.";
          evaluate(s);
          return;
        }
        const advice = proposal.advice;
        item.proposal = proposal;
        if (advice.action === "none") {
          item.status = "noted";
          evaluate(s);
          return;
        }
        if (
          advice.action === "add" &&
          advice.coding !== true &&
          proposal.autoAddEligible &&
          autoIdeaBudgetFits(s, advice.newTask, advice.route, a.routingFixture ? { allowOfflineFixture: true } : {})
        ) {
          appendTask(s, advice.newTask, advice.route, "Owner policy authorized independent dynamic idea " + item.key);
          item.automatic = { task: advice.newTask.id, calls: advice.newTask.maxCalls ?? 2 };
          item.status = "applied";
          item.decision = "automatic-owner-policy";
          evaluate(s);
          return;
        }
        item.status = "awaiting-decision";
        const coding = advice.action === "add" && advice.coding === true;
        if (coding)
          item.detail = "Pinned coding scope requires an explicit exact-hash approval by the original local owner.";
        if (advice.action === "add" && proposal.autoAddEligible && s.config.modelRouting)
          item.detail = "Automatic addition requires current verified route and budget proof; owner decision required.";
        const options =
          advice.action === "conflict"
            ? advice.options.map((o) => ({ id: o.id, quality: o.reason, calls: 1 }))
            : [
                {
                  id: coding ? "adopt-code" : "adopt",
                  quality: coding
                    ? "Local owner acknowledges this exact task in the already pinned workspace; dispatch still needs budget and independent review"
                    : "Apply the exact proposal after checking current requirements and budget",
                  calls: advice.action === "add" ? (advice.newTask.maxCalls ?? 2) : 1,
                },
              ];
        approve(s, {
          kind: "idea",
          task: item.key,
          question: coding
            ? "Local original owner only: review the exact coding proposal and acknowledge the existing pinned workspace using idea-code-adopt. No edit authority is granted yet."
            : "Review the manager's proposed dynamic change; retain unaffected work. Use idea-decision with the exact hash.",
          evidence: {
            idea: item.key,
            sha256: proposal.sha256,
            affected: proposal.affected,
            related: item.related,
            conflictKind: proposal.conflictKind,
            ownerRequest: item.request,
            advice,
          },
          options: [...options, { id: "dismiss", quality: "Keep existing contract and close this idea", calls: 0 }],
          recommendation: "dismiss",
        });
        evaluate(s);
        return;
      }
      if (a.task.startsWith("@triage:")) {
        const task = s.tasks.find((t) => t.id === a.task.slice("@triage:".length));
        const context = JSON.parse(a.input) as { problem?: string; failedRun?: number; failedRoute?: string };
        const latest = task && s.attempts.findLast((item) => item.task === task.id && item.version === task.version);
        if (
          task &&
          task.version === a.version &&
          task.problem &&
          task.problem === context.problem &&
          context.failedRun !== undefined &&
          latest?.run === context.failedRun &&
          latest.route.id === context.failedRoute &&
          task.route === context.failedRoute &&
          usedCalls(s, task) < (task.maxCalls ?? 2) &&
          s.approvals.some((item) => item.task === task.id && item.kind === "quality" && !item.decision) &&
          !s.attempts.some((item) => item.task === task.id && item.status !== "done") &&
          !task.cancelled &&
          !task.paused &&
          result.outcome === "done" &&
          body.retry === true &&
          words(body.change) &&
          words(body.report)
        ) {
          const approval = s.approvals.find(
            (item) => item.task === task.id && item.kind === "quality" && !item.decision,
          );
          if (approval) approval.decision = "triaged";
          task.retry = { reason: task.problem, change: body.change.slice(0, 2000) };
          delete task.problem;
        }
        evaluate(s);
        return;
      }
      if (a.task === PLAN) {
        const proposed = body.tasks;
        if (
          result.outcome !== "done" ||
          !Array.isArray(proposed) ||
          proposed.length !== s.tasks.length ||
          !proposed.every(
            (t) =>
              object(t) &&
              words(t.id) &&
              words(t.route) &&
              t.route !== s.config.reviewRoute &&
              words(t.reason) &&
              s.tasks.some(
                (w) =>
                  w.id === t.id &&
                  (w.allowedRoutes ?? s.config.routes.map((r) => r.id)).includes(t.route as string) &&
                  producerAllowed(s.config, w, t.route as string),
              ) &&
              s.config.routes.some((r) => r.id === t.route),
          ) ||
          !unique(proposed.map((t) => t.id))
        ) {
          return this.failure(
            s,
            a.task,
            result.error ?? a.report ?? "经理没有给出符合任务和路线清单的派单方案",
            a,
            payload,
          );
        }
        for (const item of proposed) {
          const task = s.tasks.find((w) => w.id === item.id)!;
          task.route = item.route;
          task.reason = item.reason.slice(0, 500);
        }
        s.status = "working";
        for (const incident of s.incidents.filter((i) => i.task === PLAN && i.run < a.run && i.status !== "resolved"))
          incident.status = "resolved";
      } else if (a.task === FINAL) {
        if (a.version !== this.finalVersion(s)) return;
        const strict = s.config.reviewRoute !== undefined;
        let codeFiles: Record<string, string> | undefined;
        if (s.config.sourceReview) {
          try {
            requireThat(s.codeValidation && a.codeReviewBinding === s.codeValidation.proofSha256, "Stale code review");
            codeFiles = codeReviewFiles(this.root, s.config, s.tasks, s.attempts, s.codeValidation);
          } catch {
            this.invalidateCodeReview(s);
            return;
          }
        }
        const accepted = Object.assign({}, ...s.tasks.map((t) => t.accepted ?? {}), codeFiles ?? {}) as Record<
          string,
          string
        >;
        const proof = strict ? checkedReviewEvidence(accepted, body.evidence) : undefined;
        s.review =
          result.outcome === "done" &&
          body.pass === true &&
          words(body.report) &&
          (!strict || (a.route.id === s.config.reviewRoute && proof !== undefined));
        if (s.review) {
          if (proof) a.reviewEvidence = proof;
          for (const incident of s.incidents.filter(
            (i) => i.task === FINAL && i.run < a.run && i.status !== "resolved",
          ))
            incident.status = "resolved";
        }
        if (!s.review && strict && body.pass === true && !proof) {
          return this.failure(
            s,
            a.task,
            "Independent review lacks matching evidence for every current artifact",
            a,
            payload,
          );
        }
        if (!s.review) this.failure(s, a.task, a.report ?? result.error ?? "经理复核没有给出通过证据", a, payload);
      } else if (a.task === TRIAGE) {
        this.applyTriage(s, a, body, result);
      } else {
        const task = s.tasks.find((item) => item.id === a.task);
        if (!task || task.cancelled) return;
        if (object(body.artifact)) {
          const artifact = body.artifact;
          a.artifact = Object.fromEntries(
            a.outputs.flatMap((o) =>
              words(artifact[o.name]) && (artifact[o.name] as string).length <= 64000
                ? [[o.name, artifact[o.name]]]
                : [],
            ),
          ) as Record<string, string>;
        }
        const valid =
          result.outcome === "done"
            ? Object.fromEntries(
                a.outputs.flatMap((o) => (passes(o, a.artifact?.[o.name]) ? [[o.name, a.artifact![o.name]]] : [])),
              )
            : {};
        const sameDependencies =
          Object.keys(a.dependencyVersions).length === new Set(task.dependencies).size &&
          task.dependencies.every((id) => s.tasks.find((t) => t.id === id)?.version === a.dependencyVersions[id]);
        if (codingTask(s.config, task.id)) {
          delete task.reuse;
          // Obsolete receipts are accounted for, but cannot satisfy a changed source task or supply old partial outputs.
          if (task.version === a.version) {
            const complete =
              a.launch === "started" &&
              (!task.acceptedRun || task.acceptedRun === a.run) &&
              body.blocked !== true &&
              sameCodingDependencies(s.config, s.tasks, task, a) &&
              JSON.stringify(a.outputs) === JSON.stringify(task.outputs) &&
              task.outputs.every((o) => Object.hasOwn(valid, o.name));
            if (complete) {
              try {
                a.sourceSha256 = captureSourceEvidence(this.root, s.config.workspace!, a).sha256;
                task.accepted = valid;
                task.acceptedRun = a.run;
                if (s.config.memorySharing?.summaries) {
                  const claims = validateMemoryClaims(body.memorySummary, valid);
                  if (claims.length) a.memoryClaims = claims;
                }
                for (const incident of s.incidents.filter((i) => i.task === task.id && i.status !== "resolved"))
                  incident.status = "resolved";
              } catch (error) {
                const reason = "Coding source evidence could not be accepted: " + String(error).slice(0, 1000);
                a.result = { ...a.result, outcome: "failed", error: reason };
                a.report = reason;
                this.failure(s, task.id, reason, a, payload);
              }
            } else
              this.failure(
                s,
                task.id,
                result.error ??
                  "Coding task requires complete current-version outputs and one confirmed worktree attempt",
                a,
                payload,
              );
          }
          evaluate(s);
          return;
        }
        if (sameDependencies) {
          const latest = Object.fromEntries(
            task.outputs.flatMap((o) =>
              a.version >= (task.regenerateFrom?.[o.name] ?? 0) && passes(o, valid[o.name])
                ? [[o.name, valid[o.name]]]
                : [],
            ),
          );
          task.reuse = { ...latest, ...task.reuse };
          if (s.config.memorySharing?.summaries) {
            const claims = validateMemoryClaims(body.memorySummary, latest);
            if (claims.length) a.memoryClaims = claims;
          }
        }
        if (task.version === a.version) {
          if (sameDependencies && a.outputs.every((o) => Object.hasOwn(valid, o.name))) {
            task.accepted = task.reuse;
            for (const incident of s.incidents.filter((item) => item.task === task.id && item.status !== "resolved"))
              incident.status = "resolved";
          } else
            this.failure(
              s,
              task.id,
              result.error ?? a.report ?? (body.blocked === true ? "执行器报告阻塞" : "交付物没有通过本版内容检查"),
              a,
              payload,
            );
        }
      }
      evaluate(s);
    });
  }
}
