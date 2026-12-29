import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { goalProposal, goalStatus, planGoal, prepareGoal } from "../plugins/project-manager/goal-proposal.ts";
import type { ModelRoutingPolicy } from "../plugins/project-manager/model-routing.ts";

const policy: ModelRoutingPolicy = {
  enabled: true,
  allowedRoutes: ["fast", "accurate"],
  lockedRoute: "accurate",
  lockedModel: "quality-fixture",
  quality: { minAcceptedRate: 0.8, minSamples: 3, allowOwnerPrior: true },
  weights: { delayPerSecond: 1, tokensPer1000: 2, calls: 3 },
  priors: {
    fast: { acceptedRate: 0.9, latencyMs: 200, tokens: 50 },
    accurate: { acceptedRate: 0.95, latencyMs: 1500, tokens: 300 },
  },
};
const envelope = () => ({
  goal: "Deliver a file",
  inputs: "",
  acceptance: "Check named output",
  entry: "owner",
  entries: ["owner"],
  manager: "manager",
  reviewRoute: "qa",
  maxTasks: 3,
  maxTaskCalls: 1,
  finalReview: true,
  humanAcceptance: true,
  routes: [
    {
      id: "manager",
      app: "Offline planner",
      use: "antigravity",
      model: "planner-fixture",
      pool: "p",
      program: process.execPath,
      timeout: 1,
    },
    {
      id: "fast",
      app: "Offline fast executor",
      use: "antigravity",
      model: "fast-fixture",
      pool: "p",
      program: process.execPath,
    },
    {
      id: "accurate",
      app: "Offline accurate executor",
      use: "antigravity",
      model: "quality-fixture",
      pool: "p",
      program: process.execPath,
    },
    {
      id: "qa",
      app: "Offline final reviewer",
      use: "antigravity",
      model: "review-fixture",
      pool: "q",
      program: process.execPath,
    },
  ],
  pools: { p: 8, q: 2 },
  modelRouting: structuredClone(policy),
});
const task = () => ({
  id: "a",
  goal: "Make file",
  input: "",
  dependencies: [],
  outputs: [{ name: "a.txt", equals: "ok" }],
  allowedRoutes: ["accurate"],
  maxCalls: 1,
  route: "accurate",
  reason: "owner locked route",
});
const plan = () => ({ tasks: [task()], pools: { p: 4, q: 1 } });
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const draftPath = (root: string) => join(root, "goal-intake.json");
const draft = (root: string) => JSON.parse(readFileSync(draftPath(root), "utf8"));
const save = (root: string, v: unknown) => writeFileSync(draftPath(root), JSON.stringify(v));
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "goal-model-routing-"));
  return { root, close: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
};
async function recover(root: string, payload: unknown, e: unknown = envelope()) {
  const prepared = prepareGoal(root, e);
  save(root, { ...draft(root), state: "claimed", at: new Date().toISOString() });
  const run = join(root, "goal-planning", "runs", "1-1");
  mkdirSync(run, { recursive: true });
  writeFileSync(
    join(run, "stdout-1.log"),
    JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: "offline",
        response: JSON.stringify(payload),
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }),
  );
  writeFileSync(join(run, "exit-1"), "0");
  return planGoal(root, prepared.authorization);
}
function tamper(root: string, edit: (d: any) => void) {
  const saved = draft(root);
  edit(saved);
  const { revision: _, ...receipt } = saved.candidate.approval;
  const revision = digest([saved.authorization, saved.candidate.config, receipt]);
  saved.candidate.approval.revision = revision;
  save(root, saved);
  return revision;
}

test("the owner routing policy, locks and priors are sealed exactly and cannot be returned by the planner", async () => {
  const { root, close } = fixture();
  try {
    const prepared = prepareGoal(root, envelope());
    assert.equal(prepared.status, "awaiting-authorization");
    assert.deepEqual(prepared.modelRouting, policy);
    assert.deepEqual(goalStatus(root)?.modelRouting, policy);
    const accepted = await recover(root, plan());
    assert.equal(accepted.status, "awaiting-confirmation", String(accepted.error));
    assert.deepEqual(accepted.config?.modelRouting, policy);
    const proposal = goalProposal(root, accepted.revision)!;
    assert.deepEqual(proposal.config.modelRouting, policy);
    assert.equal(proposal.config.manager, "manager");
    assert.equal(proposal.config.reviewRoute, "qa");
    assert.deepEqual(proposal.config.tasks[0].allowedRoutes, ["accurate"]);
    assert.equal(existsSync(join(root, "project.db")), false);
  } finally {
    close();
  }
});

test("pre-plan owner routing policy rejects unregistered, review-only, mismatched locks, unsafe priors and conflicting automatic expansion", () => {
  for (const modelRouting of [
    { ...policy, extra: true },
    { ...policy, allowedRoutes: ["accurate", "unknown"] },
    { ...policy, allowedRoutes: ["accurate", "qa"] },
    { ...policy, lockedRoute: "fast" },
    { ...policy, lockedModel: "unregistered-model" },
    { ...policy, priors: { unregistered: { acceptedRate: 0.9, latencyMs: 5, tokens: 1 } } },
    { ...policy, quality: { minAcceptedRate: 0.8, minSamples: 3 } },
    { ...policy, weights: { delayPerSecond: -1, tokensPer1000: 2, calls: 3 } },
  ]) {
    const { root, close } = fixture();
    try {
      assert.throws(() => prepareGoal(root, { ...envelope(), modelRouting }), /model routing policy/i);
      assert.equal(existsSync(draftPath(root)), false);
    } finally {
      close();
    }
  }
  const { root, close } = fixture();
  try {
    const auto = {
      enabled: true,
      maxIdeas: 8,
      autoAdd: { routes: ["fast"], maxNewTasks: 1, maxCallsPerTask: 1, maxTotalCalls: 1 },
    };
    assert.throws(() => prepareGoal(root, { ...envelope(), dynamicIntent: auto }), /conflict.*model-routing/i);
    const valid = { ...auto, autoAdd: { ...auto.autoAdd, routes: ["accurate"] } };
    const ready = prepareGoal(root, { ...envelope(), dynamicIntent: valid });
    assert.deepEqual(ready.dynamicIntent, valid);
    assert.deepEqual(ready.modelRouting, policy);
  } finally {
    close();
  }
});

