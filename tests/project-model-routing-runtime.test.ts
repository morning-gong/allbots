// The actual Project transaction must choose and reserve the same route; no vendor processes are launched here.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Project, type Config, type Route, type Task } from "../plugins/project-manager/project.ts";
import type { ModelRoutingPolicy, RoutingCapability } from "../plugins/project-manager/model-routing.ts";

const owner = { entry: "owner", actor: "owner", id: "start" };
const manager: Route = {
  id: "manager",
  app: "Offline manager",
  use: "command",
  pool: "management",
  command: ["never-run"],
};
const fast: Route = {
  id: "fast",
  app: "Offline fast",
  use: "antigravity",
  pool: "fast",
  model: "smaller",
  effort: "low",
  program: "private-local-program.exe",
};
const strong: Route = {
  id: "strong",
  app: "Offline strong",
  use: "antigravity",
  pool: "strong",
  model: "larger",
  effort: "high",
};
const fixtureOptions = { allowOfflineFixture: true as const };
const capability = (route: Route): RoutingCapability => ({
  route: { ...route },
  provenance: "offline-fixture",
  available: true,
  cash: "subscription",
  exactModel: route.model,
  exactEffort: route.effort,
});
const task = (id: string, allowedRoutes = ["fast", "strong"]): Task => ({
  id,
  goal: "deliver " + id,
  input: "",
  dependencies: [],
  outputs: [{ name: id + ".txt", equals: "pass" }],
  allowedRoutes,
  maxCalls: 3,
});
const policy: ModelRoutingPolicy = {
  enabled: true,
  allowedRoutes: ["fast", "strong"],
  quality: { minAcceptedRate: 0.7, minSamples: 1, allowOwnerPrior: true },
  weights: { delayPerSecond: 1, tokensPer1000: 1, calls: 1 },
  priors: {
    fast: { acceptedRate: 0.95, latencyMs: 500, tokens: 1500 },
    strong: { acceptedRate: 0.95, latencyMs: 3000, tokens: 2000 },
  },
};
function fixture(tasks = [task("alpha"), task("beta")], opts: Partial<Config> = {}) {
  const root = mkdtempSync(join(tmpdir(), "model-routing-runtime-"));
  let project = new Project(root);
  const config: Config = {
    goal: "deliver",
    inputs: "",
    acceptance: "pass",
    manager: "manager",
    routes: [manager, fast, strong],
    pools: { management: 5, fast: 8, strong: 8 },
    entries: ["owner"],
    tasks,
    humanAcceptance: true,
    modelRouting: policy,
    ...opts,
  };
  project.create(config, owner);
  const plan = project.claim()!;
  assert.equal(plan.task, "@plan");
  assert.equal(plan.route.id, "manager");
  project.receive(
    plan.run,
    { outcome: "done" },
    { tasks: tasks.map((t) => ({ id: t.id, route: t.allowedRoutes![0], reason: "initial owner policy route" })) },
    "started",
  );
  const close = () => {
    project.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  };
  return {
    root,
    config,
    get p() {
      return project;
    },
    refresh() {
      project.close();
      project = new Project(root);
    },
    close,
    caps: (reports = [capability(fast), capability(strong)]) =>
      project.registerRoutingCapabilities({ ...owner, id: "local-probe-" + project.state().inputs.length }, reports),
  };
}
const success = (
  p: Project,
  a: NonNullable<ReturnType<Project["claim"]>>,
  usage?: { input?: number; output?: number; partial?: ("input" | "output")[] },
) => p.receive(a.run, { outcome: "done", usage }, { artifact: { [a.task + ".txt"]: "pass" } }, "started");

