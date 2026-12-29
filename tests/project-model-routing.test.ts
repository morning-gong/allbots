// Recommendations must come from actual accepted evidence, current authorizations and known remaining reservations,
// never from a model name which sounds stronger, a synthetic score, or a new unverified route.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Usage } from "../protocol/validate.ts";
import type { Attempt, Route } from "../plugins/project-manager/project.ts";
import {
  recommendModelRoute,
  type ModelRoutingPolicy,
  type RoutingCapability,
  type RoutingState,
} from "../plugins/project-manager/model-routing.ts";

const now = Date.parse("2027-01-01T00:00:00Z");
const fast: Route = { id: "fast", use: "antigravity", app: "Fixture", model: "small-good", pool: "small", timeout: 5 };
const large: Route = { id: "large", use: "antigravity", app: "Fixture", model: "max", pool: "large", timeout: 5 };
const output = { name: "result.txt", equals: "pass" };
const policy: ModelRoutingPolicy = {
  enabled: true,
  allowedRoutes: ["fast", "large"],
  quality: { minAcceptedRate: 0.8, minSamples: 3 },
  weights: { delayPerSecond: 1, tokensPer1000: 2, calls: 3 },
};
const verified = (route: Route): RoutingCapability => ({
  route: { ...route },
  provenance: "live",
  available: true,
  cash: "subscription",
  checkedAt: now,
  exactModel: route.model,
});
function state(): RoutingState {
  const task = {
    id: "target",
    goal: "result",
    input: "",
    outputs: [output],
    dependencies: [],
    allowedRoutes: ["fast", "large"],
    maxCalls: 4,
    version: 1,
    priority: 0,
    route: "large",
    versions: [{ version: 1, goal: "result", outputs: [output] }],
  };
  const pool = (limit: number) => ({
    limit,
    reserved: 0,
    spent: 0,
    subscription: null,
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    reportedUsd: null,
    cashUsd: null,
  });
  return {
    config: {
      goal: "result",
      inputs: "",
      acceptance: "pass",
      manager: "large",
      entries: ["owner"],
      routes: [fast, large],
      pools: { small: 20, large: 20 },
      tasks: [task],
    },
    tasks: [task],
    attempts: [],
    approvals: [],
    budget: { small: pool(20), large: pool(20) },
    status: "working",
  };
}
function history(
  s: RoutingState,
  route: Route,
  n: number,
  options: {
    success?: boolean;
    delay?: number;
    tokens?: number;
    unknownTokens?: boolean;
    unknownOutcome?: boolean;
    coding?: boolean;
  } = {},
) {
  const {
    success = true,
    delay = 1000,
    tokens = 100,
    unknownTokens = false,
    unknownOutcome = false,
    coding = false,
  } = options;
  for (let i = 0; i < n; i++) {
    const run = s.attempts.length + 1,
      id = "sample-" + run;
    const o = { name: "sample-" + run + ".txt", equals: "pass" };
    const task = {
      id,
      goal: "sample",
      input: "",
      outputs: [o],
      dependencies: [],
      version: 1,
      priority: 0,
      route: route.id,
      versions: [{ version: 1, goal: "sample", outputs: [o] }],
      ...(success && !unknownOutcome && { accepted: { [o.name]: "pass" }, ...(coding && { acceptedRun: run }) }),
    };
    s.tasks.push(task);
    s.config.tasks.push(task);
    if (coding) s.config.workspace!.tasks.push(id);
    const usage = unknownTokens
      ? { input: tokens, partial: ["input" as const] }
      : { input: Math.floor(tokens / 2), output: tokens - Math.floor(tokens / 2) };
    s.attempts.push({
      task: id,
      run,
      version: 1,
      route: { ...route },
      outputs: [o],
      dependencyVersions: {},
      reason: "fixture",
      status: "done",
      launch: unknownOutcome ? "unconfirmed" : "started",
      at: new Date(now - delay).toISOString(),
      finished: new Date(now).toISOString(),
      goal: "sample",
      input: "",
      result: { outcome: success ? "done" : "failed", usage },
      ...(success && { artifact: { [o.name]: "pass" } }),
      ...(coding && success && !unknownOutcome && { sourceSha256: "a".repeat(64), dependencyRuns: {} }),
    });
    s.budget[route.pool].spent++;
  }
}
const decide = (s: RoutingState, p: ModelRoutingPolicy = policy, caps = [verified(fast), verified(large)]) =>
  recommendModelRoute(s, "target", p, caps, { now });