test("the planning response cannot escape the owner route/model lock through initial assignment or allowed fallback", async () => {
  for (const payload of [
    { ...plan(), tasks: [{ ...task(), route: "fast", allowedRoutes: ["fast"] }] },
    { ...plan(), tasks: [{ ...task(), allowedRoutes: ["accurate", "fast"] }] },
    { ...plan(), tasks: [{ ...task(), route: "manager", allowedRoutes: ["manager"] }] },
    { ...plan(), tasks: [{ ...task(), route: "qa", allowedRoutes: ["qa"] }] },
    { ...plan(), modelRouting: { ...policy, lockedRoute: "fast" } },
    { ...plan(), tasks: [{ ...task(), modelRouting: { ...policy, lockedRoute: "fast" } }] },
  ]) {
    const { root, close } = fixture();
    try {
      const rejected = await recover(root, payload);
      assert.equal(rejected.status, "rejected", JSON.stringify(rejected));
      assert.equal(goalProposal(root), undefined);
      assert.equal(existsSync(join(root, "project.db")), false);
    } finally {
      close();
    }
  }
});

test("recomputed local hashes cannot authorize an altered routing policy, route command, call pool, or assignment", async () => {
  for (const edit of [
    (d: any) => {
      d.candidate.config.modelRouting.quality.minAcceptedRate = 0.9;
    },
    (d: any) => {
      d.candidate.config.routes.find((r: any) => r.id === "accurate").program = "tampered-program";
    },
    (d: any) => {
      d.candidate.config.pools.p = 9;
    },
    (d: any) => {
      d.candidate.approval.assignments[0].route = "fast";
      d.candidate.config.tasks[0].allowedRoutes = ["fast"];
    },
    (d: any) => {
      d.candidate.approval.caps.maxTaskCalls = 8;
    },
  ]) {
    const { root, close } = fixture();
    try {
      const admitted = await recover(root, plan());
      assert.equal(admitted.status, "awaiting-confirmation", String(admitted.error));
      const revision = tamper(root, edit);
      assert.throws(() => goalProposal(root, revision), /owner|route|pool/i);
      assert.equal(existsSync(join(root, "project.db")), false);
    } finally {
      close();
    }
  }
});

test("the actual offline planner receives only eligible executor identities, not the owner policy or role changes", async () => {
  const { root, close } = fixture();
  try {
    const seen = join(root, "planner-entered");
    const script = join(root, "fake.mjs");
    writeFileSync(
      script,
      [
        "#!/usr/bin/env node",
        'import assert from "node:assert/strict";',
        'import {appendFileSync} from "node:fs";',
        'if(process.argv.includes("models")){console.log("planner-fixture\\tOffline planner");process.exit(0)}',
        'if(process.argv[process.argv.indexOf("-p")+1]==="/model"){console.log(JSON.stringify({command:{data:{id:process.argv[process.argv.indexOf("--model")+1]}}}));process.exit(0)}',
        'const packet=JSON.parse(process.argv[process.argv.indexOf("-p")+1].split("\\n").at(-1));',
        'assert.equal(packet.manager,"manager");assert.equal(packet.reviewRoute,"qa");',
        'assert.deepEqual(packet.routes.map(r=>r.id),["accurate"]);',
        'assert.ok(!Object.hasOwn(packet,"modelRouting"));assert.ok(!Object.hasOwn(packet,"dynamicIntent"));',
        'assert.ok(!JSON.stringify(packet).includes("acceptedRate"));',
        "appendFileSync(" + JSON.stringify(seen) + ',"entered\\n");',
        'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"fake",response:' +
          JSON.stringify(JSON.stringify(plan())) +
          ",usage:{input_tokens:10,output_tokens:5}}}));",
      ].join("\n"),
      { mode: 0o755 },
    );
    const shim = join(root, "fake.cmd");
    writeFileSync(shim, '@"node" "%~dp0\\fake.mjs" %*\r\n');
    const raw = envelope();
    raw.routes[0].program = process.platform === "win32" ? shim : script;
    raw.routes[0].timeout = 1;
    const ready = prepareGoal(root, raw);
    assert.equal(existsSync(seen), false);
    const result = await planGoal(root, ready.authorization);
    assert.equal(result.status, "awaiting-confirmation", JSON.stringify(result));
    assert.deepEqual(goalProposal(root, result.revision)?.config.modelRouting, policy);
    assert.equal(readFileSync(seen, "utf8"), "entered\n");
    // A local reseal does not re-run the planner.
    goalProposal(root, result.revision);
    assert.equal(readFileSync(seen, "utf8"), "entered\n");
  } finally {
    close();
  }
});