test("opt-in routing is atomic, explicit offline fixtures are never normal dispatch, and a successful active run is not replaced", () => {
  const f = fixture();
  try {
    f.caps();
    assert.equal(f.p.claim(), undefined);
    assert.equal(f.p.state().attempts.length, 1);
    assert.equal(f.p.state().tasks[0].routing?.status, "blocked");
    const preview = f.p.routing("alpha", fixtureOptions);
    assert.equal(preview.selectedRouteId, "fast");
    const a = f.p.claim(fixtureOptions)!;
    assert.equal(a.route.id, "fast");
    assert.equal(a.routing?.selectedRouteId, a.route.id);
    assert.equal(a.routingFixture, true);
    assert.ok(!JSON.stringify(a.routing).includes("private-local-program.exe"));
    const pending = f.p.requestRoute(
      { ...owner, id: "next-alpha" },
      "alpha",
      1,
      "strong",
      "owner prefers another route next time",
    );
    assert.equal(pending.status, "queued");
    assert.equal(f.p.state().tasks[0].route, "fast");
    assert.equal(f.p.state().attempts.find((x) => x.run === a.run)?.route.id, "fast");
    assert.ok(f.p.routing("alpha", fixtureOptions).reasons.includes("active-attempt"));
    f.refresh();
    assert.equal(f.p.state().tasks[0].pendingRoute?.route, "strong");
    success(f.p, a, { input: 50, output: 50 });
    assert.equal(f.p.state().tasks[0].pendingRoute, undefined);
    const other = f.p.claim(fixtureOptions)!;
    assert.equal(other.task, "beta");
    assert.equal(f.p.state().attempts.filter((x) => x.task === "alpha").length, 1);
    success(f.p, other, { input: 60, output: 40 });
    assert.equal(f.p.state().status, "awaiting-acceptance");
    assert.equal(f.p.claim(fixtureOptions), undefined);
  } finally {
    f.close();
  }
});

test("failed started invocation can promote once, but permission and unknown status do not auto-reroute", () => {
  const f = fixture([task("alpha")]);
  try {
    f.caps();
    const old = f.p.claim(fixtureOptions)!;
    assert.equal(old.route.id, "fast");
    f.p.receive(old.run, { outcome: "failed", error: "provider crashed" }, undefined, "started");
    assert.equal(f.p.state().tasks[0].problem, undefined);
    assert.equal(f.p.state().tasks[0].route, "strong");
    assert.equal(f.p.state().tasks[0].pendingRoute?.kind, "automatic");
    assert.equal(f.p.state().attempts.find((a) => a.run === old.run)?.route.id, "fast");
    assert.equal(f.p.claim(), undefined, "no normal claim may use stored fixture results");
    f.refresh();
    const promoted = f.p.claim(fixtureOptions)!;
    assert.equal(promoted.route.id, "strong");
    f.p.receive(old.run, { outcome: "failed", error: "duplicate receipt" }, undefined, "started");
    f.p.uncertain(promoted.run, { outcome: "nothing", session: "uncertain" }, "started");
    assert.equal(f.p.claim(fixtureOptions), undefined);
    assert.equal(f.p.state().attempts.length, 3);
    f.p.receive(promoted.run, { outcome: "failed", error: "permission denied" }, undefined, "started");
    assert.ok(f.p.state().tasks[0].problem);
    assert.equal(f.p.state().tasks[0].pendingRoute, undefined);
    assert.notEqual(f.p.claim(fixtureOptions)?.task, "alpha");
    assert.equal(f.p.state().attempts.filter((a) => a.task === "alpha").length, 2);
  } finally {
    f.close();
  }
});

