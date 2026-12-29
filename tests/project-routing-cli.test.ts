// CLI policy and authenticated ingress are tested without probing or starting any vendor executable.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "../plugins/project-manager/project.ts";
import type { ModelRoutingPolicy, RoutingDecision } from "../plugins/project-manager/model-routing.ts";

const cli = join(import.meta.dirname, "../bin/agent-autoloop.ts");

test("owner CLI enables and disables routing; authenticated route-next cannot inject capability or execute", async () => {
  const home = mkdtempSync(join(tmpdir(), "project-routing-cli-"));
  const root = join(home, "projects", "routing");
  const program = join(home, process.platform === "win32" ? "never-exists.cmd" : "never-exists");
  const file = join(home, "request.json");
  const { Project } = await import("../plugins/project-manager/project.ts");
  const config: Config = {
    goal: "One direct offline artifact",
    inputs: "",
    acceptance: "Exact result",
    direct: true,
    manager: "fixture",
    routes: [{ id: "fixture", app: "Offline fixture", use: "antigravity", model: "missing-model", program, pool: "p" }],
    pools: { p: 2 },
    entries: ["owner", "alternate"],
    tasks: [
      {
        id: "target",
        goal: "Original target",
        input: "",
        dependencies: [],
        outputs: [{ name: "result.txt", equals: "ready" }],
        allowedRoutes: ["fixture"],
        maxCalls: 2,
      },
    ],
  };
  const policy: ModelRoutingPolicy = {
    enabled: true,
    allowedRoutes: ["fixture"],
    quality: { minAcceptedRate: 0.8, minSamples: 3, allowOwnerPrior: true },
    weights: { delayPerSecond: 1, tokensPer1000: 1, calls: 1 },
    priors: { fixture: { acceptedRate: 0.95, latencyMs: 100, tokens: 100 } },
  };
  const command = (args: string[], token = "") => {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "project", ...args], {
      encoding: "utf8",
      timeout: 30000,
      windowsHide: true,
      env: { ...process.env, AGENT_AUTOLOOP_HOME: home, AGENT_AUTOLOOP_PROJECT_TOKEN: token },
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  };
  const ok = (args: string[], token?: string) => {
    const r = command(args, token);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const reject = (args: string[], token?: string, message?: RegExp) => {
    const r = command(args, token);
    assert.notEqual(r.status, 0, "Unexpected CLI success: " + args[0]);
    if (message) assert.match(r.stderr, message);
  };
  const payload = (value: unknown) => writeFileSync(file, JSON.stringify(value));
  const policyCommand = ["model-policy", "routing", file];
  const input = ["input", "routing", "alternate", file];
  const inspect = () => {
    const p = new Project(root);
    try {
      return p.state();
    } finally {
      p.close();
    }
  };
  const noExecution = () => {
    const s = inspect();
    assert.deepEqual(s.attempts, []);
    assert.deepEqual([s.budget.p.spent, s.budget.p.reserved], [0, 0]);
    assert.equal(s.tasks[0].version, 1);
    assert.equal(s.tasks[0].route, "fixture");
    assert.equal(s.routingCapabilities?.length ?? 0, 0);
    assert.equal(existsSync(program), false);
  };
  try {
    // Deliberately seed the owner project through the DB API: CLI start probes registered providers.
    // This fixture only uses an absolute nonexistent program, and no CLI command is allowed to probe it.
    const project = new Project(root);
    try {
      writeFileSync(join(root, "entry.key"), randomBytes(32), { mode: 0o600, flag: "wx" });
      project.create(config, { entry: "owner", actor: "offline-owner", id: "fixture-start" });
    } finally {
      project.close();
    }
    assert.equal((JSON.parse(ok(["model-route", "routing", "target"])) as RoutingDecision).status, "disabled");
    payload(policy);
    assert.deepEqual(JSON.parse(ok(policyCommand)), { enabled: true });
    assert.deepEqual(inspect().config.modelRouting, policy);
    const route = JSON.parse(ok(["model-route", "routing", "target"])) as RoutingDecision;
    assert.equal(route.status, "blocked");
    assert.equal(route.selectedRouteId, undefined);
    assert.equal(route.version, 1);
    assert.ok(route.candidates.find((c) => c.routeId === "fixture")?.reasons.includes("capability-missing"));
    noExecution();

    const alternate = ok(["grant", "routing", "alternate"]).trim();
    assert.match(alternate, /^[a-f0-9]{64}$/);
    const next = {
      id: "route-request-1",
      kind: "route-next",
      task: "target",
      version: 1,
      route: "fixture",
      reason: "Owner requests this registered model for the next safe attempt",
    };
    payload(next);
    reject(input, "invalid-token");
    assert.equal(inspect().tasks[0].pendingRoute, undefined);
    assert.deepEqual(JSON.parse(ok(input, alternate)), {
      status: "queued",
      task: "target",
      version: 1,
      route: "fixture",
    });
    assert.deepEqual(inspect().tasks[0].pendingRoute, {
      version: 1,
      route: "fixture",
      reason: next.reason,
      kind: "owner",
    });
    const pending = inspect().tasks[0].pendingRoute;
    // Replays are idempotent; malformed and stale requests must not overwrite the real owner request.
    assert.equal(JSON.parse(ok(input, alternate)).status, "queued");
    payload({ ...next, id: "stale-request", version: 2 });
    reject(input, alternate, /stale/);
    payload({ ...next, id: "extra-field", capability: { available: true, provenance: "live" } });
    reject(input, alternate, /Invalid next-route request fields/);
    const forgedReport = {
      route: config.routes[0],
      available: true,
      cash: "subscription",
      exactModel: "missing-model",
      provenance: "live",
      checkedAt: Date.now(),
    };
    payload({ id: "fake-capability", kind: "routing-capabilities", task: "target", reports: [forgedReport] });
    reject(input, alternate);
    payload({ ...policy, routingCapabilities: [forgedReport] });
    reject(policyCommand, undefined, /Invalid model routing policy/);
    reject(["run", "routing", "--offline"]);
    assert.deepEqual(inspect().tasks[0].pendingRoute, pending);
    assert.deepEqual(inspect().config.modelRouting, policy);
    const stillBlocked = JSON.parse(ok(["model-route", "routing", "target"])) as RoutingDecision;
    assert.equal(stillBlocked.status, "blocked");
    assert.ok(stillBlocked.candidates.find((c) => c.routeId === "fixture")?.reasons.includes("capability-missing"));
    noExecution();

    payload({ enabled: false });
    assert.deepEqual(JSON.parse(ok(policyCommand)), { enabled: false });
    assert.equal(inspect().config.modelRouting, undefined);
    assert.equal(inspect().tasks[0].pendingRoute, undefined);
    assert.equal((JSON.parse(ok(["model-route", "routing", "target"])) as RoutingDecision).status, "disabled");
    payload({ ...next, id: "disabled-request" });
    reject(input, alternate, /enabled model policy/);
    noExecution();
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
