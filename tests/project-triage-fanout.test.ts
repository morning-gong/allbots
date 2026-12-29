import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Project } from "../plugins/project-manager/project.ts";

const source = { entry: "owner", actor: "owner", id: "start" };
const owner = (id: string) => ({ ...source, id });
const done = { outcome: "done" } as const;
const fail = (project: Project, run: number, id: string) =>
  project.receive(run, { outcome: "failed", error: "failure in " + id }, { report: "evidence for " + id }, "started");
const quality = (project: Project) =>
  project
    .state()
    .approvals.filter((item) => item.kind === "quality" && !item.decision)
    .map((item) => item.task)
    .sort();
const task = (project: Project, id: string) => project.state().tasks.find((item) => item.id === id)!;
const incident = (project: Project, id: string) => project.state().incidents.filter((item) => item.task === id);
const pick = (project: Project, id: string) => {
  const attempt = project.claim()!;
  assert.equal(attempt?.task, id);
  return attempt;
};
const output = (id: string) => [{ name: id + ".txt", equals: "ok" }];
function fixture(ids: string[], maxCalls = 3) {
  const root = mkdtempSync(join(tmpdir(), "allbots-triage-fanout-"));
  const project = new Project(root);
  const tasks = ids.map((id) => ({
    id,
    goal: id,
    input: "",
    dependencies: [],
    outputs: output(id),
    allowedRoutes: ["exec", "alt"],
    maxCalls,
  }));
  project.create(
    {
      goal: "Separate fault handling",
      inputs: "",
      acceptance: "All outputs pass",
      manager: "mgr",
      entries: ["owner"],
      routes: ["mgr", "exec", "alt"].map((id) => ({ id, app: id, pool: "p", use: "command", command: ["fixture"] })),
      pools: { p: 120 },
      tasks,
    },
    source,
  );
  project.receive(pick(project, "@plan").run, done, {
    tasks: ids.map((id) => ({ id, route: "exec", reason: "fixture" })),
  });
  const runs = Object.fromEntries(ids.map((id) => [id, pick(project, id).run]));
  return {
    project,
    runs,
    close: () => {
      project.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a human triage yields actionable approvals for both failures in the same batch", () => {
  const { project, runs, close } = fixture(["first", "second"]);
  try {
    fail(project, runs.first, "first");
    fail(project, runs.second, "second");
    const firstBatch = pick(project, "@triage");
    assert.deepEqual(
      JSON.parse(firstBatch.input).incidents.map((i: { task: string }) => i.task),
      ["first", "second"],
    );
    project.receive(firstBatch.run, done, { action: "human", task: "first", report: "first requires owner" });
    assert.deepEqual(quality(project), ["first", "second"]);
    assert.equal(incident(project, "first")[0].status, "human");
    assert.equal(incident(project, "second")[0].status, "human");
    assert.match(task(project, "second").problem!, /second/);
    assert.equal(project.claim(), undefined);
    const pending = project.state().approvals.find((a) => !a.decision && a.task === "second")!;
    project.decide(owner("retry-second"), pending.id, "revise");
    const retry = pick(project, "second");
    project.receive(retry.run, done, { artifact: { "second.txt": "ok" } });
    assert.equal(task(project, "second").accepted?.["second.txt"], "ok");
    assert.deepEqual(quality(project), ["first"]);
    assert.equal(project.state().attempts.filter((a) => a.task === "@triage").length, 1);
  } finally {
    close();
  }
});

test("a valid manager reroute resolves only the named incident and leaves the other for a second batch", () => {
  const { project, runs, close } = fixture(["first", "second"]);
  try {
    fail(project, runs.first, "first");
    fail(project, runs.second, "second");
    const batch = pick(project, "@triage");
    project.receive(batch.run, done, {
      action: "reroute",
      task: "first",
      route: "alt",
      change: "use alternate",
      report: "confirmed",
    });
    assert.equal(incident(project, "first")[0].status, "resolved");
    assert.equal(incident(project, "second")[0].status, "open");
    const retry = pick(project, "first");
    assert.equal(retry.route.id, "alt");
    project.receive(retry.run, done, { artifact: { "first.txt": "ok" } });
    const next = pick(project, "@triage");
    assert.deepEqual(
      JSON.parse(next.input).incidents.map((i: { task: string }) => i.task),
      ["second"],
    );
    project.receive(next.run, done, { action: "human", task: "second", report: "requires owner" });
    assert.deepEqual(quality(project), ["second"]);
    assert.equal(project.claim(), undefined);
  } finally {
    close();
  }
});

test("a bad target cannot consume a new incident created after the manager received its packet", () => {
  const { project, runs, close } = fixture(["first", "later", "healthy"]);
  try {
    fail(project, runs.first, "first");
    const batch = pick(project, "@triage");
    assert.deepEqual(
      JSON.parse(batch.input).incidents.map((i: { task: string }) => i.task),
      ["first"],
    );
    fail(project, runs.later, "later");
    project.receive(runs.healthy, done, { artifact: { "healthy.txt": "ok" } });
    project.receive(batch.run, done, {
      action: "reroute",
      task: "later",
      route: "alt",
      change: "unknown to this manager",
      report: "not in packet",
    });
    assert.equal(task(project, "later").route, "exec");
    assert.equal(incident(project, "later")[0].status, "open");
    assert.deepEqual(quality(project), ["first"]);
    const next = pick(project, "@triage");
    project.receive(next.run, done, { action: "human", task: "healthy", report: "invalid target" });
    assert.equal(task(project, "healthy").problem, undefined);
    assert.equal(task(project, "healthy").accepted?.["healthy.txt"], "ok");
    assert.deepEqual(quality(project), ["first", "later"]);
    assert.equal(project.claim(), undefined);
  } finally {
    close();
  }
});

test("late triage cannot overwrite the revised failure or revive a cancelled task", () => {
  const { project, runs, close } = fixture(["revised", "cancelled", "other"]);
  try {
    for (const id of ["revised", "cancelled", "other"]) fail(project, runs[id], id);
    const batch = pick(project, "@triage");
    project.update(owner("revise"), "revised", 1, { goal: "new version", outputs: output("revised") });
    project.control(owner("cancel"), "cancelled", "cancel");
    const retry = pick(project, "revised");
    assert.equal(retry.version, 2);
    fail(project, retry.run, "new version");
    project.receive(batch.run, done, {
      action: "reroute",
      task: "revised",
      route: "alt",
      change: "stale change",
      report: "old evidence",
    });
    assert.equal(task(project, "revised").route, "exec");
    assert.match(task(project, "revised").problem!, /new version/);
    assert.equal(incident(project, "revised").at(-1)?.status, "open");
    assert.equal(incident(project, "cancelled")[0].status, "resolved");
    assert.equal(task(project, "cancelled").cancelled, true);
    assert.deepEqual(quality(project), ["other"]);
    const next = pick(project, "@triage");
    project.receive(next.run, done, {
      action: "reroute",
      task: "cancelled",
      route: "alt",
      change: "cannot revive",
      report: "stale",
    });
    assert.equal(task(project, "cancelled").route, "exec");
    assert.deepEqual(quality(project), ["other", "revised"]);
    assert.equal(project.claim(), undefined);
  } finally {
    close();
  }
});

test("malformed or failed triage falls back once per live batch without changing a healthy task", () => {
  const { project, runs, close } = fixture(["first", "second", "healthy"]);
  try {
    project.receive(runs.healthy, done, { artifact: { "healthy.txt": "ok" } });
    fail(project, runs.first, "first");
    fail(project, runs.second, "second");
    const batch = pick(project, "@triage");
    project.receive(
      batch.run,
      { outcome: "failed", error: "manager failed" },
      { action: "reroute", task: "healthy", route: "alt" },
    );
    assert.deepEqual(quality(project), ["first", "second"]);
    assert.equal(task(project, "healthy").problem, undefined);
    assert.equal(task(project, "healthy").route, "exec");
    assert.equal(project.claim(), undefined);
    assert.equal(project.state().attempts.filter((a) => a.task === "@triage").length, 1);
  } finally {
    close();
  }
});

test("if the packet must be reduced to a summary, no manager target is trusted and every claimed incident gets a human fallback", () => {
  const ids = Array.from({ length: 28 }, (_, i) => "task" + i);
  const { project, runs, close } = fixture(ids);
  try {
    for (const id of ids) {
      project.receive(
        runs[id],
        { outcome: "failed", error: "fault " + id },
        {
          report: ("specific failure in " + id + " ").repeat(60),
          tried: "attempted".repeat(180),
          suggest: "resolve".repeat(180),
        },
        "started",
      );
    }
    const batch = pick(project, "@triage");
    assert.equal(JSON.parse(batch.input).truncated, true);
    assert.equal(JSON.parse(batch.input).incidents, undefined);
    project.receive(batch.run, done, {
      action: "reroute",
      task: ids[0],
      route: "alt",
      change: "cannot prove target",
      report: "summary lost",
    });
    assert.deepEqual(quality(project), [...ids].sort());
    assert.ok(project.state().incidents.every((i) => i.status === "human"));
    assert.ok(project.state().tasks.every((t) => t.route === "exec"));
    assert.equal(project.claim(), undefined);
  } finally {
    close();
  }
});

test("a pending triage does not retry a task paused by the owner or manufacture approvals for cancelled tasks", () => {
  const { project, runs, close } = fixture(["paused", "cancelled"]);
  try {
    fail(project, runs.paused, "paused");
    fail(project, runs.cancelled, "cancelled");
    const batch = pick(project, "@triage");
    project.control(owner("pause"), "paused", "pause");
    project.control(owner("cancel"), "cancelled", "cancel");
    project.receive(batch.run, done, {
      action: "reroute",
      task: "paused",
      route: "alt",
      change: "not authorized while paused",
      report: "still paused",
    });
    assert.equal(task(project, "paused").route, "exec");
    assert.equal(task(project, "paused").paused, true);
    assert.equal(task(project, "cancelled").cancelled, true);
    assert.equal(incident(project, "cancelled")[0].status, "resolved");
    assert.deepEqual(quality(project), ["paused"]);
    assert.equal(project.claim(), undefined);
  } finally {
    close();
  }
});

test("the manager cannot repeat the exact same executor route/change after a second failure", () => {
  const { project, runs, close } = fixture(["first"]);
  try {
    const body = {
      action: "reroute",
      task: "first",
      route: "alt",
      change: "specific remediation",
      report: "additional diagnostic",
    };
    fail(project, runs.first, "first");
    project.receive(pick(project, "@triage").run, done, body);
    fail(project, pick(project, "first").run, "same failure");
    project.receive(pick(project, "@triage").run, done, body);
    assert.deepEqual(quality(project), ["first"]);
    assert.equal(project.claim(), undefined);
  } finally {
    close();
  }
});
