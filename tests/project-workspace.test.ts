// A project must never grant edit from a prompt, change the common checkout, or lose a contributor's tree on restart.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";
import { summarize } from "../plugins/project-manager/summary.ts";
import claude from "../plugins/claude/agent.ts";
import { isolatedCwd, worktreeLocation } from "../worker/worktree.ts";

const owner = { entry: "owner", actor: "owner", id: "start" };
const receipt = (id: string, long: boolean) =>
  long && id !== "report"
    ? `# ${id} receipt\n` + `${id} verified detail. `.repeat(950) + `\n${id} exact proof at the end.`
    : "checked";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const task = (id: string) => ({
  id,
  goal: id,
  input: "",
  allowedRoutes: ["editor"],
  dependencies: [],
  outputs: [{ name: id + ".txt", equals: "checked" }],
});
function fixture() {
  const area = mkdtempSync(join(tmpdir(), "project-worktree-"));
  const repository = join(area, "source repo");
  mkdirSync(repository);
  git(repository, "init", "-q");
  const commit = (contents: string) => {
    writeFileSync(join(repository, "same.txt"), contents);
    git(repository, "add", "same.txt");
    git(
      repository,
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=Test",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      contents,
    );
    return git(repository, "rev-parse", "HEAD");
  };
  const base = commit("pinned");
  const head = commit("later");
  writeFileSync(join(repository, "same.txt"), "owner dirty");
  const config: Config = {
    goal: "two proposed changes",
    inputs: "",
    acceptance: "inspect both worktrees",
    entries: ["owner"],
    manager: "editor",
    routes: [{ id: "editor", app: "Fixture", use: "antigravity", pool: "p" }],
    pools: { p: 10 },
    maxConcurrent: 2,
    finalReview: true,
    humanAcceptance: true,
    tasks: [task("left"), task("right"), { ...task("report"), dependencies: ["left", "right"] }],
    workspace: { repository, base, tasks: ["left", "right"] },
  };
  return { area, repository, head, base, config };
}

test("only named tasks with explicit editable routes and immutable local baselines can opt in", () => {
  const { area, base, config, repository } = fixture();
  try {
    Project.validate(config);
    for (const bad of [
      { workspace: { repository, base: "HEAD", tasks: ["left"] } },
      { workspace: { repository: "relative", base, tasks: ["left"] } },
      { workspace: { repository, base: "f".repeat(40), tasks: ["left"] } },
      { workspace: { repository, base, tasks: ["@review"] } },
      { tasks: [{ ...task("left"), allowedRoutes: undefined }, task("right")] },
      { humanAcceptance: false },
      { routes: [{ id: "editor", app: "Text", use: "workbuddy", model: "model", pool: "p" }] },
      { routes: [{ id: "editor", app: "Shell", use: "command", command: ["node"], pool: "p" }] },
    ])
      assert.throws(() => Project.validate({ ...config, ...bad }), /worktree|workspace|工作树/i);
  } finally {
    rmSync(area, { recursive: true, force: true });
  }
});

