import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Project } from "../plugins/project-manager/project.ts";
import { evidenceIndex } from "../plugins/project-manager/memory-evidence.ts";
import {
  buildProjectMemory as buildUnindexedMemory,
  listProjectMemoryRevisions,
  memoryGrant,
  readProjectMemory,
  storeProjectMemory as storeUnindexedMemory,
  validateMemorySharing,
  MEMORY_BYTES,
  MEMORY_HISTORY,
  MEMORY_TASK_LIMIT,
  type MemoryState,
  type MemoryEvidenceIndex,
  type MemoryArtifactDescriptor,
} from "../plugins/project-manager/memory-view.ts";

const digest = (v: string) => createHash("sha256").update(v).digest("hex");
const at = "2026-12-01T01:00:00.000Z",
  later = "2026-12-01T02:00:00.000Z";
const raw = "secret-value-that-must-not-appear"; // inert fixture, never a real credential
const path = "C:\\private\\unshared\\source.mjs";
const accepted = "complete private artifact body with " + raw;
// The pure unit fixture has deliberately small synthetic attempts; supply known metadata without importing
// production resolver state into its structural fixture. The integration test below uses the actual resolver.
const fixtureIndex =
  (state: MemoryState): MemoryEvidenceIndex =>
  (id) => {
    const task = state.tasks.find((t) => t.id === id);
    if (!task?.accepted || task.cancelled) return [];
    const a = state.attempts.findLast(
      (a) => a.task === id && a.version === task.version && a.result?.outcome === "done",
    );
    if (!a) return [];
    const list: MemoryArtifactDescriptor[] = Object.entries(task.accepted).map(([name, text]) => ({
      kind: "artifact",
      task: id,
      version: task.version,
      producerVersion: a.version,
      run: a.run,
      name,
      sha256: digest(text),
      bytes: Buffer.byteLength(text),
    }));
    if (a.sourceSha256 && a.run === task.acceptedRun)
      list.push({
        kind: "source",
        task: id,
        version: task.version,
        producerVersion: a.version,
        run: a.run,
        name: "@source/run-" + a.run,
      });
    return list;
  };
const buildProjectMemory = (state: MemoryState) => buildUnindexedMemory(state, fixtureIndex(state));
const storeProjectMemory = (db: DatabaseSync, state: MemoryState) =>
  storeUnindexedMemory(db, state, fixtureIndex(state));
