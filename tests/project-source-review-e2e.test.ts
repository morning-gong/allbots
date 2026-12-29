// Offline vendor doubles run through the production scheduler, worktrees, CLI validation, and reviewer transport.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { verifyCodeValidation } from "../plugins/project-manager/code-validation.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

const owner = { entry: "owner", actor: "owner", id: "start" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (cwd: string, message: string) =>
  git(
    cwd,
    "-c",
    "user.name=Offline Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    message,
  );
const ids = ["left", "right"];
const token = { left: "LEFT verified source edit at the beginning", right: "RIGHT verified source edit at the end" };
const middle = "same source line retained\n".repeat(700);
const original = "BASE LEFT\n" + middle + "BASE RIGHT\n";
const sourceFor = (id: string) =>
  id === "left" ? original.replace("BASE LEFT", token.left) : original.replace("BASE RIGHT", token.right);
const combined = original.replace("BASE LEFT", token.left).replace("BASE RIGHT", token.right);
// Keep receipts below the per-leaf staging threshold but above the transport's aggregate inline threshold.
// The independent reviewer must follow paged JSON Pointer manifests rather than rely on a single inline object.
const receipt = (id: string) =>
  id + " text-only handoff; inspect the real source instead\n" + "offline review detail\n".repeat(300);

function fakeApp(area: string, journey = false) {
  const script = join(area, "fake-source-review.mjs");
  writeFileSync(
    script,
    [
      "#!/usr/bin/env node",
      'import assert from "node:assert/strict";',
      'import { createHash } from "node:crypto";',
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      'import { dirname, join } from "node:path";',
      'import { fileURLToPath } from "node:url";',
      'import { setTimeout } from "node:timers/promises";',
      "const here=dirname(fileURLToPath(import.meta.url));",
      'if(process.argv.includes("models")){console.log("planner-fixture\\tPlanner\\neditor-fixture\\tEditor\\nqa-fixture\\tQA");process.exit(0)}',
      `const journey=${journey};`,
      "const original=" + JSON.stringify(original) + ", tokens=" + JSON.stringify(token) + ";",
      "const receipt=" + receipt.toString() + ";",
      "const arg=name=>process.argv[process.argv.indexOf(name)+1];",
      'if(arg("-p")==="/model"){console.log(JSON.stringify({command:{data:{id:arg("--model")}}}));process.exit(0)}',
      'const packet=JSON.parse(arg("-p").split("\\n").at(-1));',
      "const rows=new Map();",
      "const load=(file,parent)=>{const path=parent?join(parent,file.path):file.path, bytes=readFileSync(path);",
      'assert.equal(bytes.length,file.bytes);assert.equal(createHash("sha256").update(bytes).digest("hex"),file.sha256);return {path,text:bytes.toString("utf8")};};',
      'const walk=(ref,parent)=>{const {path,text}=load(ref,parent), page=JSON.parse(text);assert.equal(page.format,"allbots-context-v1");',
      "for(const child of page.pages??[])walk(child,dirname(path));for(const row of page.entries??[]){assert.ok(!rows.has(row.key));rows.set(row.key,{...row,parent:dirname(path)})}};",
      'const manifest=packet.data?.format==="allbots-context-v1";',
      "if(manifest){walk(packet.files[0]);assert.equal(rows.size,packet.data.entries)}",
      'const indexed=Array.isArray(packet.files)&&Object.hasOwn(packet,"data");',
      "const request=indexed?packet.data:packet;",
      'if(typeof request.data==="string")request.data=JSON.parse(request.data);',
      'const decode=key=>key.replaceAll("~1","/").replaceAll("~0","~");',
      'const ptr=key=>{ if(manifest){const row=rows.get(key);if(!row)return; if(row.kind==="text")return load(row.file,row.parent).text;',
      'if(row.kind==="value")return row.value;return row.kind==="array"?[]:{}}',
      "if(indexed){const file=packet.files.find(f=>f.key===key);if(file)return load(file).text}",
      'return key.slice(1).split("/").map(decode).reduce((v,k)=>v?.[k],request)};',
      'const planned=!!ptr("/routes"), reviewing=!!ptr("/artifacts");',
      'const task=ptr("/task")??(planned?"plan":reviewing?"review":undefined);assert.ok(task);',
      'const edit=task==="left"||task==="right";',
      'assert.equal(arg("--mode"),edit?"accept-edits":"plan");assert.equal(arg("--model"),reviewing?"qa-fixture":journey&&planned?"planner-fixture":"editor-fixture");',
      'const v=ptr("/version")??1; const stamp=journey&&edit?task+"."+v:task;',
      'writeFileSync(join(here,stamp+".entered"),process.cwd(),{flag:reviewing?"w":"wx"});',
      "let result;",
      'if(planned){assert.ok(!request.routes.some(r=>r.id==="qa"));if(journey){const t=(id,dependencies)=>({id,goal:id,input:"",dependencies,outputs:[{name:id+".txt",contains:[id+" text-only handoff; inspect the real source instead"]}],allowedRoutes:["editor"],maxCalls:1,route:"editor",reason:"fixture"});result={tasks:[t("left",[]),t("right",[]),t("join",["left","right"])],pools:{planner:1,editor:3,qa:1}}}else result={tasks:request.tasks.map(t=>({id:t.id,route:"editor",reason:"test fixture"}))}}',
      'else if(edit){assert.equal(readFileSync("same.txt","utf8"),original);',
      'for(let i=0;!existsSync(join(here,"release"));i++){if(i>1200)throw Error("peer did not enter");await setTimeout(50)}',
      'writeFileSync("same.txt",task==="left"?original.replace("BASE LEFT",journey&&v===1?"OBSOLETE OLD LEFT":tokens.left):original.replace("BASE RIGHT",tokens.right));',
      'result={artifact:{[task+".txt"]:receipt(task)},report:"edited named worktree without merging"}}',
      'else if(journey&&task==="join"){assert.equal(ptr("/data/dependencies/left/left.txt"),receipt("left"));assert.equal(ptr("/data/dependencies/right/right.txt"),receipt("right"));result={artifact:{"join.txt":receipt("join")},report:"two accepted dependencies"}}',
      "else {",
      'assert.ok(manifest,"real source review must transport complete staged manifest");assert.equal(existsSync("same.txt"),false,"reviewer must be separate from edit checkout");',
      'const artifacts=Object.fromEntries([...rows].filter(([k,row])=>k.startsWith("/artifacts/")&&(row.kind==="text"||row.kind==="value")).map(([k])=>[decode(k.slice("/artifacts/".length)),ptr(k)]));',
      'assert.equal(artifacts["left.txt"],receipt("left"));assert.equal(artifacts["right.txt"],receipt("right"));',
      'if(journey)assert.equal(artifacts["join.txt"],receipt("join"));',
      'const source=Object.entries(artifacts).filter(([name])=>name.startsWith("@source/"));',
      'const validation=Object.entries(artifacts).filter(([name])=>name.startsWith("@validation/"));',
      "assert.equal(source.filter(([name])=>/\\/change-\\d+$/.test(name)).length,2);",
      "const left=source.find(([name,text])=>/\\/change-\\d+$/.test(name)&&text.includes(tokens.left));",
      "const right=source.find(([name,text])=>/\\/change-\\d+$/.test(name)&&text.includes(tokens.right));",
      "assert.ok(left&&right);assert.notEqual(left[0],right[0]);",
      'assert.ok(left[1].includes(original.replace("BASE LEFT",tokens.left)));assert.ok(right[1].includes(original.replace("BASE RIGHT",tokens.right)));',
      'assert.ok(validation.length>=3,"integrated validation evidence must be present");',
      'assert.ok(validation.some(([name,text])=>name.endsWith("integration.diff")&&text.includes(tokens.left)&&text.includes(tokens.right)), "need actual combined git diff");',
      'assert.ok(validation.some(([name,text])=>name.endsWith("integration-stdout.log")&&text.includes("combined source fixture passes")), "need real Node test output");',
      'const evidence=Object.entries(artifacts).map(([file,text])=>{assert.equal(typeof text,"string");',
      "const phrase=text.includes(tokens.left)?tokens.left:text.includes(tokens.right)?tokens.right:text.trim().slice(0,200).trim();",
      "assert.ok(phrase);return {file,quote:phrase}});",
      'writeFileSync(join(here,"review-evidence.json"),JSON.stringify(evidence));',
      'result={pass:true,report:"all source snapshots and actual validation checked",evidence};',
      "}",
      'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"offline-"+task,response:JSON.stringify(result)}}));',
    ].join("\n"),
    { mode: 0o755 },
  );
  if (process.platform !== "win32") return script;
  const shim = join(area, "fake-source-review.cmd");
  writeFileSync(shim, '@"node" "%~dp0\\fake-source-review.mjs" %*\r\n');
  return shim;
}

test("sourceReview gates final reviewer on real owner validation, supplies full same-file diffs, and rejects stale approval", async () => {
  const area = mkdtempSync(join(tmpdir(), "project-source-review-e2e-"));
  const repo = join(area, "source");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "same.txt"), original);
  writeFileSync(
    join(repo, "check.test.mjs"),
    [
      'import {readFileSync} from "node:fs";',
      'import {test} from "node:test";',
      'import assert from "node:assert/strict";',
      'test("combined source fixture passes",()=>assert.equal(readFileSync("same.txt","utf8"),' +
        JSON.stringify(combined) +
        "));",
    ].join("\n"),
  );
  git(repo, "add", "same.txt", "check.test.mjs");
  commit(repo, "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "same.txt"), "untouched owner changes");
  const root = join(area, "projects", "demo");
  const project = new Project(root);
  const runner = scheduler(project, root);
  const cli = join(import.meta.dirname, "../bin/agent-autoloop.ts");
  const tickUntil = async (condition: () => boolean) => {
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
            stderr: existsSync(join(root, "runs", failed.run + "-1", "stderr-1.log"))
              ? readFileSync(join(root, "runs", failed.run + "-1", "stderr-1.log"), "utf8")
              : "",
          },
        ),
      );
      await delay(50);
    }
    assert.ok(condition(), JSON.stringify(project.state().attempts.map((a) => [a.task, a.result?.error])));
  };
  try {
    const program = fakeApp(area);
    const config: Config = {
      goal: "independent source review fixture",
      inputs: "",
      acceptance: "both source edits and integrated Node test",
      manager: "editor",
      reviewRoute: "qa",
      finalReview: true,
      humanAcceptance: true,
      sourceReview: true,
      workspace: { repository: repo, base, tasks: ids },
      entries: ["owner"],
      pools: { editor: 3, qa: 2 },
      maxConcurrent: 2,
      routes: [
        {
          id: "editor",
          app: "Offline fake editor",
          use: "antigravity",
          pool: "editor",
          model: "editor-fixture",
          program,
        },
        { id: "qa", app: "Offline fake reviewer", use: "antigravity", pool: "qa", model: "qa-fixture", program },
      ],
      tasks: ids.map((id) => ({
        id,
        goal: id,
        input: "",
        dependencies: [],
        allowedRoutes: ["editor"],
        outputs: [{ name: id + ".txt", contains: [id + " text-only handoff; inspect the real source instead"] }],
      })),
    };
    project.create(config, owner);
    await tickUntil(() => ids.every((id) => existsSync(join(area, id + ".entered"))));
    const paths = Object.fromEntries(
      ids.map((id) => [id, realpathSync(readFileSync(join(area, id + ".entered"), "utf8"))]),
    );
    assert.notEqual(paths.left, paths.right);
    assert.notEqual(paths.left, realpathSync(repo));
    assert.notEqual(paths.right, realpathSync(repo));
    assert.equal(runner.queue().active, 2);
    for (const id of ids) assert.equal(git(paths[id], "rev-parse", "HEAD"), base);
    writeFileSync(join(area, "release"), "go");
    await tickUntil(() => project.state().tasks.every((t) => !!t.accepted));
    for (let i = 0; i < 3; i++) await runner.tick();
    assert.ok(
      !project.state().attempts.some((a) => a.task === "@review"),
      "review cannot reserve until owner registers actual validation",
    );
    assert.equal(project.state().budget.qa.spent, 0);
    assert.equal(project.state().codeReviewGate?.status, "awaiting-owner-combined-validation");
    assert.equal(existsSync(join(area, "review.entered")), false);
    for (const id of ids) assert.equal(readFileSync(join(paths[id], "same.txt"), "utf8"), sourceFor(id));
    assert.equal(readFileSync(join(repo, "same.txt"), "utf8"), "untouched owner changes");
    const checkout = join(area, "integration");
    git(repo, "worktree", "add", "--detach", checkout, base);
    writeFileSync(join(checkout, "same.txt"), combined);
    git(checkout, "add", "same.txt");
    commit(checkout, "owner combined both edits");
    const expectedHead = git(checkout, "rev-parse", "HEAD");
    const request = join(area, "owner-test-request.json");
    writeFileSync(
      request,
      JSON.stringify({ checkout, expectedHead, argv: ["--test", "check.test.mjs"], acknowledgeLocalCode: true }),
    );
    const register = () =>
      JSON.parse(
        execFileSync(
          process.execPath,
          ["--disable-warning=ExperimentalWarning", cli, "project", "code-validate", "demo", request],
          {
            encoding: "utf8",
            env: { ...process.env, AGENT_AUTOLOOP_HOME: area },
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 90000,
          },
        ),
      );
    const validationReceipt = register();
    assert.equal(validationReceipt.passed, true, "owner CLI must run the real combined test");
    assert.equal(project.state().codeReviewGate?.validationId, validationReceipt.id);
    await tickUntil(() => project.state().status === "awaiting-acceptance");
    const checked = project.state();
    const review = checked.attempts.find((a) => a.task === "@review")!;
    assert.equal(review.route.id, "qa");
    const evidence = JSON.parse(readFileSync(join(area, "review-evidence.json"), "utf8"));
    assert.deepEqual(review.reviewEvidence, evidence);
    assert.equal(checked.budget.qa.spent, 1);
    assert.equal(checked.budget.editor.spent, 3);
    const acceptance = checked.approvals.find((a) => a.kind === "acceptance" && !a.decision)!;
    assert.ok(acceptance);
    const validationDir = join(root, "code-validation");
    const evidenceDir = join(validationDir, validationReceipt.id);
    const stdoutPath = join(evidenceDir, "stdout.log");
    const recordPath = join(evidenceDir, "record.json");
    const changedLog = readFileSync(stdoutPath, "utf8").replace(
      "combined source fixture passes",
      "forged test output that remains locally self-consistent",
    );
    assert.ok(changedLog.includes("forged test output"));
    const forged = JSON.parse(readFileSync(recordPath, "utf8"));
    forged.stdout = {
      bytes: Buffer.byteLength(changedLog),
      sha256: createHash("sha256").update(changedLog).digest("hex"),
    };
    writeFileSync(stdoutPath, changedLog);
    writeFileSync(recordPath, JSON.stringify(forged, null, 2));
    // The changed files still agree with each other. The approval must be bound to the original validation snapshot.
    assert.ok(verifyCodeValidation(validationDir, validationReceipt.id, checked.codeValidation!.target));
    assert.throws(
      () => project.decide({ ...owner, id: "accept-forged-log" }, acceptance.id, "accept"),
      /validation|changed|review/i,
    );
    assert.notEqual(project.state().status, "accepted");
    assert.equal(project.state().delivery, undefined);
    assert.equal(project.state().approvals.find((a) => a.id === acceptance.id)?.decision, "superseded");
    assert.equal(project.state().codeReviewGate?.status, "awaiting-owner-combined-validation");
    const fresh = register();
    assert.equal(fresh.passed, true);
    assert.notEqual(fresh.id, validationReceipt.id);
    await tickUntil(() => project.state().status === "awaiting-acceptance");
    const freshState = project.state();
    const freshAcceptance = freshState.approvals.find((a) => a.kind === "acceptance" && !a.decision)!;
    assert.ok(freshAcceptance);
    assert.notEqual(freshAcceptance.id, acceptance.id);
    assert.equal(freshState.budget.qa.spent, 2);
    // An accepted executor's actual worktree is still editable; never let its changed hash inherit old acceptance.
    writeFileSync(join(paths.left, "same.txt"), sourceFor("left") + "\nchanged after independent review\n");
    assert.throws(
      () => project.decide({ ...owner, id: "accept-stale" }, freshAcceptance.id, "accept"),
      /validation|changed|review/i,
    );
    assert.notEqual(project.state().status, "accepted");
    assert.equal(project.state().delivery, undefined);
    assert.equal(project.state().codeReviewGate?.status, "awaiting-owner-combined-validation");
    assert.equal(project.state().approvals.find((a) => a.id === freshAcceptance.id)?.decision, "superseded");
    assert.equal(git(checkout, "rev-parse", "HEAD"), expectedHead);
    assert.equal(readFileSync(join(repo, "same.txt"), "utf8"), "untouched owner changes");
    assert.deepEqual(
      project.state().attempts.map((a) => a.route.id),
      ["editor", "editor", "editor", "qa", "qa"],
    );
  } finally {
    writeFileSync(join(area, "release"), "cleanup");
    runner.close();
    project.close();
    rmSync(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("four-question goal, lost old coding receipt, scoped revision, budget approval and positive independent export form one offline project", async () => {
  const area = mkdtempSync(join(tmpdir(), "allbots-coordinated-journey-"));
  const repo = join(area, "source"),
    root = join(area, "projects", "journey"),
    bin = join(import.meta.dirname, "../bin/agent-autoloop.ts");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "same.txt"), original);
  writeFileSync(
    join(repo, "check.test.mjs"),
    `import {readFileSync} from "node:fs";import {test} from "node:test";import assert from "node:assert/strict";test("combined source fixture passes",()=>assert.equal(readFileSync("same.txt","utf8"),${JSON.stringify(combined)}));`,
  );
  git(repo, "add", ".");
  commit(repo, "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "same.txt"), "untouched owner changes");
  let project: Project | undefined, runner: ReturnType<typeof scheduler> | undefined;
  const cli = (args: string[], token?: string) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", bin, "project", ...args], {
      encoding: "utf8",
      env: { ...process.env, AGENT_AUTOLOOP_HOME: area, ...(token && { AGENT_AUTOLOOP_PROJECT_TOKEN: token }) },
      timeout: 120000,
    });
  const call = (args: string[], token?: string) => {
    const r = cli(args, token);
    assert.equal(r.status, 0, r.stderr + "\n" + r.stdout);
    return r.stdout;
  };
  const json = (args: string[], token?: string) => JSON.parse(call(args, token));
  const file = join(area, "request.json");
  const tickUntil = async (condition: () => boolean) => {
    const end = Date.now() + 180000;
    while (!condition() && Date.now() < end) {
      await runner!.tick();
      await delay(60);
    }
    assert.ok(
      condition(),
      JSON.stringify(project!.state().attempts.map((a) => [a.run, a.task, a.version, a.status, a.result?.error])),
    );
  };
  try {
    const program = fakeApp(area, true);
    call(["draft", "journey", "owner"]);
    for (const [field, answer] of Object.entries({
      goal: "combine both source edits",
      acceptance: "independent source review and joint test",
      manager: "planner-fixture and editor-fixture",
      budget: "owner grants four editor calls, one plan, one review",
    })) {
      writeFileSync(file, answer);
      call(["answer", "journey", field, file]);
    }
    const envelope = {
      entries: ["owner", "alternate"],
      manager: "planner",
      maxTasks: 3,
      maxTaskCalls: 1,
      maxConcurrent: 2,
      finalReview: true,
      humanAcceptance: true,
      sourceReview: true,
      reviewRoute: "qa",
      workspace: { repository: repo, base, tasks: ids },
      pools: { planner: 1, editor: 4, qa: 1 },
      routes: [
        {
          id: "planner",
          app: "Fixture planner",
          use: "antigravity",
          pool: "planner",
          model: "planner-fixture",
          program,
        },
        { id: "editor", app: "Fixture editor", use: "antigravity", pool: "editor", model: "editor-fixture", program },
        { id: "qa", app: "Fixture reviewer", use: "antigravity", pool: "qa", model: "qa-fixture", program },
      ],
    };
    writeFileSync(file, JSON.stringify(envelope));
    const authorization = json(["goal-prepare", "journey", file]);
    assert.equal(authorization.status, "awaiting-authorization");
    assert.equal(existsSync(join(area, "plan.entered")), false);
    const candidate = json(["goal-plan", "journey", authorization.authorization]);
    assert.equal(candidate.status, "awaiting-confirmation", JSON.stringify(candidate));
    assert.equal(existsSync(join(root, "project.db")), false);
    assert.equal(cli(["run", "journey"]).status !== 0, true);
    call(["confirm", "journey", candidate.revision]);
    assert.notEqual(cli(["confirm", "journey", candidate.revision]).status, 0);
    const alternate = call(["grant", "journey", "alternate"]).trim();
    const input = (data: unknown) => {
      writeFileSync(file, JSON.stringify(data));
      return json(["input", "journey", "alternate", file], alternate);
    };
    project = new Project(root);
    assert.deepEqual(
      project.state().attempts.map((a) => a.task),
      ["@plan"],
    );
    assert.equal(project.state().budget.planner.spent, 1);
    let dropped = 0;
    runner = scheduler(project, root, (run) => {
      const a = project!.state().attempts.find((x) => x.run === run);
      if (a?.task === "left" && a.version === 1) {
        dropped++;
        throw new Error("injected receipt loss before project settlement");
      }
    });
    await tickUntil(() => ids.every((id) => existsSync(join(area, id + ".1.entered"))));
    assert.equal(runner.queue().active, 2);
    assert.equal(project.state().budget.editor.reserved, 2);
    writeFileSync(join(area, "release"), "go");
    await tickUntil(() => dropped > 0 && !!project!.state().tasks.find((t) => t.id === "right")?.accepted);
    const before = project.state();
    const left = before.attempts.find((a) => a.task === "left")!,
      right = before.attempts.find((a) => a.task === "right")!;
    assert.notEqual(left.status, "done");
    assert.equal(before.budget.editor.spent, 1);
    const patch = {
      id: "alternate-revision",
      kind: "update",
      task: "left",
      version: 1,
      patch: {
        goal: "replace old left source with the current edit; identical mechanical text check",
        outputs: before.tasks.find((t) => t.id === "left")!.outputs,
      },
    };
    input(patch);
    input(patch);
    assert.equal(project.state().tasks.find((t) => t.id === "left")!.version, 2);
    runner.close();
    project.close();
    runner = undefined;
    project = undefined;
    const entry = join(root, "runs", left.run + "-1", "entry.json");
    assert.ok(existsSync(join(root, "runs", left.run + "-1", "exit-1")));
    if (existsSync(entry)) renameSync(entry, entry + ".lost-fixture");
    project = new Project(root);
    runner = scheduler(project, root);
    await tickUntil(
      () =>
        project!.state().tasks.find((t) => t.id === "left")?.acceptedRun !== undefined &&
        project!.state().tasks.find((t) => t.id === "left")?.version === 2,
    );
    const after = project.state(),
      revised = after.tasks.find((t) => t.id === "left")!,
      v2 = after.attempts.find((a) => a.run === revised.acceptedRun)!;
    assert.equal(v2.version, 2);
    assert.notEqual(v2.run, left.run);
    assert.ok(v2.sourceSha256);
    assert.equal(after.attempts.find((a) => a.run === left.run)?.status, "done");
    assert.equal(after.attempts.filter((a) => a.task === "right").length, 1);
    assert.equal(after.tasks.find((t) => t.id === "right")!.acceptedRun, right.run);
    const path = (id: string, version: number) =>
      realpathSync(readFileSync(join(area, `${id}.${version}.entered`), "utf8"));
    assert.notEqual(path("left", 1), path("left", 2));
    assert.match(readFileSync(join(path("left", 1), "same.txt"), "utf8"), /OBSOLETE OLD LEFT/);
    assert.equal(readFileSync(join(path("left", 2), "same.txt"), "utf8"), sourceFor("left"));
    assert.equal(readFileSync(join(path("right", 1), "same.txt"), "utf8"), sourceFor("right"));
    await tickUntil(() =>
      project!.state().approvals.some((a) => a.task === "join" && a.kind === "budget" && !a.decision),
    );
    const budget = project.state().approvals.find((a) => a.task === "join" && !a.decision)!;
    assert.equal(budget.recommendation, "increase");
    assert.equal((budget.evidence as { deficit: number }).deficit, 1);
    assert.equal(project.state().budget.editor.spent, 3);
    const increase = { id: "approve-budget-once", kind: "decision", approval: budget.id, decision: "increase" };
    input(increase);
    input(increase);
    await tickUntil(() => project!.state().tasks.every((t) => !!t.accepted));
    const complete = project.state();
    assert.equal(complete.budget.editor.spent, 4);
    assert.equal(complete.budget.editor.limit, 4);
    assert.equal(complete.budget.qa.spent, 0);
    assert.deepEqual(complete.attempts.find((a) => a.task === "join")!.dependencyVersions, { left: 2, right: 1 });
    assert.equal(complete.codeReviewGate?.status, "awaiting-owner-combined-validation");
    assert.equal(cli(["export", "journey", join(area, "too-early")]).status !== 0, true);
    const checkout = join(area, "candidate");
    git(repo, "worktree", "add", "-q", "-b", "integration-fixture", checkout, base);
    writeFileSync(join(checkout, "same.txt"), combined);
    git(checkout, "add", "same.txt");
    commit(checkout, "owner combined reviewed edits");
    const expectedHead = git(checkout, "rev-parse", "HEAD");
    writeFileSync(
      file,
      JSON.stringify({ checkout, expectedHead, argv: ["--test", "check.test.mjs"], acknowledgeLocalCode: true }),
    );
    const validation = json(["code-validate", "journey", file]);
    assert.equal(validation.passed, true);
    await tickUntil(() => project!.state().status === "awaiting-acceptance");
    const proof = project.state();
    assert.equal(proof.budget.qa.spent, 1);
    assert.equal(proof.budget.planner.spent, 1);
    const acceptance = proof.approvals.find((a) => a.kind === "acceptance" && !a.decision)!;
    assert.ok(acceptance);
    const accept = { id: "owner-accept", kind: "decision", approval: acceptance.id, decision: "accept" };
    input(accept);
    input(accept);
    assert.equal(project.state().status, "accepted");
    const exported = join(area, "exported");
    json(["export", "journey", exported]);
    for (const id of ["left", "right", "join"])
      assert.equal(readFileSync(join(exported, id + ".txt"), "utf8"), receipt(id));
    const final = project.state();
    assert.deepEqual(
      final.attempts.map((a) => [a.task, a.version]),
      [
        ["@plan", 1],
        ["left", 1],
        ["right", 1],
        ["left", 2],
        ["join", 1],
        ["@review", 4],
      ],
    );
    assert.equal(final.inputs.filter((i) => i.kind === "update").length, 1);
    assert.equal(final.inputs.filter((i) => i.kind === "decision").length, 2);
    assert.equal(readFileSync(join(repo, "same.txt"), "utf8"), "untouched owner changes");
  } finally {
    writeFileSync(join(area, "release"), "cleanup");
    runner?.close();
    project?.close();
    rmSync(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
