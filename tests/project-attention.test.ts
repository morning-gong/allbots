import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Project, type Config, type ApprovedPlanning } from "../plugins/project-manager/project.ts";
import { summarize, progressText } from "../plugins/project-manager/summary.ts";
import { fingerprintOf } from "../plugins/project-manager/gmail.ts";
import { readTimeline } from "../plugins/project-manager/timeline.ts";
import { isolatedCwd } from "../worker/worktree.ts";

const owner = (id: string) => ({ entry: "owner", actor: "owner", id });
const manager = { id: "manager", app: "Fixture", use: "codex", pool: "p" };
const task = (id: string) => ({
  id,
  goal: "deliver " + id,
  input: "",
  dependencies: [],
  outputs: [{ name: id + ".txt", equals: "ok" }],
  allowedRoutes: ["manager"],
  maxCalls: 1,
});
const config = (): Config => ({
  goal: "deliver",
  inputs: "",
  acceptance: "verified",
  manager: "manager",
  routes: [manager],
  pools: { p: 2 },
  entries: ["owner"],
  tasks: [task("one")],
});
function fixture<T>(fn: (p: Project, root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "project-attention-"));
  const p = new Project(root);
  try {
    return fn(p, root);
  } finally {
    p.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
const finish = (p: Project, run: number, id: string, usage?: { input?: number; output?: number }) =>
  p.receive(
    run,
    { outcome: "done", ...(usage && { usage }) },
    { artifact: { [id + ".txt"]: "ok" }, report: "complete" },
  );
const plan = (
  c: Config,
  caps: ApprovedPlanning["caps"],
  usage?: { input?: number; output?: number },
): ApprovedPlanning => ({
  route: manager,
  revision: "a".repeat(64),
  result: { outcome: "done", ...(usage && { usage }) },
  at: new Date().toISOString(),
  caps,
  assignments: c.tasks.map((t) => ({ id: t.id, route: "manager", reason: "fixture" })),
});

test("budget UI offers only an achievable increase, then stops at the original call ceiling", () =>
  fixture((p, root) => {
    const c = config();
    const approved = plan(c, { pools: { p: 3 }, maxTasks: 3, maxTaskCalls: 1 });
    p.create(c, owner(approved.revision), approved);
    finish(p, p.claim()!.run, "one");
    p.addTask(owner("add-2"), task("two"), "manager");
    assert.equal(p.claim(), undefined);
    const first = p.state().approvals.find((a) => !a.decision)!;
    assert.equal(first.recommendation, "increase");
    assert.match(progressText(summarize(p.state(), root)), /还缺 1 次调用/);
    p.decide(owner("increase"), first.id, "increase");
    finish(p, p.claim()!.run, "two");
    p.addTask(owner("add-3"), task("three"), "manager");
    assert.equal(p.claim(), undefined);
    const hard = p.state().approvals.find((a) => !a.decision)!;
    assert.equal(hard.recommendation, "pause");
    assert.deepEqual(
      hard.options.map((o) => o.id),
      ["pause"],
    );
    assert.match(progressText(summarize(p.state(), root)), /原授权硬上限/);
    assert.throws(() => p.decide(owner("illegal"), hard.id, "increase"));
    p.decide(owner("pause"), hard.id, "pause");
    assert.equal(p.state().budget.p.limit, 3);
  }));

test("token shortage has correct units and does not offer increases beyond the owner cap", () =>
  fixture((p, root) => {
    const c = { ...config(), pools: { p: 5 }, tokenBudgets: { p: { limit: 200, reserve: 100 } } };
    const approved = plan(
      c,
      { pools: { p: 5 }, tokenBudgets: c.tokenBudgets, maxTasks: 3, maxTaskCalls: 1 },
      { input: 20, output: 10 },
    );
    p.create(c, owner(approved.revision), approved);
    finish(p, p.claim()!.run, "one", { input: 90, output: 60 });
    p.addTask(owner("next"), task("two"), "manager");
    assert.equal(p.claim(), undefined);
    const a = p.state().approvals.find((a) => !a.decision)!;
    assert.equal(a.recommendation, "pause");
    const ev = a.evidence as { dimension: string; deficit: number; hardCeiling: boolean };
    assert.deepEqual([ev.dimension, ev.deficit, ev.hardCeiling], ["tokens", 80, true]);
    const message = progressText(summarize(p.state(), root));
    assert.match(message, /还缺 80 Token/);
    assert.doesNotMatch(message, /80 次调用/);
    assert.doesNotMatch(message, new RegExp(`审批 ${a.id} increase`));
  }));

test("missing and partial usage retain budget, while explicit zero remains measured", () =>
  fixture((p, root) => {
    const c: Config = {
      ...config(),
      direct: true,
      pools: { p: 5 },
      tasks: [task("one")],
      tokenBudgets: { p: { limit: 100, reserve: 100 } },
    };
    p.create(c, owner("start"));
    const first = p.claim()!;
    p.receive(first.run, { outcome: "done" }, { artifact: { "one.txt": "ok" } }, "started");
    const ledger = p.state().budget.p;
    assert.equal(ledger.inputTokens!.reported, null);
    assert.equal(ledger.inputTokens!.unknownAttempts, 1);
    assert.equal(ledger.reportedUsd!.reported, null);
    assert.equal(ledger.tokenBudget!.spent, 100);
    p.ask(owner("question"), "Can I run another turn?");
    assert.equal(p.claim(), undefined);
    assert.match(progressText(summarize(p.state(), root)), /不能按零释放/);
  }));

test("normal and owner-reconciled contradictory success keep the same reservation; a correct receipt settles once", () =>
  fixture((p) => {
    const c: Config = { ...config(), direct: true, pools: { p: 2 }, tokenBudgets: { p: { limit: 200, reserve: 100 } } };
    p.create(c, owner("start"));
    const first = p.claim()!;
    const mixed = {
      artifact: { "one.txt": "ok" },
      blocked: true,
      kind: "permission",
      report: "contradiction",
      tried: "read",
      suggest: "confirm",
    };
    const done = { outcome: "done" as const, session: "actual-session" };
    p.receive(first.run, done, mixed, "started");
    assert.equal(p.state().attempts[0].status, "unknown");
    assert.equal(p.state().budget.p.reserved, 1);
    assert.equal(p.state().tasks[0].accepted, undefined);
    assert.throws(() =>
      p.receive(first.run, done, mixed, "started", { source: owner("bad"), evidence: "conflicting report" }),
    );
    assert.throws(() =>
      p.receive(first.run, { outcome: "done", session: "another" }, { artifact: { "one.txt": "ok" } }, "started", {
        source: owner("alien"),
        evidence: "wrong session",
      }),
    );
    const clean = { artifact: { "one.txt": "ok" } };
    const proof = { source: owner("manual"), evidence: "checked original session and result" };
    const measured = { ...done, usage: { input: 0, output: 0, cost: 0 } };
    p.receive(first.run, measured, clean, "started", proof);
    p.receive(first.run, measured, clean, "started", proof);
    assert.equal(p.state().budget.p.spent, 1);
    assert.equal(p.state().budget.p.tokenBudget!.spent, 0);
    assert.equal(p.state().budget.p.reportedUsd!.reported, 0);
    assert.equal(p.state().status, "accepted");
    assert.throws(() => p.receive(first.run, measured, { artifact: { "one.txt": "another" } }, "started", proof));
  }));

test("successful manager replanning retires its old failure and never dispatches executor triage for it", () =>
  fixture((p) => {
    const c = { ...config(), pools: { p: 8 } };
    p.create(c, owner("start"));
    const first = p.claim()!;
    assert.equal(first.task, "@plan");
    p.receive(first.run, { outcome: "failed", error: "temporary unavailable" }, undefined, "started");
    const quality = p.state().approvals.find((a) => !a.decision)!;
    p.decide(owner("revise"), quality.id, "revise");
    const second = p.claim()!;
    assert.equal(second.task, "@plan");
    p.receive(
      second.run,
      { outcome: "done" },
      { tasks: [{ id: "one", route: "manager", reason: "replanned" }] },
      "started",
    );
    const work = p.claim()!;
    finish(p, work.run, "one");
    assert.equal(p.claim(), undefined);
    assert.equal(p.claim(), undefined);
    assert.equal(
      p.state().incidents.every((i) => i.status === "resolved"),
      true,
    );
    assert.deepEqual(
      p.state().attempts.map((a) => a.task),
      ["@plan", "@plan", "one"],
    );
  }));

test("a failed final review still reserves the last call for an eventual review retry", () =>
  fixture((p) => {
    p.create({ ...config(), pools: { p: 4 }, finalReview: true }, owner("start"));
    p.receive(p.claim()!.run, { outcome: "done" }, { tasks: [{ id: "one", route: "manager", reason: "fixture" }] });
    finish(p, p.claim()!.run, "one");
    const review = p.claim()!;
    assert.equal(review.task, "@review");
    p.receive(review.run, { outcome: "failed", error: "reviewer failed" }, undefined, "started");
    const question = p.ask(owner("question"), "what went wrong?");
    assert.equal(p.claim(), undefined);
    const gate = p.state().approvals.find((a) => a.task === question && !a.decision)!;
    assert.equal(gate.kind, "budget");
    assert.equal((gate.evidence as { final: number; deficit: number }).final, 1);
    assert.equal((gate.evidence as { deficit: number }).deficit, 1);
    assert.equal(p.state().budget.p.spent, 3);
  }));

test("late direct triage for an earlier run cannot release a same-version identical later failure", () =>
  fixture((p) => {
    const c: Config = {
      ...config(),
      direct: true,
      directTriage: true,
      pools: { p: 8 },
      tasks: [{ ...task("one"), maxCalls: 3 }],
    };
    p.create(c, owner("direct"));
    const first = p.claim()!;
    p.receive(first.run, { outcome: "failed", error: "same failure" }, undefined, "started");
    const old = p.claim()!;
    assert.equal(old.task, "@triage:one");
    p.control(owner("manual-retry"), "one", "retry", { route: "manager", change: "owner chose a different strategy" });
    const second = p.claim()!;
    assert.equal(second.task, "one");
    assert.equal(second.version, first.version);
    p.receive(second.run, { outcome: "failed", error: "same failure" }, undefined, "started");
    const latest = p.state().approvals.find((a) => a.task === "one" && a.kind === "quality" && !a.decision)!;
    assert.ok(latest);
    p.receive(
      old.run,
      { outcome: "done" },
      { retry: true, change: "obsolete diagnosis", report: "same old error" },
      "started",
    );
    assert.equal(p.state().attempts.find((a) => a.run === old.run)?.status, "done");
    assert.equal(p.state().tasks[0].problem, "same failure");
    assert.equal(p.state().approvals.find((a) => a.id === latest.id)?.decision, undefined);
    assert.equal(p.claim(), undefined);
  }));

test("waiting for combined code validation is an owner action, not a manager-answer deadlock", () =>
  fixture((p, root) => {
    const repository = join(root, "repo");
    mkdirSync(repository);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repository, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-q");
    writeFileSync(join(repository, "code.txt"), "base\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "base",
    );
    const base = git("rev-parse", "HEAD");
    const c: Config = {
      ...config(),
      pools: { p: 6, qa: 2 },
      routes: [manager, { id: "qa", app: "Fixture QA", use: "codex", pool: "qa" }],
      finalReview: true,
      reviewRoute: "qa",
      humanAcceptance: true,
      sourceReview: true,
      workspace: { repository, base, tasks: ["one"] },
    };
    p.create(c, owner("start"));
    const planning = p.claim()!;
    p.receive(planning.run, { outcome: "done" }, { tasks: [{ id: "one", route: "manager", reason: "fixture" }] });
    const running = p.claim()!;
    const cwd = isolatedCwd(repository, join(root, "runs", running.run + "-1"), base);
    writeFileSync(join(cwd, "code.txt"), "changed\n");
    const earlier = fingerprintOf(summarize(p.state(), root));
    p.receive(
      running.run,
      { outcome: "done" },
      { artifact: { "one.txt": "ok" }, report: "complete from the isolated checkout" },
      "started",
    );
    const view = summarize(p.state(), root);
    assert.equal(view.nextActions[0].kind, "owner-code-validation");
    assert.match(progressText(view), /code-validate/);
    assert.doesNotMatch(progressText(view), /暂无需你操作/);
    assert.notEqual(fingerprintOf(view), earlier);
    assert.deepEqual(
      readTimeline(root).nextActions.map((a) => a.kind),
      ["owner-code-validation"],
    );
    const key = p.ask(owner("ask"), "what should I validate?");
    const answer = p.claim()!;
    assert.equal(answer.task, key);
    p.receive(answer.run, { outcome: "done" }, { report: "Check the integrated candidate." });
    assert.equal(p.claim(), undefined);
    assert.equal(p.state().budget.qa.spent, 0);
    assert.equal(
      p.state().attempts.some((a) => a.task === "@review"),
      false,
    );
  }));

test("a manual-only coding project still rejects old acceptance for a changed worktree", () =>
  fixture((p, root) => {
    const repository = join(root, "repo");
    mkdirSync(repository);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repository, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-q");
    writeFileSync(join(repository, "code.txt"), "base\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "base",
    );
    const base = git("rev-parse", "HEAD");
    const c: Config = {
      ...config(),
      direct: true,
      humanAcceptance: true,
      workspace: { repository, base, tasks: ["one"] },
      pools: { p: 3 },
    };
    p.create(c, owner("start"));
    const a = p.claim()!;
    const cwd = isolatedCwd(repository, join(root, "runs", a.run + "-1"), base);
    writeFileSync(join(cwd, "code.txt"), "candidate\n");
    p.receive(a.run, { outcome: "done" }, { artifact: { "one.txt": "ok" } }, "started");
    const approval = p.state().approvals.find((x) => x.kind === "acceptance" && !x.decision)!;
    assert.ok(approval);
    writeFileSync(join(cwd, "code.txt"), "changed after review\n");
    assert.throws(() => p.decide(owner("stale"), approval.id, "accept"), /Source|validation/i);
    assert.equal(p.state().delivery, undefined);
    assert.equal(p.state().tasks[0].accepted, undefined);
    assert.equal(p.state().approvals.find((a) => a.id === approval.id)?.decision, "superseded");
    p.update(owner("revise"), "one", 1, { goal: "current checkout", outputs: task("one").outputs });
    const b = p.claim()!;
    assert.equal(b.version, 2);
    const fresh = isolatedCwd(repository, join(root, "runs", b.run + "-1"), base);
    writeFileSync(join(fresh, "code.txt"), "current\n");
    p.receive(b.run, { outcome: "done" }, { artifact: { "one.txt": "ok" } }, "started");
    const confirm = p.state().approvals.find((x) => x.kind === "acceptance" && !x.decision)!;
    p.decide(owner("fresh"), confirm.id, "accept");
    assert.equal(p.state().status, "accepted");
  }));