const fixture = () => ({
  config: {
    tasks: [{ id: "build" }, { id: "compare" }],
    memorySharing: { enabled: true, readers: { compare: { tasks: ["build"], source: true } } },
    goal: "Deliver verified components",
    acceptance: "Compare the verified outputs",
    manager: "manager",
    reviewRoute: "reviewer",
    finalReview: true,
    humanAcceptance: true,
    sourceReview: true as const,
    inputs: "USER CHAT " + raw,
    routes: [{ id: "build", program: path, command: [raw] }],
    workspace: { repository: path, base: "a".repeat(40), tasks: ["build"] },
  },
  status: "awaiting-acceptance",
  tasks: [
    {
      id: "build",
      version: 2,
      goal: "Build the component",
      dependencies: [],
      route: "editor",
      priority: 3,
      acceptedRun: 3,
      outputs: [{ name: "answer.txt" }, { name: "reference.txt" }],
      accepted: { "reference.txt": "reference", "answer.txt": accepted },
      input: "hidden task input " + raw,
      reason: raw,
      reuse: { "stale.txt": raw },
    },
    {
      id: "compare",
      version: 1,
      goal: "Compare results",
      dependencies: ["build"],
      route: "reviewer",
      problem: "detailed failure " + raw,
      outputs: [{ name: "comparison.txt" }],
      input: raw,
    },
  ],
  attempts: [
    {
      run: 1,
      task: "@plan",
      version: 1,
      route: { id: "manager", program: path },
      status: "done",
      at,
      finished: at,
      input: raw,
      result: { outcome: "done", session: raw, summary: raw },
    },
    {
      run: 2,
      task: "build",
      version: 1,
      route: { id: "editor", program: path },
      status: "done",
      at,
      finished: at,
      input: raw,
      result: { outcome: "failed", session: raw, error: raw },
    },
    {
      run: 3,
      task: "build",
      version: 2,
      route: { id: "editor", program: path },
      status: "done",
      launch: "started",
      at,
      finished: later,
      sourceSha256: "b".repeat(64),
      goal: "internal prompt " + raw,
      input: raw,
      report: raw,
      artifact: { "answer.txt": accepted },
      result: { outcome: "done", session: raw, summary: raw },
    },
    {
      run: 4,
      task: "compare",
      version: 1,
      route: { id: "reviewer" },
      status: "done",
      at,
      finished: later,
      result: { outcome: "failed", error: raw },
      report: raw,
    },
    {
      run: 5,
      task: "@review",
      version: 2,
      route: { id: "reviewer" },
      status: "done",
      at,
      finished: later,
      result: { outcome: "done", session: raw },
      reviewEvidence: [{ file: "answer.txt", quote: accepted }],
      codeReviewBinding: "c".repeat(64),
    },
    {
      run: 6,
      task: "@ask:private-conversation",
      version: 1,
      route: { id: "manager" },
      status: "done",
      at,
      input: raw,
      report: raw,
    },
  ],
  incidents: [
    {
      id: 1,
      task: "compare",
      run: 4,
      version: 1,
      kind: "permission",
      status: "human",
      at: later,
      error: path + " " + raw,
      report: raw,
      tried: raw,
      suggest: raw,
    },
  ],
  approvals: [
    {
      id: 1,
      task: "compare",
      kind: "quality",
      question: "hidden " + raw,
      evidence: { reason: raw },
      options: [{ id: "retry", quality: raw }],
    },
    { id: 2, task: "@accept", kind: "acceptance", decision: "superseded", question: raw, evidence: raw },
  ],
  inputs: [{ at, kind: "reference", data: { chat: raw, path } }],
  review: true,
  confirmed: false,
  codeValidation: {
    id: raw,
    sha256: "d".repeat(64),
    proofSha256: "e".repeat(64),
    target: { checkout: path, expectedHead: "f".repeat(40), argv: [raw] },
  },
  delivery: { "answer.txt": accepted },
  evidence: [raw],
  managerRetry: { reason: raw, change: raw },
});

test("owner grants are exact, bounded, version-independent task IDs and default to no other readers", () => {
  const tasks = [{ id: "a" }, { id: "b" }, { id: "c" }];
  validateMemorySharing({ tasks });
  validateMemorySharing({ tasks, memorySharing: { enabled: true } });
  assert.equal(memoryGrant({ tasks, memorySharing: { enabled: true } }, "a"), undefined);
  const config = { tasks, memorySharing: { enabled: true, readers: { a: { tasks: ["b", "c"], source: true } } } };
  validateMemorySharing(config);
  const grant = memoryGrant(config, "a")!;
  assert.deepEqual(grant, { tasks: ["b", "c"], source: true });
  grant.tasks.push("a");
  assert.deepEqual(memoryGrant(config, "a"), { tasks: ["b", "c"], source: true });
  assert.equal(memoryGrant(config, "b"), undefined);
  for (const memorySharing of [
    false,
    { enabled: false },
    { enabled: true, unexpected: true },
    { enabled: true, readers: [] },
    { enabled: true, readers: { "*": { tasks: ["b"] } } },
    { enabled: true, readers: { unknown: { tasks: ["a"] } } },
    { enabled: true, readers: { a: { tasks: ["a"] } } },
    { enabled: true, readers: { a: { tasks: ["b", "b"] } } },
    { enabled: true, readers: { a: { tasks: ["missing"] } } },
    { enabled: true, readers: { a: { tasks: ["../b"] } } },
    { enabled: true, readers: { a: { tasks: ["b/*"] } } },
    { enabled: true, readers: { a: { tasks: [] } } },
    { enabled: true, readers: { a: { tasks: ["b"], source: false } } },
    { enabled: true, readers: { a: { tasks: ["b"], source: path } } },
    { enabled: true, readers: { a: { tasks: ["b"], path } } },
    Object.create({ enabled: true }),
  ])
    assert.throws(() => validateMemorySharing({ tasks, memorySharing }), /memory/i);
  const tooMany = Array.from({ length: MEMORY_TASK_LIMIT + 1 }, (_, i) => ({ id: "task" + i }));
  assert.throws(() => validateMemorySharing({ tasks: tooMany, memorySharing: { enabled: true } }), /task limit/i);
  const bounded = tooMany.slice(0, 100);
  assert.throws(
    () =>
      validateMemorySharing({
        tasks: bounded,
        memorySharing: {
          enabled: true,
          readers: Object.fromEntries(bounded.slice(0, 65).map((t) => [t.id, { tasks: ["task99"] }])),
        },
      }),
    /readers/i,
  );
  assert.throws(
    () =>
      validateMemorySharing({
        tasks: bounded,
        memorySharing: { enabled: true, readers: { task0: { tasks: bounded.slice(1, 66).map((t) => t.id) } } },
      }),
    /grant/i,
  );
});

