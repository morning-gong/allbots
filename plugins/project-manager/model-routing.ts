// Owner-authorized, deterministic recommendation only. No capability probe, model call, budget mutation or route change.
import { chargedTokens, usageMeasured, usageReported } from "../../protocol/validate.ts";
import type { Attempt, Output, Project, Route } from "./project.ts";

export type RoutingState = Pick<
  ReturnType<Project["state"]>,
  "config" | "tasks" | "attempts" | "approvals" | "budget" | "status" | "planningCaps" | "review"
>;
type Work = RoutingState["tasks"][number];
type Prior = { acceptedRate: number; latencyMs: number; tokens: number };
export type ModelRoutingPolicy = {
  enabled: true;
  allowedRoutes: readonly string[];
  lockedRoute?: string;
  lockedModel?: string;
  quality: { minAcceptedRate: number; minSamples: number; allowOwnerPrior?: true };
  weights: { delayPerSecond: number; tokensPer1000: number; calls: number };
  priors?: Readonly<Record<string, Prior>>;
  capabilityMaxAgeMs?: number;
};
/** Supplied by the trusted integration, not by an executor, planner, receipt or model-generated value. */
export type RoutingCapability = {
  route: Route;
  provenance: "live" | "offline-fixture";
  available: boolean;
  cash: "subscription" | "unknown";
  checkedAt?: number;
  exactModel?: string;
  /** Omit unless the real provider confirms the requested effort, not merely the launch argument. */
  exactEffort?: string;
  /** For a registered App-default route the probe explicitly confirms that App. Not a concrete locked model. */
  defaultIdentity?: string;
  edit?: boolean;
};
type EstimateSource = "measured" | "owner-prior" | "reservation" | "unknown";
type Metric = {
  source: EstimateSource;
  samples: number;
  unknown: number;
  measuredMean?: number;
  /** Largest reported lower bound among incomplete token observations; never treated as a complete measurement. */
  reportedLowerBound?: number;
  value?: number;
};
type Quality = {
  source: "measured" | "owner-prior" | "unknown";
  accepted: number;
  failed: number;
  unknown: number;
  measuredSamples: number;
  measuredRate?: number;
  conservativeRate?: number;
  ownerPrior?: number;
  value?: number;
};
type Reason =
  | "invalid-policy"
  | "not-working"
  | "unknown-task"
  | "active-attempt"
  | "task-held"
  | "task-not-ready"
  | "dependency"
  | "task-calls"
  | "not-allowlisted"
  | "locked-route"
  | "locked-model"
  | "review-only"
  | "direct-route"
  | "coding-capability"
  | "capability-missing"
  | "capability-mismatch"
  | "capability-unavailable"
  | "capability-stale"
  | "offline-only"
  | "model-unconfirmed"
  | "effort-unconfirmed"
  | "cash-unverified"
  | "budget-unknown"
  | "pool-calls"
  | "pool-tokens"
  | "quality-unknown"
  | "quality-floor"
  | "latency-unknown"
  | "tokens-unknown";
export type RoutingCandidate = {
  routeId: string;
  app: string;
  model?: string;
  pool: string;
  eligible: boolean;
  reasons: Reason[];
  capability?: Pick<
    RoutingCapability,
    "provenance" | "checkedAt" | "exactModel" | "exactEffort" | "defaultIdentity" | "cash"
  >;
  quality: Quality;
  latency: Metric;
  tokens: Metric;
  budget?: {
    callLimit: number;
    spent: number;
    reserved: number;
    finalReserve: number;
    taskRemaining: number;
    poolRemaining: number;
    tokens?: {
      limit: number;
      spent: number;
      reserved: number;
      finalReserve: number;
      nextReservation: number;
      remaining: number;
    };
    affordableCalls: number;
  };
  estimates?: {
    expectedCallsToSuccess: number;
    expectedDelayMs?: number;
    expectedTokens?: number;
    completionChanceWithinAvailableCalls: number;
    score: number;
  };
};
export type RoutingDecision = {
  status: "recommended" | "blocked" | "disabled";
  task: string;
  version?: number;
  currentRoute?: string;
  selectedRouteId?: string;
  reasons: Reason[];
  explanation: string;
  candidates: RoutingCandidate[];
};

