import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("same project and entry bridge four answers to one bounded automatic DAG and two confirmations, while manual drafts still work", () => {
  const home = mkdtempSync(join(tmpdir(), "unified-goal-"));
  const script = join(home, "fake.mjs");
  const launches = join(home, "launches.txt");
  writeFileSync(
    script,
    [
      "#!/usr/bin/env node",
      'import {appendFileSync} from "node:fs"; import {dirname,join} from "node:path"; import {fileURLToPath} from "node:url";',
      'if(process.argv.includes("models")) {console.log("fixture\\tFixture");process.exit(0);}',
      'const arg=x=>process.argv[process.argv.indexOf(x)+1]; const packet=JSON.parse(arg("-p").split("\\n").at(-1));',
      'if(arg("--mode")!=="plan")throw Error("planner access must be read-only");',
      'if(packet.goal!=="deliver from four answers"||packet.acceptance!=="two checked files")throw Error("lost original questionnaire");',
      'appendFileSync(join(dirname(fileURLToPath(import.meta.url)),"launches.txt"),"plan\\n");',
      'const task=(id,dependencies)=>({id,goal:id,input:"",dependencies,outputs:[{name:id+".txt",equals:"ok"}],allowedRoutes:["manager"],maxCalls:1,route:"manager",reason:"fixture"});',
      'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"fake",response:JSON.stringify({tasks:[task("a",[]),task("b",["a"])],pools:{p:4}}),usage:{input_tokens:10,output_tokens:20}}}));',
    ].join("\n"),
    { mode: 0o755 },
  );
  const shim = join(home, "fake.cmd");
  writeFileSync(shim, '@"node" "%~dp0\\fake.mjs" %*\r\n');
  const program = process.platform === "win32" ? shim : script;
  const bin = join(import.meta.dirname, "../bin/agent-autoloop.ts");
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
  const reject = (...args: string[]) => assert.notEqual(cli(...args).status, 0);
  const count = () => (existsSync(launches) ? readFileSync(launches, "utf8").trim().split("\n").length : 0);
  const answer = (name: string, field: string, text: string) => {
    const p = join(home, "answer.txt");
    writeFileSync(p, text);
    return call("answer", name, field, p);
  };
  const fill = (name: string) => {
    call("draft", name, "owner");
    answer(name, "goal", "deliver from four answers");
    answer(name, "acceptance", "two checked files");
    answer(name, "manager", "use manager fixture");
    answer(name, "budget", "four pool calls");
  };
  const authorized = {
    routes: [{ id: "manager", app: "fixture", use: "antigravity", program, pool: "p", timeout: 1 }],
    manager: "manager",
    entries: ["owner", "alternate"],
    pools: { p: 4 },
    maxTasks: 2,
    maxTaskCalls: 1,
    finalReview: true,
  };
  const envelope = join(home, "envelope.json");
  writeFileSync(envelope, JSON.stringify(authorized));
  try {
    call("draft", "bridge", "owner");
    reject("goal-prepare", "bridge", envelope);
    fill("bridge");
    const explicit = join(home, "explicit.json");
    writeFileSync(
      explicit,
      JSON.stringify({
        ...authorized,
        entry: "owner",
        goal: "deliver from four answers",
        acceptance: "two checked files",
        inputs: "",
      }),
    );
    assert.equal(call("goal-prepare", "bridge", explicit).status, "awaiting-authorization");
    const original = call("goal-prepare", "bridge", envelope);
    assert.equal(original.status, "awaiting-authorization");
    assert.equal(original.entry, "owner");
    assert.equal(original.goal, "deliver from four answers");
    assert.equal(original.acceptance, "two checked files");
    assert.equal(count(), 0);
    const mismatched = join(home, "wrong.json");
    writeFileSync(mismatched, JSON.stringify({ ...authorized, entry: "alternate" }));
    reject("goal-prepare", "bridge", mismatched);
    writeFileSync(mismatched, JSON.stringify({ ...authorized, goal: "invented owner goal" }));
    reject("goal-prepare", "bridge", mismatched);
    writeFileSync(mismatched, JSON.stringify({ ...authorized, acceptance: "invented acceptance" }));
    reject("goal-prepare", "bridge", mismatched);
    answer("bridge", "budget", "updated owner budget answer");
    reject("goal-plan", "bridge", original.authorization);
    const changed = call("goal-prepare", "bridge", envelope);
    assert.notEqual(changed.authorization, original.authorization);
    answer("bridge", "budget", "four pool calls");
    const reverted = call("goal-prepare", "bridge", envelope);
    assert.notEqual(reverted.authorization, original.authorization);
    assert.notEqual(reverted.authorization, changed.authorization);
    reject("goal-plan", "bridge", changed.authorization);
    assert.equal(count(), 0);
    const planned = call("goal-plan", "bridge", reverted.authorization);
    assert.equal(planned.status, "awaiting-confirmation");
    assert.equal(planned.config.goal, "deliver from four answers");
    assert.equal(planned.config.acceptance, "two checked files");
    assert.deepEqual(
      planned.config.tasks.map((t: { id: string; dependencies: string[] }) => [t.id, t.dependencies]),
      [
        ["a", []],
        ["b", ["a"]],
      ],
    );
    assert.deepEqual(planned.config.routes, authorized.routes);
    assert.equal(count(), 1);
    assert.equal(call("goal-plan", "bridge", reverted.authorization).revision, planned.revision);
    assert.equal(count(), 1);
    reject("confirm", "bridge", reverted.authorization);
    const confirm = cli("confirm", "bridge", planned.revision);
    assert.equal(confirm.status, 0, confirm.stderr);
    const state = call("status", "bridge");
    assert.equal(state.attempts.length, 1);
    assert.equal(state.attempts[0].task, "@plan");
    assert.equal(state.attempts[0].status, "done");
    assert.equal(state.tasks[0].route, "manager");
    assert.equal(state.budget.p.spent, 1);
    assert.equal(count(), 1);

    fill("sealed");
    const sealed = call("goal-prepare", "sealed", envelope);
    const old = call("goal-plan", "sealed", sealed.authorization);
    assert.equal(old.status, "awaiting-confirmation");
    assert.equal(count(), 2);
    answer("sealed", "manager", "different owner choice");
    assert.equal(call("status", "sealed").status, "stale-authorization");
    reject("confirm", "sealed", old.revision);
    reject("goal-plan", "sealed", sealed.authorization);
    reject("goal-prepare", "sealed", envelope);
    assert.equal(count(), 2);

    const manual = join(home, "manual.json");
    const { maxTasks: _, maxTaskCalls: __, ...fixed } = authorized;
    writeFileSync(
      manual,
      JSON.stringify({
        ...fixed,
        goal: "manual",
        inputs: "",
        acceptance: "ok",
        tasks: [{ id: "a", goal: "a", input: "", dependencies: [], outputs: [{ name: "a.txt", equals: "ok" }] }],
      }),
    );
    reject("prepare", "sealed", manual);
    fill("manual");
    const proposal = call("prepare", "manual", manual);
    const manualConfirm = cli("confirm", "manual", proposal.revision);
    assert.equal(manualConfirm.status, 0, manualConfirm.stderr);
    const manualState = call("status", "manual");
    assert.equal(manualState.status, "planning");
    assert.equal(manualState.attempts.length, 0);
    assert.equal(count(), 2);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
