// A passing receipt is not interchangeable with source from a different version or checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";
import { isolatedCwd, worktreeLocation } from "../worker/worktree.ts";
import { captureCodeInputs } from "../plugins/project-manager/source-review.ts";
import { verifySourceEvidence } from "../plugins/project-manager/source-evidence.ts";

const owner = { entry: "owner", actor: "owner", id: "start" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const outputs = [
  { name: "a.txt", equals: "pass" },
  { name: "b.txt", equals: "pass" },
];
const good = { artifact: { "a.txt": "pass", "b.txt": "pass" }, report: "complete from a single checkout" };
function fixture(partial: boolean, strict = false, graph = false) {
  const area = mkdtempSync(join(tmpdir(), "coding-versions-"));
  const root = join(area, "project");
  const repository = join(area, "source");
  mkdirSync(repository);
  git(repository, "init", "-q");
  git(repository, "config", "core.autocrlf", "false");
  writeFileSync(join(repository, "source.txt"), "pinned base");
  git(repository, "add", ".");
  git(
    repository,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "base",
  );
  const base = git(repository, "rev-parse", "HEAD");
  const program = join(area, "model.mjs");
  writeFileSync(
    program,
    `#!/usr/bin/env node
import assert from "node:assert/strict";
import {writeFileSync,readFileSync,existsSync} from "node:fs";
const args=process.argv.slice(2);
const req=JSON.parse(args[args.indexOf("-p")+1].split("\\n").at(-1));
const data=typeof req.data==="string"?JSON.parse(req.data):req.data;
assert.equal(args[args.indexOf("--mode")+1],"accept-edits");
assert.equal(readFileSync("source.txt","utf8"),"pinned base");
assert.equal(existsSync("part-a.txt"),false);
assert.equal(existsSync("part-b.txt"),false);
assert.deepEqual(req.outputs.map(o=>o.name).sort(),["a.txt","b.txt"]);
assert.equal(data.reuse,undefined);
assert.equal(data.previous,undefined);
const run=Number(process.env.AGENT_AUTOLOOP_RUN), partial=${partial};
const artifact={};
if(!partial||run!==2){writeFileSync("part-a.txt","a from run "+run);artifact["a.txt"]="pass";}
if(!partial||run!==1){writeFileSync("part-b.txt","b from run "+run);artifact["b.txt"]="pass";}
writeFileSync("source.txt","source v"+req.version+" run "+run);
console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"fixture-"+run,response:JSON.stringify({artifact,report:"fixture result"})}}));
`,
    { mode: 0o755 },
  );
  const shim = join(area, "model.cmd");
  if (process.platform === "win32") writeFileSync(shim, '@"node" "%~dp0\\model.mjs" %*\r\n');
  const config: Config = {
    goal: "deliver source",
    inputs: "",
    acceptance: "both outputs and fresh source",
    manager: "editor",
    routes: [
      {
        id: "editor",
        app: "offline fake",
        use: "antigravity",
        pool: "editor",
        program: process.platform === "win32" ? shim : program,
      },
    ],
    pools: { editor: 5 },
    entries: ["owner"],
    direct: true,
    humanAcceptance: true,
    workspace: { repository, base, tasks: ["code"] },
    tasks: [
      { id: "code", goal: "v1 source", input: "", outputs, dependencies: [], allowedRoutes: ["editor"], maxCalls: 4 },
    ],
  };
  if (strict) {
    config.sourceReview = true;
    config.finalReview = true;
    config.reviewRoute = "qa";
    config.pools.qa = 2;
    config.routes.push({
      id: "qa",
      app: "offline reviewer",
      use: "antigravity",
      pool: "qa",
      program: config.routes[0].program,
    });
  }
  if (graph) {
    config.direct = false;
    config.workspace!.tasks = ["up", "down"];
    config.tasks = ["up", "down"].map((id) => ({
      id,
      goal: id,
      input: "",
      dependencies: id === "down" ? ["up"] : [],
      allowedRoutes: ["editor"],
      outputs: [{ name: id + ".txt", equals: "pass" }],
    }));
  }
  const project = new Project(root);
  project.create(config, owner);
  const runner = scheduler(project, root);
  const worktree = (run: number) => worktreeLocation(join(root, "runs", run + "-1")).path;
  const until = async (predicate: () => boolean) => {
    const deadline = Date.now() + 90000;
    while (!predicate() && Date.now() < deadline) {
      await runner.tick();
      const failed = project.state().attempts.find((a) => a.status === "done" && a.result?.outcome === "failed");
      assert.equal(failed, undefined, JSON.stringify(failed && { run: failed.run, error: failed.result?.error }));
      await delay(50);
    }
    assert.ok(predicate(), JSON.stringify(project.state().attempts.map((a) => [a.run, a.status, a.result])));
  };
  const close = () => {
    runner.close();
    project.close();
    rmSync(area, { recursive: true, force: true, maxRetries: 5 });
  };
  return { config, project, runner, root, worktree, until, close };
}

test("a recovered successful v1 receipt cannot satisfy v2 even with identical text checks", async () => {
  const f = fixture(false, true);
  try {
    const old = f.project.claim()!;
    const dir = join(f.root, "runs", old.run + "-1");
    mkdirSync(dir, { recursive: true });
    const cwd = isolatedCwd(f.config.workspace!.repository, dir, f.config.workspace!.base);
    writeFileSync(join(cwd, "source.txt"), "obsolete v1");
    f.project.update({ ...owner, id: "v2" }, "code", 1, { goal: "v2 source, same checks", outputs });
    f.project.recover([]);
    writeFileSync(
      join(dir, "stdout-1.log"),
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", conversation_id: "v1", response: JSON.stringify(good) },
      }),
    );
    writeFileSync(join(dir, "exit-1"), "0");
    await f.runner.tick();
    assert.equal(f.project.state().attempts[0].status, "done");
    assert.equal(f.project.state().tasks[0].accepted, undefined, "late v1 must never satisfy v2");
    assert.equal(f.project.state().tasks[0].reuse, undefined);
    await f.until(() => !!f.project.state().tasks[0].accepted);
    const state = f.project.state(),
      current = state.attempts[1];
    assert.equal(current.version, 2);
    assert.equal(state.tasks[0].acceptedRun, current.run);
    assert.ok(current.sourceSha256);
    assert.ok(verifySourceEvidence(f.root, f.config.workspace!, current, current.sourceSha256!));
    assert.equal(readFileSync(join(f.worktree(current.run), "source.txt"), "utf8"), "source v2 run 2");
    const staged = captureCodeInputs(
      f.root,
      state.config,
      state.tasks,
      state.attempts,
      "candidate",
      f.config.workspace!.base,
      ["--test"],
    );
    assert.deepEqual(
      staged.sources.map((s) => [s.run, s.version]),
      [[current.run, 2]],
    );
    writeFileSync(join(f.worktree(current.run), "source.txt"), "mutated after acceptance");
    assert.throws(
      () =>
        captureCodeInputs(f.root, state.config, state.tasks, state.attempts, "candidate", f.config.workspace!.base, [
          "--test",
        ]),
      /source.*changed|accepted.*source/i,
    );
    assert.equal(readFileSync(join(cwd, "source.txt"), "utf8"), "obsolete v1");
  } finally {
    f.close();
  }
});

