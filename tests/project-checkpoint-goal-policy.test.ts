// Offline tests: a local Antigravity-compatible fixture inspects the real planner prompt; other tests recover
// explicitly supplied terminal logs. No vendor model, credentials or paid API is used.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { goalProposal, goalStatus, planGoal, prepareGoal } from "../plugins/project-manager/goal-proposal.ts";
import type { MemorySharing } from "../plugins/project-manager/memory-view.ts";

const policy: MemorySharing = {
  enabled: true,
  summaries: true,
  readers: { reader: { tasks: ["producer"], checkpoints: true } },
  checkpointPublishers: { producer: ["proposal-check-0.txt", "notes.txt"], solo: ["other.txt"] },
};
const env = (program = process.execPath) => ({
  goal: "Deliver bounded outputs",
  inputs: "",
  acceptance: "Named outputs pass",
  manager: "manager",
  entries: ["owner"],
  entry: "owner",
  maxTasks: 3,
  maxTaskCalls: 1,
  routes: [{ id: "manager", app: "Offline planner", use: "antigravity", program, pool: "p", timeout: 1 }],
  pools: { p: 4 },
  joint: [{ file: "notes.txt", contains: "ok" }],
  memorySharing: structuredClone(policy),
});
const task = (id: string, names: string[]) => ({
  id,
  goal: "Produce checked result",
  input: "",
  dependencies: [],
  outputs: names.map((name) => ({ name, equals: "ok" })),
  allowedRoutes: ["manager"],
  maxCalls: 1,
  route: "manager",
  reason: "registered fixture",
});
const plan = () => ({
  tasks: [
    task("reader", ["reader.txt"]),
    task("producer", ["proposal-check-0.txt", "notes.txt"]),
    task("solo", ["other.txt"]),
  ],
  pools: { p: 4 },
});
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const draftFile = (root: string) => join(root, "goal-intake.json");
const draft = (root: string) => JSON.parse(readFileSync(draftFile(root), "utf8"));
const save = (root: string, value: unknown) => writeFileSync(draftFile(root), JSON.stringify(value));
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "checkpoint-goal-policy-"));
  return { root, close: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
};
async function recover(root: string, output: unknown, e: unknown = env()) {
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
        conversation_id: "offline-proof",
        response: JSON.stringify(output),
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }),
  );
  writeFileSync(join(run, "exit-1"), "0");
  return planGoal(root, prepared.authorization);
}

test("publisher-only IDs, union bounds and owner output names are checked before a planning call", () => {
  const { root, close } = fixture();
  try {
    for (const changed of [
      { ...env(), maxTasks: 2 },
      { ...env(), memorySharing: { enabled: true, checkpointPublishers: { solo: ["../other.txt"] } } },
      { ...env(), memorySharing: { enabled: true, checkpointPublishers: { solo: ["system-prompt.txt"] } } },
      {
        ...env(),
        memorySharing: { enabled: true, checkpointPublishers: { solo: ["other.txt"], producer: ["OTHER.TXT"] } },
      },
      { ...env(), joint: [{ file: "NOTES.TXT", contains: "ok" }] },
      { ...env(), memorySharing: { enabled: true, readers: { reader: { tasks: ["producer"], checkpoints: false } } } },
    ]) {
      assert.throws(() => prepareGoal(root, changed), /memory|checkpoint|joint/i);
      assert.equal(existsSync(draftFile(root)), false);
      assert.equal(existsSync(join(root, "goal-planning")), false);
    }
    const publisherOnly = {
      ...env(),
      maxTasks: 1,
      joint: undefined,
      memorySharing: { enabled: true, checkpointPublishers: { solo: ["proposal-check-0.txt"] } },
    };
    assert.equal(prepareGoal(root, publisherOnly).status, "awaiting-authorization");
    assert.deepEqual(goalStatus(root)?.memorySharing, publisherOnly.memorySharing);
    const union = prepareGoal(root, env());
    assert.equal(
      union.status,
      "awaiting-authorization",
      "joint file and generated fallback collision validate without duplicate ownership",
    );
    assert.deepEqual(union.memorySharing, policy);
    assert.equal(existsSync(join(root, "goal-planning")), false);
  } finally {
    close();
  }
});

