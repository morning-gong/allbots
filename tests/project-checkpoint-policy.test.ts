import assert from "node:assert/strict";
import { test } from "node:test";
import { checkpointHash } from "../plugins/project-manager/memory-checkpoint.ts";
import {
  buildProjectMemory,
  memoryGrant,
  memoryPolicyRequirements,
  validateMemorySharing,
  type MemorySharing,
  type MemoryState,
} from "../plugins/project-manager/memory-view.ts";

const tasks = [
  { id: "producer", outputs: [{ name: "Notes.txt" }, { name: "second.txt" }] },
  { id: "reader", outputs: [{ name: "reader.txt" }] },
  { id: "other", outputs: [{ name: "other.txt" }] },
];
const policy: MemorySharing = {
  enabled: true,
  summaries: true,
  checkpointPublishers: { producer: ["Notes.txt", "second.txt"] },
  readers: { reader: { tasks: ["producer"], checkpoints: true }, other: { tasks: ["producer"], source: true } },
};

test("owner checkpoint policy is two-sided, exact, bounded and independent of existing memory sharing", () => {
  validateMemorySharing({ tasks, memorySharing: policy });
  const required = memoryPolicyRequirements(policy);
  assert.deepEqual(required.taskIds.sort(), ["other", "producer", "reader"]);
  assert.deepEqual({ ...required.checkpointOutputs }, { producer: ["Notes.txt", "second.txt"] });
  required.checkpointOutputs.producer.push("bad.txt");
  assert.deepEqual(policy.checkpointPublishers?.producer, ["Notes.txt", "second.txt"]);
  const granted = memoryGrant({ tasks, memorySharing: policy }, "reader")!;
  assert.deepEqual(granted, { tasks: ["producer"], checkpoints: true });
  granted.tasks.push("other");
  assert.deepEqual(memoryGrant({ tasks, memorySharing: policy }, "reader"), { tasks: ["producer"], checkpoints: true });
  assert.deepEqual(memoryGrant({ tasks, memorySharing: policy }, "other"), { tasks: ["producer"], source: true });
  assert.equal(memoryGrant({ tasks, memorySharing: policy }, "producer"), undefined);
  assert.deepEqual(
    memoryPolicyRequirements({ enabled: true, checkpointPublishers: { producer: ["Notes.txt"] } }).taskIds,
    ["producer"],
  );
  // An empty/missing publication map grants nothing, even if a reader opt-in is present.
  validateMemorySharing({
    tasks,
    memorySharing: { enabled: true, readers: { reader: { tasks: ["producer"], checkpoints: true } } },
  });
  assert.deepEqual(memoryPolicyRequirements({ enabled: true }).taskIds, []);
  assert.deepEqual(memoryPolicyRequirements(undefined).taskIds, []);
  const reordered = {
    readers: policy.readers,
    checkpointPublishers: policy.checkpointPublishers,
    summaries: true,
    enabled: true,
  };
  assert.equal(checkpointHash(policy), checkpointHash(reordered), "scope hash canonicalizes key order, not grants");
  assert.notEqual(
    checkpointHash(policy),
    checkpointHash({ ...policy, checkpointPublishers: { producer: ["Notes.txt"] } }),
  );
});

