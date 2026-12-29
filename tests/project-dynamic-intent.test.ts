import assert from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  captureIdeaBasis,
  codingAdditionAvailable,
  ideaPriority,
  supportsCodingRoute,
  dynamicIdeaLimit,
  ideaBasisCurrent,
  validateDynamicIntentPolicy,
  validateManagerIdeaAdvice,
  validateUserIdea,
  type DynamicIntentPolicy,
  type IdeaAdvice,
  type IdeaGraph,
  type UserIdeaRequest,
} from "../plugins/project-manager/dynamic-intent.ts";
import type { Task } from "../plugins/project-manager/project.ts";

const policy: DynamicIntentPolicy = {
  enabled: true,
  maxIdeas: 8,
  autoAdd: { routes: ["edit"], maxNewTasks: 2, maxCallsPerTask: 2, maxTotalCalls: 3 },
};
const task = (id: string, dependencies: string[] = []): Task => ({
  id,
  goal: id,
  input: "facts",
  dependencies,
  outputs: [{ name: id + ".txt", equals: "ok" }],
  allowedRoutes: ["edit"],
  maxCalls: 1,
});
const graph = (): IdeaGraph => ({
  config: {
    goal: "Complete linked work",
    acceptance: "all files checked",
    manager: "edit",
    routes: [
      { id: "edit", app: "offline registered model", use: "antigravity", pool: "p" },
      { id: "qa", app: "review only", use: "codex", pool: "r" },
      { id: "local", app: "custom", use: "command", command: ["fixture"], pool: "p" },
    ],
    pools: { p: 8, r: 1 },
    tokenBudgets: { p: { limit: 400, reserve: 40 } },
    reviewRoute: "qa",
    finalReview: true,
    humanAcceptance: true,
    dynamicIntent: structuredClone(policy),
  },
  tasks: [
    { ...task("a"), version: 2, route: "edit" },
    { ...task("b", ["a"]), version: 3, route: "edit" },
    { ...task("c", ["b"]), version: 1, route: "edit" },
    { ...task("d"), version: 1, route: "edit" },
  ],
  planningCaps: {
    maxTasks: 6,
    maxTaskCalls: 2,
    pools: { p: 12, r: 1 },
    tokenBudgets: { p: { limit: 500, reserve: 40 } },
  },
});
const request: UserIdeaRequest = { id: "idea-1", text: "A new requirement", mode: "manager" };
const suggestion: UserIdeaRequest = {
  id: "suggestion",
  text: "Revise a",
  mode: "suggestion",
  targetTask: "a",
  baseVersion: 2,
};
const rev = (id: string) => ({ goal: "revised " + id, outputs: [{ name: id + ".txt", equals: "fixed" }] });
const add: IdeaAdvice = { action: "add", report: "independent text addition", newTask: task("new"), route: "edit" };
const proposal = (value: unknown, g = graph(), req = request, counters?: { autoTasks: number; autoCalls: number }) =>
  validateManagerIdeaAdvice(value, req, captureIdeaBasis(g, req.targetTask), g, counters);

test("owner must explicitly authorize bounded managed routes; absence allows advice but no auto-add", () => {
  const g = graph();
  validateDynamicIntentPolicy(undefined, g.config);
  validateDynamicIntentPolicy(policy, g.config);
  assert.equal(dynamicIdeaLimit(), 32);
  assert.equal(dynamicIdeaLimit(policy), 8);
  for (const bad of [
    { enabled: false, maxIdeas: 8 },
    { enabled: true, maxIdeas: 0 },
    { ...policy, cashBudget: 100 },
    { ...policy, autoAdd: { ...policy.autoAdd, routes: ["qa"] } },
    { ...policy, autoAdd: { ...policy.autoAdd, routes: ["local"] } },
    { ...policy, autoAdd: { ...policy.autoAdd, routes: ["missing"] } },
    { ...policy, autoAdd: { ...policy.autoAdd, routes: ["edit", "edit"] } },
    { ...policy, autoAdd: { ...policy.autoAdd, maxTotalCalls: 0 } },
    { ...policy, autoAdd: { ...policy.autoAdd, program: "untrusted" } },
  ])
    assert.throws(() => validateDynamicIntentPolicy(bad, g.config));
  assert.throws(() => validateDynamicIntentPolicy(policy, { ...g.config, direct: true }));
  const noAuto = graph();
  delete noAuto.config.dynamicIntent;
  assert.equal(proposal(add, noAuto, request, { autoTasks: 0, autoCalls: 0 }).autoAddEligible, false);
});

