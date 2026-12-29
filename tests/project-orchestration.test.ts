// Failure modes: a wrapped model JSON is dropped; a quality "revise" decision leaves the task stuck; an executor
// report never reaches the manager; a downstream turn sees only raw files; a failed dependency stalls the project;
// retry past maxCalls looks accepted; a plan failure stays blocked after the owner asks to revise.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { extractPayload, HANDOFF_LIMIT } from "../plugins/project-manager/handoff.ts";
import { Project } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";
import { summarize } from "../plugins/project-manager/summary.ts";

const source = { entry: "a", actor: "owner", id: "start" };
const routes = [
  { id: "mgr", app: "Manager", use: "command", command: ["test"], pool: "shared" },
  { id: "exec", app: "Executor", use: "command", command: ["test"], pool: "shared" },
  { id: "alt", app: "Alternate", use: "command", command: ["test"], pool: "shared" },
];

function open() {
  const root = mkdtempSync(join(tmpdir(), "autoloop-orch-"));
  return { root, project: new Project(root) };
}

function close(root: string, project: Project) {
  project.close();
  rmSync(root, { recursive: true, force: true });
}

function config(overrides: Record<string, unknown> = {}) {
  return {
    goal: "Deliver linked files",
    inputs: "facts",
    acceptance: "files pass",
    manager: "mgr",
    entries: ["a"],
    routes,
    pools: { shared: 20 },
    tasks: [
      { id: "up", goal: "upstream", input: "u", dependencies: [], outputs: [{ name: "up.txt", equals: "UP" }] },
      {
        id: "down",
        goal: "downstream",
        input: "d",
        dependencies: ["up"],
        outputs: [{ name: "down.txt", equals: "DOWN" }],
      },
    ],
    ...overrides,
  };
}

function plan(project: Project) {
  const claimed = project.claim()!;
  assert.equal(claimed.task, "@plan");
  project.receive(
    claimed.run,
    { outcome: "done" },
    {
      tasks: [
        { id: "up", route: "exec", reason: "upstream skill" },
        { id: "down", route: "exec", reason: "downstream skill" },
      ],
      report: "dispatch both to exec",
    },
  );
}

test("wrapped or prose-prefixed model JSON is still accepted as a payload", () => {
  assert.deepEqual(extractPayload('{"artifact":{"a.txt":"ok"}}'), { artifact: { "a.txt": "ok" } });
  assert.deepEqual(extractPayload('```json\n{"pass":true}\n```'), { pass: true });
  assert.deepEqual(extractPayload('Here is the result:\n```json\n{"report":"blocked"}\n```'), { report: "blocked" });
  assert.deepEqual(extractPayload('Result follows {"artifact":{"a.txt":"ok"}} thanks'), {
    artifact: { "a.txt": "ok" },
  });
});

test("cyclic and missing task dependencies are rejected before any dispatch", () => {
  assert.throws(
    () =>
      Project.validate(
        config({
          tasks: [
            { id: "up", goal: "u", input: "", dependencies: ["down"], outputs: [{ name: "up.txt", equals: "UP" }] },
            { id: "down", goal: "d", input: "", dependencies: ["up"], outputs: [{ name: "down.txt", equals: "DOWN" }] },
          ],
        }) as never,
      ),
    /循环/,
  );
  assert.throws(
    () =>
      Project.validate(
        config({
          tasks: [
            { id: "up", goal: "u", input: "", dependencies: ["missing"], outputs: [{ name: "up.txt", equals: "UP" }] },
          ],
        }) as never,
      ),
    /未登记/,
  );
});

test("a downstream executor receives a bounded upstream summary, decision and accepted files", () => {
  const { root, project } = open();
  try {
    project.create(config() as never, source);
    plan(project);
    const up = project.claim()!;
    project.receive(
      up.run,
      { outcome: "done" },
      { artifact: { "up.txt": "UP" }, report: "canonical upstream wording" },
    );
    const down = project.claim()!;
    const packet = JSON.parse(down.input);
    assert.equal(packet.input, "d");
    assert.equal(packet.dependencies.up["up.txt"], "UP");
    assert.equal(packet.upstream[0].id, "up");
    assert.equal(packet.upstream[0].accepted, true);
    assert.equal(packet.upstream[0].report, "canonical upstream wording");
    assert.equal(packet.upstream[0].route, "exec");
    assert.equal(packet.upstream[0].reason, "upstream skill");
    assert.equal(packet.plan.report, "dispatch both to exec");
    assert.ok(JSON.stringify(packet).length <= HANDOFF_LIMIT);
  } finally {
    close(root, project);
  }
});

