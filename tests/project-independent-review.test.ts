import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { checkedReviewEvidence } from "../plugins/project-manager/review-evidence.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

const owner = { entry: "owner", actor: "owner", id: "start" };
const sample = "The verified middle contains current data.";
const task = {
  id: "one",
  goal: "deliver",
  input: "",
  dependencies: [],
  outputs: [{ name: "one.txt", equals: sample }],
};
const config: Config = {
  goal: "deliver",
  inputs: "",
  acceptance: "verify each current file",
  manager: "build",
  finalReview: true,
  reviewRoute: "qa",
  direct: true,
  entries: ["owner"],
  routes: ["build", "qa"].map((id) => ({ id, app: id, use: "command", pool: id })),
  pools: { build: 1, qa: 1 },
  tasks: [task],
};

test("dedicated reviewer cannot produce files and cannot sign off with invented evidence", () => {
  assert.throws(() => Project.validate({ ...config, reviewRoute: "build" }));
  assert.throws(() => Project.validate({ ...config, tasks: [{ ...task, allowedRoutes: ["qa"] }] }));
  const root = mkdtempSync(join(tmpdir(), "role-review-"));
  const p = new Project(root);
  try {
    p.create(config, owner);
    const build = p.claim()!;
    assert.equal(build.route.id, "build");
    p.receive(build.run, { outcome: "done" }, { artifact: { "one.txt": sample } }, "started");
    const qa = p.claim()!;
    assert.equal(qa.route.id, "qa");
    p.receive(
      qa.run,
      { outcome: "done" },
      {
        pass: true,
        report: "looks fine",
        evidence: [{ file: "one.txt", quote: "this quote is not in the source" }],
      },
      "started",
    );
    assert.notEqual(p.state().status, "accepted");
    assert.equal(p.state().delivery, undefined);
    assert.equal(p.state().budget.qa.spent, 1);
  } finally {
    p.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("review evidence checks every file once and supports genuinely small outputs", () => {
  const files = { "brief.txt": "ok", "long.txt": sample };
  const good = [
    { file: "long.txt", quote: "middle contains current data" },
    { file: "brief.txt", quote: "ok" },
  ];
  assert.deepEqual(checkedReviewEvidence(files, good), good);
  for (const bad of [undefined, good.slice(0, 1), [good[0], good[0]], [good[0], { file: "brief.txt", quote: "o" }]])
    assert.equal(checkedReviewEvidence(files, bad), undefined);
});

test("an independent command reviewer does not launch on clipped long evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "role-review-transport-"));
  const p = new Project(root);
  const runner = scheduler(p, root);
  try {
    const text = "prefix ".repeat(1800) + "proof at end";
    p.create({ ...config, tasks: [{ ...task, outputs: [{ name: "one.txt", contains: ["proof at end"] }] }] }, owner);
    p.receive(p.claim()!.run, { outcome: "done" }, { artifact: { "one.txt": text } }, "started");
    await runner.tick();
    const state = p.state();
    const review = state.attempts.find((a) => a.task === "@review");
    assert.equal(review?.launch, "not-started");
    assert.match(review?.result?.error ?? "", /complete oversized evidence/);
    assert.notEqual(state.status, "accepted");
    assert.equal(state.budget.qa.spent, 0);
  } finally {
    runner.close();
    p.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("public project run/status: planner, two producers, dependent synthesis and separate reviewer", () => {
  const home = mkdtempSync(join(tmpdir(), "allbots-coordinated-cli-"));
  const root = join(home, "projects", "demo");
  mkdirSync(root, { recursive: true });
  const fixture = join(home, "model.cjs");
  // Offline protocol-double only: every role can see its actual prompt, no source checkout, network or shared quota.
  writeFileSync(
    fixture,
    [
      "const role=process.argv[2], input=JSON.parse(process.argv[3].trim().split('\\n').at(-1));",
      "const s=JSON.stringify(input);",
      "const left='Left-hand verified measurement.', right='Right-hand verified measurement.', result='Joined both verified measurements.';",
      "if(role==='manager'){if(!input.tasks||input.routes.some(r=>r.id==='qa'))throw Error('planner routes'); console.log(JSON.stringify({tasks:input.tasks.map(t=>({id:t.id, route:'build',reason:'allowed fixture'})),report:'dispatch'}));}",
      "else if(role==='qa'){const evidence=[['left.txt',left],['right.txt',right],['joined.txt',result]].map(([file,quote])=>{if(!s.includes(quote))throw Error('reviewer missing '+file);return {file,quote}}); console.log(JSON.stringify({pass:true,report:'all three sources verified',evidence}));}",
      "else {const t=input.task;if(t==='join'&&(!s.includes(left)||!s.includes(right)))throw Error('missing upstream');const pair=t==='left'?['left.txt',left]:t==='right'?['right.txt',right]:['joined.txt',result];console.log(JSON.stringify({artifact:{[pair[0]]:pair[1]},report:'produced '+t}));}",
    ].join("\n"),
  );
  const cli = fileURLToPath(new URL("../bin/agent-autoloop.ts", import.meta.url));
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "project", ...args], {
        encoding: "utf8",
        timeout: 90000,
        env: { ...process.env, AGENT_AUTOLOOP_HOME: home },
      }),
    );
  try {
    const p = new Project(root);
    try {
      const route = (id: string) => ({
        id,
        app: id,
        use: "command",
        command: [process.execPath, fixture, id, "{prompt}"],
        pool: id,
      });
      // Seed the approved database only: the public intake deliberately declines generic local commands.
      // The run/status, scheduler, worker, CLI transport, state transitions and parsed replies below are real.
      p.create(
        {
          ...config,
          direct: false,
          manager: "manager",
          routes: ["manager", "build", "qa"].map(route),
          pools: { manager: 1, build: 3, qa: 1 },
          maxConcurrent: 2,
          tasks: [
            {
              id: "left",
              goal: "left",
              input: "",
              dependencies: [],
              outputs: [{ name: "left.txt", contains: ["Left-hand"] }],
            },
            {
              id: "right",
              goal: "right",
              input: "",
              dependencies: [],
              outputs: [{ name: "right.txt", contains: ["Right-hand"] }],
            },
            {
              id: "join",
              goal: "join",
              input: "",
              dependencies: ["left", "right"],
              outputs: [{ name: "joined.txt", contains: ["both"] }],
            },
          ],
        },
        owner,
      );
    } finally {
      p.close();
    }
    let status;
    for (let i = 0; i < 8; i++) {
      const progress = run("run", "demo");
      status = run("status", "demo");
      if (status.status === "accepted" || status.status === "blocked" || progress.approvals.length) break;
    }
    assert.equal(status.status, "accepted", JSON.stringify(status.approvals));
    const attempts = status.attempts as { task: string; route: { id: string }; reviewEvidence?: unknown[] }[];
    assert.deepEqual(attempts.map((a) => a.task).sort(), ["@plan", "@review", "join", "left", "right"]);
    const qa = attempts.find((a) => a.task === "@review")!;
    assert.equal(qa.route.id, "qa");
    assert.equal(qa.reviewEvidence?.length, 3);
    assert.deepEqual(Object.keys(status.delivery).sort(), ["joined.txt", "left.txt", "right.txt"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