test("immutable graph basis ignores progress and approved spending limit changes, but detects contract or owner-policy changes", () => {
  const base = graph(),
    captured = captureIdeaBasis(base, "a");
  const progressed = graph();
  const withProgress = {
    ...progressed,
    tasks: progressed.tasks.map((t) => ({
      ...t,
      acceptedRun: 14,
      accepted: { [t.id + ".txt"]: "ok" },
      problem: "runtime",
      priority: 2,
    })),
  };
  progressed.config.pools.p += 1;
  progressed.config.tokenBudgets!.p.limit += 40;
  assert.equal(ideaBasisCurrent(captured, withProgress), true);
  assert.deepEqual(captured.versions, { a: 2, b: 3, c: 1, d: 1 });
  assert.equal(captured.targetVersion, 2);
  for (const mutate of [
    (g: IdeaGraph) => g.tasks[0].version++,
    (g: IdeaGraph) => {
      g.tasks[0].route = "local";
    },
    (g: IdeaGraph) => {
      g.tasks[0].goal = "different";
    },
    (g: IdeaGraph) => {
      g.tasks[0].cancelled = true;
    },
    (g: IdeaGraph) => {
      g.tasks[2].dependencies = ["a"];
    },
    (g: IdeaGraph) => {
      g.config.dynamicIntent!.maxIdeas = 9;
    },
    (g: IdeaGraph) => {
      g.config.memorySharing = { enabled: true };
    },
    (g: IdeaGraph) => {
      g.planningCaps!.maxTasks = 5;
    },
    (g: IdeaGraph) => {
      g.config.tokenBudgets!.p.reserve = 41;
    },
  ]) {
    const changed = graph();
    mutate(changed);
    assert.equal(ideaBasisCurrent(captured, changed), false);
  }
  assert.equal(ideaBasisCurrent({ ...captured, targetVersion: 99 }, base), false);
});

test("idea input validates strict request, target version and immutable supersedes handles", () => {
  const g = graph();
  assert.deepEqual(validateUserIdea(suggestion, g), suggestion);
  assert.deepEqual(validateUserIdea({ ...request, supersedes: ["old-1", "old-2"] }, g).supersedes, ["old-1", "old-2"]);
  for (const bad of [
    { ...request, program: "evil" },
    { ...request, text: "" },
    { ...request, mode: "execute" },
    { ...request, baseVersion: 2 },
    { ...request, targetTask: "a" },
    { ...suggestion, baseVersion: 1 },
    { ...suggestion, targetTask: "missing" },
    { ...request, supersedes: ["idea-1"] },
    { ...request, supersedes: ["old", "old"] },
    { id: "../secret", text: "idea", mode: "manager" },
    { id: "x", text: "x", mode: "suggestion" },
  ])
    assert.throws(() => validateUserIdea(bad, g));
});

test("revision advice computes the exact downstream closure and never authorizes mutation itself", () => {
  const g = graph();
  const revision = { action: "revise", report: "new objective", task: "a", baseVersion: 2, patch: rev("a") };
  const checked = proposal(revision, g, suggestion, { autoTasks: 0, autoCalls: 0 });
  assert.deepEqual(checked.affected, ["a", "b", "c"]);
  assert.equal(checked.autoAddEligible, false);
  assert.equal(g.tasks[0].goal, "a");
  assert.equal(g.tasks[0].version, 2);
  for (const bad of [
    { ...revision, baseVersion: 1 },
    { ...revision, patch: { ...rev("a"), dependencies: ["c"] } },
    { ...revision, patch: { ...rev("a"), dependencies: ["missing"] } },
    { ...revision, patch: { ...rev("a"), outputs: [{ name: "x.txt", equals: "ok" }] } },
    { ...revision, patch: { ...rev("a"), allowedRoutes: ["local"] } },
    { ...revision, patch: { ...rev("a"), regenerate: ["b.txt"] } },
    { ...revision, affected: ["a", "b"] },
    { ...revision, task: "d", baseVersion: 1, patch: rev("d") },
    { ...revision, program: "injected", memorySharing: { enabled: true } },
  ])
    assert.throws(() => proposal(bad, g, suggestion));
  const captured = captureIdeaBasis(g, "a");
  g.tasks[0].version = 3;
  assert.throws(() => validateManagerIdeaAdvice(revision, suggestion, captured, g));
});