test("partial coding attempts cannot splice receipts or inherit uncommitted source from previous attempts", async () => {
  const f = fixture(true);
  try {
    for (const run of [1, 2]) {
      await f.until(() => f.project.state().attempts.find((a) => a.run === run)?.status === "done");
      const s = f.project.state(),
        a = s.attempts.find((a) => a.run === run)!;
      assert.equal(s.tasks[0].accepted, undefined);
      assert.equal(s.tasks[0].reuse, undefined, "coding receipts are all-or-nothing");
      assert.deepEqual(a.outputs, outputs);
      assert.ok(s.tasks[0].problem);
      f.project.control({ ...owner, id: "retry-" + run }, "code", "retry", {
        route: "editor",
        change: "full independent attempt " + run,
      });
    }
    await f.until(() => f.project.state().status === "awaiting-acceptance");
    const state = f.project.state();
    assert.equal(state.tasks[0].acceptedRun, 3);
    assert.deepEqual(state.tasks[0].accepted, good.artifact);
    assert.ok(state.attempts[2].sourceSha256);
    assert.equal(readFileSync(join(f.worktree(3), "part-a.txt"), "utf8"), "a from run 3");
    assert.equal(readFileSync(join(f.worktree(3), "part-b.txt"), "utf8"), "b from run 3");
    assert.equal(existsSync(join(f.worktree(1), "part-b.txt")), false);
    assert.equal(existsSync(join(f.worktree(2), "part-a.txt")), false);
  } finally {
    f.close();
  }
});

