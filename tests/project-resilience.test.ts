// A lost or ambiguous receipt must not duplicate execution; independent checkouts must not overwrite each other.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";
import { stageContext } from "../plugins/project-manager/context.ts";
import { isolatedCwd } from "../worker/worktree.ts";
import { execFileSync } from "node:child_process";

const source = { entry: "owner", actor: "owner", id: "start" };
const task = { id: "one", goal: "deliver", input: "", dependencies: [], outputs: [{ name: "one.txt", equals: "ok" }] };
const config: Config = {
  goal: "deliver",
  inputs: "",
  acceptance: "ok",
  manager: "a",
  routes: [{ id: "a", app: "A", use: "command", pool: "p", command: ["test"] }],
  pools: { p: 4 },
  entries: ["owner"],
  direct: true,
  tasks: [task],
};
test("terminal failed command log settles an unknown attempt once", async () => {
  const root = mkdtempSync(join(tmpdir(), "project-recovery-"));
  const project = new Project(root);
  const runner = scheduler(project, root);
  try {
    project.create(config, source);
    const run = project.claim()!.run;
    const dir = join(root, "runs", run + "-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "exit-1"), "1");
    writeFileSync(join(dir, "stdout-1.log"), "failed");
    await runner.tick();
    assert.equal(project.state().attempts[0].status, "done");
    assert.equal(project.state().budget.p.spent, 1);
  } finally {
    runner.close();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("direct triage is bounded and can propose a changed retry", () => {
  const root = mkdtempSync(join(tmpdir(), "project-triage-"));
  const project = new Project(root);
  try {
    project.create({ ...config, directTriage: true }, source);
    const first = project.claim()!;
    project.receive(first.run, { outcome: "failed", error: "bad" }, undefined, "started");
    const triage = project.claim()!;
    assert.equal(triage.task, "@triage:one");
    project.receive(
      triage.run,
      { outcome: "done" },
      { retry: true, change: "try exact expected content", report: "fix" },
      "started",
    );
    const retry = project.claim()!;
    assert.equal(retry.task, "one");
    assert.equal(retry.retry?.change, "try exact expected content");
    project.receive(retry.run, { outcome: "failed" }, undefined, "started");
    assert.equal(project.claim(), undefined);
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("large artifacts retain complete indexed content and stable hash", () => {
  const root = mkdtempSync(join(tmpdir(), "project-context-"));
  try {
    const value = "# Heading\n" + "ab".repeat(5000) + "\n# End\nlast";
    const a = stageContext(root, { artifact: value });
    const b = stageContext(root, { artifact: value });
    assert.deepEqual(a, b);
    assert.ok(JSON.stringify(a).length < value.length);
    assert.equal(readFileSync(a.files[0].path, "utf8"), value);
    assert.ok(a.files[0].sections.some((s) => s.heading === "End"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("two isolated worktrees can edit the same file independently", () => {
  const root = mkdtempSync(join(tmpdir(), "worker-isolate-"));
  try {
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    git("init");
    writeFileSync(join(repo, "file.txt"), "base");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
    const a = isolatedCwd(repo, join(root, "runs", "1-1"));
    const b = isolatedCwd(repo, join(root, "runs", "2-1"));
    writeFileSync(join(a, "file.txt"), "a");
    writeFileSync(join(b, "file.txt"), "b");
    assert.equal(readFileSync(join(repo, "file.txt"), "utf8"), "base");
    assert.equal(readFileSync(join(a, "file.txt"), "utf8"), "a");
    assert.equal(isolatedCwd(repo, join(root, "runs", "1-1")), a);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("token reservations account for measured usage and require authorization before overspending", () => {
  const root = mkdtempSync(join(tmpdir(), "project-tokens-"));
  const project = new Project(root);
  try {
    project.create({ ...config, tokenBudgets: { p: { limit: 100, reserve: 60 } }, finalReview: false }, source);
    const first = project.claim()!;
    project.receive(
      first.run,
      { outcome: "done", usage: { input: 30, output: 30, cached: 10, cost: 0 } },
      { artifact: { "one.txt": "ok" } },
      "started",
    );
    project.update({ ...source, id: "redo" }, "one", 1, {
      goal: "redo",
      outputs: task.outputs,
      regenerate: ["one.txt"],
    });
    assert.equal(project.claim(), undefined);
    const approval = project.state().approvals.find((a) => a.kind === "budget" && !a.decision)!;
    assert.equal(project.state().budget.p.tokenBudget?.spent, 60);
    project.decide({ ...source, id: "increase" }, approval.id, "increase");
    assert.ok(project.claim());
    assert.equal(project.state().budget.p.tokenBudget?.reserved, 60);
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtime split rejects cycles and changed dependencies invalidate accepted output", () => {
  const root = mkdtempSync(join(tmpdir(), "project-graph-"));
  const project = new Project(root);
  try {
    project.create({ ...config, direct: false, pools: { p: 8 } }, source);
    const plan = project.claim()!;
    project.receive(plan.run, { outcome: "done" }, { tasks: [{ id: "one", route: "a", reason: "fixture" }] });
    const first = project.claim()!;
    project.receive(first.run, { outcome: "done" }, { artifact: { "one.txt": "ok" } });
    const two = { ...task, id: "two", dependencies: ["one"], outputs: [{ name: "two.txt", equals: "ok" }] };
    project.addTask({ ...source, id: "add" }, two, "a");
    assert.throws(() =>
      project.update({ ...source, id: "cycle" }, "one", 1, {
        goal: "bad graph",
        outputs: task.outputs,
        dependencies: ["two"],
      }),
    );
    const second = project.claim()!;
    project.receive(second.run, { outcome: "done" }, { artifact: { "two.txt": "ok" } });
    project.update({ ...source, id: "remove-dep" }, "two", 1, {
      goal: "change graph",
      outputs: two.outputs,
      dependencies: [],
    });
    assert.equal(project.claim()?.task, "two");
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("long tool-disabled WorkBuddy prompt travels intact through stdin rather than the argument list", async () => {
  const { spawnSync } = await import("node:child_process");
  const { default: adapter } = await import("../plugins/workbuddy/agent.ts");
  const root = mkdtempSync(join(tmpdir(), "workbuddy-stdin-"));
  try {
    const fake = join(root, "cli.mjs");
    writeFileSync(
      fake,
      'import { readFileSync } from "node:fs"; console.log(JSON.stringify({ input: readFileSync(0, "utf8"), args: process.argv.slice(2) }));',
    );
    const prompt = "第一行\n" + "ab".repeat(20000) + "\nLAST";
    const command = adapter.command({
      prompt,
      cwd: root,
      folder: root,
      contextFile: join(root, "context.json"),
      session: "test",
      resume: null,
      model: "hy4flash-free",
      program: fake,
      access: "read",
    });
    const result = spawnSync(command[0], command.slice(1), { cwd: root, encoding: "utf8", timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    const response = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
    assert.equal(response.input, prompt);
    assert.equal(response.args[response.args.indexOf("--tools") + 1], "");
    assert.ok(!response.args.includes(prompt));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pausing triage budget does not repeatedly ask the owner for the same increase", () => {
  const root = mkdtempSync(join(tmpdir(), "project-triage-pause-"));
  const project = new Project(root);
  try {
    project.create({ ...config, directTriage: true, pools: { p: 1 } }, source);
    const first = project.claim()!;
    project.receive(first.run, { outcome: "failed", error: "bad" }, undefined, "started");
    assert.equal(project.claim(), undefined);
    const budget = project.state().approvals.find((a) => a.task === "@triage:one" && !a.decision)!;
    project.decide({ ...source, id: "pause" }, budget.id, "pause");
    assert.equal(project.claim(), undefined);
    assert.equal(project.state().approvals.filter((a) => a.task === "@triage:one").length, 1);
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});