// The shim is a local executable, not an SDK mock. The production adapter, worker and process supervisor still run.
function fakeApp(area: string) {
  const script = join(area, "fake.mjs");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
const here = dirname(fileURLToPath(import.meta.url));
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const packet = JSON.parse(arg("-p").split("\\n").at(-1));
const long = existsSync(join(here, "expect-long"));
const receipt = ${receipt.toString()};
const rows = new Map();
const load = (file, parent) => {
  const path = parent ? join(parent, file.path) : file.path;
  const bytes = readFileSync(path);
  assert.equal(bytes.length, file.bytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
  return {path, text:bytes.toString("utf8")};
};
if (packet.data?.format === "allbots-context-v1") {
  const walk = (ref, parent) => {
    const {path,text} = load(ref,parent);
    const page = JSON.parse(text);
    assert.equal(page.format,"allbots-context-v1");
    for (const child of page.pages ?? []) walk(child,dirname(path));
    for (const row of page.entries ?? []) rows.set(row.key,{...row, parent:dirname(path)});
  };
  walk(packet.files[0]);
  assert.equal(rows.size, packet.data.entries);
}
const indexed = Array.isArray(packet.files) && Object.hasOwn(packet, "data");
const req = indexed ? packet.data : packet;
// With no indexed files the original short prompt carries a JSON string at data;
// staged prompts instead carry its decoded object and pointer-addressable files.
if (typeof req.data === "string") req.data = JSON.parse(req.data);
const ptr = key => {
  if (rows.size) {
    const row = rows.get(key);
    if (!row) return undefined;
    if (row.kind === "text") return load(row.file,row.parent).text;
    if (row.kind === "value") return row.value;
    return row.kind === "array" ? [] : {};
  }
  if (indexed) {
    const file = packet.files.find(file=>file.key===key);
    if(file) return load(file).text;
  }
  return key.slice(1).split("/").reduce((v,k)=>v?.[k],req);
};
const planned = !!ptr("/routes");
const reviewing = !!ptr("/artifacts");
const task = ptr("/task") ?? (reviewing ? "review" : planned ? "plan" : undefined);
assert.ok(task, "unrecognized task protocol");
assert.ok(!(planned && reviewing));
const edit = task === "left" || task === "right";
assert.equal(arg("--mode"), edit ? "accept-edits" : "plan");
assert.equal(arg("--model"), long && reviewing ? "qa-fixture" : "editor-fixture");
const stamp = { task, cwd: process.cwd(), mode: arg("--mode"), model: arg("--model") };
writeFileSync(join(here, task + ".entered"), JSON.stringify(stamp), {flag: "wx"});
let result;
if (edit) {
  assert.equal(process.env.GIT_WORK_TREE, undefined);
  assert.equal(readFileSync("same.txt", "utf8"), "pinned");
  for(let i = 0; !existsSync(join(here, "release")); i++) {
    if(i > 1200) throw new Error("peer never entered");
    await setTimeout(50);
  }
  writeFileSync("same.txt", task);
  writeFileSync("new.txt", task + " new file");
} else {
  assert.equal(existsSync("same.txt"), false);
}
if(planned) {
  assert.equal(req.routes.some(r=>r.id==="qa"), false, "review-only route cannot be planned");
  result = {tasks: req.tasks.map(t => ({id:t.id, route:"editor", reason:"fixture"}))};
} else if (reviewing) {
  if(long) assert.ok(packet.files.length, "long review must actually use staged files");
  const evidence = ["left","right","report"].map(id=>{
    const file = id + ".txt";
    const actual = ptr("/artifacts/" + file);
    assert.equal(actual, receipt(id,long), "review must see complete output " + file);
    return {file,quote:long && id !== "report" ? id + " exact proof at the end." : actual};
  });
  result = {pass:true, report:"text receipts checked", evidence};
} else {
  if(task==="report") {
    for(const id of ["left","right"]) assert.equal(ptr("/data/dependencies/"+id+"/"+id+".txt"), receipt(id,long));
    if(long) assert.ok(packet.files.length, "long dependency handoff must actually use staged files");
  }
  result = {artifact:{[task + ".txt"]:receipt(task,long)}, report: task};
}
console.log(JSON.stringify({event:"result",result:{status:"SUCCESS", conversation_id: "test-" + task, response:JSON.stringify(result)}}));
`,
    { mode: 0o755 },
  );
  if (process.platform !== "win32") return script;
  const shim = join(area, "fake.cmd");
  writeFileSync(shim, '@"node" "%~dp0\\fake.mjs" %*\r\n');
  return shim;
}

async function exerciseWorkspace(independent: boolean) {
  const { area, repository, head, base, config } = fixture();
  const root = join(area, "projects", "isolated");
  let project = new Project(root);
  let runner = scheduler(project, root);
  const savedWorkTree = process.env.GIT_WORK_TREE;
  const restoreEnv = () => {
    if (savedWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = savedWorkTree;
  };
  const stamp = (t: string) => JSON.parse(readFileSync(join(area, t + ".entered"), "utf8"));
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 60000;
    while (!condition() && Date.now() < deadline) {
      await runner.tick();
      const failed = project.state().attempts.find((a) => a.status === "done" && a.result?.outcome !== "done");
      assert.equal(
        failed,
        undefined,
        JSON.stringify(
          failed && {
            task: failed.task,
            result: failed.result,
            logs: join(root, "runs", failed.run + "-1", "stderr-1.log"),
          },
        ),
      );
      await setTimeout(70);
    }
    assert.ok(condition(), JSON.stringify(project.state().attempts.map((a) => [a.task, a.result?.error])));
  };
  try {
    const program = fakeApp(area);
    config.routes[0] = { ...config.routes[0], program, model: "editor-fixture" };
    if (independent) {
      writeFileSync(join(area, "expect-long"), "long");
      config.routes.push({
        id: "qa",
        app: "Independent fixture reviewer",
        use: "antigravity",
        pool: "qa",
        program,
        model: "qa-fixture",
      });
      config.reviewRoute = "qa";
      config.pools.qa = 1;
      for (const t of config.tasks.filter((t) => t.id !== "report"))
        t.outputs = [{ name: t.id + ".txt", contains: [t.id + " exact proof at the end."] }];
    }
    project.create(config, owner);
    process.env.GIT_WORK_TREE = repository;
    await until(() => ["left", "right"].every((t) => existsSync(join(area, t + ".entered"))));
    restoreEnv();
    const before = summarize(project.state(), root).worktrees!;
    assert.equal(before.length, 2);
    assert.equal(runner.queue().active, 2);
    assert.notEqual(stamp("left").cwd, stamp("right").cwd);
    for (const w of before) {
      assert.equal(realpathSync(stamp(w.task).cwd), realpathSync(w.path));
      assert.equal(w.base, base);
      assert.equal(git(w.path, "symbolic-ref", "--short", "HEAD"), w.branch);
      assert.equal(git(w.path, "rev-parse", "HEAD"), base);
    }
    runner.close();
    project.close();
    project = new Project(root);
    runner = scheduler(project, root);
    writeFileSync(join(area, "release"), "continue");
    await until(() => project.state().status === "awaiting-acceptance");
    const progress = execFileSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        join(import.meta.dirname, "../bin/agent-autoloop.ts"),
        "project",
        "progress",
        "isolated",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, AGENT_AUTOLOOP_HOME: area },
        timeout: 30000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const after: typeof before = JSON.parse(progress).worktrees;
    assert.deepEqual(after, before);
    assert.equal(project.state().attempts.length, 5);
    const review = project.state().attempts.find((a) => a.task === "@review")!;
    assert.equal(review.route.id, independent ? "qa" : "editor");
    if (independent) {
      assert.equal(project.state().budget.qa.spent, 1);
      assert.deepEqual(
        review.reviewEvidence,
        ["left", "right", "report"].map((id) => ({
          file: id + ".txt",
          quote: id === "report" ? "checked" : id + " exact proof at the end.",
        })),
      );
    }
    for (const w of after) {
      assert.equal(isolatedCwd(repository, join(root, "runs", w.run + "-1"), base), realpathSync(w.path));
      assert.equal(readFileSync(join(w.path, "same.txt"), "utf8"), w.task);
      assert.equal(readFileSync(join(w.path, "new.txt"), "utf8"), w.task + " new file");
    }
    assert.equal(git(repository, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(join(repository, "same.txt"), "utf8"), "owner dirty");
    assert.equal(existsSync(join(repository, "new.txt")), false);
    for (const t of ["plan", "report", "review"]) assert.equal(stamp(t).mode, "plan");
  } finally {
    restoreEnv();
    writeFileSync(join(area, "release"), "cleanup");
    runner.close();
    project.close();
    rmSync(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test("project scheduler runs concurrent same-file edits from a pinned base, then a read-only review after restart", async () => {
  await exerciseWorkspace(false);
});

test("independent reviewer remains read-only and checks complete indexed artifacts from concurrent pinned worktrees", async () => {
  await exerciseWorkspace(true);
});

test("a failed checkout never reaches the project CLI or writes into an unregistered directory", async () => {
  const { area, repository, config } = fixture();
  const root = join(area, "failed");
  const project = new Project(root);
  const runner = scheduler(project, root);
  try {
    config.routes[0].program = fakeApp(area);
    project.create(
      {
        ...config,
        direct: true,
        finalReview: false,
        tasks: [task("left")],
        workspace: { ...config.workspace!, tasks: ["left"] },
      },
      owner,
    );
    const { path } = worktreeLocation(join(root, "runs", "1-1"));
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "same.txt"), "not a worktree");
    await runner.tick();
    await runner.tick();
    assert.equal(project.state().attempts[0].launch, "not-started");
    assert.equal(project.state().attempts[0].result?.outcome, "failed");
    assert.equal(project.state().budget.p.spent, 0);
    assert.equal(readFileSync(join(repository, "same.txt"), "utf8"), "owner dirty");
    assert.equal(readFileSync(join(path, "same.txt"), "utf8"), "not a worktree");
    assert.equal(existsSync(join(area, "left.entered")), false);
    assert.equal(summarize(project.state(), root).worktrees![0].present, false);
  } finally {
    runner.close();
    project.close();
    rmSync(area, { recursive: true, force: true });
  }
});

test("an editing route may be given its own reference files but not the worker's control folder", () => {
  const argv = claude.command({
    prompt: "fixture",
    session: "id",
    resume: null,
    cwd: "checkout",
    access: "edit",
    program: "unused",
    folder: "private-receipts",
    referenceDir: "only-staged-inputs",
    contextFile: "unused",
  });
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.equal(argv[argv.indexOf("--add-dir") + 1], "only-staged-inputs");
  assert.ok(!argv.includes("private-receipts"));
});