test("an oversized upstream artifact is excerpted instead of being copied whole into the next prompt", () => {
  const { root, project } = open();
  try {
    project.create(
      config({
        tasks: [
          {
            id: "up",
            goal: "upstream",
            input: "u",
            dependencies: [],
            outputs: [{ name: "up.txt", contains: ["UP"] }],
          },
          {
            id: "down",
            goal: "downstream",
            input: "d",
            dependencies: ["up"],
            outputs: [{ name: "down.txt", equals: "DOWN" }],
          },
        ],
      }) as never,
      source,
    );
    plan(project);
    const up = project.claim()!;
    const body = "UP\n" + "n".repeat(HANDOFF_LIMIT);
    project.receive(up.run, { outcome: "done" }, { artifact: { "up.txt": body }, report: "long file" });
    const packet = JSON.parse(project.claim()!.input);
    assert.equal(packet.upstream[0].files[0].truncated, true);
    assert.ok(packet.upstream[0].files[0].excerpt.length < body.length);
    assert.ok(JSON.stringify(packet).length <= HANDOFF_LIMIT);
    assert.equal(packet.dependencies.up["up.txt"].startsWith("UP"), true);
  } finally {
    close(root, project);
  }
});

test("executor failure keeps the structured report and asks the manager instead of stalling", () => {
  const { root, project } = open();
  try {
    project.create(config() as never, source);
    plan(project);
    const up = project.claim()!;
    project.receive(
      up.run,
      { outcome: "done" },
      {
        blocked: true,
        kind: "permission",
        report: "sandbox cannot read the brief",
        tried: "opened the workspace read-only",
        suggest: "reroute to a route that can read the brief",
      },
    );
    const state = project.state();
    assert.equal(
      state.tasks.find((task) => task.id === "up")?.problem?.includes("sandbox cannot read the brief"),
      true,
    );
    assert.equal(state.incidents[0].kind, "permission");
    assert.equal(state.incidents[0].report, "sandbox cannot read the brief");
    assert.equal(state.incidents[0].tried, "opened the workspace read-only");
    assert.equal(
      state.approvals.some((item) => !item.decision),
      false,
    );
    const triage = project.claim()!;
    assert.equal(triage.task, "@triage");
    const packet = JSON.parse(triage.input);
    assert.equal(packet.incidents[0].task, "up");
    assert.match(packet.incidents[0].error, /sandbox cannot read/);
    const waits = summarize(project.state(), root).waits;
    assert.equal(waits.find((item) => item.task === "up")?.reason, "triage");
    assert.equal(waits.find((item) => item.task === "down")?.reason, "dependency");
    assert.match(waits.find((item) => item.task === "down")?.detail ?? "", /up/);
  } finally {
    close(root, project);
  }
});

test("the manager can reroute a blocked task and independent work still dispatches", () => {
  const { root, project } = open();
  try {
    project.create(
      config({
        tasks: [
          {
            id: "up",
            goal: "upstream",
            input: "u",
            dependencies: [],
            allowedRoutes: ["exec", "alt"],
            outputs: [{ name: "up.txt", equals: "UP" }],
          },
          { id: "side", goal: "side", input: "s", dependencies: [], outputs: [{ name: "side.txt", equals: "SIDE" }] },
        ],
      }) as never,
      source,
    );
    const claimed = project.claim()!;
    project.receive(
      claimed.run,
      { outcome: "done" },
      {
        tasks: [
          { id: "up", route: "exec", reason: "first choice" },
          { id: "side", route: "exec", reason: "parallel" },
        ],
      },
    );
    const up = project.claim()!;
    const side = project.claim()!;
    assert.equal(side.task, "side");
    project.receive(up.run, { outcome: "failed", error: "CLI missing API" }, { report: "executor could not start" });
    const next = project.claim()!;
    assert.equal(next.task, "@triage");
    project.receive(
      next.run,
      { outcome: "done" },
      {
        action: "reroute",
        task: "up",
        route: "alt",
        change: "use the alternate CLI",
        report: "exec route is unavailable",
      },
    );
    project.receive(side.run, { outcome: "done" }, { artifact: { "side.txt": "SIDE" } });
    const retry = project.claim()!;
    assert.equal(retry.task, "up");
    assert.equal(retry.route.id, "alt");
    project.receive(retry.run, { outcome: "done" }, { artifact: { "up.txt": "UP" } });
    assert.equal(project.state().status, "accepted");
  } finally {
    close(root, project);
  }
});

test("an invalid manager triage falls back to a human approval instead of looping", () => {
  const { root, project } = open();
  try {
    project.create(config({ tasks: [config().tasks[0]] }) as never, source);
    const claimed = project.claim()!;
    project.receive(claimed.run, { outcome: "done" }, { tasks: [{ id: "up", route: "exec", reason: "only task" }] });
    const up = project.claim()!;
    project.receive(up.run, { outcome: "failed", error: "boom" }, {});
    const triage = project.claim()!;
    project.receive(triage.run, { outcome: "done" }, { action: "invent", report: "nope" });
    assert.equal(project.claim(), undefined);
    assert.equal(
      project.state().approvals.some((item) => item.kind === "quality" && !item.decision),
      true,
    );
    assert.equal(project.state().incidents[0].status, "human");
    assert.equal(project.state().dispatch.stalled, true);
    assert.equal(project.state().dispatch.ready.length, 0);
  } finally {
    close(root, project);
  }
});

