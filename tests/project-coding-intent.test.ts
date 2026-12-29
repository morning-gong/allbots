// Dynamic source-edit grants and owner priority must cross the genuine Project/CLI authorization seam.
// All provider replies are local fixture values. Git and the Node test use disposable repositories only.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  captureIdeaBasis,
  validateManagerIdeaAdvice,
  validateUserIdea,
  type DynamicIntentPolicy,
  type IdeaGraph,
  type UserIdeaRequest,
} from "../plugins/project-manager/dynamic-intent.ts";
import { Project, type Attempt, type Config, type Source, type Task } from "../plugins/project-manager/project.ts";
import { editingWorkspace } from "../plugins/project-manager/project-workspace.ts";
import { localActor } from "../plugins/project-manager/local-actor.ts";
import { runCodeValidation } from "../plugins/project-manager/code-validation.ts";
import { validationDir } from "../plugins/project-manager/source-review.ts";
import { isolatedCwd, worktreeLocation } from "../worker/worktree.ts";

// Temporary typed seam for the next implementation. It will be removed once the actual method exists.
type CodingProject = Project & {
  adoptCodingIdea(source: Source, key: string, sha256: string, acknowledgePinnedWorkspace: true): unknown;
};

const owner = (id: string): Source => ({ entry: "owner", actor: localActor(), id });
const task = (id: string, overrides: Partial<Task> = {}): Task => ({
  id,
  goal: "Deliver " + id,
  input: "",
  dependencies: [],
  outputs: [{ name: id + ".txt", equals: id + " verified" }],
  maxCalls: 1,
  allowedRoutes: ["edit"],
  ...overrides,
});
const routes: Config["routes"] = [
  { id: "mgr", app: "offline manager", use: "command", command: [process.execPath, "--version"], pool: "m" },
  { id: "edit", app: "offline producer", use: "antigravity", pool: "e", model: "fixture" },
  { id: "qa", app: "offline independent reviewer", use: "codex", pool: "q" },
  { id: "text", app: "offline command producer", use: "command", command: [process.execPath, "--version"], pool: "e" },
  { id: "buddy", app: "offline text producer", use: "workbuddy", model: "fixture", pool: "e" },
];
const policy: DynamicIntentPolicy = {
  enabled: true,
  maxIdeas: 12,
  autoAdd: { routes: ["edit"], maxNewTasks: 4, maxCallsPerTask: 2, maxTotalCalls: 8 },
};
const config = (overrides: Partial<Config> = {}): Config => ({
  goal: "Checked work",
  inputs: "Owner scope",
  acceptance: "Complete evidence",
  manager: "mgr",
  entries: ["delegated", "owner", "gmail"],
  routes,
  pools: { m: 20, e: 20, q: 5 },
  tasks: [task("left")],
  dynamicIntent: policy,
  ...overrides,
});
const strictConfig = (repository: string, base: string, overrides: Partial<Config> = {}): Config =>
  config({
    workspace: { repository, base, tasks: ["left"] },
    sourceReview: true,
    finalReview: true,
    humanAcceptance: true,
    reviewRoute: "qa",
    ...overrides,
  });
const add = (extra: Record<string, unknown> = {}) => ({
  action: "add",
  coding: true,
  report: "Proposed isolated edit to another part of the same repository",
  newTask: task("right"),
  route: "edit",
  ...extra,
});
const managerIdea = (id: string, priority?: number): UserIdeaRequest & { priority?: number } => ({
  id,
  text: "Owner request " + id,
  mode: "manager",
  ...(priority !== undefined && { priority }),
});
const done = { outcome: "done" } as const;
const none = { action: "none", report: "No change" };
const graph = (overrides: Partial<Config> = {}): IdeaGraph => {
  const c = strictConfig("/owner-pinned-fixture", "a".repeat(40), overrides);
  return { config: c, tasks: c.tasks.map((t) => ({ ...t, version: 1, route: "edit" })) };
};
function checked(value: unknown, g = graph(), req = managerIdea("propose")) {
  return validateManagerIdeaAdvice(value, req, captureIdeaBasis(g, req.targetTask), g, { autoTasks: 0, autoCalls: 0 });
}