test("auto-add eligibility is narrow and advice identity does not change with counters", () => {
  const g = graph();
  const eligible = proposal(add, g, request, { autoTasks: 0, autoCalls: 0 });
  assert.equal(eligible.autoAddEligible, true);
  assert.deepEqual(eligible.affected, ["new"]);
  assert.match(eligible.sha256, /^[0-9a-f]{64}$/);
  for (const counters of [
    undefined,
    { autoTasks: 2, autoCalls: 1 },
    { autoTasks: 1, autoCalls: 3 },
    { autoTasks: -1, autoCalls: 0 },
  ]) {
    const checked = proposal(add, g, request, counters);
    assert.equal(checked.autoAddEligible, false);
    assert.equal(checked.sha256, eligible.sha256);
  }
  assert.equal(
    proposal({ ...add, newTask: task("new", ["b"]) }, g, request, { autoTasks: 0, autoCalls: 0 }).autoAddEligible,
    false,
  );
  assert.equal(
    proposal({ ...add, newTask: { ...task("new"), allowedRoutes: ["edit", "local"] } }, g, request, {
      autoTasks: 0,
      autoCalls: 0,
    }).autoAddEligible,
    false,
  );
  assert.equal(
    proposal({ ...add, route: "local", newTask: { ...task("new"), allowedRoutes: ["local"] } }, g, request, {
      autoTasks: 0,
      autoCalls: 0,
    }).autoAddEligible,
    false,
  );
  const direct = graph();
  direct.config.direct = true;
  direct.config.dynamicIntent = { enabled: true, maxIdeas: 8 };
  assert.throws(() => proposal(add, direct));
  for (const bad of [
    { ...add, newTask: task("a") },
    { ...add, newTask: { ...task("new"), outputs: [{ name: "A.TXT", contains: ["x"] }] } },
    { ...add, newTask: { ...task("new"), dependencies: ["unknown"] } },
    { ...add, newTask: { ...task("new"), maxCalls: 3 } },
    { ...add, newTask: { ...task("new"), allowedRoutes: ["edit", "qa"] } },
    { ...add, newTask: { ...task("new"), program: "evil" } },
    { ...add, route: "qa" },
    { ...add, route: "edit", memorySharing: { enabled: true } },
  ])
    assert.throws(() => proposal(bad, g));
  assert.throws(() => proposal(add, g, suggestion));
  const capped = graph();
  capped.planningCaps!.maxTasks = 4;
  assert.throws(() => proposal(add, capped));
});

test("conflict alternatives can name overlapping or reported cross-task scopes; exact choices and versions are required", () => {
  const g = graph(),
    req = { ...request, supersedes: ["earlier"] };
  const option = (id: string, task: string, baseVersion: number) => ({
    id,
    task,
    baseVersion,
    patch: rev(task),
    reason: "typed alternative",
  });
  const disjoint = {
    action: "conflict",
    report: "reported shared interface tradeoff",
    affected: ["d", "a", "c", "b"],
    options: [option("left", "a", 2), option("right", "d", 1)],
  };
  const cross = proposal(disjoint, g, req);
  assert.equal(cross.conflictKind, "reported-cross-task");
  assert.deepEqual(cross.affected, ["a", "b", "c", "d"]);
  assert.deepEqual(cross.evidenceIdeaIds, ["idea-1", "earlier"]);
  assert.equal(cross.autoAddEligible, false);
  const overlap = {
    ...disjoint,
    affected: ["a", "b", "c"],
    options: [option("left", "a", 2), option("right", "b", 3)],
  };
  assert.equal(proposal(overlap, g).conflictKind, "dependency-overlap");
  assert.equal(proposal(disjoint, g, suggestion).conflictKind, "reported-cross-task");
  for (const bad of [
    { ...disjoint, affected: ["a", "d"] },
    { ...disjoint, options: [option("left", "a", 2), option("right", "a", 2)] },
    { ...disjoint, options: [option("same", "a", 2), option("same", "d", 1)] },
    { ...disjoint, options: [option("left", "a", 1), option("right", "d", 1)] },
    { ...disjoint, options: [option("left", "a", 2), { ...option("right", "d", 1), command: ["evil"] }] },
    { ...disjoint, affected: ["a", "b", "c", "d", "invented"] },
  ])
    assert.throws(() => proposal(bad, g));
  assert.throws(() => proposal({ action: "none", report: "no change", patch: rev("a") }, g));
  assert.equal(proposal({ action: "none", report: "No action" }, g).autoAddEligible, false);
});