test("approving revise after a plan or review failure resumes the manager instead of staying blocked", () => {
  const { root, project } = open();
  try {
    project.create(config({ tasks: [config().tasks[0]] }) as never, source);
    const planAttempt = project.claim()!;
    project.receive(planAttempt.run, { outcome: "failed", error: "manager timeout" }, {});
    const approval = project.state().approvals.find((item) => !item.decision)!;
    project.decide({ ...source, id: "revise-plan" }, approval.id, "revise");
    const again = project.claim()!;
    assert.equal(again.task, "@plan");
    assert.equal(project.state().status, "planning");
  } finally {
    close(root, project);
  }
});

test("direct-mode revise unblocks a failed task instead of leaving it stuck", () => {
  const { root, project } = open();
  try {
    project.create(
      config({
        direct: true,
        manager: "exec",
        routes: [routes[1]],
        tasks: [
          {
            id: "up",
            goal: "upstream",
            input: "u",
            dependencies: [],
            outputs: [{ name: "up.txt", equals: "UP" }],
          },
        ],
      }) as never,
      source,
    );
    const first = project.claim()!;
    project.receive(first.run, { outcome: "done" }, { artifact: { "up.txt": "NO" }, report: "wrote the wrong token" });
    assert.match(project.state().tasks[0].problem ?? "", /wrong token|内容检查/);
    const approval = project.state().approvals.find((item) => !item.decision)!;
    project.decide({ ...source, id: "revise-task" }, approval.id, "revise");
    const retry = project.claim()!;
    assert.equal(retry.task, "up");
    project.receive(retry.run, { outcome: "done" }, { artifact: { "up.txt": "UP" } });
    assert.equal(project.state().status, "accepted");
  } finally {
    close(root, project);
  }
});

test("retry past the task call limit is rejected instead of looking accepted", () => {
  const { root, project } = open();
  try {
    project.create(
      config({
        direct: true,
        manager: "exec",
        routes: [routes[1]],
        tasks: [
          {
            id: "up",
            goal: "upstream",
            input: "u",
            dependencies: [],
            maxCalls: 1,
            outputs: [{ name: "up.txt", equals: "UP" }],
          },
        ],
      }) as never,
      source,
    );
    const first = project.claim()!;
    project.receive(first.run, { outcome: "failed", error: "boom" }, {});
    assert.throws(
      () =>
        project.control({ ...source, id: "retry-again" }, "up", "retry", { route: "exec", change: "try once more" }),
      /调用上限/,
    );
    assert.equal(project.claim(), undefined);
  } finally {
    close(root, project);
  }
});

test("a wrapped executor payload still completes through the scheduler", async () => {
  const root = mkdtempSync(join(tmpdir(), "autoloop-wrap-"));
  const project = new Project(root);
  const runner = scheduler(project, root);
  const program = join(root, "agent.mjs");
  try {
    writeFileSync(
      program,
      [
        'const input = JSON.parse(process.argv[2].trim().split("\\n").at(-1));',
        "if (!input.task) {",
        '  console.log("Plan ready.\\n```json\\n" + JSON.stringify({ tasks: [{ id: "up", route: "a", reason: "fixture" }] }) + "\\n```");',
        "} else {",
        '  console.log("Done.\\n" + JSON.stringify({ artifact: { "up.txt": "UP" }, report: "wrapped" }));',
        "}",
      ].join("\n"),
    );
    project.create(
      config({
        manager: "a",
        routes: [
          { id: "a", app: "Fixture", use: "command", command: [process.execPath, program, "{prompt}"], pool: "shared" },
        ],
        tasks: [config().tasks[0]],
      }) as never,
      source,
    );
    const deadline = Date.now() + 15_000;
    while (project.state().status !== "accepted" && Date.now() < deadline) {
      await runner.tick();
      await setTimeout(50);
    }
    assert.equal(project.state().status, "accepted");
    assert.deepEqual(project.state().delivery, { "up.txt": "UP" });
  } finally {
    runner.close();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("real model routes preserve primary evidence before the indexed or stdin transport", () => {
  const { root, project } = open();
  try {
    const body = "UP\n" + "n".repeat(HANDOFF_LIMIT) + "\nEVIDENCE AT END";
    project.create(
      config({
        routes: routes.map((route) => ({ ...route, use: "workbuddy", model: "fixture-model" })),
        finalReview: true,
        tasks: [
          { id: "up", goal: "u", input: "", dependencies: [], outputs: [{ name: "up.txt", firstLine: "UP" }] },
          { id: "down", goal: "d", input: "", dependencies: ["up"], outputs: [{ name: "down.txt", equals: "DOWN" }] },
        ],
      }) as never,
      source,
    );
    plan(project);
    const up = project.claim()!;
    project.receive(up.run, { outcome: "done" }, { artifact: { "up.txt": body }, report: "long file" });
    const down = project.claim()!;
    const packet = JSON.parse(down.input);
    assert.equal(packet.upstream[0].files[0].truncated, true);
    assert.equal(packet.dependencies.up["up.txt"], body);
    project.receive(down.run, { outcome: "done" }, { artifact: { "down.txt": "DOWN" } });
    const review = project.claim()!;
    assert.equal(review.task, "@review");
    assert.equal(JSON.parse(review.input).artifacts["up.txt"], body);
  } finally {
    close(root, project);
  }
});