test("a successful text receipt without its registered coding worktree is rejected", () => {
  const f = fixture(false);
  try {
    const a = f.project.claim()!;
    f.project.receive(a.run, { outcome: "done" }, good, "started");
    const state = f.project.state();
    assert.equal(state.tasks[0].accepted, undefined);
    assert.ok(state.tasks[0].problem);
    assert.equal(state.attempts[0].sourceSha256, undefined);
    assert.equal(state.status, "working");
    f.project.control({ ...owner, id: "retry-with-binary" }, "code", "retry", {
      route: "editor",
      change: "create worktree now",
    });
    const next = f.project.claim()!;
    const cwd = isolatedCwd(
      f.config.workspace!.repository,
      join(f.root, "runs", next.run + "-1"),
      f.config.workspace!.base,
    );
    writeFileSync(join(cwd, "unreviewable.bin"), Buffer.from([0, 255, 1]));
    f.project.receive(next.run, { outcome: "done" }, good, "started");
    assert.equal(f.project.state().tasks[0].accepted, undefined);
    assert.match(f.project.state().attempts[1].result?.error ?? "", /binary|UTF-8/i);
  } finally {
    f.close();
  }
});

test("coding dependency run vector and version both refresh after upstream revision", () => {
  const f = fixture(false, false, true);
  try {
    const plan = f.project.claim()!;
    f.project.receive(
      plan.run,
      { outcome: "done" },
      { tasks: ["up", "down"].map((id) => ({ id, route: "editor", reason: "fixture" })) },
      "started",
    );
    const deliver = (a: NonNullable<ReturnType<Project["claim"]>>) => {
      const cwd = isolatedCwd(
        f.config.workspace!.repository,
        join(f.root, "runs", a.run + "-1"),
        f.config.workspace!.base,
      );
      writeFileSync(join(cwd, "source.txt"), a.task + " v" + a.version + " run " + a.run);
      f.project.receive(
        a.run,
        { outcome: "done" },
        { artifact: { [a.task + ".txt"]: "pass" }, report: "fixture" },
        "started",
      );
    };
    const up = f.project.claim()!;
    deliver(up);
    assert.equal(f.project.state().tasks.find((t) => t.id === "up")?.acceptedRun, up.run);
    const down = f.project.claim()!;
    assert.deepEqual(down.dependencyVersions, { up: 1 });
    assert.deepEqual(down.dependencyRuns, { up: up.run });
    f.project.update({ ...owner, id: "change-up" }, "up", 1, {
      goal: "new upstream",
      outputs: [{ name: "up.txt", equals: "pass" }],
    });
    deliver(down);
    assert.ok(f.project.state().tasks.every((t) => t.version === 2 && !t.accepted && !t.acceptedRun && !t.reuse));
    const freshUp = f.project.claim()!;
    deliver(freshUp);
    const freshDown = f.project.claim()!;
    assert.deepEqual(freshDown.dependencyVersions, { up: 2 });
    assert.deepEqual(freshDown.dependencyRuns, { up: freshUp.run });
    assert.notEqual(freshUp.run, up.run);
    assert.notEqual(freshDown.run, down.run);
    deliver(freshDown);
    assert.equal(f.project.state().status, "awaiting-acceptance");
    assert.deepEqual(
      f.project.state().tasks.map((t) => t.acceptedRun),
      [freshUp.run, freshDown.run],
    );
  } finally {
    f.close();
  }
});