const ID = /^[a-z][a-z0-9-]{0,47}$/;
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const integer = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const positive = (n: unknown): n is number => integer(n) && n > 0;
const positiveNumber = (n: unknown): n is number => finite(n) && n > 0;
const rate = (n: unknown): n is number => positiveNumber(n) && n <= 1;
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const keys = (v: unknown, allowed: string[]) => plain(v) && Object.keys(v).every((key) => allowed.includes(key));
function requireThat(c: unknown, message: string): asserts c {
  if (!c) throw new Error("Invalid model routing policy: " + message);
}

export function validateModelRoutingPolicy(
  p: ModelRoutingPolicy | undefined,
  routes: readonly Route[],
  reviewRoute?: string,
): void {
  if (p === undefined) return;
  requireThat(
    keys(p, [
      "enabled",
      "allowedRoutes",
      "lockedRoute",
      "lockedModel",
      "quality",
      "weights",
      "priors",
      "capabilityMaxAgeMs",
    ]) && p.enabled === true,
    "explicit opt-in and known fields required",
  );
  requireThat(
    Array.isArray(p.allowedRoutes) &&
      p.allowedRoutes.length > 0 &&
      new Set(p.allowedRoutes).size === p.allowedRoutes.length &&
      p.allowedRoutes.every(
        (id) =>
          typeof id === "string" && ID.test(id) && id !== reviewRoute && routes.filter((r) => r.id === id).length === 1,
      ),
    "allowlist must contain only unique registered producer routes",
  );
  requireThat(
    p.lockedRoute === undefined || (typeof p.lockedRoute === "string" && p.allowedRoutes.includes(p.lockedRoute)),
    "locked route is not allowed",
  );
  requireThat(
    p.lockedModel === undefined ||
      (typeof p.lockedModel === "string" &&
        p.lockedModel.length > 0 &&
        routes.some(
          (r) =>
            p.allowedRoutes.includes(r.id) && (!p.lockedRoute || p.lockedRoute === r.id) && r.model === p.lockedModel,
        )),
    "locked model must be explicitly registered on an allowed, compatible route",
  );
  requireThat(
    keys(p.quality, ["minAcceptedRate", "minSamples", "allowOwnerPrior"]) &&
      rate(p.quality.minAcceptedRate) &&
      positive(p.quality.minSamples) &&
      (p.quality.allowOwnerPrior === undefined || p.quality.allowOwnerPrior === true),
    "positive quality floor and sample count required",
  );
  requireThat(
    keys(p.weights, ["delayPerSecond", "tokensPer1000", "calls"]) &&
      [p.weights.delayPerSecond, p.weights.tokensPer1000, p.weights.calls].every((n) => finite(n) && n >= 0) &&
      Object.values(p.weights).some((n) => n > 0),
    "nonnegative finite objective weights, at least one positive, required",
  );
  requireThat(
    p.capabilityMaxAgeMs === undefined || (positive(p.capabilityMaxAgeMs) && p.capabilityMaxAgeMs <= 86400000),
    "invalid capability time window",
  );
  if (p.priors !== undefined) {
    requireThat(p.quality.allowOwnerPrior === true && plain(p.priors), "priors require explicit owner authorization");
    for (const [id, prior] of Object.entries(p.priors)) {
      requireThat(
        p.allowedRoutes.includes(id) &&
          keys(prior, ["acceptedRate", "latencyMs", "tokens"]) &&
          rate(prior.acceptedRate) &&
          positiveNumber(prior.latencyMs) &&
          positiveNumber(prior.tokens),
        "prior must be an allowed route with positive explicit estimates",
      );
    }
  }
}