test("coding eligibility is a pure view of pinned owner authority, not a grant or a repository probe", () => {
  const g = graph();
  assert.equal(codingAdditionAvailable(g.config), false);
  g.config.workspace = { repository: resolve(tmpdir(), "fixture-not-a-real-repo"), base: "1".repeat(40), tasks: ["a"] };
  g.config.sourceReview = true;
  assert.equal(codingAdditionAvailable(g.config), true);
  const coding = proposal({ ...add, coding: true }, g, request, { autoTasks: 0, autoCalls: 0 });
  assert.equal(coding.advice.action, "add");
  assert.ok(coding.advice.action === "add" && coding.advice.coding === true);
  assert.equal(coding.autoAddEligible, false);
  assert.equal(g.config.workspace.tasks.length, 1);
  assert.deepEqual(coding.affected, ["new"]);
  const text = proposal(add, g, request, { autoTasks: 0, autoCalls: 0 });
  assert.equal(text.autoAddEligible, true);
  assert.notEqual(text.sha256, coding.sha256);
  for (const use of ["codex", "claude", "antigravity"]) assert.equal(supportsCodingRoute(use), true);
  for (const use of ["command", "workbuddy", "unknown"]) assert.equal(supportsCodingRoute(use), false);
  for (const invalid of [
    { ...g.config, sourceReview: undefined },
    { ...g.config, finalReview: false },
    { ...g.config, humanAcceptance: false },
    { ...g.config, reviewRoute: g.config.manager },
    { ...g.config, reviewRoute: "missing" },
    { ...g.config, workspace: { ...g.config.workspace, repository: "relative" } },
    { ...g.config, workspace: { ...g.config.workspace, base: "HEAD" } },
    { ...g.config, workspace: { ...g.config.workspace, tasks: [] } },
    { ...g.config, workspace: { ...g.config.workspace, tasks: ["a", "a"] } },
    { ...g.config, routes: g.config.routes.map((r) => (r.id === "qa" ? { ...r, use: "command" } : r)) },
  ])
    assert.equal(codingAdditionAvailable(invalid), false);
  for (const bad of [
    { ...add, coding: false },
    { ...add, coding: "true" },
    { ...add, coding: true, workspace: g.config.workspace },
    { ...add, coding: true, newTask: { ...task("new"), allowedRoutes: ["edit", "local"] } },
    { ...add, coding: true, route: "local", newTask: { ...task("new"), allowedRoutes: ["local"] } },
    { ...add, coding: true, newTask: { ...task("new"), allowedRoutes: ["edit", "qa"] } },
  ])
    assert.throws(() => proposal(bad, g));
  const captured = captureIdeaBasis(g);
  g.config.workspace = { ...g.config.workspace, base: "2".repeat(40) };
  assert.throws(() => validateManagerIdeaAdvice({ ...add, coding: true }, request, captured, g));
});

test("owner priority defaults to normal without rewriting legacy request identity", () => {
  const g = graph();
  const old = validateUserIdea(request, g);
  const regular = validateUserIdea({ ...request, priority: 0 }, g);
  const urgent = validateUserIdea({ ...request, priority: 10 }, g);
  assert.equal(ideaPriority(old), 0);
  assert.equal(ideaPriority(regular), 0);
  assert.equal(ideaPriority(urgent), 10);
  assert.equal(Object.hasOwn(old, "priority"), false);
  assert.deepEqual(old, request);
  assert.equal(regular.priority, 0);
  assert.equal(urgent.priority, 10);
  const noChange = { action: "none", report: "Owner reference" };
  const digests = [old, regular, urgent].map((req) => proposal(noChange, g, req).sha256);
  assert.equal(new Set(digests).size, 3);
  for (const priority of [-1, 11, 0.5, "9", null, NaN, Infinity])
    assert.throws(() => validateUserIdea({ ...request, priority }, g));
  assert.throws(() => proposal({ ...noChange, priority: 10 }, g));
});
