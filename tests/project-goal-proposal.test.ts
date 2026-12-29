import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readApprovedPlanning } from "../plugins/project-manager/goal-proposal.ts";

test("CLI goal planner consumes exactly one authorization, rejects stale hashes, cycles and model-controlled authority, and recovers receipts", async () => {
  const home = mkdtempSync(join(tmpdir(), "goal-proposal-fixture-"));
  const actual = join(home, "runs.txt");
  const script = join(home, "fake.mjs");
  writeFileSync(
    script,
    [
      "#!/usr/bin/env node",
      'import {appendFileSync} from "node:fs";',
      'import {dirname,join} from "node:path"; import {fileURLToPath} from "node:url";',
      "const arg=(name)=>process.argv[process.argv.indexOf(name)+1];",
      'if(process.argv.includes("models")){console.log("fixture\\tFixture model");process.exit(0);}',
      'const request=JSON.parse(arg("-p").split("\\n").at(-1));',
      'if(arg("--mode")!=="plan")throw Error("unexpected edit approval");',
      'appendFileSync(join(dirname(fileURLToPath(import.meta.url)),"runs.txt"),(request.task?"task:"+request.task:request.artifacts?"review":request.goal)+"\\n");',
      'const task=(id,dependencies=[])=>({id,goal:"draft",input:"",dependencies,outputs:[{name:id+".txt",equals:"ok"}],allowedRoutes:["manager"],maxCalls:1,route:"manager",reason:"one bounded call"});',
      'const plan={tasks:[task("a")],pools:{p:3}};',
      'if(request.goal==="dag"&&!request.artifacts) {plan.tasks=[task("a"),task("b",["a"])];plan.pools.p=4;}',
      'if(request.goal==="cycle")plan.tasks=[task("a",["b"]),task("b",["a"])];',
      'if(request.goal==="escape")plan.routes=[{id:"injected",use:"command"}];',
      'if(request.goal==="over")plan.pools.p=99;',
      "await new Promise(r=>setTimeout(r,300));",
      'const payload=request.task ? {artifact:{[request.task+".txt"]:"ok"},report:"task complete"} : request.artifacts ? {pass:true,report:"all accepted"} : plan;',
      'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"fixture",response:JSON.stringify(payload),usage:{input_tokens:10,output_tokens:20}}}));',
    ].join("\n"),
    { mode: 0o755 },
  );
  const shim = join(home, "fake.cmd");
  writeFileSync(shim, '@"node" "%~dp0\\fake.mjs" %*\r\n');
  const program = process.platform === "win32" ? shim : script;
  const cmd = [
    "--disable-warning=ExperimentalWarning",
    join(import.meta.dirname, "../bin/agent-autoloop.ts"),
    "project",
  ];
  const opts = { env: { ...process.env, AGENT_AUTOLOOP_HOME: home }, encoding: "utf8" as const };
  const cli = (...args: string[]) => spawnSync(process.execPath, [...cmd, ...args], opts);
  const call = (...args: string[]) => {
    const result = cli(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const asyncCall = (...args: string[]) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [...cmd, ...args], { env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "",
        err = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (err += c));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out, err }));
    });
  const envelope = (goal: string) => ({
    goal,
    inputs: "",
    acceptance: "deliver a.txt",
    entry: "owner",
    entries: ["owner"],
    manager: "manager",
    maxTasks: 2,
    maxTaskCalls: 1,
    routes: [{ id: "manager", app: "fixture", use: "antigravity", program, pool: "p", timeout: 1 }],
    pools: { p: 4 },
    ...(goal === "dag" && { tokenBudgets: { p: { limit: 150, reserve: 40 } } }),
    finalReview: true,
  });
  const envelopePath = join(home, "owner.json");
  const prepare = (project: string, goal: string) => {
    writeFileSync(envelopePath, JSON.stringify(envelope(goal)));
    return call("goal-prepare", project, envelopePath);
  };
  const count = () => (existsSync(actual) ? readFileSync(actual, "utf8").trim().split("\n") : []);
  const root = (project: string) => join(home, "projects", project);
  try {
    const stale = prepare("valid", "old");
    const current = prepare("valid", "good");
    assert.notEqual(stale.authorization, current.authorization);
    assert.equal(current.status, "awaiting-authorization");
    assert.deepEqual(count(), []);
    assert.notEqual(cli("goal-plan", "valid", stale.authorization).status, 0);
    assert.notEqual(cli("confirm", "valid", current.authorization).status, 0);
    assert.deepEqual(count(), []);
    const concurrent = await Promise.all([
      asyncCall("goal-plan", "valid", current.authorization),
      asyncCall("goal-plan", "valid", current.authorization),
    ]);
    for (const r of concurrent) assert.equal(r.code, 0, r.err);
    const proposal = call("status", "valid");
    assert.equal(proposal.status, "awaiting-confirmation");
    assert.match(proposal.revision, /^[a-f0-9]{64}$/);
    assert.deepEqual(proposal.config.pools, { p: 3 });
    assert.deepEqual(proposal.planningUsage, { input: 10, output: 20 });
    assert.deepEqual(count(), ["good"]);
    assert.equal(existsSync(join(root("valid"), "project.db")), false);
    assert.equal(call("goal-plan", "valid", current.authorization).revision, proposal.revision);
    assert.deepEqual(count(), ["good"]);
    assert.equal(readApprovedPlanning(root("valid"), proposal.revision)?.assignments[0].route, "manager");
    assert.notEqual(cli("confirm", "valid", stale.authorization).status, 0);
    assert.notEqual(cli("prepare", "valid", envelopePath).status, 0);
    for (const goal of ["cycle", "escape", "over"]) {
      const ready = prepare(goal, goal);
      const rejected = call("goal-plan", goal, ready.authorization);
      assert.equal(rejected.status, "rejected", JSON.stringify(rejected));
      assert.equal(call("goal-plan", goal, ready.authorization).status, "rejected");
      assert.equal(existsSync(join(root(goal), "project.db")), false);
    }
    assert.deepEqual(count(), ["good", "cycle", "escape", "over"]);
    const saved = prepare("recover", "recover");
    const draftPath = join(root("recover"), "goal-intake.json");
    const draft = JSON.parse(readFileSync(draftPath, "utf8"));
    writeFileSync(draftPath, JSON.stringify({ ...draft, state: "claimed", at: new Date().toISOString() }));
    assert.equal(call("goal-plan", "recover", saved.authorization).status, "unknown");
    const recovered = join(root("recover"), "goal-planning", "runs", "1-1");
    mkdirSync(recovered, { recursive: true });
    const payload = {
      tasks: [
        {
          id: "a",
          goal: "draft",
          input: "",
          dependencies: [],
          outputs: [{ name: "a.txt", equals: "ok" }],
          allowedRoutes: ["manager"],
          maxCalls: 1,
          route: "manager",
          reason: "bounded",
        },
      ],
      pools: { p: 3 },
    };
    writeFileSync(
      join(recovered, "stdout-1.log"),
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: JSON.stringify(payload),
          usage: { input_tokens: 10, output_tokens: 20 },
        },
      }),
    );
    writeFileSync(join(recovered, "exit-1"), "0");
    assert.equal(call("goal-plan", "recover", saved.authorization).status, "awaiting-confirmation");
    assert.deepEqual(count(), ["good", "cycle", "escape", "over"]);

    const graph = prepare("graph", "dag");
    const candidate = call("goal-plan", "graph", graph.authorization);
    assert.equal(candidate.status, "awaiting-confirmation");
    assert.equal(existsSync(join(root("graph"), "project.db")), false);
    assert.notEqual(cli("run", "graph").status, 0);
    const confirmed = cli("confirm", "graph", candidate.revision);
    assert.equal(confirmed.status, 0, confirmed.stderr);
    const started = call("status", "graph");
    assert.equal(started.status, "working");
    assert.equal(started.attempts.length, 1);
    assert.equal(started.attempts[0].task, "@plan");
    assert.equal(started.attempts[0].status, "done");
    assert.equal(started.budget.p.spent, 1);
    assert.equal(started.budget.p.inputTokens.reported, 10);
    assert.equal(started.budget.p.tokenBudget.spent, 30);
    assert.equal(started.tasks[0].route, "manager");
    assert.notEqual(cli("confirm", "graph", candidate.revision).status, 0);
    for (let i = 0; i < 4 && call("status", "graph").status !== "accepted"; i++) {
      const run = cli("run", "graph");
      assert.equal(run.status, 0, run.stderr);
    }
    const finished = call("status", "graph");
    assert.equal(finished.status, "accepted", JSON.stringify(finished));
    assert.deepEqual(
      finished.attempts.map((a: { task: string }) => a.task),
      ["@plan", "a", "b", "@review"],
    );
    assert.deepEqual(finished.attempts[2].dependencyVersions, { a: 1 });
    assert.equal(finished.budget.p.spent, 4);
    assert.deepEqual(count().slice(-4), ["dag", "task:a", "task:b", "review"]);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