test("unopted projects have neither memory nor read-side schema writes", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const state = fixture();
    delete (state.config as { memorySharing?: unknown }).memorySharing;
    const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    assert.equal(buildProjectMemory(state), undefined);
    assert.equal(readProjectMemory(db), undefined);
    assert.equal(readProjectMemory(db, "a".repeat(64)), undefined);
    assert.deepEqual(listProjectMemoryRevisions(db), []);
    assert.equal(storeProjectMemory(db, state), undefined);
    assert.deepEqual(tables(), []);
    assert.throws(() => readProjectMemory(db, "../../path"), /Invalid memory revision/);
    assert.deepEqual(tables(), []);
  } finally {
    db.close();
  }
});

test("safe projection retains coding/approval/incident metadata and exact artifact digests without raw source or receipts", () => {
  const view = buildProjectMemory(fixture())!;
  assert.equal(view.project.goal.text, "Deliver verified components");
  assert.equal(view.project.acceptance.text, "Compare the verified outputs");
  assert.equal(view.verification.review, "passed");
  assert.equal(view.verification.acceptance, "pending");
  assert.equal(view.verification.reviewEvidenceCount, 1);
  assert.equal(view.verification.baseVersion, "a".repeat(40));
  assert.equal(view.verification.sourceBinding, "d".repeat(64));
  assert.equal(view.verification.validationProof, "e".repeat(64));
  assert.equal(view.verification.candidateVersion, "f".repeat(40));
  assert.deepEqual(
    view.tasks.map((t) => [t.id, t.version, t.status]),
    [
      ["build", 2, "output-checks-passed"],
      ["compare", 1, "blocked"],
    ],
  );
  assert.equal(view.tasks[0].sourceVersion, "b".repeat(64));
  assert.equal(view.tasks[0].acceptedRun, 3);
  assert.deepEqual(view.tasks[1].dependencies, ["build"]);
  assert.deepEqual(
    view.attempts.map((a) => a.run),
    [1, 3, 4, 5],
  );
  assert.equal(view.omitted.historicalAttempts, 1);
  assert.deepEqual(view.incidents[0], {
    id: 1,
    task: "compare",
    run: 4,
    version: 1,
    kind: "permission",
    status: "human",
    at: later,
  });
  assert.deepEqual(
    view.decisions.map((a) => [a.task, a.kind, a.status]),
    [
      ["compare", "quality", "pending"],
      ["@accept", "acceptance", "superseded"],
    ],
  );
  assert.deepEqual(
    view.artifacts.find((a) => a.name === "answer.txt"),
    {
      kind: "artifact",
      task: "build",
      version: 2,
      producerVersion: 2,
      name: "answer.txt",
      sha256: digest(accepted),
      bytes: Buffer.byteLength(accepted),
      run: 3,
    },
  );
  assert.deepEqual(
    view.artifacts.find((a) => a.kind === "source"),
    {
      kind: "source",
      task: "build",
      version: 2,
      producerVersion: 2,
      name: "@source/run-3",
      sourceSnapshotSha256: "b".repeat(64),
      run: 3,
    },
  );
  const json = JSON.stringify(view);
  for (const withheld of [
    raw,
    path,
    "USER CHAT",
    "internal prompt",
    "private-conversation",
    "hidden task input",
    '"reviewEvidence":',
    "program",
    "checkout",
    "session",
    "argv",
    "proofSha256",
  ])
    assert.ok(!json.includes(withheld), withheld);
  assert.ok(!json.includes(accepted));
  assert.equal(view.updatedAt, later);
  assert.match(view.revision, /^[a-f0-9]{64}$/);
});

