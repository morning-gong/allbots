// Real scheduler, real pinned Git worktrees and local owner combination validation; only the vendor is a fixture.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Project, type Config, type Source } from "../plugins/project-manager/project.ts";
import { localActor } from "../plugins/project-manager/local-actor.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

// Temporary typed seam until the in-progress Project owner grant implementation is integrated.
type CodingProject = Project & {
  adoptCodingIdea(source: Source, key: string, sha256: string, acknowledgePinnedWorkspace: true): unknown;
};
const original = "ALPHA BASE\n" + "unchanged middle source\n".repeat(100) + "BETA BASE\n";
const alphaMark = "ALPHA reviewed original edit";
const betaMark = "BETA approved new coding edit";
const alphaText = original.replace("ALPHA BASE", alphaMark);
const betaText = original.replace("BETA BASE", betaMark);
const combined = alphaText.replace("BETA BASE", betaMark);
const ideaText = "Propose the independent BETA source edit without rerunning ALPHA or expanding the pinned repository.";
const task = (id: string) => ({
  id,
  goal: "Implement exact " + id + " source edit",
  input: "",
  dependencies: [],
  maxCalls: 1,
  allowedRoutes: ["edit"],
  outputs: [{ name: id + ".txt", equals: "checked " + id }],
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
const commit = (cwd: string, message: string) =>
  git(
    cwd,
    "-c",
    "user.name=Offline Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "core.hooksPath=" + join(cwd, "no-hooks"),
    "commit",
    "-qm",
    message,
  );

function fake(area: string) {
  const file = join(area, "fake-coding.mjs");
  writeFileSync(
    file,
    `#!/usr/bin/env node\nconst fixture=${JSON.stringify({ original, alphaText, betaText, alphaMark, betaMark, ideaText, newTask: task("beta") })};\n` +
      String.raw`
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {existsSync,readFileSync,writeFileSync} from "node:fs";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
const here=dirname(fileURLToPath(import.meta.url)),arg=name=>process.argv[process.argv.indexOf(name)+1];
const raw=arg("-p"),packet=JSON.parse(raw.split("\n").at(-1));
const rows=new Map(),digest=b=>createHash("sha256").update(b).digest("hex");
const load=(ref,parent)=>{const file=parent?join(parent,ref.path):ref.path,b=readFileSync(file);assert.equal(b.length,ref.bytes);assert.equal(digest(b),ref.sha256);return {file,text:b.toString("utf8")}};
const walk=(ref,parent)=>{const {file,text}=load(ref,parent),page=JSON.parse(text);assert.equal(page.format,"allbots-context-v1");for(const child of page.pages??[])walk(child,dirname(file));for(const row of page.entries??[]){assert.ok(!rows.has(row.key));rows.set(row.key,{...row,parent:dirname(file)})}};
const manifest=packet.data?.format==="allbots-context-v1",indexed=Array.isArray(packet.files)&&Object.hasOwn(packet,"data");
if(manifest){walk(packet.files[0]);assert.equal(rows.size,packet.data.entries)}
const request=indexed?packet.data:packet, decode=k=>k.replaceAll("~1","/").replaceAll("~0","~");
const get=k=>{if(manifest){const r=rows.get(k);if(!r)return;if(r.kind==="text")return load(r.file,r.parent).text;if(r.kind==="value")return r.value;return r.kind==="array"?[]:{}}if(indexed){const f=packet.files.find(f=>f.key===k);if(f)return load(f).text}return k.slice(1).split("/").map(decode).reduce((v,k)=>v?.[k],request)};
const isIdea=!!get("/idea/id"), planning=!isIdea&&!!get("/routes"), reviewing=!!get("/artifacts"), task=get("/task")??(isIdea?"idea":planning?"plan":reviewing?"review":undefined);
assert.ok(task);const editing=task==="alpha"||task==="beta";
assert.equal(arg("--mode"),editing?"accept-edits":"plan");
assert.equal(arg("--model"),editing?"editor-fixture":reviewing?"reviewer-fixture":"manager-fixture");
if(!editing)assert.equal(existsSync("same.txt"),false,"manager/reviewer must not receive an editing worktree");
let result,stamp=task;
if(planning){result={tasks:[{id:"alpha",route:"edit",reason:"Owner-pinned original task"}],report:"Plan original source task only"}}
else if(isIdea){assert.equal(get("/idea/text"),fixture.ideaText);assert.equal(get("/idea/mode"),"manager");assert.ok(get("/basis/fingerprint"));assert.ok(raw.includes("top-level coding:true"),"manager must be told about typed coding proposals");assert.equal(get("/codingAddition/available"),true);assert.equal(get("/codingAddition/localOwnerApprovalRequired"),true);const editable=Array.from({length:3},(_,i)=>get("/codingAddition/editableRoutes/"+i));assert.ok(editable.includes("edit"));assert.ok(!editable.includes("qa"));result={action:"add",coding:true,newTask:fixture.newTask,route:"edit",report:"Propose a new independent pinned edit; wait for explicit local owner grant"}}
else if(editing){assert.equal(get("/version"),1);assert.equal(get("/outputs/0/name"),task+".txt");assert.equal(readFileSync("same.txt","utf8"),fixture.original);writeFileSync("same.txt",task==="alpha"?fixture.alphaText:fixture.betaText);result={artifact:{[task+".txt"]:"checked "+task},report:"Edited only isolated pinned worktree"}}
else {
  assert.ok(reviewing);
  let artifacts;
  if(manifest)artifacts=Object.fromEntries([...rows].filter(([k,r])=>k.startsWith("/artifacts/")&&(r.kind==="text"||r.kind==="value")).map(([k])=>[decode(k.slice("/artifacts/".length)),get(k)]));
  else {artifacts={...get("/artifacts")};for(const f of packet.files??[])if(f.key.startsWith("/artifacts/"))artifacts[decode(f.key.slice("/artifacts/".length))]=load(f).text}
  const second=Object.hasOwn(artifacts,"beta.txt");stamp=second?"review-ab":"review-a";
  assert.equal(artifacts["alpha.txt"],"checked alpha");if(second)assert.equal(artifacts["beta.txt"],"checked beta");
  const edits=Object.entries(artifacts).filter(([name])=>/^@source\/run-\d+\/change-\d+$/.test(name));
  assert.equal(edits.length,second?2:1);
  const alpha=edits.find(([,text])=>text.includes(fixture.alphaText));assert.ok(alpha,"actual alpha worktree text missing");
  const beta=edits.find(([,text])=>text.includes(fixture.betaText));assert.equal(!!beta,second);if(second)assert.notEqual(alpha[0],beta[0]);
  const diff=artifacts["@validation/integration.diff"],log=artifacts["@validation/integration-stdout.log"];
  assert.ok(diff.includes(fixture.alphaMark));assert.equal(diff.includes(fixture.betaMark),second);
  assert.ok(log.includes(second?"combined ALPHA and BETA tests passed":"original ALPHA test passed"));
  assert.equal(log.includes(second?"original ALPHA test passed":"combined ALPHA and BETA tests passed"),false);
  const evidence=Object.entries(artifacts).map(([file,text])=>{assert.equal(typeof text,"string");const quote=text.trim().slice(0,160).trim();assert.ok(quote);return {file,quote}});
  writeFileSync(join(here,stamp+".evidence.json"),JSON.stringify({evidence,edits:edits.map(([name])=>name),diff,log}),{flag:"wx"});
  result={pass:true,report:"Actual current worktree evidence and local test logs independently checked",evidence};
}
writeFileSync(join(here,stamp+".entered"),process.cwd(),{flag:"wx"});
console.log(JSON.stringify({event:"start",conversation_id:"fixture-"+stamp}));
console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"fixture-"+stamp,response:JSON.stringify(result),usage:{input_tokens:5,output_tokens:2,cache_read_tokens:1}}}));
`,
    { mode: 0o755 },
  );
  if (process.platform !== "win32") return file;
  const shim = join(area, "fake-coding.cmd");
  writeFileSync(shim, '@"node" "%~dp0\\fake-coding.mjs" %*\r\n');
  return shim;
}

test("explicitly adopted coding idea gets separate pinned worktree and renewed real combination review without rerunning alpha", async () => {
  const area = mkdtempSync(join(tmpdir(), "coding-live-e2e-"));
  const repo = join(area, "source");
  const root = join(area, "projects", "coding");
  const project = new Project(root) as CodingProject;
  const runner = scheduler(project, root);
  const owner = (id: string): Source => ({ entry: "owner", actor: localActor(), id });
  try {
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "config", "core.autocrlf", "false");
    writeFileSync(join(repo, "same.txt"), original);
    for (const [name, expected, phrase] of [
      ["check-alpha.test.mjs", alphaText, "original ALPHA test passed"],
      ["check-combined.test.mjs", combined, "combined ALPHA and BETA tests passed"],
    ])
      writeFileSync(
        join(repo, name),
        `import assert from "node:assert/strict";import {readFileSync} from "node:fs";import {test} from "node:test";test(${JSON.stringify(phrase)},()=>assert.equal(readFileSync("same.txt","utf8"),${JSON.stringify(expected)}));`,
      );
    git(repo, "add", ".");
    commit(repo, "Pinned untouched source and exact integration test fixtures");
    const base = git(repo, "rev-parse", "HEAD");
    const ownerChanges = "untouched owner working copy";
    writeFileSync(join(repo, "same.txt"), ownerChanges);
    const program = fake(area);
    const config: Config = {
      goal: "Complete owner-approved source edits",
      inputs: "",
      acceptance: "Owner validates current aggregate source, reviewer reads evidence, owner accepts",
      manager: "manager",
      routes: [
        { id: "manager", app: "Offline planner", use: "antigravity", model: "manager-fixture", program, pool: "m" },
        { id: "edit", app: "Offline editor", use: "antigravity", model: "editor-fixture", program, pool: "e" },
        {
          id: "qa",
          app: "Offline independent reviewer",
          use: "antigravity",
          model: "reviewer-fixture",
          program,
          pool: "q",
        },
      ],
      pools: { m: 2, e: 2, q: 2 },
      entries: ["owner", "alternate", "gmail"],
      maxConcurrent: 2,
      workspace: { repository: repo, base, tasks: ["alpha"] },
      sourceReview: true,
      finalReview: true,
      humanAcceptance: true,
      reviewRoute: "qa",
      // Even though manager text additions may auto-add, its explicit coding proposal must wait for local owner.
      dynamicIntent: {
        enabled: true,
        maxIdeas: 3,
        autoAdd: { routes: ["edit"], maxNewTasks: 1, maxCallsPerTask: 1, maxTotalCalls: 1 },
      },
      tasks: [task("alpha")],
    };
    project.create(config, owner("start"));
    const until = async (predicate: () => boolean) => {
      const end = Date.now() + 90000;
      while (!predicate() && Date.now() < end) {
        await runner.tick();
        const failed = project.state().attempts.find((a) => a.status === "done" && a.result?.outcome !== "done");
        if (failed) {
          const stderr = join(root, "runs", failed.run + "-1", "stderr-1.log");
          throw Error(
            JSON.stringify({
              task: failed.task,
              error: failed.result?.error,
              stderr: existsSync(stderr) ? readFileSync(stderr, "utf8") : "",
            }),
          );
        }
        await delay(50);
      }
      assert.ok(
        predicate(),
        JSON.stringify({
          status: project.state().status,
          ideas: project.state().ideas,
          attempts: project.state().attempts.map((a) => [a.task, a.status, a.result?.error]),
          approvals: project.state().approvals,
        }),
      );
    };
    const checkout = (id: string, content: string) => {
      const path = join(area, id);
      git(repo, "worktree", "add", "--detach", path, base);
      writeFileSync(join(path, "same.txt"), content);
      git(path, "add", "same.txt");
      commit(path, "Owner integrates " + id);
      return path;
    };
    const validate = (path: string, testFile: string) => {
      const request = join(area, "validation.json");
      writeFileSync(
        request,
        JSON.stringify({
          checkout: path,
          expectedHead: git(path, "rev-parse", "HEAD"),
          argv: ["--test", testFile],
          acknowledgeLocalCode: true,
        }),
      );
      const result = JSON.parse(
        execFileSync(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            join(import.meta.dirname, "../bin/agent-autoloop.ts"),
            "project",
            "code-validate",
            "coding",
            request,
          ],
          {
            encoding: "utf8",
            timeout: 90000,
            windowsHide: true,
            env: { ...process.env, AGENT_AUTOLOOP_HOME: area },
            stdio: ["ignore", "pipe", "pipe"],
          },
        ),
      );
      assert.equal(result.passed, true);
      return result.id as string;
    };

    await until(() => !!project.state().tasks[0].accepted);
    const initial = project.state();
    const alphaRun = initial.tasks[0].acceptedRun!;
    const alphaAttempt = initial.attempts.find((a) => a.run === alphaRun)!;
    assert.ok(alphaAttempt.sourceSha256);
    const alphaPath = realpathSync(readFileSync(join(area, "alpha.entered"), "utf8"));
    assert.notEqual(alphaPath, realpathSync(repo));
    assert.equal(git(alphaPath, "rev-parse", "HEAD"), base);
    assert.equal(readFileSync(join(alphaPath, "same.txt"), "utf8"), alphaText);
    assert.equal(initial.codeReviewGate?.status, "awaiting-owner-combined-validation");
    assert.equal(initial.budget.q.spent, 0);

    const firstValidation = validate(checkout("integration-original", alphaText), "check-alpha.test.mjs");
    await until(() => project.state().status === "awaiting-acceptance");
    const old = project.state(),
      firstReview = old.attempts.find((a) => a.task === "@review")!;
    const oldAcceptance = old.approvals.find((a) => a.kind === "acceptance" && !a.decision)!;
    assert.ok(oldAcceptance && old.review);
    assert.equal(old.codeValidation?.id, firstValidation);
    assert.equal(firstReview.route.id, "qa");
    assert.ok(firstReview.codeReviewBinding);

    const req = { id: "owner-coding-request", mode: "manager" as const, text: ideaText };
    const queued = project.idea(owner(req.id), req);
    await until(
      () => !["queued", "reviewing"].includes(project.state().ideas!.find((i) => i.key === queued.key)!.status),
    );
    const proposal = project.state().ideas!.find((i) => i.key === queued.key)!;
    assert.equal(
      proposal.status,
      "awaiting-decision",
      proposal.detail ?? "Coding proposal must await exact local adoption",
    );
    assert.ok(proposal.proposal && !proposal.proposal.autoAddEligible);
    const sha256 = proposal.proposal.sha256;
    const paused = project.state();
    assert.deepEqual(paused.config.workspace?.tasks, ["alpha"]);
    assert.deepEqual(
      paused.tasks.map((t) => t.id),
      ["alpha"],
    );
    assert.equal(paused.tasks[0].acceptedRun, alphaRun);
    assert.equal(paused.attempts.length, 4);
    const ideaApproval = paused.approvals.find((a) => a.task === queued.key && !a.decision)!;
    assert.ok(ideaApproval);
    assert.throws(() => project.decide(owner("ordinary-approval"), ideaApproval.id, "adopt"));
    assert.throws(() => project.ideaDecision(owner("ordinary-idea-adoption"), queued.key, sha256, "adopt"));
    assert.throws(() => project.adoptCodingIdea(owner("wrong-hash"), queued.key, "0".repeat(64), true));
    assert.throws(() =>
      project.adoptCodingIdea({ entry: "owner", actor: "remote-fixture", id: "wrong-actor" }, queued.key, sha256, true),
    );
    assert.throws(() =>
      project.adoptCodingIdea({ ...owner("wrong-entry"), entry: "alternate" }, queued.key, sha256, true),
    );
    assert.throws(() => project.adoptCodingIdea({ ...owner("gmail-entry"), entry: "gmail" }, queued.key, sha256, true));
    for (let i = 0; i < 3; i++) await runner.tick();
    assert.equal(existsSync(join(area, "beta.entered")), false);
    assert.equal(project.state().attempts.length, 4);

    project.adoptCodingIdea(owner("exact-local-adopt"), queued.key, sha256, true);
    project.adoptCodingIdea(owner("exact-local-adopt"), queued.key, sha256, true);
    const adopted = project.state();
    assert.deepEqual(adopted.config.workspace, { repository: repo, base, tasks: ["alpha", "beta"] });
    assert.equal(adopted.tasks[0].acceptedRun, alphaRun);
    assert.equal(adopted.tasks[0].version, 1);
    assert.equal(adopted.tasks[1].version, 1);
    assert.equal(adopted.codeValidation, undefined);
    assert.notEqual(adopted.review, true);
    assert.equal(adopted.approvals.find((a) => a.id === oldAcceptance.id)?.decision, "superseded");
    assert.throws(() => project.decide(owner("stale-old-acceptance"), oldAcceptance.id, "accept"));
    assert.deepEqual(
      adopted.attempts.find((a) => a.run === alphaRun),
      alphaAttempt,
    );

    await until(() => project.state().tasks.every((t) => t.accepted));
    const edited = project.state(),
      beta = edited.attempts.find((a) => a.task === "beta")!;
    const betaPath = realpathSync(readFileSync(join(area, "beta.entered"), "utf8"));
    assert.notEqual(betaPath, alphaPath);
    assert.notEqual(betaPath, realpathSync(repo));
    assert.equal(git(betaPath, "rev-parse", "HEAD"), base);
    assert.equal(readFileSync(join(betaPath, "same.txt"), "utf8"), betaText);
    assert.equal(readFileSync(join(alphaPath, "same.txt"), "utf8"), alphaText);
    assert.equal(readFileSync(join(repo, "same.txt"), "utf8"), ownerChanges);
    assert.ok(beta.sourceSha256 && beta.sourceSha256 !== alphaAttempt.sourceSha256);
    assert.equal(edited.tasks.find((t) => t.id === "beta")?.acceptedRun, beta.run);
    for (let i = 0; i < 3; i++) await runner.tick();
    assert.equal(project.state().attempts.filter((a) => a.task === "@review").length, 1);
    assert.equal(project.state().codeReviewGate?.status, "awaiting-owner-combined-validation");
    assert.equal(existsSync(join(area, "review-ab.entered")), false);

    const secondValidation = validate(checkout("integration-combined", combined), "check-combined.test.mjs");
    assert.notEqual(secondValidation, firstValidation);
    await until(() => project.state().status === "awaiting-acceptance");
    const reviewed = project.state(),
      secondReview = reviewed.attempts.findLast((a) => a.task === "@review")!;
    assert.equal(secondReview.route.id, "qa");
    assert.notEqual(secondReview.run, firstReview.run);
    assert.notEqual(secondReview.version, firstReview.version);
    assert.notEqual(secondReview.codeReviewBinding, firstReview.codeReviewBinding);
    assert.equal(reviewed.codeValidation?.id, secondValidation);
    const reviewData = JSON.parse(readFileSync(join(area, "review-ab.evidence.json"), "utf8"));
    assert.deepEqual(secondReview.reviewEvidence, reviewData.evidence);
    assert.deepEqual(
      reviewData.edits.sort(),
      [`@source/run-${alphaRun}/change-1`, `@source/run-${beta.run}/change-1`].sort(),
    );
    assert.ok(reviewData.diff.includes(alphaMark) && reviewData.diff.includes(betaMark));
    assert.match(reviewData.log, /combined ALPHA and BETA tests passed/);
    const acceptance = reviewed.approvals.find((a) => a.kind === "acceptance" && !a.decision)!;
    assert.ok(acceptance && acceptance.id !== oldAcceptance.id);
    project.decide(owner("accept-renewed-review"), acceptance.id, "accept");
    project.decide(owner("accept-renewed-review"), acceptance.id, "accept");
    await runner.tick();
    await runner.tick();
    const final = project.state();
    assert.equal(final.status, "accepted");
    assert.deepEqual(final.delivery, { "alpha.txt": "checked alpha", "beta.txt": "checked beta" });
    assert.deepEqual(
      final.attempts.map((a) => [a.task, a.route.id]),
      [
        ["@plan", "manager"],
        ["alpha", "edit"],
        ["@review", "qa"],
        [queued.key, "manager"],
        ["beta", "edit"],
        ["@review", "qa"],
      ],
    );
    for (const pool of ["m", "e", "q"])
      assert.deepEqual(
        [
          final.budget[pool].spent,
          final.budget[pool].reserved,
          final.budget[pool].inputTokens,
          final.budget[pool].outputTokens,
          final.budget[pool].cachedInputTokens,
        ],
        [
          2,
          0,
          { reported: 10, unknownAttempts: 0 },
          { reported: 4, unknownAttempts: 0 },
          { reported: 2, unknownAttempts: 0 },
        ],
      );
    assert.equal(readFileSync(join(repo, "same.txt"), "utf8"), ownerChanges);
  } finally {
    runner.close();
    project.close();
    await rm(area, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