test("malformed and unsafe provisional grants fail before any task or planner can interpret them", () => {
  const invalid = [
    { enabled: true, checkpointPublishers: [] },
    { enabled: true, checkpointPublishers: null },
    { enabled: true, checkpointPublishers: undefined },
    { enabled: true, checkpointPublishers: { producer: [] } },
    { enabled: true, checkpointPublishers: { "*": ["Notes.txt"] } },
    { enabled: true, checkpointPublishers: { "../producer": ["Notes.txt"] } },
    { enabled: true, checkpointPublishers: { producer: Array(5).fill("part.txt") } },
    { enabled: true, checkpointPublishers: { producer: ["Notes.txt", "notes.txt"] } },
    { enabled: true, checkpointPublishers: { producer: ["Notes.txt"], other: ["notes.txt"] } },
    {
      enabled: true,
      checkpointPublishers: Object.fromEntries(Array.from({ length: 65 }, (_, i) => ["task" + i, [`output-${i}.txt`]])),
    },
    ...[
      "*.txt",
      "../notes.txt",
      "C:\\private\\notes.txt",
      "@source/run-2",
      "a/b.txt",
      "a\\b.txt",
      "a.",
      "con.txt",
      "NUL",
      "credentials.txt",
      "passwords.txt",
      "chat-history.txt",
      "sessions.txt",
      "private-key.pem",
      "system-prompt.txt",
      "private-reasoning.txt",
      "chain-of-thought.txt",
      "a".repeat(81),
    ].map((name) => ({ enabled: true, checkpointPublishers: { producer: [name] } })),
    ...[false, "true", null, undefined, 1].map((checkpoints) => ({
      enabled: true,
      readers: { reader: { tasks: ["producer"], checkpoints } },
    })),
    { enabled: true, readers: { reader: { tasks: ["reader"], checkpoints: true } } },
    { enabled: true, readers: { reader: { tasks: ["producer", "producer"], checkpoints: true } } },
    { enabled: true, readers: { reader: { tasks: ["producer"], publish: true } } },
    { enabled: true, publishers: { producer: ["Notes.txt"] } },
  ];
  for (const memorySharing of invalid) {
    assert.throws(() => memoryPolicyRequirements(memorySharing), /memory/i, JSON.stringify(memorySharing));
    assert.throws(() => validateMemorySharing({ tasks, memorySharing }), /memory/i);
  }
  for (const memorySharing of [
    { enabled: true, checkpointPublishers: { missing: ["Notes.txt"] } },
    { enabled: true, checkpointPublishers: { producer: ["notes.txt"] } },
    { enabled: true, checkpointPublishers: { producer: ["not-declared.txt"] } },
    { enabled: true, checkpointPublishers: { reader: ["Notes.txt"] } },
    { enabled: true, readers: { reader: { tasks: ["missing"], checkpoints: true } } },
  ]) {
    assert.doesNotThrow(
      () => memoryPolicyRequirements(memorySharing),
      "pre-plan validates shape, not invented output ownership",
    );
    assert.throws(() => validateMemorySharing({ tasks, memorySharing }), /memory/i);
  }
  assert.throws(
    () =>
      validateMemorySharing({
        tasks: [{ id: "producer" }],
        memorySharing: { enabled: true, checkpointPublishers: { producer: ["Notes.txt"] } },
      }),
    /declared output/i,
  );
  assert.throws(
    () =>
      validateMemorySharing({
        tasks: [...tasks, { id: "duplicate", outputs: [{ name: "notes.txt" }] }],
        memorySharing: policy,
      }),
    /declared output/i,
  );
});

test("provisional policy and records never enter shared snapshot, even with literal summaries enabled", () => {
  const priorConfig = {
    tasks,
    goal: "Checked project",
    acceptance: "Files pass",
    manager: "manager",
    memorySharing: { enabled: true, summaries: true },
  };
  const state: MemoryState = {
    config: priorConfig,
    tasks: tasks.map((task) => ({ ...task, goal: "Checked task", version: 1, dependencies: [] })),
    attempts: [],
    approvals: [],
    incidents: [],
    status: "working",
  };
  const old = buildProjectMemory(state)!;
  const checkpointState = {
    ...state,
    config: { ...priorConfig, memorySharing: policy },
    checkpoints: [{ name: "Notes.txt", provisional: true, text: "UNACCEPTED_DRAFT_CANARY" }],
  };
  const next = buildProjectMemory(checkpointState)!;
  assert.deepEqual(next, old);
  assert.equal(next.revision, old.revision);
  assert.ok(!JSON.stringify(next).includes("UNACCEPTED_DRAFT_CANARY"));
  assert.ok(!JSON.stringify(next).includes("checkpointPublishers"));
  assert.ok(!JSON.stringify(next).includes('"checkpoints"'));
  assert.deepEqual(next.takeaways, []);
  const stale = { ...policy, checkpointPublishers: { producer: ["old.txt"] } };
  assert.throws(
    () => validateMemorySharing({ tasks, memorySharing: stale }),
    /declared output/i,
    "cannot admit a stale output grant",
  );
  // A retained stale grant does not change the projection or prevent an ordinary accepted/source reader.
  assert.deepEqual(buildProjectMemory({ ...state, config: { ...priorConfig, memorySharing: stale } }), old);
  assert.deepEqual(memoryGrant({ tasks, memorySharing: stale }, "other"), { tasks: ["producer"], source: true });
});
