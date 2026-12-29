import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("only an owner memory policy survives the goal hashes and all named tasks must be in the approved DAG", () => {
  const home = mkdtempSync(join(tmpdir(), "memory-goal-envelope-"));
  const script = join(home, "fake.mjs");
  const stamp = join(home, "launches.txt");
  writeFileSync(
    script,
    [
      "#!/usr/bin/env node",
      'import assert from "node:assert/strict"; import {appendFileSync} from "node:fs"; import {dirname,join} from "node:path"; import {fileURLToPath} from "node:url";',
      'if(process.argv.includes("models")) {console.log("fixture\\tFixture");process.exit(0)}',
      'const req=JSON.parse(process.argv[process.argv.indexOf("-p")+1].split("\\n").at(-1));',
      'assert.equal(process.argv[process.argv.indexOf("--mode")+1],"plan");',
      'assert.deepEqual([...req.requiredMemoryTaskIds].sort(),["a","b"]); assert.equal(req.memorySharing,undefined);',
      'appendFileSync(join(dirname(fileURLToPath(import.meta.url)),"launches.txt"),req.goal+"\\n");',
      'const task=(id,deps)=>({id,goal:id,input:"",dependencies:deps,outputs:[{name:id+".txt",equals:"ok"}],allowedRoutes:["manager"],maxCalls:1,route:"manager",reason:"fixture"});',
      'const plan={tasks:[task("a",[]),task("b",["a"])],pools:{p:3}};',
      'if(req.goal==="missing")plan.tasks=[task("b",[])];',
      'if(req.goal==="inject")plan.memorySharing={enabled:true,readers:{b:{tasks:["a"],source:true}}};',
      'if(req.goal==="task-inject")plan.tasks[1].memorySharing={enabled:true};',
      'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:JSON.stringify(plan),conversation_id:"mock"}}));',
    ].join("\n"),
    { mode: 0o755 },
  );
  const shim = join(home, "fake.cmd");
  writeFileSync(shim, '@"node" "%~dp0\\fake.mjs" %*\r\n');
  const program = process.platform === "win32" ? shim : script;
  const bin = join(import.meta.dirname, "../bin/agent-autoloop.ts");
  const policy = { enabled: true, readers: { b: { tasks: ["a"] } } };
  const owner = (goal: string, memorySharing: unknown = policy) => ({
    goal,
    inputs: "",
    acceptance: "both artifacts pass",
    entry: "owner",
    entries: ["owner"],
    routes: [{ id: "manager", app: "mock", use: "antigravity", program, pool: "p", timeout: 1 }],
    manager: "manager",
    pools: { p: 3 },
    maxTasks: 2,
    maxTaskCalls: 1,
    memorySharing,
  });
  const path = join(home, "envelope.json");
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", bin, "project", ...args], {
      encoding: "utf8",
      env: { ...process.env, AGENT_AUTOLOOP_HOME: home },
    });
  const call = (...args: string[]) => {
    const r = cli(...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const write = (value: unknown) => writeFileSync(path, JSON.stringify(value));
  const prepare = (id: string, goal: string) => {
    write(owner(goal));
    return call("goal-prepare", id, path);
  };
  const count = () => (existsSync(stamp) ? readFileSync(stamp, "utf8").trim().split("\n") : []);
  try {
    for (const invalid of [
      { enabled: false },
      { enabled: true, other: true },
      { enabled: true, readers: { b: { tasks: ["b"] } } },
      { enabled: true, readers: { b: { tasks: ["a"], source: false } } },
      { enabled: true, readers: { b: { tasks: [1] } } },
      { enabled: true, readers: { b: { tasks: ["a", "c"] } } },
      { enabled: true, readers: { b: { tasks: ["a"], path: "forbidden" } } },
    ]) {
      write(owner("invalid", invalid));
      assert.notEqual(cli("goal-prepare", "bad", path).status, 0);
    }
    assert.deepEqual(count(), []);

    write(owner("valid", { enabled: true }));
    const old = call("goal-prepare", "demo", path);
    const ready = prepare("demo", "valid");
    assert.notEqual(ready.authorization, old.authorization);
    assert.deepEqual(ready.memorySharing, policy);
    assert.notEqual(cli("goal-plan", "demo", old.authorization).status, 0);
    assert.deepEqual(count(), []);
    const planned = call("goal-plan", "demo", ready.authorization);
    assert.equal(planned.status, "awaiting-confirmation");
    assert.deepEqual(planned.config.memorySharing, policy);
    assert.equal(existsSync(join(home, "projects", "demo", "project.db")), false);
    const confirm = cli("confirm", "demo", planned.revision);
    assert.equal(confirm.status, 0, confirm.stderr);
    const state = call("status", "demo");
    assert.deepEqual(state.config.memorySharing, policy);
    assert.equal(state.attempts.length, 1);
    assert.equal(state.attempts[0].task, "@plan");
    assert.deepEqual(count(), ["valid"]);
    for (const goal of ["missing", "inject", "task-inject"]) {
      const ready = prepare(goal, goal);
      const rejected = call("goal-plan", goal, ready.authorization);
      assert.equal(rejected.status, "rejected", JSON.stringify(rejected));
      assert.equal(rejected.revision, undefined);
      assert.equal(existsSync(join(home, "projects", goal, "project.db")), false);
    }
    assert.deepEqual(count(), ["valid", "missing", "inject", "task-inject"]);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