const candidate = (decision: ReturnType<typeof decide>, id: string) =>
  decision.candidates.find((c) => c.routeId === id)!;

test("measured accepted outcomes favor lower total delay and spend, rather than always choosing the largest model", () => {
  const s = state();
  history(s, fast, 3, { delay: 1200, tokens: 200 });
  history(s, large, 3, { delay: 8000, tokens: 4000 });
  const before = structuredClone(s);
  const result = decide(s);
  assert.equal(result.selectedRouteId, "fast");
  assert.deepEqual(s, before);
  assert.equal(candidate(result, "fast").quality.source, "measured");
  assert.equal(candidate(result, "fast").quality.accepted, 3);
  assert.equal(candidate(result, "fast").estimates?.expectedDelayMs, 1200);
  assert.equal(candidate(result, "fast").estimates?.expectedTokens, 200);
  history(s, fast, 1, { success: false, delay: 2000, tokens: 800 });
  const next = decide(s);
  assert.equal(next.selectedRouteId, "large");
  assert.equal(candidate(next, "fast").quality.failed, 1);
  assert.ok(candidate(next, "fast").reasons.includes("quality-floor"));
});

test("locked named model/route, live freshness, real route fingerprint and subscription identity cannot be bypassed", () => {
  const s = state();
  history(s, fast, 3);
  history(s, large, 3, { delay: 10000 });
  assert.equal(recommendModelRoute(s, "target", undefined, [verified(fast)], { now }).status, "disabled");
  assert.equal(decide(s, { ...policy, lockedModel: "max" }).selectedRouteId, "large");
  const locked = { ...policy, lockedRoute: "fast" };
  for (const cap of [
    { ...verified(fast), exactModel: "other" },
    { ...verified(fast), cash: "unknown" as const },
    { ...verified(fast), checkedAt: now - 601000 },
    { ...verified(fast), route: { ...fast, timeout: 7 } },
    { ...verified(fast), available: false },
    { ...verified(fast), provenance: "offline-fixture" as const },
  ])
    assert.equal(decide(s, locked, [cap, verified(large)]).status, "blocked");
  const offline = { ...verified(fast), provenance: "offline-fixture" as const };
  assert.equal(
    recommendModelRoute(s, "target", locked, [offline], { now, allowOfflineFixture: true }).selectedRouteId,
    "fast",
  );
  assert.equal(
    candidate(recommendModelRoute(s, "target", locked, [offline], { now, allowOfflineFixture: true }), "fast")
      .capability?.provenance,
    "offline-fixture",
  );
});

test("no auto-exploration or made-up zero tokens; explicitly authorized owner prior is separate from measurements", () => {
  const s = state();
  assert.equal(decide(s).status, "blocked");
  const prior: ModelRoutingPolicy = {
    ...policy,
    quality: { ...policy.quality, allowOwnerPrior: true },
    priors: {
      fast: { acceptedRate: 0.9, latencyMs: 1500, tokens: 300 },
      large: { acceptedRate: 1, latencyMs: 10000, tokens: 5000 },
    },
  };
  const result = decide(s, prior);
  assert.equal(result.selectedRouteId, "fast");
  assert.equal(candidate(result, "fast").quality.source, "owner-prior");
  assert.equal(candidate(result, "fast").quality.accepted, 0);
  assert.equal(candidate(result, "fast").tokens.source, "owner-prior");
  history(s, fast, 1, { success: false });
  assert.equal(
    decide(s, prior).selectedRouteId,
    "large",
    "an owner estimate cannot override observed failure evidence",
  );
  const t = state();
  history(t, fast, 3, { unknownTokens: true, tokens: 500 });
  assert.equal(decide(t).selectedRouteId, undefined);
  assert.equal(candidate(decide(t), "fast").tokens.source, "unknown");
  t.config.tokenBudgets = { small: { limit: 100000, reserve: 2000 } };
  t.budget.small.tokenBudget = { limit: 100000, reserve: 2000, spent: 6000, reserved: 0, estimatedAttempts: 3 };
  const estimated = decide(t);
  assert.equal(estimated.selectedRouteId, "fast");
  assert.equal(candidate(estimated, "fast").tokens.source, "reservation");
  assert.equal(candidate(estimated, "fast").tokens.value, 2000);
  assert.equal(candidate(estimated, "fast").tokens.unknown, 3);
  t.attempts[0].result!.usage = { input: 3500, partial: ["input"] };
  const higher = decide(t);
  assert.equal(candidate(higher, "fast").tokens.reportedLowerBound, 3500);
  assert.equal(candidate(higher, "fast").tokens.value, 3500);
  assert.equal(candidate(higher, "fast").budget?.tokens?.nextReservation, 3500);
});