test("missing, ambiguous or stale descriptors never produce readable evidence addresses or misleading source hashes", () => {
  const state = fixture();
  const absent = buildUnindexedMemory(state)!;
  assert.deepEqual(absent.artifacts, []);
  assert.equal(absent.omitted.artifacts, 3);
  assert.equal(absent.omitted.unindexedArtifacts, 3);
  assert.equal(absent.tasks[0].acceptedRun, undefined);
  const valid = fixtureIndex(state);
  const misbound = buildUnindexedMemory(state, (id) => {
    if (id !== "build") return [];
    return valid(id).flatMap((d) =>
      d.kind === "source" ? [{ ...d, run: 2 }] : d.name === "answer.txt" ? [{ ...d, run: 2 }] : [d, { ...d }],
    );
  })!;
  assert.deepEqual(misbound.artifacts, []);
  assert.equal(misbound.omitted.unindexedArtifacts, 3);
  const source = buildProjectMemory(state)!.artifacts.find((d) => d.kind === "source")!;
  assert.equal(source.sha256, undefined, "the rendered virtual summary has a different, unmeasured content SHA");
  assert.equal(source.sourceSnapshotSha256, "b".repeat(64));
});

test("the real project evidence index pins separate text-reuse producers across revisions and omits unreadable names", () => {
  const root = mkdtempSync(join(tmpdir(), "memory-view-producer-"));
  const project = new Project(root);
  const owner = { entry: "owner", actor: "owner", id: "start" };
  const outputs = [
    { name: "a.txt", equals: "alpha" },
    { name: "b.txt", equals: "beta" },
    { name: "secrets.txt", equals: "hidden" },
  ];
  try {
    project.create(
      {
        goal: "Deliver verified files",
        inputs: "private owner messages",
        acceptance: "complete text",
        manager: "a",
        routes: [{ id: "a", app: "Offline fixture", use: "command", pool: "p", command: ["never-run"] }],
        pools: { p: 8 },
        entries: ["owner"],
        direct: true,
        humanAcceptance: true,
        tasks: [
          { id: "task", goal: "Write files", input: "", dependencies: [], outputs, allowedRoutes: ["a"], maxCalls: 4 },
        ],
      },
      owner,
    );
    const first = project.claim()!;
    project.receive(
      first.run,
      { outcome: "done" },
      { artifact: { "a.txt": "alpha", "secrets.txt": "hidden" } },
      "started",
    );
    project.control({ ...owner, id: "retry" }, "task", "retry", { route: "a", change: "complete remaining text" });
    const second = project.claim()!;
    project.receive(second.run, { outcome: "done" }, { artifact: { "b.txt": "beta" } }, "started");
    const make = () => {
      const state = project.state();
      return buildUnindexedMemory({ ...state, config: { ...state.config, memorySharing: { enabled: true } } }, (id) =>
        evidenceIndex(state, id),
      )!;
    };
    const before = make();
    assert.deepEqual(
      before.artifacts.map((d) => [d.name, d.run, d.version, d.producerVersion]),
      [
        ["a.txt", first.run, 1, 1],
        ["b.txt", second.run, 1, 1],
      ],
    );
    assert.equal(before.omitted.unindexedArtifacts, 1);
    assert.ok(!JSON.stringify(before).includes("secrets.txt"));
    project.update({ ...owner, id: "revise" }, "task", 1, { goal: "new wording", outputs });
    const after = make();
    assert.deepEqual(
      after.artifacts.map((d) => [d.name, d.run, d.version, d.producerVersion]),
      [
        ["a.txt", first.run, 2, 1],
        ["b.txt", second.run, 2, 1],
      ],
    );
    assert.notEqual(after.revision, before.revision);
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("objective text fails closed on path, credential and private transcript patterns before clipping", () => {
  const state = fixture();
  state.config.goal = "Continue after password: " + raw;
  state.config.acceptance = "Read " + path;
  state.tasks[0].goal = "chat transcript: " + raw;
  state.tasks[1].goal = "token = secret stuff";
  const view = buildProjectMemory(state)!;
  assert.deepEqual(view.project.goal, { redacted: true });
  assert.deepEqual(view.project.acceptance, { redacted: true });
  assert.ok(view.tasks.every((t) => t.goal.redacted));
  assert.ok(!JSON.stringify(view).includes(raw));
  const utf = fixture();
  utf.config.goal = "整体验收 组件测试 ".repeat(200);
  utf.tasks[0].goal = "建模 考核结果 ".repeat(300);
  const clipped = buildProjectMemory(utf)!;
  assert.equal(clipped.project.goal.truncated, true);
  assert.equal(clipped.tasks[0].goal.truncated, true);
  assert.ok(Buffer.byteLength(clipped.project.goal.text!, "utf8") <= 512);
  assert.ok(Buffer.byteLength(clipped.tasks[0].goal.text!, "utf8") <= 256);
});

test("revision is stable when irrelevant source data/time/order change, but changes with actual task or artifact state", () => {
  const state = fixture(),
    original = buildProjectMemory(state)!;
  const reordered = fixture();
  reordered.config.tasks.reverse();
  reordered.tasks.reverse();
  reordered.attempts.reverse();
  reordered.approvals.reverse();
  reordered.inputs.push({
    at: "2026-12-02T01:00:00.000Z",
    kind: "reference",
    data: { chat: "unrelated secret", path: "D:\\unrelated" },
  });
  reordered.attempts[0].report = "unshared different chat";
  const same = buildProjectMemory(reordered)!;
  assert.equal(same.revision, original.revision);
  assert.notEqual(same.updatedAt, original.updatedAt);
  const revised = fixture();
  revised.tasks[0].version++;
  revised.tasks[0].acceptedRun = undefined;
  assert.notEqual(buildProjectMemory(revised)!.revision, original.revision);
  const changed = fixture();
  changed.tasks[0].accepted!["answer.txt"] = "changed artifact content";
  assert.notEqual(buildProjectMemory(changed)!.revision, original.revision);
});

test("optional idea metadata is bounded, identity checked, and never contains the private suggestion or proposal text", () => {
  const original = fixture();
  assert.deepEqual(
    buildProjectMemory({ ...original, ideas: [] }),
    buildProjectMemory(original),
    "no-idea snapshots stay byte-compatible",
  );
  const ideas = [
    {
      key: "@idea:1",
      request: { id: "private request " + raw, text: raw, targetTask: "build", baseVersion: 2, mode: "suggestion" },
      source: { entry: "private-entry", actor: raw },
      receivedAt: "2026-12-03T01:00:00.000Z",
      status: "awaiting-decision",
      targetRun: 3,
      attempt: 7,
      basis: { fingerprint: raw },
      proposal: {
        sha256: "a".repeat(64),
        affected: ["build", "future-task", "compare", "../path", "build"],
        advice: { report: raw, patch: { input: path } },
      },
      decision: "private-choice-" + raw,
      automatic: { task: "future-task", calls: 2 },
      privateHostPath: path,
    },
    {
      key: "@idea:2",
      request: { text: raw, mode: "manager" },
      status: "applied",
      targetRun: 3,
      attempt: 3,
      automatic: { task: "compare", calls: 1 },
      decision: "automatic-owner-policy",
      proposal: { sha256: "b".repeat(64), affected: ["compare"] },
    },
    {
      key: "@idea:3",
      request: { text: raw, mode: "suggestion", targetTask: "unknown-task", baseVersion: 1 },
      status: "queued",
    },
    { key: "@idea:4", request: { text: raw, mode: "manager" }, status: "queued" },
    { key: "@idea:4", request: { text: raw, mode: "manager" }, status: "queued" },
    { key: "@idea:../hidden", request: { text: raw, mode: "manager" }, status: "queued" },
  ];
  const state: MemoryState = {
    ...original,
    ideas,
    attempts: [
      ...original.attempts,
      {
        run: 7,
        task: "@idea:1",
        version: 1,
        route: { id: "manager" },
        status: "done",
        at: later,
        result: { outcome: "done" },
      },
    ],
    approvals: [
      ...original.approvals,
      { id: 3, task: "@idea:1", kind: "idea", decision: "choice" },
      { id: 4, task: "@idea:1", kind: "budget" },
      { id: 5, task: "@idea:3", kind: "idea" },
      { id: 6, task: "build", kind: "idea" },
    ],
  };
  const view = buildProjectMemory(state)!;
  assert.deepEqual(
    view.ideas?.map((i) => i.key),
    ["@idea:1", "@idea:2"],
  );
  assert.equal(view.omitted.ideas, 4);
  assert.deepEqual(view.ideas?.[0], {
    key: "@idea:1",
    mode: "suggestion",
    targetTask: "build",
    baseVersion: 2,
    receivedAt: "2026-12-03T01:00:00.000Z",
    status: "awaiting-decision",
    targetRun: 3,
    attempt: 7,
    proposal: { sha256: "a".repeat(64), affected: ["build", "compare"], omittedAffected: 3 },
    decision: "decided",
  });
  assert.deepEqual(view.ideas?.[1].automatic, { task: "compare", calls: 1 });
  assert.equal(view.ideas?.[1].targetRun, undefined);
  assert.equal(view.ideas?.[1].attempt, undefined);
  assert.equal(view.ideas?.[1].decision, "automatic-owner-policy");
  assert.ok(view.attempts.some((a) => a.task === "@idea:1" && a.run === 7));
  assert.deepEqual(
    view.decisions.filter((a) => a.task.startsWith("@idea:")).map((a) => [a.task, a.kind, a.status]),
    [
      ["@idea:1", "budget", "pending"],
      ["@idea:1", "idea", "choice"],
    ],
  );
  assert.equal(view.updatedAt, "2026-12-03T01:00:00.000Z");
  const encoded = JSON.stringify(view);
  for (const hidden of [
    raw,
    path,
    "private request",
    "private-entry",
    "future-task",
    "unknown-task",
    "privateHostPath",
    "../hidden",
    '"basis":',
    '"advice":',
    '"text":"' + raw,
  ])
    assert.ok(!encoded.includes(hidden), hidden);
  ideas[0].request.text = "raw private suggestion changed";
  ideas[0].decision = "another arbitrary option";
  assert.equal(buildProjectMemory(state)!.revision, view.revision);
  ideas[0].status = "reviewing";
  assert.notEqual(buildProjectMemory(state)!.revision, view.revision);
});

test("large idea history retains open decisions, counts every omitted entry and obeys the total UTF-8 limit", () => {
  const original = fixture();
  const ideas = Array.from({ length: 600 }, (_, i) => ({
    key: "@idea:" + (i + 1),
    request: { mode: "manager", text: raw, targetTask: "build", baseVersion: 2 },
    receivedAt: later,
    status: i === 0 ? "awaiting-decision" : i === 599 ? "reviewing" : "applied",
    proposal: {
      sha256: "a".repeat(64),
      affected: ["build", "compare", ...Array.from({ length: 60 }, () => path)],
      report: raw,
    },
  }));
  const view = buildProjectMemory({ ...original, ideas })!;
  assert.equal(view.ideas?.[0].key, "@idea:1");
  assert.equal(view.ideas?.[1].key, "@idea:600");
  assert.ok(view.omitted.ideas! > 0);
  assert.equal(view.ideas!.length + view.omitted.ideas!, ideas.length);
  assert.ok(view.tasks.length && view.attempts.length && view.artifacts.length);
  assert.ok(Buffer.byteLength(JSON.stringify(view)) <= MEMORY_BYTES);
  assert.ok(!JSON.stringify(view).includes(raw));
  assert.ok(!JSON.stringify(view).includes(path));
});

test("oversized memory keeps all categories represented, full digests and exact section omission counts", () => {
  const ids = Array.from({ length: 128 }, (_, i) => "task" + String(i).padStart(3, "0"));
  const tasks = ids.map((id) => {
    const accepted = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        "part" + i + ".txt",
        "actual original body " + id + "-" + i + " details".repeat(200),
      ]),
    );
    return {
      id,
      goal: "长目标 组件结果 ".repeat(100),
      version: 3,
      route: "exec",
      dependencies: ids.filter((other) => id !== other),
      outputs: Object.keys(accepted).map((name) => ({ name })),
      accepted,
    };
  });
  const attempts = ids.flatMap((id, i) =>
    [1, 2, 3].map((version) => ({
      run: 3 * i + version,
      task: id,
      version,
      route: { id: "exec" },
      status: "done",
      at,
      result: { outcome: "done" },
    })),
  );
  const incidents = ids.flatMap((id, i) =>
    [0, 1, 2].map((offset) => ({
      id: 3 * i + offset + 1,
      run: 3 * i + 1,
      task: id,
      version: 1,
      kind: "permission",
      status: offset ? "open" : "resolved",
      at,
    })),
  );
  const approvals = ids.flatMap((id, i) =>
    [0, 1, 2].map((offset) => ({
      id: 3 * i + offset + 1,
      task: id,
      kind: "quality",
      decision: offset ? "revise" : undefined,
    })),
  );
  const state: MemoryState = {
    config: {
      goal: "large project",
      acceptance: "verified",
      manager: "manager",
      tasks,
      memorySharing: { enabled: true },
    },
    tasks,
    attempts,
    incidents,
    approvals,
    status: "working",
  };
  const view = buildProjectMemory(state)!;
  assert.ok(Buffer.byteLength(JSON.stringify(view)) <= MEMORY_BYTES);
  for (const section of ["tasks", "attempts", "incidents", "decisions", "artifacts"] as const) {
    assert.ok(view[section].length > 0, section);
    assert.ok(view.omitted[section] > 0, section);
  }
  assert.equal(view.tasks.length + view.omitted.tasks, tasks.length);
  assert.equal(view.attempts.length + view.omitted.attempts + view.omitted.historicalAttempts, attempts.length);
  assert.equal(view.incidents.length + view.omitted.incidents, incidents.length);
  assert.equal(view.decisions.length + view.omitted.decisions, approvals.length);
  assert.equal(view.artifacts.length + view.omitted.artifacts, 128 * 12);
  assert.equal(view.omitted.dependencies + view.tasks.reduce((n, t) => n + t.dependencies.length, 0), 128 * 127);
  const index = view.artifacts[0],
    text = tasks.find((t) => t.id === index.task)!.accepted[index.name];
  assert.equal(index.sha256, digest(text));
  assert.equal(index.bytes, Buffer.byteLength(text));
  assert.ok(!JSON.stringify(view).includes("actual original body"));
});

