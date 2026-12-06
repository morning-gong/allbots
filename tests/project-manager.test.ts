// A lost receipt followed by an update and restart must preserve work and must not spend on the same attempt twice.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Project } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";
import { summarize } from "../plugins/project-manager/summary.ts";

test("concurrent reservations, lost receipt, task-scoped revision, and approval survive a restart", () => {
  const root = mkdtempSync(join(tmpdir(), "autoloop-project-"));
  try {
    let project = new Project(root);
    const routes = [
      { id: "a", app: "App A", model: "model-a", use: "command", command: ["test"], pool: "shared" },
      { id: "b", app: "App B", model: "model-b", use: "command", command: ["test"], pool: "shared" },
    ];
    const file = (name: string, contains: string[]) => ({ name, contains });
    const task = (id: string, outputs: ReturnType<typeof file>[]) => ({
      id,
      goal: id,
      input: "facts",
      dependencies: [],
      outputs,
    });
    const config = {
      goal: "Deliver a pair",
      inputs: "facts",
      acceptance: "Three files pass their checks",
      manager: "b",
      routes,
      pools: { shared: 3 },
      entries: ["a", "b"],
      tasks: [
        task("one", [file("keep.txt", ["stable"]), file("change.txt", ["old"])]),
        task("two", [file("other.txt", ["ready"])]),
      ],
    };
    project.create(config, { entry: "a", actor: "owner", id: "start" });
    const plan = project.claim()!;
    assert.equal(plan.route.id, "b");
    project.receive(
      plan.run,
      { outcome: "done", session: "manager" },
      {
        tasks: [
          { id: "one", route: "a", reason: "first skill" },
          { id: "two", route: "b", reason: "second skill" },
        ],
      },
    );
    const one = project.claim()!;
    const two = project.claim()!;
    assert.equal(project.claim(), undefined);
    assert.equal(project.state().budget.shared.reserved, 2);

    // The provider returned its artifact, but the worker's settlement was lost.
    const receipt = { artifact: { "keep.txt": "stable", "change.txt": "old" } };
    const result = { outcome: "done" as const, session: "one-session" };
    project.update({ entry: "b", actor: "owner", id: "revise" }, "one", 1, {
      goal: "Revise just the second file",
      outputs: [file("keep.txt", ["stable"]), file("change.txt", ["new"])],
    });
    project.close();

    project = new Project(root);
    project.receive(one.run, result, receipt);
    project.receive(one.run, result, receipt);
    assert.equal(project.claim(), undefined);
    const budget = project.state().approvals.find((item) => item.kind === "budget")!;
    assert.equal(budget.task, "one");
    project.decide({ entry: "b", actor: "owner", id: "approve" }, budget.id, "increase");
    project.receive(two.run, { outcome: "done" }, { artifact: { "other.txt": "ready" } });
    const delta = project.claim()!;
    assert.equal(delta.task, "one");
    assert.equal(delta.version, 2);
    assert.deepEqual(
      delta.outputs.map((output) => output.name),
      ["change.txt"],
    );
    project.receive(delta.run, { outcome: "done" }, { artifact: { "change.txt": "new" } });
    assert.equal(project.state().status, "accepted");
    assert.deepEqual(project.state().delivery, { "keep.txt": "stable", "change.txt": "new", "other.txt": "ready" });
    assert.equal(project.state().attempts.length, 4);
    project.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unconfirmed attempt occupies its reservation until the owner checks the original session", () => {
  const root = mkdtempSync(join(tmpdir(), "autoloop-uncertain-"));
  const project = new Project(root);
  const source = { entry: "a", actor: "owner", id: "start" };
  try {
    project.create(
      {
        goal: "Deliver a file",
        inputs: "",
        acceptance: "contains pass",
        manager: "a",
        entries: ["a"],
        routes: [{ id: "a", app: "A", use: "command", command: ["test"], pool: "shared" }],
        direct: true,
        pools: { shared: 1 },
        tasks: [
          {
            id: "task",
            goal: "Write the file",
            input: "facts",
            dependencies: [],
            outputs: [{ name: "file.txt", contains: ["pass"] }],
          },
        ],
      },
      source,
    );
    const claimed = project.claim()!;
    project.recover([]);
    assert.equal(project.state().attempts[0].status, "unknown");
    assert.equal(project.state().budget.shared.reserved, 1);
    assert.equal(project.claim(), undefined);
    assert.throws(() =>
      project.receive(
        claimed.run,
        { outcome: "done", session: "original" },
        { artifact: { "file.txt": "pass" } },
        "started",
        { source: { ...source, entry: "untrusted" }, evidence: "original app log" },
      ),
    );
    project.receive(
      claimed.run,
      { outcome: "done", session: "original" },
      { artifact: { "file.txt": "pass" } },
      "started",
      { source: { ...source, id: "recover" }, evidence: "checked the original app log" },
    );
    assert.equal(project.state().status, "accepted");
    assert.equal(project.state().budget.shared.spent, 1);
    assert.equal(project.state().budget.shared.reserved, 0);
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an explicit regeneration invalidates late artifacts even when the mechanical checks stay the same", () => {
  const root = mkdtempSync(join(tmpdir(), "autoloop-regenerate-"));
  const project = new Project(root);
  const source = { entry: "a", actor: "owner", id: "start" };
  try {
    const outputs = [{ name: "file.txt", contains: ["pass"] }];
    project.create(
      {
        goal: "Deliver a file",
        inputs: "",
        acceptance: "contains pass",
        manager: "a",
        entries: ["a"],
        routes: [{ id: "a", app: "A", use: "command", command: ["test"], pool: "shared" }],
        direct: true,
        pools: { shared: 2 },
        tasks: [{ id: "task", goal: "Write the file", input: "facts", dependencies: [], outputs }],
      },
      source,
    );
    const old = project.claim()!;
    project.update({ ...source, id: "regenerate" }, "task", 1, {
      goal: "Replace tone and new context",
      input: "updated facts",
      outputs,
      regenerate: ["file.txt"],
    });
    project.receive(old.run, { outcome: "done" }, { artifact: { "file.txt": "pass, old tone" } });
    const next = project.claim()!;
    assert.equal(next.version, 2);
    assert.equal(JSON.parse(next.input).input, "updated facts");
    assert.equal(next.outputs[0].name, "file.txt");
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a terminal CLI log recovers a reserved run when its worker entry is missing", async () => {
  const root = mkdtempSync(join(tmpdir(), "autoloop-cli-log-"));
  const project = new Project(root);
  const runner = scheduler(project, root);
  try {
    project.create(
      {
        goal: "Deliver one text file",
        inputs: "facts",
        acceptance: "pass",
        manager: "a",
        routes: [{ id: "a", app: "Antigravity", use: "antigravity", pool: "shared" }],
        pools: { shared: 1 },
        entries: ["a"],
        direct: true,
        tasks: [
          {
            id: "task",
            goal: "Write one text file",
            input: "facts",
            dependencies: [],
            outputs: [{ name: "output.txt", firstLine: "pass" }],
          },
        ],
      },
      { entry: "a", actor: "owner", id: "start" },
    );
    const run = project.claim()!.run;
    const runDir = join(root, "runs", run + "-1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "stdout-1.log"),
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          conversation_id: "original-session",
          response: JSON.stringify({ artifact: { "output.txt": "pass\nRecovered result." } }),
          usage: { input_tokens: 5, output_tokens: 2 },
        },
      }) + "\n",
    );
    assert.equal(await runner.tick(), true);
    const state = project.state();
    assert.equal(state.status, "accepted");
    assert.equal(state.attempts.length, 1);
    assert.equal(state.attempts[0].result?.session, "original-session");
    assert.deepEqual(state.delivery, { "output.txt": "pass\nRecovered result." });
    assert.equal(state.budget.shared.spent, 1);
  } finally {
    runner.close();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function tickUntil(runner: ReturnType<typeof scheduler>, ready: () => boolean) {
  const deadline = Date.now() + 20_000;
  while (!ready() && Date.now() < deadline) {
    await runner.tick();
    await setTimeout(100);
  }
  assert.ok(ready(), "scheduler did not reach the expected state");
}

test("an undeliverable receipt does not occupy an execution slot or replay its model launch", async () => {
  const root = mkdtempSync(join(tmpdir(), "autoloop-receipt-queue-"));
  const launches = join(root, "launches.log");
  const program = join(root, "agent.mjs");
  const project = new Project(root);
  let failingReceipts = 0;
  let release = false;
  let now = Date.now();
  const runner = scheduler(
    project,
    root,
    (run) => {
      if (run === 2 && !release) {
        failingReceipts++;
        throw new Error("injected settlement delay");
      }
    },
    () => now,
  );
  try {
    writeFileSync(
      program,
      [
        'import { appendFileSync } from "node:fs";',
        'const input = JSON.parse(process.argv[3].trim().split("\\n").at(-1));',
        'const tasks = ["first", "second", "third"];',
        'appendFileSync(process.argv[2], (input.task ?? "plan") + "\\n");',
        'console.log(JSON.stringify(input.task ? { artifact: { [input.task + ".txt"]: "ready" } } :',
        '  { tasks: tasks.map((id) => ({ id, route: "a", reason: "fixture" })) }));',
      ].join("\n"),
    );
    project.create(
      {
        goal: "Deliver three files",
        inputs: "",
        acceptance: "Each file says ready",
        manager: "a",
        routes: [
          {
            id: "a",
            app: "Fixture",
            use: "command",
            command: [process.execPath, program, launches, "{prompt}"],
            pool: "shared",
          },
        ],
        pools: { shared: 4 },
        entries: ["a"],
        tasks: ["first", "second", "third"].map((id) => ({
          id,
          goal: id,
          input: "",
          dependencies: [],
          outputs: [{ name: id + ".txt", equals: "ready" }],
        })),
      },
      { entry: "a", actor: "owner", id: "start" },
    );
    await tickUntil(runner, () => runner.queue().receipts === 1 && project.state().tasks[2].accepted !== undefined);
    assert.equal(project.state().tasks[0].accepted, undefined);
    assert.equal(failingReceipts, 1);
    const waiting = summarize(project.state(), root).waits.find((item) => item.task === "first");
    assert.equal(waiting?.reason, "receipt");
    assert.ok(waiting?.nextCheckAt);
    assert.equal(runner.queue().active, 0);
    release = true;
    now += 16_000;
    await tickUntil(runner, () => project.state().status === "accepted");
    const actual = readFileSync(launches, "utf8").trim().split("\n").sort();
    assert.deepEqual(actual, ["first", "plan", "second", "third"]);
    assert.equal(project.state().budget.shared.spent, 4);
  } finally {
    runner.close();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a model launch that exceeds its deadline stops and remains a single attempt", async () => {
  const root = mkdtempSync(join(tmpdir(), "autoloop-timeout-"));
  const project = new Project(root);
  let now = Date.now();
  const runner = scheduler(project, root, undefined, () => now);
  try {
    const program = join(root, "agent.mjs");
    writeFileSync(program, "setInterval(() => {}, 1000);");
    project.create(
      {
        goal: "Deliver one file",
        inputs: "",
        acceptance: "ready",
        manager: "a",
        direct: true,
        routes: [
          { id: "a", app: "Fixture", use: "command", command: [process.execPath, program], pool: "shared", timeout: 1 },
        ],
        pools: { shared: 2 },
        entries: ["a"],
        tasks: [
          {
            id: "task",
            goal: "Write a file",
            input: "",
            dependencies: [],
            outputs: [{ name: "file.txt", equals: "ready" }],
          },
        ],
      },
      { entry: "a", actor: "owner", id: "start" },
    );
    await runner.tick();
    assert.equal(runner.queue().active, 1);
    now += 61_000;
    await tickUntil(runner, () => project.state().attempts[0].status === "done");
    const state = project.state();
    assert.match(state.attempts[0].result?.error ?? "", /超过 1 分钟/);
    assert.equal(summarize(state, root).waits[0].reason, "timeout");
    assert.equal(state.attempts.length, 1);
    assert.equal(state.approvals[0].task, "task");
    assert.equal(runner.queue().active, 0);
  } finally {
    runner.close();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});