test("hard task-call, pool, final review and token reservations are preserved, including owner planning caps", () => {
  const s = state();
  history(s, fast, 3);
  history(s, large, 3);
  s.config.finalReview = true;
  s.config.reviewRoute = "large";
  assert.ok(decide(s).reasons.includes("invalid-policy"), "review-only route must never enter the producer policy");
  const locked = { ...policy, allowedRoutes: ["fast"], lockedRoute: "fast" };
  s.budget.small.reserved = 17;
  assert.equal(decide(s, locked).status, "blocked");
  assert.ok(candidate(decide(s, locked), "fast").reasons.includes("pool-calls"));
  s.budget.small.reserved = 0;
  s.planningCaps = { maxTasks: 20, maxTaskCalls: 4, pools: { small: 3, large: 20 } };
  assert.equal(decide(s, locked).status, "blocked");
  s.planningCaps = undefined;
  s.config.reviewRoute = undefined;
  s.config.manager = "fast";
  s.budget.small.limit = 4;
  assert.equal(decide(s, locked).status, "blocked", "last call must remain for final review");
  s.budget.small.limit = 20;
  s.config.tokenBudgets = { small: { limit: 1000, reserve: 500 } };
  s.budget.small.tokenBudget = { limit: 1000, reserve: 500, spent: 100, reserved: 0, estimatedAttempts: 0 };
  assert.equal(decide(s, locked).status, "blocked", "final plus next token reservation must fit");
  s.config.finalReview = false;
  assert.equal(decide(s, locked).selectedRouteId, "fast");
  const target = s.tasks[0],
    run = s.attempts.length + 1;
  target.maxCalls = 1;
  s.attempts.push({
    run,
    task: target.id,
    version: 1,
    route: fast,
    outputs: target.outputs,
    status: "done",
    launch: "started",
    at: new Date(now - 1000).toISOString(),
    finished: new Date(now).toISOString(),
    goal: target.goal,
    input: "",
    reason: "prior attempt",
    dependencyVersions: {},
    result: { outcome: "failed" },
  });
  assert.equal(decide(s, locked).status, "blocked");
  assert.ok(decide(s, locked).reasons.includes("task-calls"));
});

test("cached-only and inconsistent legacy usage retain the same conservative token lower bounds as the budget ledger", () => {
  const locked = { ...policy, allowedRoutes: ["fast"], lockedRoute: "fast" };
  const cases: [Usage, number][] = [
    [{ cached: 2000 }, 2000],
    [{ input: 100, cached: 2000, output: 50 }, 2050],
    [{ input: 100, cached: 2000, output: 50, partial: ["output" as const] }, 2050],
    [{ input: 1000, cached: 800, output: 100, partial: ["output" as const] }, 1100],
  ];
  for (const [usage, charge] of cases) {
    const s = state();
    history(s, fast, 3);
    for (const a of s.attempts) a.result!.usage = { ...usage };
    const limit = charge * 3 + 1000;
    s.config.tokenBudgets = { small: { limit, reserve: 400 } };
    s.budget.small.tokenBudget = { limit, reserve: 400, spent: charge * 3, reserved: 0, estimatedAttempts: 3 };
    const result = decide(s, locked);
    const c = candidate(result, "fast");
    assert.equal(c.tokens.source, "reservation");
    assert.equal(c.tokens.unknown, 3);
    assert.equal(c.tokens.reportedLowerBound, charge);
    assert.equal(c.tokens.value, charge);
    assert.equal(c.budget?.tokens?.nextReservation, charge);
    assert.equal(result.status, "blocked");
    assert.ok(c.reasons.includes("pool-tokens"));
  }
  const s = state();
  history(s, fast, 3);
  for (const a of s.attempts) a.result!.usage = { input: 2000, cached: 1500, output: 100 };
  const measured = candidate(decide(s, locked), "fast");
  assert.equal(measured.tokens.source, "measured");
  assert.equal(measured.tokens.value, 2100, "cached input is a subset, not a duplicate charge");
});