test("concurrent estimated token reservations cannot double spend and incomplete usage remains conservatively charged", () => {
  const f = fixture([task("alpha", ["fast"]), task("beta", ["fast"])], {
    tokenBudgets: { fast: { limit: 2500, reserve: 100 } },
  });
  try {
    f.caps();
    const a = f.p.claim(fixtureOptions)!;
    assert.equal(a.route.id, "fast");
    assert.equal(a.tokenReservation, 1500);
    assert.equal(f.p.state().budget.fast.tokenBudget?.reserved, 1500);
    assert.equal(f.p.claim(fixtureOptions), undefined);
    assert.ok(f.p.state().tasks[1].routing?.reasons.includes("pool-tokens"));
    f.p.uncertain(a.run, { outcome: "nothing", usage: { input: 100, partial: ["input"] } }, "started");
    assert.equal(f.p.state().budget.fast.tokenBudget?.reserved, 1500);
    assert.equal(f.p.claim(fixtureOptions), undefined);
    success(f.p, a, { input: 120, partial: ["input"] });
    assert.equal(f.p.state().budget.fast.tokenBudget?.spent, 1500);
    assert.equal(f.p.state().budget.fast.tokenBudget?.reserved, 0);
    assert.equal(f.p.claim(fixtureOptions), undefined);
  } finally {
    f.close();
  }
  const measured = fixture([task("alpha", ["fast"]), task("beta", ["fast"])], {
    tokenBudgets: { fast: { limit: 2500, reserve: 100 } },
  });
  try {
    measured.caps();
    const a = measured.p.claim(fixtureOptions)!;
    success(measured.p, a, { input: 100, output: 100 });
    assert.equal(measured.p.state().budget.fast.tokenBudget?.spent, 200);
    const b = measured.p.claim(fixtureOptions)!;
    assert.equal(b.task, "beta");
    assert.equal(b.tokenReservation, 200);
    assert.equal(measured.p.state().budget.fast.tokenBudget?.reserved, 200);
  } finally {
    measured.close();
  }
});

test("missing, stale, wrong, unverified cash and mismatched capability registrations fail closed", () => {
  const f = fixture([task("alpha", ["fast"])]);
  try {
    assert.equal(f.p.claim(fixtureOptions), undefined);
    assert.throws(() => f.caps([{ ...capability(fast), route: { ...fast, program: "another program" } }]), /changed/i);
    f.caps([{ ...capability(fast), cash: "unknown" }]);
    assert.equal(f.p.claim(fixtureOptions), undefined);
    assert.ok(f.p.state().tasks[0].routing?.reasons.includes("cash-unverified"));
    f.caps([{ ...capability(fast), exactModel: "different" }]);
    assert.equal(f.p.claim(fixtureOptions), undefined);
    assert.ok(f.p.state().tasks[0].routing?.reasons.includes("model-unconfirmed"));
    f.caps([{ ...capability(fast), provenance: "live", checkedAt: Date.now() - 700000 }]);
    assert.equal(f.p.routingCapabilitiesFresh(), false);
    assert.equal(f.p.claim(), undefined);
    assert.ok(f.p.state().tasks[0].routing?.reasons.includes("capability-stale"));
    assert.equal(f.p.state().attempts.length, 1);
  } finally {
    f.close();
  }
});

test("explicit owner route is honored at the next safe attempt; policy locks cannot be bypassed", () => {
  const f = fixture([task("alpha")]);
  try {
    f.caps();
    assert.throws(() => f.p.requestRoute({ ...owner, id: "bad" }, "alpha", 1, "manager", "not a producer"), /lock/i);
    assert.throws(() => f.p.requestRoute({ ...owner, id: "stale" }, "alpha", 2, "strong", "stale"), /stale/i);
    f.p.requestRoute({ ...owner, id: "pin" }, "alpha", 1, "strong", "explicit owner pin");
    const a = f.p.claim(fixtureOptions)!;
    assert.equal(a.route.id, "strong");
    assert.equal(f.p.state().tasks[0].pendingRoute, undefined);
    f.p.receive(a.run, { outcome: "failed", error: "permission denied" }, undefined, "started");
    f.p.control({ ...owner, id: "retry-owner" }, "alpha", "retry", {
      route: "fast",
      change: "owner explicit new route",
    });
    const retry = f.p.claim(fixtureOptions)!;
    assert.equal(retry.route.id, "fast");
  } finally {
    f.close();
  }
  const noPolicy = fixture([task("alpha")], { modelRouting: undefined });
  try {
    assert.throws(() => noPolicy.caps(), /not enabled/i);
    const a = noPolicy.p.claim()!;
    assert.equal(a.route.id, "fast");
    assert.equal(a.routing, undefined);
  } finally {
    noPolicy.close();
  }
});