test("SQLite history is bounded, transactional, reversion-safe and never substitutes missing revisions", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const state = fixture();
    db.exec("BEGIN IMMEDIATE");
    const a = storeProjectMemory(db, state)!;
    assert.deepEqual(readProjectMemory(db, a.revision), JSON.parse(JSON.stringify(a)));
    db.exec("ROLLBACK");
    assert.equal(readProjectMemory(db), undefined);
    assert.deepEqual(listProjectMemoryRevisions(db), []);
    const first = storeProjectMemory(db, state)!;
    const repeated = storeProjectMemory(db, state)!;
    assert.equal(repeated.revision, first.revision);
    assert.equal(listProjectMemoryRevisions(db).length, 1);
    state.tasks[0].goal = "A revised target";
    const second = storeProjectMemory(db, state)!;
    assert.notEqual(second.revision, first.revision);
    assert.deepEqual(
      listProjectMemoryRevisions(db).map((e) => e.revision),
      [second.revision, first.revision],
    );
    assert.equal(readProjectMemory(db, first.revision)?.tasks[0].goal.text, "Build the component");
    state.tasks[0].goal = "Build the component";
    const again = storeProjectMemory(db, state)!;
    assert.equal(again.revision, first.revision);
    assert.equal(readProjectMemory(db)?.revision, first.revision);
    assert.equal(listProjectMemoryRevisions(db).length, 3);
    for (let i = 0; i < MEMORY_HISTORY + 1; i++) {
      state.tasks[0].goal = "Current target revision " + i;
      storeProjectMemory(db, state);
    }
    const revisions = listProjectMemoryRevisions(db);
    assert.equal(revisions.length, MEMORY_HISTORY);
    assert.equal(readProjectMemory(db, first.revision), undefined);
    assert.equal(readProjectMemory(db, second.revision), undefined);
    assert.equal(readProjectMemory(db, "a".repeat(64)), undefined);
    assert.equal(readProjectMemory(db)?.revision, revisions[0].revision);
    assert.equal(listProjectMemoryRevisions(db).length, MEMORY_HISTORY);
  } finally {
    db.close();
  }
});