test("a coding addition is a strict, exact-hash owner proposal, never eligible for text automatic expansion", () => {
  const g = graph();
  const code = checked(add(), g);
  assert.equal(code.advice.action, "add");
  assert.equal(Object.hasOwn(code.advice, "coding"), true);
  assert.equal(code.autoAddEligible, false);
  assert.deepEqual(code.affected, ["right"]);
  const { coding: _coding, ...text } = add();
  const textPlan = checked(text, g);
  assert.notEqual(textPlan.sha256, code.sha256);
  assert.equal(textPlan.autoAddEligible, true);
});

test("coding authority cannot be inferred, broadened, or transferred by the manager", () => {
  for (const invalid of [
    add({ coding: false }),
    add({ coding: "true" }),
    add({ repository: "/unauthorized" }),
    add({ base: "b".repeat(40) }),
    add({ workspace: { repository: "/another" } }),
    add({ program: "arbitrary-program" }),
    add({ model: "arbitrary-model" }),
    add({ path: "../outside" }),
    add({ newTask: { ...task("right"), writePaths: [".."] } }),
    add({ newTask: task("right", { allowedRoutes: ["edit", "text"] }) }),
    add({ newTask: task("right", { allowedRoutes: ["buddy"] }), route: "buddy" }),
    add({ newTask: task("right", { allowedRoutes: ["qa"] }), route: "qa" }),
    add({ newTask: task("right", { allowedRoutes: ["new-route"] }), route: "new-route" }),
    add({ newTask: task("right", { dependencies: ["right"] }) }),
    add({ newTask: task("right", { outputs: task("left").outputs }) }),
  ])
    assert.throws(() => checked(invalid));
  for (const invalid of [
    { workspace: undefined },
    { sourceReview: undefined },
    { reviewRoute: undefined },
    { reviewRoute: "mgr" },
    { finalReview: false },
    { humanAcceptance: false },
    { direct: true },
  ] as Partial<Config>[])
    assert.throws(() => checked(add(), graph(invalid)));
  assert.throws(() =>
    checked(add(), graph(), {
      ...managerIdea("targeted"),
      mode: "suggestion",
      targetTask: "left",
      baseVersion: 1,
    }),
  );
  const g = graph();
  const basis = captureIdeaBasis(g);
  const revisedWorkspace = graph({
    workspace: { repository: "/owner-pinned-fixture", base: "b".repeat(40), tasks: ["left"] },
  });
  assert.throws(() => validateManagerIdeaAdvice(add(), managerIdea("propose"), basis, revisedWorkspace));
});

test("priority is strict owner input only and forms part of its immutable request hash", () => {
  const g = graph();
  const priority = managerIdea("priority", 10);
  assert.deepEqual(validateUserIdea(priority, g), priority);
  assert.deepEqual(validateUserIdea(managerIdea("normal", 0), g), managerIdea("normal", 0));
  for (const bad of [-1, 11, 1.2, NaN, "10", null, { value: 10 }])
    assert.throws(() => validateUserIdea({ ...priority, priority: bad }, g));
  assert.notEqual(checked(none, g, priority).sha256, checked(none, g, { ...priority, priority: 0 }).sha256);
  assert.throws(() => checked({ ...none, priority: 10 }, g));
});

function claim(p: Project, id: string): Attempt {
  const a = p.claim();
  assert.ok(a, "Expected claim for " + id);
  assert.equal(a.task, id);
  return a;
}
function idea(p: Project, key: string) {
  const found = p.state().ideas?.find((i) => i.key === key);
  assert.ok(found);
  return found;
}
function queue(p: Project, req: UserIdeaRequest) {
  return p.idea(owner(req.id), req).key;
}
function plan(p: Project) {
  const a = claim(p, "@plan");
  p.receive(
    a.run,
    done,
    { tasks: p.state().config.tasks.map((t) => ({ id: t.id, route: "edit", reason: "fake fixture" })) },
    "started",
  );
}
function proposal(p: Project, key: string) {
  const a = claim(p, key);
  p.receive(a.run, done, add(), "started");
  const item = idea(p, key);
  assert.equal(item.status, "awaiting-decision", item.detail ?? "Expected owner approval");
  assert.equal(item.proposal?.autoAddEligible, false);
  assert.ok(item.proposal);
  return item.proposal.sha256;
}

