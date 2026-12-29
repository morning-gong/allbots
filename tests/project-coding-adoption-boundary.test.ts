// Authorization/preflight tests against a disposable real Git root, never a provider launch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Project, type Config, type Source, type Task } from "../plugins/project-manager/project.ts";
import { localActor } from "../plugins/project-manager/local-actor.ts";
import { editingWorkspace } from "../plugins/project-manager/project-workspace.ts";

const local = (id: string): Source => ({ entry: "owner", actor: localActor(), id });
const task = (id: string): Task => ({
  id,
  goal: "Deliver " + id,
  input: "",
  dependencies: [],
  maxCalls: 1,
  allowedRoutes: ["edit"],
  outputs: [{ name: id + ".txt", equals: "verified" }],
});
const advice = (id: string) => ({
  action: "add",
  coding: true,
  report: "Pinned worktree task proposal",
  newTask: task(id),
  route: "edit",
});
const done = { outcome: "done" } as const;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const claim = (p: Project, id: string) => {
  const a = p.claim()!;
  assert.ok(a);
  assert.equal(a.task, id);
  return a;
};
function fixture(start = local("start")) {
  const root = mkdtempSync(join(tmpdir(), "coding-approval-boundary-"));
  const repository = join(root, "repository");
  const moved = join(root, "repository-paused");
  mkdirSync(repository);
  git(repository, "init", "-q");
  writeFileSync(join(repository, "source.txt"), "base\n");
  git(repository, "add", ".");
  git(
    repository,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "core.hooksPath=" + join(root, "no-hooks"),
    "commit",
    "-qm",
    "base",
  );
  const base = git(repository, "rev-parse", "HEAD");
  const projectRoot = join(root, "project");
  let p = new Project(projectRoot);
  const config: Config = {
    goal: "Checked code",
    inputs: "",
    acceptance: "Evidence",
    manager: "mgr",
    entries: ["delegate", "owner", "gmail"],
    routes: [
      { id: "mgr", use: "command", app: "Offline manager", command: ["never-run"], pool: "m" },
      { id: "edit", use: "antigravity", app: "Offline source editor", model: "fixture", pool: "e" },
      { id: "review", use: "codex", app: "Offline reviewer", pool: "q" },
    ],
    pools: { m: 8, e: 5, q: 2 },
    tasks: [task("initial")],
    workspace: { repository, base, tasks: ["initial"] },
    finalReview: true,
    reviewRoute: "review",
    humanAcceptance: true,
    sourceReview: true,
    dynamicIntent: {
      enabled: true,
      maxIdeas: 8,
      autoAdd: { routes: ["edit"], maxNewTasks: 3, maxCallsPerTask: 1, maxTotalCalls: 3 },
    },
  };
  p.create(config, start);
  p.receive(claim(p, "@plan").run, done, { tasks: [{ id: "initial", route: "edit", reason: "fixture" }] }, "started");
  return {
    get p() {
      return p;
    },
    repository,
    moved,
    base,
    config,
    projectRoot,
    restart() {
      p.close();
      p = new Project(projectRoot);
    },
    close() {
      p.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    },
  };
}
function queue(p: Project, id: string) {
  return p.idea(local(id), { id, text: "Owner request for additional coding scope", mode: "manager" }).key;
}
function propose(p: Project, id: string, newTask: string) {
  const key = queue(p, id);
  const manager = claim(p, key);
  assert.deepEqual(JSON.parse(manager.input).codingAddition, {
    available: true,
    editableRoutes: ["edit"],
    localOwnerApprovalRequired: true,
  });
  p.receive(manager.run, done, advice(newTask), "started");
  const item = p.state().ideas!.find((i) => i.key === key)!;
  assert.equal(item.status, "awaiting-decision", item.detail ?? "Expected local approval");
  assert.equal(item.proposal?.autoAddEligible, false);
  assert.deepEqual(
    p
      .state()
      .approvals.find((a) => a.task === key && !a.decision)
      ?.options.map((o) => o.id),
    ["adopt-code", "dismiss"],
  );
  return { key, sha: item.proposal!.sha256 };
}