test("planning, task addition and automatic idea route boundaries cannot bypass owner route locks", () => {
  const root = mkdtempSync(join(tmpdir(), "model-routing-policy-"));
  const p = new Project(root);
  const locked: ModelRoutingPolicy = { ...policy, lockedRoute: "fast" };
  const c: Config = {
    goal: "deliver",
    inputs: "",
    acceptance: "pass",
    manager: "manager",
    routes: [manager, fast, strong],
    pools: { management: 5, fast: 8, strong: 8 },
    entries: ["owner"],
    tasks: [task("alpha")],
    modelRouting: locked,
  };
  try {
    assert.throws(() => Project.validate({ ...c, tasks: [task("alpha", ["strong"])] }), /no owner-authorized/i);
    assert.throws(
      () =>
        Project.validate({
          ...c,
          dynamicIntent: {
            enabled: true,
            maxIdeas: 4,
            autoAdd: { routes: ["strong"], maxNewTasks: 1, maxCallsPerTask: 1, maxTotalCalls: 1 },
          },
        }),
      /Automatic task routes/i,
    );
    p.create(c, owner);
    const a = p.claim()!;
    p.receive(
      a.run,
      { outcome: "done" },
      { tasks: [{ id: "alpha", route: "strong", reason: "unauthorized lock bypass" }] },
      "started",
    );
    assert.equal(p.state().tasks[0].route, undefined);
    assert.equal(p.state().status, "blocked");
    assert.equal(p.claim(fixtureOptions), undefined);
  } finally {
    p.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
  const planned = fixture([task("alpha")], { modelRouting: locked });
  try {
    assert.throws(() => planned.p.addTask({ ...owner, id: "add" }, task("extra"), "strong"), /owner model routing/i);
    assert.equal(planned.p.state().tasks.length, 1);
  } finally {
    planned.close();
  }
});

test("owner can recalibrate or disable only at an idle authoritative boundary without replacing accepted receipts", () => {
  const f = fixture();
  try {
    f.caps();
    const a = f.p.claim(fixtureOptions)!;
    assert.throws(() => f.p.setModelRouting({ ...owner, id: "active-policy" }, undefined), /active\/unconfirmed/i);
    success(f.p, a, { input: 10, output: 10 });
    const accepted = f.p.state().tasks.find((t) => t.id === "alpha")!.accepted;
    const old = f.p.state().attempts.find((x) => x.run === a.run);
    f.p.requestRoute({ ...owner, id: "next-beta" }, "beta", 1, "strong", "owner preference");
    assert.equal(
      f.p.setModelRouting({ ...owner, id: "recalibrate" }, { ...policy, lockedRoute: "strong" }).enabled,
      true,
    );
    assert.equal(f.p.state().routingCapabilities, undefined);
    assert.equal(f.p.state().tasks[1].pendingRoute, undefined);
    assert.equal(f.p.state().tasks[1].routing, undefined);
    assert.deepEqual(f.p.state().tasks[0].accepted, accepted);
    assert.deepEqual(
      f.p.state().attempts.find((x) => x.run === a.run),
      old,
    );
    assert.equal(f.p.claim(fixtureOptions), undefined);
    f.caps();
    const b = f.p.claim(fixtureOptions)!;
    assert.equal(b.route.id, "strong");
    success(f.p, b, { input: 20, output: 20 });
    const delivery = f.p.state().tasks.map((t) => t.accepted);
    assert.equal(f.p.setModelRouting({ ...owner, id: "disable" }, undefined).enabled, false);
    assert.equal(f.p.state().config.modelRouting, undefined);
    assert.deepEqual(
      f.p.state().tasks.map((t) => t.accepted),
      delivery,
    );
  } finally {
    f.close();
  }
});