/** Exact route registration, including launch-affecting fields. Do not persist this key in user/model-facing messages. */
export function routeFingerprint(r: Route) {
  return JSON.stringify([
    r.id,
    r.app,
    r.use,
    r.model ?? null,
    r.pool,
    r.program ?? null,
    r.command ?? null,
    r.effort ?? null,
    r.timeout ?? null,
  ]);
}
const coding = (s: Readonly<RoutingState>, id: string) => s.config.workspace?.tasks.includes(id) === true;
const hold = (s: Readonly<RoutingState>, id: string) => s.approvals.some((a) => a.task === id && !a.decision);
const active = (s: Readonly<RoutingState>, id: string) => s.attempts.some((a) => a.task === id && a.status !== "done");
function currentDependencyVector(s: Readonly<RoutingState>, task: Work, a: Attempt) {
  const deps = task.dependencies.map((id) => s.tasks.find((t) => t.id === id));
  return (
    deps.every((d) => d?.accepted && !d.cancelled && !hold(s, d.id)) &&
    Object.keys(a.dependencyVersions).length === new Set(task.dependencies).size &&
    deps.every((d) => !!d && Object.hasOwn(a.dependencyVersions, d.id) && a.dependencyVersions[d.id] === d.version)
  );
}
function currentCodingBinding(s: Readonly<RoutingState>, task: Work, a: Attempt) {
  const deps = task.dependencies.filter((id) => coding(s, id)).map((id) => s.tasks.find((t) => t.id === id));
  return (
    task.acceptedRun === a.run &&
    task.version === a.version &&
    !!task.accepted &&
    !!a.sourceSha256 &&
    /^[a-f0-9]{64}$/.test(a.sourceSha256) &&
    currentDependencyVector(s, task, a) &&
    !!a.dependencyRuns &&
    Object.keys(a.dependencyRuns).length === deps.length &&
    deps.every((d) => !!d && !!d.acceptedRun && a.dependencyRuns![d.id] === d.acceptedRun)
  );
}
function passes(o: Output, text: unknown) {
  return (
    typeof text === "string" &&
    !!text.trim() &&
    (o.equals === undefined || text === o.equals) &&
    (o.firstLine === undefined || text.split(/\r?\n/, 1)[0] === o.firstLine) &&
    (o.contains ?? []).every((p) => text.includes(p)) &&
    (o.excludes ?? []).every((p) => !text.includes(p))
  );
}
const sameOutputs = (a: Output[], b: Output[]) => JSON.stringify(a) === JSON.stringify(b);
function completeReceipt(a: Attempt, outputs: Output[]) {
  return (
    a.result?.outcome === "done" &&
    sameOutputs(a.outputs, outputs) &&
    !!a.artifact &&
    Object.keys(a.artifact).length === outputs.length &&
    outputs.every((o) => Object.hasOwn(a.artifact!, o.name) && passes(o, a.artifact![o.name]))
  );
}
function acceptedContent(task: Work, a: Attempt) {
  return (
    !!task.accepted &&
    Object.keys(task.accepted).length === task.outputs.length &&
    task.outputs.every((o) => Object.hasOwn(task.accepted!, o.name) && task.accepted![o.name] === a.artifact?.[o.name])
  );
}
function uniqueCurrentTextOrigin(s: Readonly<RoutingState>, task: Work, a: Attempt) {
  // A current task may splice ordinary text reuse across attempts; don't attribute that to a single model to
  // inflate its quality. Every accepted file must uniquely trace to this complete current invocation.
  return task.outputs.every((o) => {
    const candidates = s.attempts.filter(
      (old) =>
        old.task === task.id &&
        old.status === "done" &&
        old.launch === "started" &&
        old.result?.outcome === "done" &&
        old.version <= task.version &&
        old.version >= (task.regenerateFrom?.[o.name] ?? 1) &&
        currentDependencyVector(s, task, old) &&
        !!old.artifact &&
        Object.hasOwn(old.artifact, o.name) &&
        old.artifact[o.name] === task.accepted![o.name] &&
        old.outputs.filter((spec) => spec.name === o.name && passes(spec, old.artifact![o.name])).length === 1,
    );
    return candidates.length === 1 && candidates[0].run === a.run;
  });
}
function outcome(s: Readonly<RoutingState>, task: Work, a: Attempt): "accepted" | "failed" | "unknown" {
  // An unconfirmed launch or owner cancellation is not a measured success or measured model failure.
  if (a.launch !== "started" || !a.result || a.result.outcome === "cancelled") return "unknown";
  if (a.result.outcome !== "done") return "failed";
  const record = task.versions.find((v) => v.version === a.version);
  if (!record) return "unknown";
  if (!completeReceipt(a, record.outputs)) return "failed";
  if (a.version > task.version) return "unknown";
  if (coding(s, task.id)) {
    // Source hashes are persisted only on complete accepted coding receipts. Historic versions are evidence of
    // those exact earlier attempts, not a claim that the current checkout still contains their changes.
    if (!a.sourceSha256 || !/^[a-f0-9]{64}$/.test(a.sourceSha256) || !a.dependencyRuns) return "unknown";
    if (a.version < task.version) return "accepted";
    return !task.cancelled && !hold(s, task.id) && currentCodingBinding(s, task, a) && acceptedContent(task, a)
      ? "accepted"
      : "unknown";
  }
  if (
    a.version !== task.version ||
    task.cancelled ||
    hold(s, task.id) ||
    !acceptedContent(task, a) ||
    !currentDependencyVector(s, task, a) ||
    !uniqueCurrentTextOrigin(s, task, a)
  )
    return "unknown";
  return "accepted";
}
const blankMetric = (): Metric => ({ source: "unknown", samples: 0, unknown: 0 });
const blankQuality = (): Quality => ({ source: "unknown", accepted: 0, failed: 0, unknown: 0, measuredSamples: 0 });
const mean = (v: number[]) => (v.length ? v.reduce((n, x) => n + x, 0) / v.length : undefined);
function metric(
  values: number[],
  total: number,
  min: number,
  prior?: number,
  reservation?: number,
  reportedLowerBound?: number,
): Metric {
  const measuredMean = mean(values);
  const base = { samples: values.length, unknown: total - values.length, measuredMean, reportedLowerBound };
  if (values.length >= min && values.length === total && finite(measuredMean))
    return { ...base, source: "measured", value: measuredMean };
  if (reservation !== undefined && positiveNumber(reservation))
    return {
      ...base,
      source: "reservation",
      value: Math.max(reservation, measuredMean ?? 0, prior ?? 0, reportedLowerBound ?? 0),
    };
  if (prior !== undefined)
    return { ...base, source: "owner-prior", value: Math.max(prior, measuredMean ?? 0, reportedLowerBound ?? 0) };
  return { ...base, source: "unknown" };
}
function history(s: Readonly<RoutingState>, target: Work, route: Route, p: ModelRoutingPolicy, reserve?: number) {
  const key = routeFingerprint(route),
    kind = coding(s, target.id);
  const entries = s.attempts.flatMap((a) => {
    const task = s.tasks.find((t) => t.id === a.task);
    return task &&
      !a.task.startsWith("@") &&
      coding(s, task.id) === kind &&
      routeFingerprint(a.route) === key &&
      a.status === "done" &&
      a.launch !== "not-started"
      ? [{ task, a }]
      : [];
  });
  const results = entries.map(({ task, a }) => outcome(s, task, a));
  const accepted = results.filter((r) => r === "accepted").length,
    failed = results.filter((r) => r === "failed").length,
    unknown = results.length - accepted - failed,
    measuredSamples = accepted + failed;
  const measuredRate = measuredSamples ? accepted / measuredSamples : undefined;
  // Unknowns aren't called failures; the conservative observed floor guards against retaining only favorable labels.
  const conservativeRate = results.length ? accepted / results.length : undefined;
  const prior =
    p.quality.allowOwnerPrior && p.priors && Object.hasOwn(p.priors, route.id) ? p.priors[route.id] : undefined;
  const quality: Quality = {
    source: "unknown",
    accepted,
    failed,
    unknown,
    measuredSamples,
    measuredRate,
    conservativeRate,
    ownerPrior: prior?.acceptedRate,
  };
  if (measuredSamples >= p.quality.minSamples) {
    quality.source = "measured";
    quality.value = conservativeRate;
  } else if (prior) {
    quality.source = "owner-prior";
    quality.value = Math.min(prior.acceptedRate, measuredSamples ? (conservativeRate ?? 0) : 1);
  }
  const times = entries.flatMap(({ a }) => {
    if (a.launch !== "started" || !a.finished) return [];
    const duration = Date.parse(a.finished) - Date.parse(a.at);
    return finite(duration) && duration >= 0 ? [duration] : [];
  });
  let reportedLowerBound: number | undefined;
  const tokens = entries.flatMap(({ a }) => {
    const u = a.result?.usage;
    // Keep the estimator and the authoritative ledger on the same accounting basis. Cached
    // tokens are part of input; cached-only/partial/contradictory old reports are lower bounds,
    // never complete measurements or an invented zero-token invocation.
    const amount = chargedTokens(u, 0);
    if (a.launch === "started" && usageMeasured(u, "input") && usageMeasured(u, "output") && finite(amount))
      return [amount];
    if ((["input", "output", "cached"] as const).some((field) => usageReported(u, field) !== undefined))
      reportedLowerBound = Math.max(reportedLowerBound ?? 0, amount);
    return [];
  });
  return {
    quality,
    latency: metric(times, entries.length, p.quality.minSamples, prior?.latencyMs),
    tokens: metric(tokens, entries.length, p.quality.minSamples, prior?.tokens, reserve, reportedLowerBound),
  };
}
function budgetFor(s: Readonly<RoutingState>, route: Route, remaining: number, estimate?: number) {
  const pool = s.budget[route.pool],
    registered = s.config.pools[route.pool],
    cap = s.planningCaps?.pools[route.pool];
  if (
    !pool ||
    !positive(pool.limit) ||
    !positive(registered) ||
    !integer(pool.spent) ||
    !integer(pool.reserved) ||
    (s.planningCaps && !positive(cap))
  )
    return;
  const callLimit = Math.min(pool.limit, registered, cap ?? pool.limit);
  const finalRoute = s.config.routes.find((r) => r.id === (s.config.reviewRoute ?? s.config.manager));
  const finalVersion = s.tasks.reduce((n, t) => n + t.version, 0);
  const finalReserve =
    s.config.finalReview &&
    s.review !== true &&
    finalRoute?.pool === route.pool &&
    !s.attempts.some((a) => a.task === "@review" && a.version === finalVersion && a.status !== "done")
      ? 1
      : 0;
  const poolRemaining = Math.max(0, callLimit - pool.spent - pool.reserved - finalReserve);
  let affordableCalls = Math.min(remaining, poolRemaining);
  const budget: NonNullable<RoutingCandidate["budget"]> = {
    callLimit,
    spent: pool.spent,
    reserved: pool.reserved,
    finalReserve,
    taskRemaining: remaining,
    poolRemaining,
    affordableCalls,
  };
  const configured = s.config.tokenBudgets?.[route.pool],
    authorized = s.planningCaps?.tokenBudgets?.[route.pool],
    t = pool.tokenBudget;
  if (configured || authorized || t) {
    if (
      !t ||
      !positive(t.limit) ||
      !positive(t.reserve) ||
      !finite(t.spent) ||
      t.spent < 0 ||
      !finite(t.reserved) ||
      t.reserved < 0 ||
      (configured && (!positive(configured.limit) || !positive(configured.reserve))) ||
      (authorized && (!positive(authorized.limit) || !positive(authorized.reserve)))
    )
      return;
    const limit = Math.min(t.limit, configured?.limit ?? t.limit, authorized?.limit ?? t.limit);
    const reservation = Math.max(t.reserve, configured?.reserve ?? 0, authorized?.reserve ?? 0);
    const nextReservation = Math.ceil(Math.max(reservation, estimate ?? reservation));
    const finalTokens = finalReserve * reservation,
      remainingTokens = Math.max(0, limit - t.spent - t.reserved - finalTokens);
    affordableCalls = Math.min(affordableCalls, Math.floor(remainingTokens / nextReservation));
    budget.tokens = {
      limit,
      spent: t.spent,
      reserved: t.reserved,
      finalReserve: finalTokens,
      nextReservation,
      remaining: remainingTokens,
    };
    budget.affordableCalls = affordableCalls;
  }
  return budget;
}