test("only the immutable original local start owner can adopt; exact successful replay is idempotent", () => {
  const f = fixture();
  try {
    const { key, sha } = propose(f.p, "idea-1", "second");
    assert.equal(f.p.state().tasks.length, 1);
    for (const source of [
      { ...local("delegate"), entry: "delegate" },
      { ...local("other-user"), actor: "not-the-original-owner" },
      { ...local("gmail"), entry: "gmail" },
    ])
      assert.throws(() => f.p.adoptCodingIdea(source, key, sha, true), /original local project owner/);
    assert.throws(() => f.p.ideaDecision(local("generic-adopt"), key, sha, "adopt"));
    assert.throws(() =>
      f.p.ideaDecision({ entry: "gmail", actor: "delegated-mail", id: "generic-code" }, key, sha, "adopt-code"),
    );
    assert.throws(() => f.p.adoptCodingIdea(local("no-ack"), key, sha, false as true), /acknowledgement/);
    assert.throws(() => f.p.adoptCodingIdea(local("exact"), key, "a".repeat(64), true), /stale/);
    assert.equal(
      f.p.state().inputs.some((i) => i.id === "exact"),
      false,
      "a rejected approval is not registered",
    );
    const adopted = f.p.adoptCodingIdea(local("exact"), key, sha, true);
    assert.equal(adopted.status, "applied");
    assert.equal(adopted.decision, "adopt-code");
    assert.deepEqual(f.p.state().config.workspace, {
      repository: f.repository,
      base: f.base,
      tasks: ["initial", "second"],
    });
    assert.equal(
      f.p.state().attempts.some((a) => a.task === "second"),
      false,
      "adoption is not dispatch",
    );
    f.restart();
    assert.equal(f.p.adoptCodingIdea(local("exact"), key, sha, true).status, "applied");
    assert.throws(() => f.p.adoptCodingIdea(local("another-id"), key, sha, true), /stale/);
    assert.equal(f.p.state().tasks.filter((t) => t.id === "second").length, 1);
    assert.equal(f.p.state().inputs.filter((i) => i.kind === "idea-code-adopt").length, 1);
  } finally {
    f.close();
  }
});

test("the pinned root must still be real both before offering approval and again before granting it", () => {
  const f = fixture();
  try {
    const key = queue(f.p, "broken-before-proposal");
    const a = claim(f.p, key);
    renameSync(f.repository, f.moved);
    f.p.receive(a.run, done, advice("not-approved"), "started");
    assert.equal(
      f.p.state().attempts.find((x) => x.run === a.run)?.status,
      "done",
      "authoritative manager receipt settles",
    );
    assert.equal(f.p.state().ideas?.find((i) => i.key === key)?.status, "failed");
    assert.equal(
      f.p.state().approvals.some((x) => x.task === key),
      false,
    );
    renameSync(f.moved, f.repository);
    const valid = propose(f.p, "broken-before-adopt", "second");
    renameSync(f.repository, f.moved);
    assert.throws(() => f.p.adoptCodingIdea(local("fresh-id"), valid.key, valid.sha, true), /pinned|repository/i);
    assert.deepEqual(f.p.state().config.workspace?.tasks, ["initial"]);
    assert.equal(f.p.state().ideas?.find((i) => i.key === valid.key)?.status, "awaiting-decision");
    assert.equal(
      f.p.state().inputs.some((x) => x.id === "fresh-id"),
      false,
    );
    renameSync(f.moved, f.repository);
    assert.equal(f.p.adoptCodingIdea(local("fresh-id"), valid.key, valid.sha, true).status, "applied");
  } finally {
    if (existsSync(f.moved) && !existsSync(f.repository)) renameSync(f.moved, f.repository);
    f.close();
  }
});

test("ordinary text addition remains unscoped and a coding proposal can be dismissed without granting access", () => {
  const f = fixture();
  try {
    f.p.addTask(local("ordinary-text"), task("note"), "edit");
    assert.deepEqual(f.p.state().config.workspace?.tasks, ["initial"]);
    assert.equal(editingWorkspace(f.p.state().config, "note", f.config.routes[1]), undefined);
    const { key, sha } = propose(f.p, "dismissible", "new-code");
    f.p.ideaDecision({ entry: "gmail", actor: "bound-mail", id: "dismiss-mail" }, key, sha, "dismiss");
    assert.equal(f.p.state().ideas?.find((i) => i.key === key)?.status, "dismissed");
    assert.throws(() => f.p.adoptCodingIdea(local("dismissed-adopt"), key, sha, true));
    assert.deepEqual(f.p.state().config.workspace?.tasks, ["initial"]);
  } finally {
    f.close();
  }
});

test("a locally started entry named gmail is just a label; generic mail ingress cannot adopt", () => {
  const f = fixture({ ...local("mail-start"), entry: "gmail" });
  try {
    const { key, sha } = propose(f.p, "mail-start-idea", "new-code");
    assert.throws(() =>
      f.p.ideaDecision({ entry: "gmail", actor: "bound-mail", id: "mail-owner" }, key, sha, "adopt-code"),
    );
    assert.throws(() => f.p.adoptCodingIdea(local("pretend-local"), key, sha, true), /original local project owner/);
    assert.equal(f.p.adoptCodingIdea({ ...local("local-owner"), entry: "gmail" }, key, sha, true).status, "applied");
    assert.deepEqual(f.p.state().config.workspace?.tasks, ["initial", "new-code"]);
  } finally {
    f.close();
  }
});