test("real local planning transport exposes required IDs and exact output names but never a writable policy", async () => {
  const { root, close } = fixture();
  try {
    const script = join(root, "mock.mjs"),
      shim = join(root, "mock.cmd"),
      prompt = join(root, "prompt.json");
    writeFileSync(
      script,
      [
        "#!/usr/bin/env node",
        'import assert from "node:assert/strict"; import {writeFileSync} from "node:fs"; import {dirname,join} from "node:path"; import {fileURLToPath} from "node:url";',
        'if(process.argv.includes("models")){console.log("fixture\\tFixture");process.exit(0)}',
        'assert.equal(process.argv[process.argv.indexOf("--mode")+1],"plan");',
        'const req=JSON.parse(process.argv[process.argv.indexOf("-p")+1].split("\\n").at(-1));',
        'assert.deepEqual([...req.requiredMemoryTaskIds].sort(),["producer","reader","solo"]);',
        'assert.deepEqual(req.requiredCheckpointOutputs,{producer:["proposal-check-0.txt","notes.txt"],solo:["other.txt"]});',
        "assert.equal(req.memorySharing,undefined);assert.equal(req.checkpointPublishers,undefined);assert.equal(req.readers,undefined);assert.equal(req.checkpoints,undefined);",
        'writeFileSync(join(dirname(fileURLToPath(import.meta.url)),"prompt.json"),JSON.stringify(req));',
        `const response=${JSON.stringify(plan())};`,
        'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"local-fixture",response:JSON.stringify(response)}}));',
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(shim, '@"node" "%~dp0\\mock.mjs" %*\r\n');
    const prepared = prepareGoal(root, env(process.platform === "win32" ? shim : script));
    assert.equal(existsSync(prompt), false);
    const admitted = await planGoal(root, prepared.authorization);
    assert.equal(admitted.status, "awaiting-confirmation", JSON.stringify(admitted));
    assert.deepEqual(admitted.config?.memorySharing, policy);
    assert.deepEqual(goalProposal(root, admitted.revision)?.config.memorySharing, policy);
    assert.deepEqual(JSON.parse(readFileSync(prompt, "utf8")).requiredCheckpointOutputs, policy.checkpointPublishers);
    assert.equal(existsSync(join(root, "project.db")), false);
  } finally {
    close();
  }
});

test("planner cannot omit, transfer, rename or extend publisher permissions", async () => {
  const bad = [
    { ...plan(), tasks: plan().tasks.filter((t) => t.id !== "solo") },
    {
      ...plan(),
      tasks: [
        task("reader", ["reader.txt", "proposal-check-0.txt"]),
        task("producer", ["notes.txt"]),
        task("solo", ["other.txt"]),
      ],
    },
    {
      ...plan(),
      tasks: [
        task("reader", ["reader.txt"]),
        task("producer", ["proposal-check-0.txt", "NOTES.TXT"]),
        task("solo", ["other.txt"]),
      ],
    },
    {
      ...plan(),
      tasks: [task("reader", ["reader.txt"]), task("producer", ["notes.txt"]), task("solo", ["other.txt"])],
    },
    { ...plan(), memorySharing: { ...policy, checkpointPublishers: { reader: ["reader.txt"] } } },
    {
      ...plan(),
      tasks: [{ ...task("reader", ["reader.txt"]), checkpointPublishers: ["reader.txt"] }, ...plan().tasks.slice(1)],
    },
  ];
  for (const output of bad) {
    const { root, close } = fixture();
    try {
      const rejected = await recover(root, output);
      assert.equal(rejected.status, "rejected", JSON.stringify(rejected));
      assert.equal(goalProposal(root), undefined);
      assert.equal(existsSync(join(root, "project.db")), false);
    } finally {
      close();
    }
  }
});

test("changed owner publisher policy invalidates original authorization and rehashed candidate cannot broaden it", async () => {
  const { root, close } = fixture();
  try {
    const prepared = prepareGoal(root, env());
    const changed = draft(root);
    changed.envelope.memorySharing.checkpointPublishers.producer = ["notes.txt"];
    save(root, changed);
    await assert.rejects(planGoal(root, prepared.authorization), /authorization hash mismatch/i);
    assert.equal(existsSync(join(root, "goal-planning")), false);
    changed.envelope.memorySharing = structuredClone(policy);
    save(root, changed);
    const admitted = await recover(root, plan());
    assert.equal(admitted.status, "awaiting-confirmation", JSON.stringify(admitted));
    const stored = draft(root);
    // This new grant would satisfy the actual task/output schema but was not part of the exact owner authorization.
    stored.candidate.config.memorySharing.checkpointPublishers.reader = ["reader.txt"];
    const { revision: _, ...receipt } = stored.candidate.approval;
    stored.candidate.approval.revision = hash([stored.authorization, stored.candidate.config, receipt]);
    save(root, stored);
    assert.throws(() => goalProposal(root, stored.candidate.approval.revision), /memory-sharing policy differs/i);
    assert.equal(existsSync(join(root, "project.db")), false);
  } finally {
    close();
  }
});
