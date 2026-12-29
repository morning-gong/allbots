// Owner-authorized routing must select the real next CLI invocation, not mutate an already running attempt.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../plugins/project-manager/project.ts";
import type { RoutingCapability, RoutingDecision } from "../plugins/project-manager/model-routing.ts";

const home = mkdtempSync(join(tmpdir(), "routing-e2e-home-"));
process.env.AGENT_AUTOLOOP_HOME = home;
const { Project } = await import("../plugins/project-manager/project.ts");
const { scheduler } = await import("../plugins/project-manager/run.ts");
after(() => rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const owner = { entry: "owner", actor: "offline-owner", id: "start" };
const offline = { allowOfflineFixture: true as const };
function fake(area: string) {
  const path = join(area, "fake-routing.mjs");
  writeFileSync(
    path,
    [
      "#!/usr/bin/env node",
      'import assert from "node:assert/strict";',
      'import {existsSync,writeFileSync} from "node:fs";',
      'import {dirname,join} from "node:path";',
      'import {fileURLToPath} from "node:url";',
      'import {setTimeout as delay} from "node:timers/promises";',
      "const here=dirname(fileURLToPath(import.meta.url)),arg=name=>process.argv.includes(name)?process.argv[process.argv.indexOf(name)+1]:undefined;",
      'const abort=()=>{if(existsSync(join(here,"abort.fixture")))throw Error("Fixture aborted")};abort();',
      'const raw=arg("-p"),packet=JSON.parse(raw.split("\\n").at(-1));',
      'const p=Array.isArray(packet.files)&&Object.hasOwn(packet,"data")?packet.data:packet;assert.notEqual(p.format,"allbots-context-v1","Fixture contract should remain short");',
      'const planning=Array.isArray(p.routes)&&!p.task,task=p.task??(planning?"plan":undefined);assert.ok(task);',
      'const model=arg("--model"),effort=arg("--effort");assert.equal(arg("--mode"),"plan");',
      'const wait=async(name)=>{const end=Date.now()+60000;while(!existsSync(join(here,name))&&Date.now()<end){abort();await delay(80)}abort();assert.ok(existsSync(join(here,name)),"Missing "+name)};',
      "let result,usage;",
      'if(planning){assert.equal(model,"planner-fixture");assert.equal(effort,undefined);writeFileSync(join(here,"plan.entered"),String(process.pid),{flag:"wx"});result={tasks:["alpha","beta"].map(id=>({id,route:"strong",reason:"Planner nominal assignment; owner routing may choose an eligible next attempt"})),report:"Two independent tasks"};usage={input_tokens:5,output_tokens:3,cache_read_tokens:1}}',
      'else{assert.ok(task==="alpha"||task==="beta");assert.equal(p.version,1);assert.equal(p.outputs[0].name,task+".txt");assert.ok(raw.includes("ready "+task));',
      'const fast=model==="fast-fixture";assert.equal(model,fast?"fast-fixture":"strong-fixture");assert.equal(effort,fast?"low":"high");',
      'const stamp=task+"-"+(fast?"fast":"strong");',
      'writeFileSync(join(here,stamp+".entered"),JSON.stringify({pid:process.pid,task,version:p.version,model,effort,output:p.outputs[0].name,goal:p.goal}),{flag:"wx"});',
      'console.log(JSON.stringify({event:"start",conversation_id:"fixture-"+stamp}));',
      'if(task==="alpha"&&fast){await wait("alpha-fast.fail");console.log(JSON.stringify({event:"result",result:{status:"ERROR",conversation_id:"fixture-"+stamp,error:"Fixture adapter transport failure",usage:{input_tokens:7}}}));process.exit(0)}',
      'if(task==="beta"){assert.ok(fast,"Accepted original beta may never be re-launched on strong");await wait("beta-fast.release");usage={input_tokens:20,output_tokens:10,cache_read_tokens:2};}',
      'else{assert.ok(!fast);await wait("alpha-strong.release");usage={input_tokens:40,output_tokens:30,cache_read_tokens:5};}',
      'result={artifact:{[task+".txt"]:"ready "+task},report:"Verified exact original contract"};}',
      'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"fixture-"+(planning?"plan":task+"-"+(model==="fast-fixture"?"fast":"strong")),response:JSON.stringify(result),usage}}));',
    ].join("\n"),
    { mode: 0o755 },
  );
  if (process.platform !== "win32") return path;
  const shim = join(area, "fake-routing.cmd");
  writeFileSync(shim, '@"node" "%~dp0\\fake-routing.mjs" %*\r\n');
  return shim;
}
function config(program: string): Config {
  return {
    goal: "Two independent exact text outputs",
    inputs: "",
    acceptance: "Each accepted artifact equals its ready marker",
    manager: "manager",
    routes: [
      {
        id: "manager",
        app: "Offline fixture planner",
        use: "antigravity",
        model: "planner-fixture",
        program,
        pool: "m",
      },
      {
        id: "fast",
        app: "Offline fixture fast",
        use: "antigravity",
        model: "fast-fixture",
        effort: "low",
        program,
        pool: "f",
      },
      {
        id: "strong",
        app: "Offline fixture strong",
        use: "antigravity",
        model: "strong-fixture",
        effort: "high",
        program,
        pool: "s",
      },
    ],
    // A third fast call still fits after the first failure. Strong selection must not be forced just by exhaustion.
    pools: { m: 1, f: 3, s: 1 },
    tokenBudgets: { m: { limit: 100, reserve: 50 }, f: { limit: 360, reserve: 100 }, s: { limit: 150, reserve: 100 } },
    entries: ["owner"],
    maxConcurrent: 2,
    modelRouting: {
      enabled: true,
      allowedRoutes: ["fast", "strong"],
      quality: { minAcceptedRate: 0.8, minSamples: 3, allowOwnerPrior: true },
      weights: { delayPerSecond: 1, tokensPer1000: 1, calls: 1 },
      priors: {
        fast: { acceptedRate: 0.95, latencyMs: 100, tokens: 120 },
        strong: { acceptedRate: 0.99, latencyMs: 5000, tokens: 150 },
      },
    },
    tasks: ["alpha", "beta"].map((id) => ({
      id,
      goal: "Deliver original " + id,
      input: "",
      dependencies: [],
      outputs: [{ name: id + ".txt", equals: "ready " + id }],
      allowedRoutes: ["fast", "strong"],
      maxCalls: 2,
    })),
  };
}
function reports(c: Config): RoutingCapability[] {
  return c.routes
    .filter((r) => r.id !== "manager")
    .map((route) => ({
      route: { ...route },
      available: true,
      cash: "subscription",
      provenance: "offline-fixture",
      checkedAt: Date.now(),
      exactModel: route.model,
      exactEffort: route.effort,
    }));
}
function configure(project: InstanceType<typeof Project>, area: string) {
  const c = config(fake(area));
  project.create(c, owner);
  const receipt = project.registerRoutingCapabilities({ ...owner, id: "offline-test-capabilities" }, reports(c));
  assert.equal(receipt.count, 2);
  return c;
}
function marker(area: string, name: string) {
  return JSON.parse(readFileSync(join(area, name + ".entered"), "utf8")) as {
    pid: number;
    task: string;
    version: number;
    model: string;
    effort: string;
    output: string;
    goal: string;
  };
}

test("offline capability reports never authorize an ordinary executor claim", async () => {
  const area = mkdtempSync(join(tmpdir(), "routing-e2e-gate-"));
  const project = new Project(join(area, "project"));
  try {
    configure(project, area);
    const plan = project.claim()!;
    assert.equal(plan.task, "@plan");
    assert.equal(plan.route.id, "manager");
    project.receive(
      plan.run,
      { outcome: "done" },
      {
        tasks: ["alpha", "beta"].map((id) => ({ id, route: "strong", reason: "registered nominal route" })),
        report: "fixture plan",
      },
      "started",
    );
    const ordinary = project.routing("alpha");
    assert.equal(ordinary.status, "blocked");
    const ordinaryExecutors = ordinary.candidates.filter((c) => ["fast", "strong"].includes(c.routeId));
    assert.equal(ordinaryExecutors.length, 2);
    assert.ok(ordinaryExecutors.every((c) => c.reasons.includes("offline-only")));
    const explicit = project.routing("alpha", offline);
    assert.equal(explicit.selectedRouteId, "fast");
    assert.equal(explicit.candidates.find((c) => c.routeId === "fast")?.quality.source, "owner-prior");
    assert.equal(explicit.candidates.find((c) => c.routeId === "fast")?.budget?.tokens?.nextReservation, 120);
    assert.equal(explicit.candidates.find((c) => c.routeId === "fast")?.capability?.provenance, "offline-fixture");
    assert.equal(project.claim(), undefined);
    assert.equal(project.state().attempts.length, 1);
    assert.equal(readdirSync(area).filter((f) => f.endsWith(".entered")).length, 0);
  } finally {
    project.close();
    await rm(area, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("actual fast failure changes only its next attempt to strong, with exact model flags and reserved accounting", async () => {
  const area = mkdtempSync(join(tmpdir(), "routing-e2e-live-"));
  const root = join(area, "project"),
    project = new Project(root);
  const runner = scheduler(project, root, undefined, undefined, offline);
  let adaptation: RoutingDecision | undefined;
  const receive = project.receive.bind(project);
  // Observe the committed pre-claim decision before the same scheduler tick consumes its pending route.
  // The wrapper forwards the actual receipt unchanged; it never injects samples or changes state.
  project.receive = (...args) => {
    const result = receive(...args);
    const state = project.state(),
      a = state.attempts.find((a) => a.run === args[0]);
    if (a?.task === "alpha" && a.route.id === "fast" && a.result?.outcome === "failed")
      adaptation = state.tasks.find((t) => t.id === "alpha")?.routing;
    return result;
  };
  try {
    configure(project, area);
    const tickUntil = async (ready: () => boolean) => {
      const end = Date.now() + 60000;
      while (!ready() && Date.now() < end) {
        await runner.tick();
        const state = project.state();
        const wrong = state.attempts.find(
          (a) =>
            (a.task === "beta" && a.route.id !== "fast") ||
            (!existsSync(join(area, "alpha-fast.fail")) && a.task === "alpha" && a.route.id !== "fast") ||
            (a.status === "done" && a.result?.outcome !== "done" && !(a.task === "alpha" && a.route.id === "fast")),
        );
        if (wrong) {
          const stderr = join(root, "runs", wrong.run + "-1", "stderr-1.log");
          throw Error(
            JSON.stringify({
              task: wrong.task,
              route: wrong.route.id,
              status: wrong.status,
              error: wrong.result?.error,
              stderr: existsSync(stderr) ? readFileSync(stderr, "utf8") : "",
            }),
          );
        }
        await delay(80);
      }
      assert.ok(
        ready(),
        JSON.stringify({
          attempts: project.state().attempts.map((a) => ({
            run: a.run,
            task: a.task,
            route: a.route.id,
            status: a.status,
            result: a.result?.outcome,
            error: a.result?.error,
          })),
          tasks: project.state().tasks.map((t) => ({
            id: t.id,
            version: t.version,
            route: t.route,
            problem: t.problem,
            pendingRoute: t.pendingRoute,
          })),
          approvals: project.state().approvals,
          markers: readdirSync(area).filter((f) => f.endsWith(".entered")),
        }),
      );
    };
    await tickUntil(() => ["alpha-fast", "beta-fast"].every((name) => existsSync(join(area, name + ".entered"))));
    const initial = project.state();
    assert.equal(runner.queue().active, 2);
    const alpha = initial.attempts.find((a) => a.task === "alpha")!,
      beta = initial.attempts.find((a) => a.task === "beta")!;
    assert.deepEqual([alpha.route.id, beta.route.id], ["fast", "fast"]);
    assert.equal(alpha.routing?.selectedRouteId, "fast");
    assert.equal(alpha.routing?.candidates.find((c) => c.routeId === "fast")?.quality.source, "owner-prior");
    assert.equal(alpha.routingFixture, true);
    assert.equal(alpha.tokenReservation, 120);
    assert.equal(alpha.status, "reserved");
    assert.equal(beta.status, "reserved");
    assert.deepEqual([marker(area, "alpha-fast").model, marker(area, "beta-fast").effort], ["fast-fixture", "low"]);
    assert.deepEqual([initial.budget.f.reserved, initial.budget.f.tokenBudget?.reserved], [2, 240]);
    assert.deepEqual([initial.budget.s.spent, initial.budget.s.reserved], [0, 0]);

    const queued = project.requestRoute(
      { ...owner, id: "beta-next-model" },
      "beta",
      1,
      "strong",
      "Owner requests stronger only for a possible next attempt",
    );
    assert.equal(queued.status, "queued");
    assert.equal(project.state().tasks.find((t) => t.id === "beta")?.pendingRoute?.route, "strong");
    assert.equal(project.state().tasks.find((t) => t.id === "beta")?.route, "fast");
    const unchanged = project.state().attempts.find((a) => a.run === beta.run)!;
    assert.deepEqual(unchanged.route, beta.route);
    assert.equal(unchanged.status, "reserved");
    assert.equal(project.state().attempts.length, 3);
    assert.equal(project.routing("beta", offline).status, "blocked");

    writeFileSync(join(area, "alpha-fast.fail"), "authoritative fixture provider failure");
    await tickUntil(() => existsSync(join(area, "alpha-strong.entered")));
    const middle = project.state(),
      oldAlpha = middle.attempts.find((a) => a.run === alpha.run)!,
      newAlpha = middle.attempts.find((a) => a.task === "alpha" && a.run !== alpha.run)!;
    assert.equal(oldAlpha.status, "done");
    assert.equal(oldAlpha.result?.outcome, "failed");
    assert.equal(oldAlpha.result?.usage?.input, 7);
    assert.equal(oldAlpha.result?.usage?.output, undefined);
    assert.equal(oldAlpha.route.id, "fast");
    assert.equal(newAlpha.status, "reserved");
    assert.equal(newAlpha.route.id, "strong");
    assert.equal(newAlpha.routing?.selectedRouteId, "strong");
    assert.equal(adaptation?.selectedRouteId, "strong");
    const priorFast = adaptation?.candidates.find((c) => c.routeId === "fast");
    assert.ok(priorFast?.reasons.includes("quality-floor"));
    assert.equal(priorFast?.quality.failed, 1);
    assert.ok(!priorFast?.reasons.includes("pool-calls"));
    assert.equal(newAlpha.routingBasis?.selectedRouteId, "strong");
    const persistedFast = newAlpha.routingBasis?.candidates.find((c) => c.routeId === "fast");
    assert.ok(persistedFast?.reasons.includes("quality-floor"));
    assert.equal(persistedFast?.quality.failed, 1);
    assert.ok(!persistedFast?.reasons.includes("pool-calls"));
    assert.ok(!persistedFast?.reasons.includes("locked-route"));
    assert.ok(newAlpha.reason.includes("Definitive terminal technical failure in run " + alpha.run));
    assert.ok(newAlpha.reason.includes("verified next-route recommendation strong"));
    assert.ok(newAlpha.routing?.candidates.find((c) => c.routeId === "fast")?.reasons.includes("locked-route"));
    assert.equal(newAlpha.routingFixture, true);
    assert.equal(newAlpha.tokenReservation, 150);
    assert.equal(newAlpha.version, alpha.version);
    const launched = marker(area, "alpha-strong");
    assert.deepEqual(
      [launched.model, launched.effort, launched.task, launched.version, launched.output],
      ["strong-fixture", "high", "alpha", 1, "alpha.txt"],
    );
    assert.deepEqual(middle.attempts.find((a) => a.run === beta.run)?.route, beta.route);
    assert.equal(middle.attempts.find((a) => a.run === beta.run)?.status, "reserved");
    assert.equal(runner.queue().active, 2);
    assert.deepEqual(
      [
        middle.budget.f.spent,
        middle.budget.f.reserved,
        middle.budget.f.tokenBudget?.spent,
        middle.budget.f.tokenBudget?.reserved,
      ],
      [1, 1, 120, 120],
    );
    assert.equal(middle.budget.f.limit - middle.budget.f.spent - middle.budget.f.reserved, 1);
    assert.deepEqual(
      [middle.budget.s.spent, middle.budget.s.reserved, middle.budget.s.tokenBudget?.reserved],
      [0, 1, 150],
    );

    writeFileSync(join(area, "alpha-strong.release"), "allow verified replacement to finish");
    await tickUntil(() => !!project.state().tasks.find((t) => t.id === "alpha")?.accepted);
    assert.equal(project.state().attempts.find((a) => a.run === beta.run)?.status, "reserved");
    writeFileSync(join(area, "beta-fast.release"), "allow original worker to finish unchanged");
    await tickUntil(() => project.state().status === "accepted");
    await runner.tick();
    await runner.tick();
    const done = project.state();
    assert.deepEqual(done.delivery, { "alpha.txt": "ready alpha", "beta.txt": "ready beta" });
    assert.deepEqual(
      done.tasks.map((t) => [t.id, t.version]),
      [
        ["alpha", 1],
        ["beta", 1],
      ],
    );
    assert.equal(done.tasks.find((t) => t.id === "beta")?.pendingRoute, undefined);
    assert.equal(done.attempts.length, 4);
    const acceptedAlpha = done.attempts.find((a) => a.run === newAlpha.run)!;
    assert.deepEqual(acceptedAlpha.routingBasis, newAlpha.routingBasis);
    assert.deepEqual(acceptedAlpha.routing, newAlpha.routing);
    assert.equal(acceptedAlpha.reason, newAlpha.reason);
    assert.equal(done.attempts.find((a) => a.run === alpha.run)?.routingBasis, undefined);
    assert.deepEqual(
      done.attempts.map((a) => [a.task, a.route.id]),
      [
        ["@plan", "manager"],
        ["alpha", "fast"],
        ["beta", "fast"],
        ["alpha", "strong"],
      ],
    );
    assert.deepEqual([done.budget.m.spent, done.budget.f.spent, done.budget.s.spent], [1, 2, 1]);
    assert.deepEqual([done.budget.f.tokenBudget?.spent, done.budget.s.tokenBudget?.spent], [150, 70]);
    assert.deepEqual(
      [
        done.budget.f.reserved,
        done.budget.s.reserved,
        done.budget.f.tokenBudget?.reserved,
        done.budget.s.tokenBudget?.reserved,
      ],
      [0, 0, 0, 0],
    );
    assert.equal(existsSync(join(area, "beta-strong.entered")), false);
    assert.equal(project.claim(offline), undefined);
  } finally {
    writeFileSync(join(area, "abort.fixture"), "1");
    await delay(220);
    runner.close();
    project.close();
    await delay(120);
    await rm(area, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
