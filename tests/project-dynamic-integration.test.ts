// Exercise the durable Project state machine directly: no scheduler, subprocess, or model provider.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DynamicIntentPolicy, IdeaAdvice, UserIdeaRequest } from "../plugins/project-manager/dynamic-intent.ts";
import type { ModelRoutingPolicy } from "../plugins/project-manager/model-routing.ts";
import {
  Project,
  type Attempt,
  type Config,
  type IdeaRecord,
  type RoutingOptions,
  type Source,
  type Task,
} from "../plugins/project-manager/project.ts";

const owner = (id: string): Source => ({ entry: "owner", actor: "owner", id });
const task = (id: string, dependencies: string[] = []): Task => ({
  id,
  goal: "Original " + id,
  input: "fixture facts " + id,
  dependencies,
  outputs: [{ name: id + ".txt", equals: "original-" + id }],
  allowedRoutes: ["exec"],
  maxCalls: 2,
});
const patch = (id: string) => ({
  goal: "Revised " + id,
  outputs: [{ name: id + ".txt", equals: "revised-" + id }],
  regenerate: [id + ".txt"],
});
const request = (id: string, text = "A new owner idea"): UserIdeaRequest => ({ id, text, mode: "manager" });
const suggestion = (id: string, targetTask: string, text: string): UserIdeaRequest => ({
  id,
  mode: "suggestion",
  text,
  targetTask,
  baseVersion: 1,
});
const none: IdeaAdvice = { action: "none", report: "No changes necessary" };
const revision = (id: string): IdeaAdvice => ({
  action: "revise",
  report: "Consider a different contract",
  task: id,
  baseVersion: 1,
  patch: patch(id),
});
const addition = (id: string, dependencies: string[] = []): IdeaAdvice => ({
  action: "add",
  report: "A bounded text-only task",
  newTask: { ...task(id, dependencies), maxCalls: 1 },
  route: "exec",
});
const autoPolicy: DynamicIntentPolicy = {
  enabled: true,
  maxIdeas: 10,
  autoAdd: { routes: ["exec"], maxNewTasks: 1, maxCallsPerTask: 1, maxTotalCalls: 1 },
};
const routingPolicy: ModelRoutingPolicy = {
  enabled: true,
  allowedRoutes: ["exec"],
  quality: { minAcceptedRate: 0.8, minSamples: 1, allowOwnerPrior: true },
  weights: { delayPerSecond: 1, tokensPer1000: 1, calls: 1 },
  priors: { exec: { acceptedRate: 0.95, latencyMs: 1000, tokens: 1500 } },
};
const offline = { allowOfflineFixture: true as const };
function offlineCapabilities(p: Project, ids?: string[]) {
  const registered = p
    .state()
    .config.routes.filter((r) => r.id !== p.state().config.manager && (!ids || ids.includes(r.id)));
  p.registerRoutingCapabilities(
    owner("fixture-capabilities"),
    registered.map((route) => ({
      route,
      provenance: "offline-fixture",
      available: true,
      cash: "subscription",
      defaultIdentity: route.app,
      exactModel: route.model,
      exactEffort: route.effort,
    })),
  );
}
const config = (overrides: Partial<Config> = {}): Config => ({
  goal: "Deliver independent task notes and a dependent report",
  inputs: "",
  acceptance: "All current files satisfy the fixed contract",
  manager: "mgr",
  entries: ["owner"],
  routes: [
    {
      id: "mgr",
      app: "Unlaunched fixture manager",
      use: "command",
      command: [process.execPath, "--version"],
      pool: "m",
    },
    { id: "exec", app: "Unlaunched fixture executor", use: "antigravity", pool: "e" },
  ],
  pools: { m: 12, e: 20 },
  tasks: [task("a"), task("b"), task("down", ["a"]), task("side")],
  finalReview: false,
  humanAcceptance: true,
  ...overrides,
});
function fixture(overrides: Partial<Config> = {}) {
  const root = mkdtempSync(join(tmpdir(), "project-dynamic-"));
  const open = (): Project => new Project(root);
  let project = open();
  const c = config(overrides);
  project.create(c, owner("start"));
  if (!c.direct) {
    const plan = project.claim()!;
    assert.equal(plan.task, "@plan");
    project.receive(
      plan.run,
      { outcome: "done" },
      { tasks: c.tasks.map((t) => ({ id: t.id, route: t.allowedRoutes![0], reason: "manual fixture route" })) },
      "started",
    );
  }
  return {
    get project() {
      return project;
    },
    restart() {
      project.close();
      project = open();
      return project;
    },
    close() {
      project.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
function withProject(run: (f: ReturnType<typeof fixture>) => void, overrides: Partial<Config> = {}) {
  const f = fixture(overrides);
  try {
    run(f);
  } finally {
    f.close();
  }
}
function claim(p: Project, expected: string, options?: RoutingOptions): Attempt {
  const a = p.claim(options);
  assert.ok(a, "Expected claim for " + expected);
  assert.equal(a.task, expected);
  return a;
}
function finish(p: Project, a: Attempt, value = "original-" + a.task) {
  p.receive(a.run, { outcome: "done" }, { artifact: { [a.task + ".txt"]: value } }, "started");
}
function idea(p: Project, key: string): IdeaRecord {
  const found = p.state().ideas?.find((i) => i.key === key);
  assert.ok(found, "Missing durable idea " + key);
  return found;
}
function work(p: Project, id: string) {
  const found = p.state().tasks.find((t) => t.id === id);
  assert.ok(found, "Missing durable task " + id);
  return found;
}
function submit(p: Project, req: UserIdeaRequest) {
  const result = p.idea(owner(req.id), req);
  assert.match(result.key, /^@idea:\d+$/);
  assert.equal(idea(p, result.key).request.id, req.id);
  return result.key;
}
function advise(p: Project, key: string, advice: IdeaAdvice, options?: RoutingOptions): IdeaRecord {
  const a = claim(p, key, options);
  assert.equal(a.route.id, p.state().config.manager);
  assert.deepEqual(a.outputs, []);
  p.receive(a.run, { outcome: "done" }, advice, "started");
  return idea(p, key);
}
function digest(p: Project, key: string) {
  const sha = idea(p, key).proposal?.sha256;
  assert.match(sha ?? "", /^[a-f0-9]{64}$/);
  return sha!;
}
function routeContext(a: Attempt) {
  return { task: a.task, run: a.run, version: a.version, route: a.route.id };
}
function notDisclosed(p: Project, context: ReturnType<typeof routeContext>, secret: string) {
  // A capability query may deny access or give an empty list; it must not return the text.
  let response: ReturnType<Project["suggestions"]>;
  try {
    response = p.suggestions(context);
  } catch {
    return;
  }
  assert.equal(JSON.stringify(response).includes(secret), false);
}

test("two live workers keep their contracts; only the bound worker sees a direct suggestion", () => {
  withProject(({ project: p }) => {
    const a = claim(p, "a");
    const b = claim(p, "b");
    const marker = "OWNER-ONLY-SUGGESTION-A-fixture";
    const key = submit(p, suggestion("suggest-a", "a", marker));
    const delivered = p.suggestions(routeContext(a));
    assert.equal(delivered.length, 1);
    assert.deepEqual(
      [delivered[0].targetTask, delivered[0].version, delivered[0].mode, delivered[0].text],
      ["a", 1, "suggestion", marker],
    );
    notDisclosed(p, routeContext(b), marker);
    notDisclosed(p, { ...routeContext(a), run: b.run }, marker);
    notDisclosed(p, { ...routeContext(a), version: a.version + 1 }, marker);
    notDisclosed(p, { ...routeContext(a), route: "mgr" }, marker);
    assert.equal(work(p, "a").goal, a.goal);
    assert.equal(work(p, "b").goal, b.goal);
    assert.equal(work(p, "a").version, 1);
    assert.equal(p.state().attempts.find((x) => x.run === a.run)?.status, "reserved");
    assert.equal(p.state().attempts.find((x) => x.run === b.run)?.status, "reserved");
    // Manager is the third claim, despite two already active workers and another ordinary task ready.
    advise(p, key, none);
    assert.equal(idea(p, key).status, "noted");
    assert.equal(p.suggestions(routeContext(a))[0].text, marker);
    finish(p, b);
    finish(p, a);
    notDisclosed(p, routeContext(a), marker);
    assert.equal(work(p, "a").accepted?.["a.txt"], "original-a");
  });
});

test("cross-task conflict holds the exact downstream closure without holding unrelated work", () => {
  withProject(({ project: p }) => {
    const a = claim(p, "a");
    const b = claim(p, "b");
    const key = submit(p, request("cross-task", "a and b use incompatible interface wording"));
    const conflict: IdeaAdvice = {
      action: "conflict",
      report: "The owner must choose which interface contract to change",
      affected: ["a", "b", "down"],
      options: [
        { id: "change-a", task: "a", baseVersion: 1, patch: patch("a"), reason: "Revise producer" },
        { id: "change-b", task: "b", baseVersion: 1, patch: patch("b"), reason: "Revise consumer" },
      ],
    };
    const record = advise(p, key, conflict);
    assert.equal(record.status, "awaiting-decision");
    assert.deepEqual(record.proposal?.affected, ["a", "b", "down"]);
    const sha = digest(p, key);
    assert.throws(() => p.ideaDecision(owner("wrong-digest"), key, "0".repeat(64), "change-a"));
    assert.throws(() => p.ideaDecision(owner("invalid-option"), key, sha, "adopt"));
    assert.equal(work(p, "a").version, 1);
    assert.equal(work(p, "b").version, 1);
    assert.equal(work(p, "down").version, 1);
    const side = claim(p, "side");
    finish(p, a);
    finish(p, b);
    // The dependency receipt now exists, but affected downstream work cannot start before the owner decision.
    assert.equal(p.claim(), undefined);
    finish(p, side);
    const decision = owner("choose-a");
    p.ideaDecision(decision, key, sha, "change-a");
    assert.equal(idea(p, key).status, "applied");
    assert.equal(work(p, "a").version, 2);
    assert.equal(work(p, "down").version, 2);
    assert.equal(work(p, "b").version, 1);
    assert.equal(work(p, "side").version, 1);
    assert.equal(work(p, "side").accepted?.["side.txt"], "original-side");
    const replacement = claim(p, "a");
    assert.equal(replacement.version, 2);
    finish(p, replacement, "revised-a");
    assert.equal(claim(p, "down").version, 2);
    p.ideaDecision(decision, key, sha, "change-a");
    assert.equal(work(p, "a").version, 2);
    assert.throws(() => p.ideaDecision(decision, key, sha, "change-b"));
  });
});

test("approval advances versions atomically without overwriting a live old attempt or accepting its late receipt", () => {
  withProject(({ project: p }) => {
    const a = claim(p, "a");
    const b = claim(p, "b");
    const key = submit(p, request("revise-active"));
    assert.equal(advise(p, key, revision("a")).status, "awaiting-decision");
    assert.equal(work(p, "a").version, 1);
    p.ideaDecision(owner("approve-active"), key, digest(p, key), "adopt");
    assert.equal(work(p, "a").version, 2);
    assert.equal(work(p, "down").version, 2);
    const historical = p.state().attempts.find((x) => x.run === a.run)!;
    assert.equal(historical.status, "reserved");
    assert.equal(historical.version, 1);
    assert.equal(historical.goal, a.goal);
    const side = claim(p, "side");
    assert.equal(p.claim(), undefined, "Must not launch a replacement before old authoritative terminal receipt");
    finish(p, a);
    assert.equal(work(p, "a").accepted, undefined);
    const charged = p.state().budget.e.spent;
    finish(p, a);
    assert.equal(p.state().budget.e.spent, charged);
    const replacement = claim(p, "a");
    assert.equal(replacement.version, 2);
    finish(p, b);
    finish(p, side);
    finish(p, replacement, "revised-a");
    assert.equal(work(p, "a").accepted?.["a.txt"], "revised-a");
    assert.equal(claim(p, "down").version, 2);
  });
});

test("immutable request and exact approval survive reopen; obsolete advice never applies over a later owner edit", () => {
  withProject((f) => {
    let p = f.project;
    const req = suggestion("restart-revise", "a", "Change the a contract");
    const key = submit(p, req);
    assert.equal(advise(p, key, revision("a")).status, "awaiting-decision");
    const sha = digest(p, key);
    p = f.restart();
    assert.equal(submit(p, req), key);
    assert.throws(() => submit(p, { ...req, text: "silent replacement" }));
    assert.equal(digest(p, key), sha);
    assert.equal(p.state().attempts.filter((a) => a.task === key).length, 1);
    p.ideaDecision(owner("approve-a"), key, sha, "adopt");
    assert.equal(work(p, "a").version, 2);
    p = f.restart();
    assert.equal(submit(p, req), key, "An identical old request must replay, even after its target version advances");
    p.ideaDecision(owner("approve-a"), key, sha, "adopt");
    assert.equal(work(p, "a").version, 2);
    const next = submit(p, request("stale-second", "Revise b"));
    advise(p, next, revision("b"));
    const oldSha = digest(p, next);
    p.update(owner("manual-change"), "b", 1, { ...patch("b"), goal: "New explicit owner decision" });
    assert.throws(() => p.ideaDecision(owner("stale-approval"), next, oldSha, "adopt"));
    assert.equal(work(p, "b").version, 2);
    assert.equal(work(p, "b").goal, "New explicit owner decision");
  });
});

test("only the explicitly owner-capped independent task auto-adds; excess requires a decision", () => {
  withProject(
    (f) => {
      let p = f.project;
      const key = submit(p, request("authorized-add"));
      const added = advise(p, key, addition("new-one"));
      assert.equal(added.status, "applied");
      assert.equal(added.proposal?.autoAddEligible, true);
      assert.equal(work(p, "new-one").version, 1);
      assert.equal(work(p, "new-one").route, "exec");
      p = f.restart();
      assert.equal(submit(p, request("authorized-add")), key);
      assert.equal(p.state().tasks.filter((t) => t.id === "new-one").length, 1);
      const second = submit(p, request("cap-exhausted"));
      const pending = advise(p, second, addition("new-two"));
      assert.equal(pending.status, "awaiting-decision");
      assert.equal(pending.proposal?.autoAddEligible, false);
      assert.equal(
        p.state().tasks.some((t) => t.id === "new-two"),
        false,
      );
      p.ideaDecision(owner("dismiss-excess"), second, digest(p, second), "dismiss");
      assert.equal(idea(p, second).status, "dismissed");
      assert.equal(
        p.state().tasks.some((t) => t.id === "new-two"),
        false,
      );
    },
    { dynamicIntent: autoPolicy },
  );
});

test("without auto-add policy, task advice remains manual and cannot grant unregistered routes, memory, or budgets", () => {
  withProject(({ project: p }) => {
    const key = submit(p, request("manual-add"));
    assert.equal(advise(p, key, addition("manual", ["b"])).status, "awaiting-decision");
    assert.equal(
      p.state().tasks.some((t) => t.id === "manual"),
      false,
    );
    p.ideaDecision(owner("manual-adoption"), key, digest(p, key), "adopt");
    assert.deepEqual(work(p, "manual").dependencies, ["b"]);
    const invalid = submit(p, request("malicious"));
    const a = claim(p, invalid);
    const beforeTasks = p.state().tasks;
    const pools = p.state().config.pools;
    p.receive(
      a.run,
      { outcome: "done" },
      {
        ...addition("forbidden"),
        route: "unregistered",
        pools: { m: 100 },
        program: "unsafe",
        memorySharing: { enabled: true },
      },
      "started",
    );
    assert.notEqual(idea(p, invalid).status, "applied");
    assert.equal(idea(p, invalid).proposal, undefined);
    assert.deepEqual(p.state().tasks, beforeTasks);
    assert.deepEqual(p.state().config.pools, pools);
    assert.equal(p.state().config.memorySharing, undefined);
  });
});

test("exhausted manager call budget gates only the idea; unrelated executor work continues", () => {
  withProject(
    ({ project: p }) => {
      const key = submit(p, request("manager-budget"));
      const a = claim(p, "a");
      const gate = p.state().approvals.find((x) => x.kind === "budget" && x.task === key && !x.decision);
      assert.ok(gate, "Idea must use the existing budget approval mechanism");
      assert.equal(p.state().attempts.filter((x) => x.task === key).length, 0);
      assert.equal(p.state().budget.m.spent, 1);
      finish(p, a);
      const b = p.claim();
      assert.ok(b && !b.task.startsWith("@idea:"));
      p.decide(owner("increase-manager-limit"), gate.id, "increase");
      assert.equal(advise(p, key, none).status, "noted");
      assert.equal(p.state().budget.m.spent, 2);
      finish(p, b);
      const remaining = p.claim();
      assert.ok(remaining && !remaining.task.startsWith("@idea:"));
      assert.equal(p.state().attempts.filter((x) => x.task === key).length, 1);
    },
    { pools: { m: 1, e: 20 } },
  );
});

test("unknown idea attempt reserves budget across restart, never replays and can settle the original run", () => {
  withProject((f) => {
    let p = f.project;
    const req = request("ambiguous-attempt");
    const key = submit(p, req);
    const a = claim(p, key);
    p.receive(a.run, { outcome: "nothing", error: "fixture lost terminal acknowledgement" }, undefined, "started");
    assert.equal(p.state().attempts.find((x) => x.run === a.run)?.status, "unknown");
    assert.equal(p.state().budget.m.reserved, 1);
    p = f.restart();
    assert.equal(submit(p, req), key);
    for (let i = 0; i < 5; i++) {
      const next = p.claim();
      assert.notEqual(next?.task, key);
      if (!next) break;
      finish(p, next);
    }
    assert.equal(p.state().attempts.filter((x) => x.task === key).length, 1);
    p.receive(a.run, { outcome: "done" }, none, "started");
    assert.equal(idea(p, key).status, "noted");
    const spent = p.state().budget.m.spent;
    p.receive(a.run, { outcome: "done" }, none, "started");
    assert.equal(p.state().budget.m.spent, spent);
    assert.equal(p.state().budget.m.reserved, 0);
    assert.equal(p.state().attempts.filter((x) => x.task === key).length, 1);
  });
});

test("explicit input authorization and idea count are enforced independently of the manager", () => {
  withProject(
    ({ project: p }) => {
      const req = request("owner-only");
      assert.throws(() => p.idea({ entry: "unregistered", actor: "owner", id: "unauthorized" }, req));
      assert.equal(p.state().ideas?.length ?? 0, 0);
      const key = submit(p, req);
      assert.equal(submit(p, req), key);
      assert.throws(() => submit(p, request("too-many")));
      assert.equal(p.state().ideas?.length, 1);
      assert.equal(p.state().attempts.filter((a) => a.task.startsWith("@idea:")).length, 0);
      advise(p, key, none);
      assert.equal(idea(p, key).status, "noted");
      assert.throws(() => submit(p, request("too-many")));
    },
    { dynamicIntent: { enabled: true, maxIdeas: 1 } },
  );
});

test("even an authorized automatic addition requires budget for existing commitments and new work", () => {
  withProject(
    ({ project: p }) => {
      // Initial tasks reserve up to eight calls in total; the new task would need a ninth.
      const key = submit(p, request("cannot-cover-addition"));
      const proposed = advise(p, key, addition("extra"));
      assert.equal(proposed.status, "awaiting-decision");
      assert.equal(
        p.state().tasks.some((t) => t.id === "extra"),
        false,
      );
      assert.equal(p.state().budget.e.limit, 8);
      assert.equal(p.state().budget.e.spent, 0);
    },
    { dynamicIntent: autoPolicy, pools: { m: 12, e: 8 } },
  );
});

test("a suggestion bound to an active attempt is not leaked into a different retry of that task version", () => {
  withProject(({ project: p }) => {
    const a = claim(p, "a");
    const marker = "ONLY-THE-ORIGINAL-ATTEMPT-SUGGESTION";
    const key = submit(p, suggestion("one-attempt", "a", marker));
    assert.equal(idea(p, key).targetRun, a.run);
    assert.equal(p.suggestions(routeContext(a))[0].text, marker);
    advise(p, key, none);
    p.receive(a.run, { outcome: "failed", error: "fixture failure" }, { report: "fixture failure" }, "started");
    p.control(owner("retry-original"), "a", "retry", { route: "exec", change: "Use alternative wording" });
    const retry = claim(p, "a");
    assert.equal(retry.version, a.version);
    assert.notEqual(retry.run, a.run);
    assert.deepEqual(p.suggestions(routeContext(retry)), []);
    assert.equal(
      retry.input.includes(marker),
      false,
      "The initial executor packet must use the same attempt scope as the live query",
    );
  });
});

test("direct triage never overlaps a still-running dynamic manager advice turn", () => {
  withProject(
    ({ project: p }) => {
      const a = claim(p, "a");
      const key = submit(p, request("direct-side-idea"));
      const manager = claim(p, key);
      p.receive(a.run, { outcome: "failed", error: "fixture failure" }, { report: "fixture failure" }, "started");
      assert.equal(p.claim(), undefined, "Direct triage must wait for the single manager control turn");
      assert.equal(p.state().attempts.find((x) => x.run === manager.run)?.status, "reserved");
      p.receive(manager.run, { outcome: "done" }, none, "started");
      claim(p, "@triage:a");
    },
    {
      direct: true,
      directTriage: true,
      manager: "exec",
      routes: [{ id: "exec", app: "Unlaunched fixture", use: "antigravity", pool: "e" }],
      pools: { e: 12 },
      tasks: [task("a")],
    },
  );
});

test("a complete-config-ineligible auto-add settles its authentic manager receipt without retrying or mutating the graph", () => {
  withProject(
    (f) => {
      let p = f.project;
      const initial = p.state().tasks.length;
      assert.equal(initial, 128);
      const key = submit(p, request("memory-limit"));
      const manager = claim(p, key);
      const reply = addition("overflow");
      // The proposal is valid under the pure task schema, has sufficient budget, and is within the automatic
      // owner policy; but appending task 129 violates the complete config's shared-memory task ceiling.
      p.receive(manager.run, { outcome: "done" }, reply, "started");
      assert.equal(idea(p, key).status, "failed");
      assert.equal(p.state().attempts.find((a) => a.run === manager.run)?.status, "done");
      assert.equal(p.state().tasks.length, initial);
      assert.equal(
        p.state().tasks.some((t) => t.id === "overflow"),
        false,
      );
      assert.equal(p.state().budget.m.spent, 2);
      assert.equal(p.state().budget.m.reserved, 0);
      p = f.restart();
      p.receive(manager.run, { outcome: "done" }, reply, "started");
      assert.equal(p.state().attempts.filter((a) => a.task === key).length, 1);
      assert.equal(p.state().budget.m.spent, 2);
      assert.equal(idea(p, key).status, "failed");
      const ordinary = claim(p, "task-0");
      finish(p, ordinary);
      assert.equal(work(p, "task-0").accepted?.["task-0.txt"], "original-task-0");
    },
    {
      memorySharing: { enabled: true },
      dynamicIntent: autoPolicy,
      tasks: Array.from({ length: 128 }, (_, i) => task("task-" + i)),
      pools: { m: 12, e: 300 },
    },
  );
});

test("model-routed automatic addition needs a current qualified capability and sufficient predicted reservation", () => {
  const cases: { policy: ModelRoutingPolicy; tokens: number; caps: boolean; explicit: boolean; expected: string }[] = [
    { policy: routingPolicy, tokens: 15000, caps: false, explicit: true, expected: "awaiting-decision" },
    { policy: routingPolicy, tokens: 15000, caps: true, explicit: false, expected: "awaiting-decision" },
    {
      policy: { ...routingPolicy, priors: undefined },
      tokens: 15000,
      caps: true,
      explicit: true,
      expected: "awaiting-decision",
    },
    { policy: routingPolicy, tokens: 1000, caps: true, explicit: true, expected: "awaiting-decision" },
    { policy: routingPolicy, tokens: 15000, caps: true, explicit: true, expected: "applied" },
  ];
  for (const c of cases)
    withProject(
      ({ project: p }) => {
        if (c.caps) offlineCapabilities(p);
        const key = submit(p, request("routed-auto-add"));
        const item = advise(p, key, addition("new-one"), c.explicit ? offline : undefined);
        assert.equal(item.status, c.expected, JSON.stringify(c));
        assert.equal(
          p.state().tasks.some((t) => t.id === "new-one"),
          c.expected === "applied",
        );
        if (c.expected === "awaiting-decision")
          assert.equal(p.state().approvals.find((a) => a.task === key && !a.decision)?.kind, "idea");
        assert.equal(p.state().budget.e.spent, 0);
      },
      {
        dynamicIntent: autoPolicy,
        modelRouting: c.policy,
        tokenBudgets: { e: { limit: c.tokens, reserve: 100 } },
      },
    );
});

test("automatic addition checks the actual alternate pool and preserves its existing commitments", () => {
  const alternate = { id: "alternate", app: "Offline alternate", use: "antigravity", pool: "other" };
  const dynamicIntent: DynamicIntentPolicy = {
    ...autoPolicy,
    autoAdd: { ...autoPolicy.autoAdd!, routes: ["exec", "alternate"] },
  };
  const modelRouting: ModelRoutingPolicy = {
    ...routingPolicy,
    allowedRoutes: ["exec", "alternate"],
    priors: { ...routingPolicy.priors, alternate: { acceptedRate: 0.95, latencyMs: 100, tokens: 500 } },
  };
  const newTask = { ...task("new-one"), allowedRoutes: ["exec", "alternate"], maxCalls: 1 };
  const advice: IdeaAdvice = { action: "add", route: "exec", report: "Use an owner-permitted producer", newTask };
  for (const hasCommitment of [true, false]) {
    withProject(
      ({ project: p }) => {
        offlineCapabilities(p, ["alternate"]); // The proposed route has no current capability report.
        const key = submit(p, request("alternate-add"));
        const item = advise(p, key, advice, offline);
        assert.equal(item.status, hasCommitment ? "awaiting-decision" : "applied");
        assert.equal(
          p.state().tasks.some((t) => t.id === "new-one"),
          !hasCommitment,
        );
        assert.equal(p.state().budget.other.tokenBudget?.limit, 1200);
        if (!hasCommitment) {
          const claimed = claim(p, "new-one", offline);
          assert.equal(claimed.route.id, "alternate");
          assert.equal(claimed.tokenReservation, 500);
        }
      },
      {
        dynamicIntent,
        modelRouting,
        routes: [...config().routes, alternate],
        pools: { m: 12, e: 20, other: 5 },
        tasks: hasCommitment ? [{ ...task("a"), allowedRoutes: ["alternate"] }] : [task("a")],
        tokenBudgets: { e: { limit: 15000, reserve: 100 }, other: { limit: 1200, reserve: 100 } },
      },
    );
  }
});

test("cached-only and inconsistent usage cannot fund a model-routed automatic addition with an underestimated reservation", () => {
  for (const [usage, charged] of [
    [{ cached: 2000 }, 2000],
    [{ input: 100, cached: 2000, output: 50 }, 2050],
  ] as const)
    withProject(
      ({ project: p }) => {
        offlineCapabilities(p);
        const first = claim(p, "a", offline);
        assert.equal(first.tokenReservation, 400);
        p.receive(first.run, { outcome: "done", usage }, { artifact: { "a.txt": "original-a" } }, "started");
        assert.equal(p.state().budget.e.tokenBudget?.spent, charged);
        const key = submit(p, request("cached-usage-add"));
        const item = advise(p, key, addition("new-one"), offline);
        assert.equal(item.status, "awaiting-decision");
        assert.equal(
          p.state().tasks.some((t) => t.id === "new-one"),
          false,
        );
        assert.equal(p.state().budget.e.tokenBudget?.limit, 3000);
      },
      {
        tasks: [task("a")],
        dynamicIntent: autoPolicy,
        modelRouting: { ...routingPolicy, priors: { exec: { ...routingPolicy.priors!.exec, tokens: 400 } } },
        tokenBudgets: { e: { limit: 3000, reserve: 400 } },
      },
    );
});