test("queued manager idea priority is descending and stable FIFO for ties; existing attempts remain untouched", () => {
  const root = mkdtempSync(join(tmpdir(), "project-idea-priority-"));
  let p = new Project(root);
  try {
    p.create(config(), owner("start"));
    plan(p);
    const work = claim(p, "left");
    const first = queue(p, managerIdea("in-flight", 0));
    const manager = claim(p, first);
    const low = queue(p, managerIdea("low"));
    const highA = queue(p, managerIdea("high-a", 10));
    const medium = queue(p, managerIdea("medium", 4));
    const highB = queue(p, managerIdea("high-b", 10));
    assert.throws(() => queue(p, managerIdea("high-a", 9)));
    assert.equal(queue(p, managerIdea("high-a", 10)), highA);
    assert.equal(p.claim(), undefined);
    p.close();
    p = new Project(root);
    assert.equal(p.state().attempts.find((a) => a.run === work.run)?.status, "reserved");
    assert.equal(p.state().attempts.find((a) => a.run === manager.run)?.task, first);
    p.receive(manager.run, done, none, "started");
    for (const key of [highA, highB, medium, low]) {
      const a = claim(p, key);
      p.receive(a.run, done, none, "started");
    }
    assert.equal(p.state().attempts.filter((a) => a.task === "left").length, 1);
    assert.equal(p.state().tasks[0].version, 1);
  } finally {
    p.close();
    rmSync(root, { recursive: true, force: true });
  }
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (cwd: string, reason: string) =>
  git(
    cwd,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "core.hooksPath=" + join(cwd, "not-a-hook-directory"),
    "commit",
    "-qm",
    reason,
  );
const sourceFile = "same.txt";
const original = "LEFT=base\nRIGHT=base\n";
const left = original.replace("LEFT=base", "LEFT=edited");
const right = original.replace("RIGHT=base", "RIGHT=edited");
const combined = left.replace("RIGHT=base", "RIGHT=edited");
function gitFixture(overrides: Partial<Config> = {}) {
  const area = mkdtempSync(join(tmpdir(), "project-code-idea-"));
  const repo = join(area, "repo");
  const root = join(area, "projects", "demo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, sourceFile), original);
  writeFileSync(
    join(repo, "check.mjs"),
    'import assert from "node:assert/strict";import {readFileSync} from "node:fs";' +
      'const s=readFileSync("same.txt","utf8");assert.match(s,/LEFT=edited/);if(process.argv[2]==="combined")assert.match(s,/RIGHT=edited/);console.log("fixture verified source");console.error("fixture evidence");',
  );
  git(repo, "add", ".");
  commit(repo, "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, sourceFile), "untouched owner working tree\n");
  let p = new Project(root) as CodingProject;
  p.create(strictConfig(repo, base, overrides), owner("start"));
  plan(p);
  return {
    area,
    root,
    repo,
    base,
    get p() {
      return p;
    },
    restart() {
      p.close();
      p = new Project(root) as CodingProject;
      return p;
    },
    close() {
      p.close();
      rmSync(area, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}
function work(p: Project, id: string) {
  const found = p.state().tasks.find((t) => t.id === id);
  assert.ok(found);
  return found;
}
function finishCoding(f: ReturnType<typeof gitFixture>, a: Attempt, expected: string) {
  const workspace = editingWorkspace(f.p.state().config, a.task, a.route);
  assert.ok(workspace);
  assert.equal(workspace.repository, f.repo);
  assert.equal(workspace.base, f.base);
  const dir = isolatedCwd(f.repo, join(f.root, "runs", a.run + "-1"), f.base);
  assert.equal(git(dir, "rev-parse", "HEAD"), f.base);
  assert.equal(readFileSync(join(dir, sourceFile), "utf8"), original);
  writeFileSync(join(dir, sourceFile), expected);
  f.p.receive(a.run, done, { artifact: { [a.task + ".txt"]: a.task + " verified" } }, "started");
  const current = work(f.p, a.task);
  assert.equal(current.acceptedRun, a.run);
  assert.ok(f.p.state().attempts.find((x) => x.run === a.run)?.sourceSha256);
  return dir;
}
async function registerCombined(f: ReturnType<typeof gitFixture>, checkout: string, snapshot: string, id: string) {
  writeFileSync(join(checkout, sourceFile), snapshot);
  git(checkout, "add", sourceFile);
  commit(checkout, id);
  const preparation = f.p.prepareCodeValidation(checkout, git(checkout, "rev-parse", "HEAD"), [
    "check.mjs",
    snapshot === combined ? "combined" : "initial",
  ]);
  const result = await runCodeValidation({ ...preparation.target, evidenceDir: validationDir(f.root) });
  assert.equal(result.passed, true, result.reason ?? "Expected validation success");
  f.p.registerCodeValidation(owner(id), preparation, result.id);
  const review = claim(f.p, "@review");
  const artifacts: Record<string, string> = JSON.parse(review.input).artifacts;
  assert.ok(artifacts);
  f.p.receive(
    review.run,
    done,
    {
      pass: true,
      report: "Independent fixture reviewed exact source and owner evidence",
      evidence: Object.entries(artifacts).map(([file, text]) => ({ file, quote: text.trim().slice(0, 200).trim() })),
    },
    "started",
  );
  assert.equal(f.p.state().status, "awaiting-acceptance");
  return { preparation, result, review, artifacts };
}

test("local explicit coding adoption extends only the original pinned workspace and invalidates old review evidence", async () => {
  const f = gitFixture();
  try {
    const initial = claim(f.p, "left");
    const initialDir = finishCoding(f, initial, left);
    const checkout = join(f.area, "integration");
    git(f.repo, "worktree", "add", "-b", "integration", checkout, f.base);
    const old = await registerCombined(f, checkout, left, "old-validation");
    const oldApproval = f.p.state().approvals.find((a) => a.kind === "acceptance" && !a.decision)!;
    assert.ok(oldApproval);
    const key = queue(f.p, managerIdea("coding-proposal"));
    const sha = proposal(f.p, key);
    assert.equal(
      f.p.state().tasks.some((t) => t.id === "right"),
      false,
    );
    assert.deepEqual(f.p.state().config.workspace?.tasks, ["left"]);
    assert.throws(() => f.p.ideaDecision(owner("generic"), key, sha, "adopt"));
    assert.throws(() => f.p.ideaDecision({ entry: "gmail", actor: "bound owner", id: "mail" }, key, sha, "adopt-code"));
    assert.throws(() =>
      f.p.adoptCodingIdea({ entry: "delegated", actor: owner("x").actor, id: "wrong-entry" }, key, sha, true),
    );
    assert.throws(() => f.p.adoptCodingIdea({ ...owner("wrong-actor"), actor: "other actor" }, key, sha, true));
    assert.throws(() => f.p.adoptCodingIdea(owner("wrong-hash"), key, "0".repeat(64), true));
    assert.throws(() => f.p.adoptCodingIdea(owner("no-ack"), key, sha, false as true));
    assert.equal(f.p.state().tasks.length, 1);
    // Real direct local CLI command; no provider startup or probe is involved in an adoption.
    const request = join(f.area, "owner-request.json");
    const cli = join(import.meta.dirname, "../bin/agent-autoloop.ts");
    const invoke = (body: Record<string, unknown>) => {
      writeFileSync(request, JSON.stringify(body));
      return spawnSync(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", cli, "project", "idea-code-adopt", "demo", request],
        {
          encoding: "utf8",
          env: { ...process.env, AGENT_AUTOLOOP_HOME: f.area },
          timeout: 15000,
        },
      );
    };
    const auth = { id: "local-approve", key, sha256: sha, acknowledgePinnedWorkspace: true };
    for (const bad of [
      { ...auth, actor: "pretend-owner" },
      { ...auth, repository: f.repo },
      { ...auth, acknowledgePinnedWorkspace: false },
    ])
      assert.notEqual(invoke(bad).status, 0);
    const approved = invoke(auth);
    assert.equal(approved.status, 0, approved.stderr + approved.stdout);
    assert.equal(invoke(auth).status, 0, "same exact approval is idempotent");
    const changed = f.p.state();
    assert.equal(idea(f.p, key).status, "applied");
    assert.deepEqual(changed.config.workspace, { repository: f.repo, base: f.base, tasks: ["left", "right"] });
    assert.equal(work(f.p, "left").version, 1);
    assert.equal(work(f.p, "left").acceptedRun, initial.run);
    assert.equal(changed.tasks.filter((t) => t.id === "right").length, 1);
    assert.equal(changed.codeValidation, undefined);
    assert.notEqual(changed.review, true);
    assert.throws(() => f.p.decide(owner("old-acceptance"), oldApproval.id, "accept"));
    const next = claim(f.p, "right");
    assert.equal(next.version, 1);
    assert.equal(next.route.id, "edit");
    assert.equal(existsSync(worktreeLocation(join(f.root, "runs", next.run + "-1")).path), false);
    const nextDir = finishCoding(f, next, right);
    assert.notEqual(nextDir, initialDir);
    assert.equal(readFileSync(join(initialDir, sourceFile), "utf8"), left);
    assert.equal(readFileSync(join(f.repo, sourceFile), "utf8"), "untouched owner working tree\n");
    assert.equal(f.p.claim(), undefined, "Must register new combined owner validation before the independent reviewer");
    assert.throws(() => f.p.registerCodeValidation(owner("old-record"), old.preparation, old.result.id));
    const latest = await registerCombined(f, checkout, combined, "new-combined-validation");
    assert.notEqual(latest.preparation.sha256, old.preparation.sha256);
    assert.deepEqual(
      latest.preparation.sources.map((s) => s.task),
      ["left", "right"],
    );
    assert.ok(Object.keys(latest.artifacts).some((file) => file.startsWith("@source/run-" + next.run)));
    const acceptance = f.p.state().approvals.find((a) => a.kind === "acceptance" && !a.decision)!;
    f.p.decide(owner("accept-new-code"), acceptance.id, "accept");
    assert.equal(f.p.state().status, "accepted");
    f.restart();
    assert.equal(invoke(auth).status, 0);
    assert.equal(f.p.state().tasks.filter((t) => t.id === "right").length, 1);
    assert.equal(f.p.state().attempts.filter((a) => a.task === key).length, 1);
  } finally {
    f.close();
  }
});

test("code adoption cannot use stale advice or skip budget reservation when existing authorization is exhausted", () => {
  const f = gitFixture({ pools: { m: 10, e: 1, q: 2 } });
  try {
    const a = claim(f.p, "left");
    finishCoding(f, a, left);
    const oldKey = queue(f.p, managerIdea("stale-coding"));
    const oldSha = proposal(f.p, oldKey);
    f.p.update(owner("changed-text-contract"), "left", 1, {
      goal: "new owner revision",
      outputs: task("left").outputs,
      regenerate: ["left.txt"],
    });
    assert.throws(() => f.p.adoptCodingIdea(owner("stale-choice"), oldKey, oldSha, true));
    assert.deepEqual(f.p.state().config.workspace?.tasks, ["left"]);
    // The owner may register the exact new contract; ordinary scheduling still needs an authorized call.
    const key = queue(f.p, managerIdea("budget-coding"));
    const sha = proposal(f.p, key);
    f.p.adoptCodingIdea(owner("approve-budget-coding"), key, sha, true);
    assert.deepEqual(f.p.state().config.workspace?.tasks, ["left", "right"]);
    assert.equal(f.p.state().budget.e.limit, 1);
    assert.equal(f.p.state().budget.e.spent, 1);
    assert.equal(f.p.claim(), undefined);
    assert.ok(f.p.state().approvals.some((x) => x.kind === "budget" && x.task === "right" && !x.decision));
    assert.equal(
      f.p.state().attempts.some((x) => x.task === "right"),
      false,
    );
    assert.equal(f.p.state().budget.e.reserved, 0);
  } finally {
    f.close();
  }
});