test("uncertain/running or held task, unaccepted dependency, and coding capability restrict reroute boundaries", () => {
  const s = state();
  history(s, fast, 3);
  const target = s.tasks[0],
    pending: Attempt = {
      run: s.attempts.length + 1,
      task: target.id,
      version: 1,
      route: large,
      outputs: target.outputs,
      status: "unknown",
      at: new Date(now).toISOString(),
      goal: target.goal,
      input: "",
      reason: "unconfirmed",
      dependencyVersions: {},
    };
  s.attempts.push(pending);
  assert.equal(decide(s).status, "blocked");
  assert.ok(decide(s).reasons.includes("active-attempt"));
  s.attempts.pop();
  s.approvals.push({
    id: 1,
    kind: "quality",
    task: "target",
    question: "approval",
    evidence: null,
    options: [],
    recommendation: "pause",
  });
  assert.ok(decide(s).reasons.includes("task-held"));
  s.approvals.pop();
  target.dependencies = ["missing"];
  assert.ok(decide(s).reasons.includes("dependency"));
  target.dependencies = [];
  s.config.workspace = { repository: "owner path", base: "a".repeat(40), tasks: ["target"] };
  history(s, fast, 3, { coding: true });
  assert.equal(decide(s).status, "blocked", "coding requires confirmed edit capability");
  const edit = { ...verified(fast), edit: true };
  assert.equal(decide(s, { ...policy, lockedRoute: "fast" }, [edit]).selectedRouteId, "fast");
  const wrong = { ...fast, use: "workbuddy" };
  s.config.routes[0] = wrong;
  assert.equal(decide(s, { ...policy, lockedRoute: "fast" }, [{ ...verified(wrong), edit: true }]).status, "blocked");
});

test("unknown and old unbound results cannot inflate the accepted quality floor", () => {
  const s = state();
  history(s, fast, 3);
  history(s, fast, 1, { unknownOutcome: true });
  history(s, large, 3);
  const decision = decide(s);
  const q = candidate(decision, "fast").quality;
  assert.equal(q.measuredRate, 1);
  assert.equal(q.unknown, 1);
  assert.equal(q.failed, 0);
  assert.equal(q.conservativeRate, 0.75);
  assert.equal(decision.selectedRouteId, "large");
  const t = state();
  history(t, fast, 3);
  const old = t.tasks[1];
  old.version = 2;
  old.versions.push({ version: 2, goal: "v2", outputs: old.outputs });
  assert.equal(
    decide(t).status,
    "blocked",
    "historic ordinary text bytes do not prove a historical accepted invocation",
  );
  assert.equal(candidate(decide(t), "fast").quality.unknown, 1);
});

test("App-default routes need a confirmed default identity; a locked concrete model cannot use a default", () => {
  const s = state(),
    defaultRoute = { ...fast, model: undefined };
  s.config.routes[0] = defaultRoute;
  history(s, defaultRoute, 3);
  const cap = verified(defaultRoute);
  assert.equal(decide(s, { ...policy, lockedRoute: "fast" }, [cap]).status, "blocked");
  assert.equal(
    decide(s, { ...policy, lockedRoute: "fast" }, [{ ...cap, defaultIdentity: defaultRoute.app }]).selectedRouteId,
    "fast",
  );
  assert.equal(
    decide(s, { ...policy, lockedRoute: "fast", lockedModel: "small-good" }, [
      { ...cap, defaultIdentity: defaultRoute.app },
    ]).status,
    "blocked",
  );
});

test("a configured effort requires independent confirmation, not a route argument echo", () => {
  const s = state(),
    effort = { ...fast, effort: "high" };
  s.config.routes[0] = effort;
  history(s, effort, 3);
  const locked = { ...policy, lockedRoute: "fast" };
  assert.ok(candidate(decide(s, locked, [verified(effort)]), "fast").reasons.includes("effort-unconfirmed"));
  assert.ok(
    candidate(decide(s, locked, [{ ...verified(effort), exactEffort: "low" }]), "fast").reasons.includes(
      "effort-unconfirmed",
    ),
  );
  assert.equal(decide(s, locked, [{ ...verified(effort), exactEffort: "high" }]).selectedRouteId, "fast");
});