/** Evaluates only a next, not-yet-started executor attempt. Consumers must recheck state/authorization at dispatch. */
export function recommendModelRoute(
  s: Readonly<RoutingState>,
  taskId: string,
  policy: ModelRoutingPolicy | undefined,
  caps: readonly RoutingCapability[],
  options: { allowOfflineFixture?: true; now?: number } = {},
): RoutingDecision {
  const task = s.tasks.find((t) => t.id === taskId);
  const base = { task: taskId, version: task?.version, currentRoute: task?.route };
  const blocked = (...reasons: Reason[]): RoutingDecision => ({
    ...base,
    status: "blocked",
    reasons,
    explanation: "No automatic route is authorized for this next attempt.",
    candidates: [],
  });
  if (!policy)
    return {
      ...base,
      status: "disabled",
      reasons: [],
      explanation: "Owner has not opted in to dynamic routing.",
      candidates: [],
    };
  try {
    validateModelRoutingPolicy(policy, s.config.routes, s.config.reviewRoute);
  } catch {
    return blocked("invalid-policy");
  }
  if (s.status !== "working") return blocked("not-working");
  if (!task || task.id.startsWith("@")) return blocked("unknown-task");
  if (active(s, task.id)) return blocked("active-attempt");
  if (hold(s, task.id) || s.approvals.some((a) => a.task === "@plan" && !a.decision)) return blocked("task-held");
  if (task.cancelled || task.paused || task.accepted || !task.route) return blocked("task-not-ready");
  if (
    task.dependencies.some((id) => {
      const d = s.tasks.find((x) => x.id === id);
      if (!d?.accepted || d.cancelled || d.problem || hold(s, id) || active(s, id)) return true;
      if (coding(s, id)) {
        const a = s.attempts.find((x) => x.run === d.acceptedRun);
        return (
          !a ||
          a.task !== d.id ||
          a.status !== "done" ||
          a.launch !== "started" ||
          a.result?.outcome !== "done" ||
          !currentCodingBinding(s, d, a) ||
          !completeReceipt(a, d.outputs) ||
          !acceptedContent(d, a)
        );
      }
      return false;
    })
  )
    return blocked("dependency");
  const max = Math.min(task.maxCalls ?? 2, s.planningCaps?.maxTaskCalls ?? task.maxCalls ?? 2);
  const used = s.attempts.filter(
    (a) => a.task === task.id && a.version === task.version && a.launch !== "not-started",
  ).length;
  if (!positive(max) || max <= used) return blocked("task-calls");
  const remaining = max - used,
    now = options.now ?? Date.now(),
    maxAge = policy.capabilityMaxAgeMs ?? 600000;
  const candidates: RoutingCandidate[] = s.config.routes
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((route) => {
      const c: RoutingCandidate = {
        routeId: route.id,
        app: route.app,
        model: route.model,
        pool: route.pool,
        eligible: false,
        reasons: [],
        quality: blankQuality(),
        latency: blankMetric(),
        tokens: blankMetric(),
      };
      const reason = (r: Reason) => {
        if (!c.reasons.includes(r)) c.reasons.push(r);
      };
      if (route.id === s.config.reviewRoute) reason("review-only");
      if (!policy.allowedRoutes.includes(route.id) || (task.allowedRoutes && !task.allowedRoutes.includes(route.id)))
        reason("not-allowlisted");
      if (policy.lockedRoute !== undefined && policy.lockedRoute !== route.id) reason("locked-route");
      if (policy.lockedModel !== undefined && policy.lockedModel !== route.model) reason("locked-model");
      if (s.config.direct && route.id !== s.config.manager) reason("direct-route");
      if (c.reasons.length) return c;
      const reports = caps.filter((v) => v.route.id === route.id),
        cap = reports.length === 1 ? reports[0] : undefined;
      if (!cap) reason("capability-missing");
      else {
        c.capability = {
          provenance: cap.provenance,
          checkedAt: cap.checkedAt,
          exactModel: cap.exactModel,
          exactEffort: cap.exactEffort,
          defaultIdentity: cap.defaultIdentity,
          cash: cap.cash,
        };
        if (routeFingerprint(cap.route) !== routeFingerprint(route)) reason("capability-mismatch");
        if (cap.available !== true) reason("capability-unavailable");
        if (cap.provenance === "offline-fixture") {
          if (options.allowOfflineFixture !== true) reason("offline-only");
        } else if (
          cap.provenance !== "live" ||
          !finite(cap.checkedAt) ||
          !finite(now) ||
          cap.checkedAt > now ||
          now - cap.checkedAt > maxAge
        )
          reason("capability-stale");
        if (cap.provenance === "live" && !["codex", "claude", "antigravity", "workbuddy"].includes(route.use))
          reason("capability-unavailable");
        if (route.model !== undefined ? cap.exactModel !== route.model : cap.defaultIdentity !== route.app)
          reason("model-unconfirmed");
        if (route.effort !== undefined && cap.exactEffort !== route.effort) reason("effort-unconfirmed");
        if (cap.cash !== "subscription" || (s.config.cashBudget !== undefined && s.config.cashBudget !== 0))
          reason("cash-unverified");
        if (coding(s, task.id) && (!["codex", "claude", "antigravity"].includes(route.use) || cap.edit !== true))
          reason("coding-capability");
      }
      if (c.reasons.length) return c;
      const tokenBudget = s.budget[route.pool]?.tokenBudget;
      const reserve = tokenBudget && positive(tokenBudget.reserve) ? tokenBudget.reserve : undefined;
      Object.assign(c, history(s, task, route, policy, reserve));
      if (c.quality.value === undefined) reason("quality-unknown");
      else if (c.quality.value < policy.quality.minAcceptedRate || c.quality.value <= 0) reason("quality-floor");
      if (c.latency.value === undefined && policy.weights.delayPerSecond > 0) reason("latency-unknown");
      if (c.tokens.value === undefined && policy.weights.tokensPer1000 > 0) reason("tokens-unknown");
      c.budget = budgetFor(s, route, remaining, c.tokens.value);
      if (!c.budget) reason("budget-unknown");
      else {
        if (c.budget.poolRemaining < 1) reason("pool-calls");
        if (c.budget.tokens && c.budget.tokens.remaining < c.budget.tokens.nextReservation) reason("pool-tokens");
      }
      if (c.reasons.length) return c;
      const probability = c.quality.value!,
        expectedCallsToSuccess = 1 / probability;
      const expectedDelayMs = c.latency.value === undefined ? undefined : c.latency.value * expectedCallsToSuccess;
      const expectedTokens = c.tokens.value === undefined ? undefined : c.tokens.value * expectedCallsToSuccess;
      // Geometric retry expectation is an estimate, not an authorization or guarantee. Available calls are hard
      // bounded above; the separate completion chance exposes the finite budget rather than pretending all retries fit.
      const score =
        policy.weights.calls * expectedCallsToSuccess +
        (policy.weights.delayPerSecond * (expectedDelayMs ?? 0)) / 1000 +
        (policy.weights.tokensPer1000 * (expectedTokens ?? 0)) / 1000;
      if (!finite(score)) {
        reason("invalid-policy");
        return c;
      }
      c.estimates = {
        expectedCallsToSuccess,
        expectedDelayMs,
        expectedTokens,
        score,
        completionChanceWithinAvailableCalls: 1 - Math.pow(1 - probability, c.budget!.affordableCalls),
      };
      c.eligible = true;
      return c;
    });
  const best = candidates
    .filter((c) => c.eligible)
    .sort(
      (a, b) => a.estimates!.score - b.estimates!.score || (a.routeId < b.routeId ? -1 : a.routeId > b.routeId ? 1 : 0),
    )[0];
  if (!best)
    return {
      ...base,
      status: "blocked",
      reasons: [...new Set(candidates.flatMap((c) => c.reasons))],
      explanation: "No owner-allowed, verified route satisfies the current quality, budget and capability gates.",
      candidates,
    };
  return {
    ...base,
    status: "recommended",
    selectedRouteId: best.routeId,
    reasons: [],
    explanation:
      "Among eligible routes, " +
      best.routeId +
      " has the lowest weighted expected completion delay, tokens and calls, using " +
      best.quality.source +
      " quality evidence. This is only a recommendation for the next authorized attempt; no retry or spending is approved.",
    candidates,
  };
}
