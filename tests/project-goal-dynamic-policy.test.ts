// Offline recovery fixtures exercise the same durable owner authorization and candidate sealing without calling a model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { goalProposal, goalStatus, planGoal, prepareGoal } from "../plugins/project-manager/goal-proposal.ts";
import type { DynamicIntentPolicy } from "../plugins/project-manager/dynamic-intent.ts";

const policy: DynamicIntentPolicy = {
  enabled: true,
  maxIdeas: 8,
  autoAdd: { routes: ["editor"], maxNewTasks: 2, maxCallsPerTask: 1, maxTotalCalls: 2 },
};
const envelope = () => ({
  goal: "Deliver bounded independent tasks",
  inputs: "",
  acceptance: "Named output",
  manager: "manager",
  entries: ["owner"],
  entry: "owner",
  maxTasks: 3,
  maxTaskCalls: 1,
  routes: [
    { id: "manager", app: "offline planner", use: "antigravity", program: process.execPath, pool: "p" },
    { id: "editor", app: "offline editor", use: "antigravity", program: process.execPath, pool: "p" },
    { id: "reviewer", app: "offline reviewer", use: "antigravity", program: process.execPath, pool: "q" },
  ],
  pools: { p: 8, q: 2 },
  finalReview: true,
  reviewRoute: "reviewer",
  humanAcceptance: true,
  dynamicIntent: structuredClone(policy),
});
const task = () => ({
  id: "a",
  goal: "Make file",
  input: "",
  dependencies: [],
  outputs: [{ name: "a.txt", equals: "ok" }],
  allowedRoutes: ["editor"],
  maxCalls: 1,
  route: "editor",
  reason: "registered editor",
});
const plan = () => ({ tasks: [task()], pools: { p: 4, q: 1 } });
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const draftPath = (root: string) => join(root, "goal-intake.json");
const draft = (root: string) => JSON.parse(readFileSync(draftPath(root), "utf8"));
const save = (root: string, v: unknown) => writeFileSync(draftPath(root), JSON.stringify(v));
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "goal-dynamic-policy-"));
  return { root, close: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
};
async function recover(root: string, payload: unknown, e: unknown = envelope()) {
  const prepared = prepareGoal(root, e);
  const saved = draft(root);
  save(root, { ...saved, state: "claimed", at: new Date().toISOString() });
  const run = join(root, "goal-planning", "runs", "1-1");
  mkdirSync(run, { recursive: true });
  writeFileSync(
    join(run, "stdout-1.log"),
    JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: "offline-plan",
        response: JSON.stringify(payload),
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }),
  );
  writeFileSync(join(run, "exit-1"), "0");
  return planGoal(root, prepared.authorization);
}

test("owner dynamic-intent policy is validated before authorization and included in the sealed candidate", async () => {
  const { root, close } = fixture();
  try {
    const created = prepareGoal(root, envelope());
    assert.equal(created.status, "awaiting-authorization");
    assert.deepEqual(created.dynamicIntent, policy);
    assert.deepEqual(goalStatus(root)?.dynamicIntent, policy);
    assert.equal(existsSync(join(root, "goal-planning")), false);
    const admitted = await recover(root, plan());
    assert.equal(admitted.status, "awaiting-confirmation", String(admitted.error));
    assert.deepEqual(admitted.config?.dynamicIntent, policy);
    assert.deepEqual(goalProposal(root, admitted.revision)?.config.dynamicIntent, policy);
    assert.equal(existsSync(join(root, "project.db")), false, "candidate cannot auto-start tasks");
    const old = draft(root);
    assert.equal(old.authorization, created.authorization);
    assert.deepEqual(old.envelope.dynamicIntent, policy);
    assert.deepEqual(old.candidate.config.dynamicIntent, policy);
  } finally {
    close();
  }
});

test("dynamic intent is exact owner authority, not an arbitrary planner field or route/budget escalation", async () => {
  const malformed = [
    { enabled: true, maxIdeas: 8, extra: true },
    { ...policy, autoAdd: { ...policy.autoAdd, routes: ["missing"] } },
    { ...policy, autoAdd: { ...policy.autoAdd, routes: ["reviewer"] } },
    { ...policy, autoAdd: { ...policy.autoAdd, maxNewTasks: 4 } },
    { ...policy, autoAdd: { ...policy.autoAdd, maxCallsPerTask: 2 } },
    { ...policy, autoAdd: { ...policy.autoAdd, maxTotalCalls: 9 } },
    { ...policy, autoAdd: { ...policy.autoAdd, arbitrary: true } },
  ];
  for (const dynamicIntent of malformed) {
    const { root, close } = fixture();
    try {
      assert.throws(() => prepareGoal(root, { ...envelope(), dynamicIntent }), /dynamic|automatic/i);
      assert.equal(existsSync(draftPath(root)), false);
      assert.equal(existsSync(join(root, "goal-planning")), false);
    } finally {
      close();
    }
  }
  for (const payload of [
    { ...plan(), dynamicIntent: { enabled: true, maxIdeas: 128 } },
    { ...plan(), tasks: [{ ...task(), dynamicIntent: { enabled: true, maxIdeas: 128 } }] },
    { ...plan(), tasks: [{ ...task(), route: "reviewer", allowedRoutes: ["reviewer"] }] },
    { ...plan(), pools: { p: 9, q: 1 } },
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

test("owner policy changes invalidate the old authorization, and even a rehashed candidate cannot replace it", async () => {
  const { root, close } = fixture();
  try {
    const prepared = prepareGoal(root, envelope());
    const changed = draft(root);
    changed.envelope.dynamicIntent.maxIdeas++;
    save(root, changed);
    await assert.rejects(planGoal(root, prepared.authorization), /authorization hash mismatch/i);
    assert.equal(existsSync(join(root, "goal-planning")), false);
    // Restore exactly the owner-approved envelope, complete the recorded offline planning round.
    changed.envelope.dynamicIntent = structuredClone(policy);
    save(root, changed);
    const admitted = await recover(root, plan());
    assert.equal(admitted.status, "awaiting-confirmation", String(admitted.error));
    const stored = draft(root);
    stored.candidate.config.dynamicIntent.maxIdeas++;
    const { revision: _, ...receipt } = stored.candidate.approval;
    stored.candidate.approval.revision = hash([stored.authorization, stored.candidate.config, receipt]);
    save(root, stored);
    assert.throws(() => goalProposal(root, stored.candidate.approval.revision), /dynamic-intent policy differs/i);
    assert.equal(existsSync(join(root, "project.db")), false);
  } finally {
    close();
  }
});

test("absence of dynamic policy remains opt-in and no planner can authorize automatic expansion", async () => {
  const { root, close } = fixture();
  try {
    const raw = { ...envelope(), dynamicIntent: undefined };
    // A real JSON owner request omits absent fields.
    const admitted = await recover(root, plan(), JSON.parse(JSON.stringify(raw)));
    assert.equal(admitted.status, "awaiting-confirmation", String(admitted.error));
    assert.equal(admitted.config?.dynamicIntent, undefined);
  } finally {
    close();
  }
});
