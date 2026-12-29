// Saving a terminal response before losing its worker registration must preserve one incident and one charge.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

const source = { entry: "owner", actor: "owner", id: "start" };
const route = (id: string, pool: string) => ({
  id,
  pool,
  app: "Local fixture",
  use: "command",
  command: [process.execPath, "--version"],
});
const config: Config = {
  goal: "finish a task",
  inputs: "",
  acceptance: "recorded",
  manager: "manager",
  routes: [route("manager", "m"), route("a", "e"), route("b", "e")],
  pools: { m: 1, e: 1 },
  entries: ["owner"],
  tasks: [
    {
      id: "one",
      goal: "deliver",
      input: "",
      dependencies: [],
      outputs: [{ name: "one.txt", equals: "ok" }],
      allowedRoutes: ["a", "b"],
    },
  ],
};
const blocked = {
  blocked: true,
  kind: "permission",
  report: "Access denied",
  tried: "Read source",
  suggest: "Use the alternate route",
};
function save(root: string, run: number, body: unknown) {
  const dir = join(root, "runs", run + "-1");
  mkdirSync(dir, { recursive: true });
  // The complete terminal files are durable, but entry.json is absent.
  writeFileSync(join(dir, "stdout-1.log"), JSON.stringify(body));
  writeFileSync(join(dir, "exit-1"), "0\n");
}
async function scenario(target: string) {
  const root = mkdtempSync(join(tmpdir(), "lost-triage-"));
  const project = new Project(root);
  const runner = scheduler(project, root);
  try {
    project.create(config, source);
    const plan = project.claim()!;
    project.receive(
      plan.run,
      { outcome: "done" },
      { tasks: [{ id: "one", route: "a", reason: "Fixture" }] },
      "started",
    );
    const work = project.claim()!;
    save(root, work.run, blocked);
    await runner.tick();
    await runner.tick();
    let s = project.state();
    assert.equal(s.attempts.length, 2);
    assert.equal(s.attempts[1].status, "done");
    assert.deepEqual([s.budget.e.spent, s.budget.e.reserved], [1, 0]);
    assert.equal(s.incidents.length, 1);
    assert.deepEqual(
      [s.incidents[0].task, s.incidents[0].kind, s.incidents[0].tried, s.incidents[0].suggest],
      ["one", "permission", blocked.tried, blocked.suggest],
    );
    const budget = s.approvals.find((a) => a.task === "@triage" && a.kind === "budget" && !a.decision)!;
    assert.ok(budget);
    project.decide({ ...source, id: "increase" }, budget.id, "increase");
    const triage = project.claim()!;
    assert.equal(triage.task, "@triage");
    save(root, triage.run, {
      task: target,
      action: "reroute",
      route: "b",
      change: "Use available route",
      report: "Route a blocked",
    });
    await runner.tick();
    await runner.tick();
    s = project.state();
    assert.equal(s.attempts.length, 3);
    return s;
  } finally {
    runner.close();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a durable blocked executor response and aggregate triage decision recover through the scheduler exactly once", async () => {
  const s = await scenario("one");
  assert.equal(s.attempts[2].status, "done");
  assert.equal(s.attempts[2].report, "Route a blocked");
  assert.deepEqual([s.budget.m.spent, s.budget.m.reserved], [2, 0]);
  assert.equal(s.incidents[0].status, "resolved");
  assert.equal(s.tasks[0].route, "b");
  assert.equal(s.tasks[0].retry?.change, "Use available route");
  assert.equal(s.tasks[0].problem, undefined);
  // No executor budget remains: route b is selected but not launched a second time.
  assert.deepEqual([s.budget.e.spent, s.budget.e.reserved], [1, 0]);
});
test("an aggregate reply about a task outside the original incident leaves its manager reservation held", async () => {
  const s = await scenario("not-in-incident");
  assert.equal(s.attempts[2].status, "unknown");
  assert.deepEqual([s.budget.m.spent, s.budget.m.reserved], [1, 1]);
  assert.equal(s.incidents[0].status, "triaging");
  assert.equal(s.tasks[0].route, "a");
  assert.equal(s.tasks[0].problem, blocked.report);
});
