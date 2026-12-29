// Test the durable Project boundary directly with real reserved attempts and SQLite; no provider is launched.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkpointContent,
  checkpointHash,
  checkpointName,
  MemoryCheckpointError,
  type MemoryCheckpointScope,
  type MemoryCheckpointPublish,
  type MemoryCheckpointDescriptor,
} from "../plugins/project-manager/memory-checkpoint.ts";
import { Project, type Attempt, type Config, type Task } from "../plugins/project-manager/project.ts";
import { localActor } from "../plugins/project-manager/local-actor.ts";

const owner = (id: string) => ({ entry: "owner", actor: localActor(), id });
const task = (id: string): Task => ({
  id,
  goal: "deliver " + id,
  input: "",
  dependencies: [],
  outputs: [{ name: id + ".txt", equals: "final" }],
  allowedRoutes: ["exec"],
  maxCalls: 2,
});
const config = (tasks: Task[] = [task("alpha"), task("beta"), task("gamma")], routeUse = "antigravity"): Config => ({
  goal: "Verified final work",
  inputs: "",
  acceptance: "Final verified receipts only",
  entries: ["delegate", "owner", "gmail"],
  manager: "manager",
  tasks,
  routes: [
    { id: "manager", app: "Offline manager", use: "command", command: ["never-run"], pool: "m" },
    { id: "exec", app: "Offline executor", use: routeUse, model: "fixture", pool: "e" },
  ],
  pools: { m: 20, e: Math.max(20, tasks.length * 3) },
  humanAcceptance: true,
  memorySharing: {
    enabled: true,
    checkpointPublishers: Object.fromEntries(tasks.map((t) => [t.id, [t.outputs[0].name]])),
    ...(tasks.length === 3 && {
      readers: {
        alpha: { tasks: ["beta"], checkpoints: true },
        beta: { tasks: ["alpha"], checkpoints: true },
        gamma: { tasks: ["alpha"] },
      },
    }),
  },
});
function fixture(c = config()) {
  const root = mkdtempSync(join(tmpdir(), "checkpoint-store-"));
  let p = new Project(root);
  p.create(c, owner("start"));
  const plan = p.claim()!;
  assert.equal(plan.task, "@plan");
  p.receive(
    plan.run,
    { outcome: "done" },
    { tasks: c.tasks.map((t) => ({ id: t.id, route: "exec", reason: "fixture" })) },
    "started",
  );
  const attempts = c.tasks.map((t) => {
    const a = p.claim()!;
    assert.equal(a.task, t.id);
    return a;
  });
  return {
    get p() {
      return p;
    },
    attempts,
    root,
    restart() {
      p.close();
      p = new Project(root);
    },
    close() {
      p.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}
const scope = (p: Project, a: Attempt): MemoryCheckpointScope => ({
  task: a.task,
  run: a.run,
  version: a.version,
  route: a.route.id,
  routeHash: checkpointHash(a.route),
  policyHash: checkpointHash(p.state().config.memorySharing),
});
function request(id: string, name: string, text: string): MemoryCheckpointPublish {
  const idHash = checkpointHash(id);
  return { idHash, name, text, requestHash: checkpointHash({ idHash, name, text }), ...checkpointContent(name, text) };
}
const target = (a: Attempt) => ({ targetTask: a.task, run: a.run, version: a.version });
const read = (d: MemoryCheckpointDescriptor) => ({
  targetTask: d.task,
  run: d.run,
  version: d.version,
  name: d.name,
  checkpointId: d.checkpointId,
  expectedSha256: d.sha256,
});
const rejects = (fn: () => unknown, code: MemoryCheckpointError["code"]) =>
  assert.throws(fn, (e) => e instanceof MemoryCheckpointError && e.code === code);

test("durable checkpoints are immutable provisional receipts scoped to actual current publisher and reader", () => {
  const f = fixture();
  try {
    const [a, b, c] = f.attempts;
    const writer = scope(f.p, a),
      reader = scope(f.p, b),
      ordinaryReader = scope(f.p, c);
    const before = JSON.stringify(f.p.state()),
      memory = f.p.memory(),
      history = f.p.memoryHistory();
    const body = request("publish-one", "alpha.txt", "Draft result only, not final verified work.\n初步结果");
    const first = f.p.publishCheckpoint(writer, body);
    assert.equal(first.kind, "checkpoint");
    assert.equal(first.provisional, true);
    assert.match(first.checkpointId, /^[a-f0-9]{64}$/);
    assert.equal(first.sha256, body.sha256);
    assert.equal(first.bytes, body.bytes);
    assert.deepEqual(f.p.readCheckpointIndex(reader, target(a)), [first]);
    assert.deepEqual(f.p.readCheckpoint(reader, read(first)), { ...first, text: body.text });
    assert.equal(f.p.readCheckpoint(reader, { ...read(first), checkpointId: "0".repeat(64) }), undefined);
    rejects(() => f.p.readCheckpoint(reader, { ...read(first), expectedSha256: "0".repeat(64) }), "stale");
    rejects(() => f.p.readCheckpointIndex(writer, target(a)), "unauthorized");
    rejects(() => f.p.readCheckpointIndex(ordinaryReader, target(a)), "unauthorized");
    rejects(() => f.p.publishCheckpoint(writer, request("wrong-name", "beta.txt", "Draft")), "unauthorized");
    rejects(() => f.p.publishCheckpoint(writer, { ...body, requestHash: "0".repeat(64) }), "invalid");
    rejects(() => f.p.publishCheckpoint(writer, { ...body, sha256: "0".repeat(64) }), "invalid");
    rejects(() => f.p.publishCheckpoint(writer, request("publish-one", "alpha.txt", "Different draft")), "conflict");
    // A separate run can legitimately use the same client request ID.
    const second = f.p.publishCheckpoint(reader, request("publish-one", "beta.txt", "Separate publisher"));
    assert.notEqual(second.checkpointId, first.checkpointId);
    assert.deepEqual(f.p.readCheckpointIndex(writer, target(b)), [second]);
    assert.equal(JSON.stringify(f.p.state()), before);
    assert.deepEqual(f.p.memory(), memory);
    assert.deepEqual(f.p.memoryHistory(), history);
    assert.ok(!JSON.stringify(f.p.state()).includes(body.text));
    f.restart();
    assert.deepEqual(f.p.publishCheckpoint(writer, body), first);
    assert.deepEqual(f.p.checkpointHistory(), [first, second]);
    assert.ok(f.p.checkpointHistory().every((d) => !Object.hasOwn(d, "text") && !Object.hasOwn(d, "idHash")));
  } finally {
    f.close();
  }
});

test("scope cannot substitute route, version, policy, attempt or unauthorized target; unsupported CLIs are denied", () => {
  const f = fixture();
  try {
    const [a, b] = f.attempts;
    const writer = scope(f.p, a),
      reader = scope(f.p, b),
      body = request("proof", "alpha.txt", "Draft");
    for (const changed of [
      { ...writer, task: b.task },
      { ...writer, run: b.run },
      { ...writer, version: 2 },
      { ...writer, route: "manager" },
      { ...writer, routeHash: checkpointHash({ ...a.route, model: "different" }) },
      { ...writer, policyHash: checkpointHash({ enabled: true }) },
    ])
      rejects(() => f.p.publishCheckpoint(changed, body), "stale");
    assert.deepEqual(f.p.checkpointHistory(), []);
    const item = f.p.publishCheckpoint(writer, body);
    rejects(() => f.p.readCheckpoint(reader, { ...read(item), run: b.run }), "stale");
    rejects(() => f.p.readCheckpoint(reader, { ...read(item), version: 2 }), "stale");
    rejects(() => f.p.readCheckpoint(reader, { ...read(item), targetTask: "gamma" }), "unauthorized");
  } finally {
    f.close();
  }
  for (const use of ["command", "workbuddy"]) {
    const unsupported = fixture(config([task("alpha"), task("beta"), task("gamma")], use));
    try {
      rejects(
        () =>
          unsupported.p.publishCheckpoint(
            scope(unsupported.p, unsupported.attempts[0]),
            request("unsupported", "alpha.txt", "Draft"),
          ),
        "unauthorized",
      );
      rejects(
        () =>
          unsupported.p.readCheckpointIndex(
            scope(unsupported.p, unsupported.attempts[1]),
            target(unsupported.attempts[0]),
          ),
        "unauthorized",
      );
      assert.deepEqual(unsupported.p.checkpointHistory(), []);
    } finally {
      unsupported.close();
    }
  }
});

test("pause, dynamic holds, unknown/terminal attempts and policy disable immediately withhold provisional reads", () => {
  const f = fixture();
  try {
    const [a, b] = f.attempts;
    const writer = scope(f.p, a),
      reader = scope(f.p, b),
      body = request("draft", "alpha.txt", "Not the final artifact");
    const item = f.p.publishCheckpoint(writer, body);
    f.p.control(owner("pause-reader"), "beta", "pause");
    rejects(() => f.p.readCheckpointIndex(reader, target(a)), "stale");
    f.p.control(owner("resume-reader"), "beta", "resume");
    f.p.control(owner("pause-writer"), "alpha", "pause");
    rejects(() => f.p.readCheckpoint(reader, read(item)), "stale");
    rejects(() => f.p.publishCheckpoint(writer, body), "stale");
    f.p.control(owner("resume-writer"), "alpha", "resume");
    const idea = f.p.idea(owner("hold-alpha"), {
      id: "hold-alpha",
      text: "Consider revision",
      mode: "manager",
      targetTask: "alpha",
      baseVersion: 1,
    });
    const advice = f.p.claim()!;
    assert.equal(advice.task, idea.key);
    f.p.receive(
      advice.run,
      { outcome: "done" },
      {
        action: "revise",
        task: "alpha",
        baseVersion: 1,
        patch: { goal: "New intended work", outputs: task("alpha").outputs },
        report: "Affect current publisher",
      },
      "started",
    );
    const pending = f.p.state().ideas!.find((i) => i.key === idea.key)!;
    assert.equal(pending.status, "awaiting-decision");
    rejects(() => f.p.readCheckpointIndex(reader, target(a)), "stale");
    rejects(() => f.p.publishCheckpoint(writer, body), "stale");
    f.p.ideaDecision(owner("dismiss-hold"), pending.key, pending.proposal!.sha256, "dismiss");
    assert.deepEqual(f.p.readCheckpoint(reader, read(item)), { ...item, text: body.text });
    f.p.uncertain(a.run, { outcome: "nothing" }, "started");
    rejects(() => f.p.publishCheckpoint(writer, body), "stale");
    rejects(() => f.p.readCheckpoint(reader, read(item)), "stale");
    f.p.receive(a.run, { outcome: "done" }, { artifact: { "alpha.txt": "final" } }, "started");
    assert.equal(f.p.state().tasks[0].accepted?.["alpha.txt"], "final");
    rejects(() => f.p.readCheckpointIndex(reader, target(a)), "stale");
    f.p.disableMemory(owner("revoke"));
    rejects(() => f.p.publishCheckpoint(reader, request("after-revoke", "beta.txt", "Draft")), "unauthorized");
    assert.deepEqual(f.p.checkpointHistory(), [item]);
  } finally {
    f.close();
  }
});

test("a corrupt provisional receipt fails closed and cannot be substituted into index, reads or history", () => {
  const f = fixture();
  try {
    const [a, b] = f.attempts;
    const writer = scope(f.p, a),
      reader = scope(f.p, b);
    const body = request("corrupt", "alpha.txt", "draft original");
    const item = f.p.publishCheckpoint(writer, body);
    f.p.db
      .prepare("UPDATE memory_checkpoints SET text=? WHERE checkpointId=?")
      .run("x".repeat(body.bytes), item.checkpointId);
    rejects(() => f.p.readCheckpointIndex(reader, target(a)), "integrity");
    rejects(() => f.p.readCheckpoint(reader, read(item)), "integrity");
    rejects(() => f.p.publishCheckpoint(writer, body), "integrity");
    rejects(() => f.p.checkpointHistory(), "integrity");
  } finally {
    f.close();
  }
});

test("content and name checks reject recognizable credentials, private reasoning, unsafe Unicode and oversized drafts", () => {
  const hash = "a".repeat(64);
  const good = "Partial benchmark result: " + hash + "\n初步说明\r\n\tline";
  assert.equal(checkpointContent("analysis.txt", good).bytes, Buffer.byteLength(good));
  assert.equal(checkpointContent("analysis.txt", good).sha256.length, 64);
  assert.equal(checkpointHash({ b: 1, a: ["x", 2] }), checkpointHash({ a: ["x", 2], b: 1 }));
  for (const name of [
    "../draft.txt",
    "C:\\draft.txt",
    "con.txt",
    "lpt1",
    "draft.",
    "secret.json",
    "system-prompt.txt",
    "private-reasoning.txt",
    "raw-chat.txt",
    "reasoning-log.txt",
    "a".repeat(43) + ".txt",
  ]) {
    assert.equal(checkpointName(name), false, name);
    rejects(() => checkpointContent(name, "Draft"), "invalid");
  }
  for (const text of [
    "",
    " ",
    "\ud800",
    "x\u202ey",
    "x\u0000y",
    "x".repeat(8193),
    "token=some-secret-value",
    "Authorization: Bearer abcdefghijklmnop",
    "A".repeat(43),
    "ｓｋ-" + "a".repeat(24),
    "https://user:password@example.invalid",
    "C:\\Users\\owner\\private.txt",
    '{"role":"assistant","content":"private"}',
    '{"analysis":"private chain"}',
    "<think>private</think>",
    "<assistant>single hidden turn</assistant>",
    "Assistant: lonely raw turn",
    "系统提示词",
    "私人推理",
    "思维链",
    "聊天记录",
  ])
    rejects(() => checkpointContent("analysis.txt", text), "invalid");
});

test("bounded per-run and project receipt quotas do not evict, overwrite or block exact duplicate replay", () => {
  const tasks = Array.from({ length: 33 }, (_, i) => task("item-" + i));
  const f = fixture(config(tasks));
  try {
    const first = f.attempts[0];
    const writer = scope(f.p, first);
    const full = "汉".repeat(2730) + "xy"; // Exactly 8192 UTF-8 bytes.
    assert.equal(checkpointContent("item-0.txt", full).bytes, 8192);
    const accepted: MemoryCheckpointDescriptor[] = [];
    for (let i = 0; i < 8; i++)
      accepted.push(f.p.publishCheckpoint(writer, request("checkpoint-" + i, "item-0.txt", full)));
    assert.equal(
      accepted.reduce((sum, d) => sum + d.bytes, 0),
      64 * 1024,
    );
    rejects(() => f.p.publishCheckpoint(writer, request("ninth", "item-0.txt", "Too many")), "quota");
    assert.deepEqual(f.p.publishCheckpoint(writer, request("checkpoint-0", "item-0.txt", full)), accepted[0]);
    for (const a of f.attempts.slice(1, 32)) {
      const current = scope(f.p, a);
      for (let i = 0; i < 8; i++)
        accepted.push(f.p.publishCheckpoint(current, request("checkpoint-" + i, a.task + ".txt", "Draft " + i)));
    }
    assert.equal(accepted.length, 256);
    assert.deepEqual(f.p.checkpointHistory(), accepted);
    const overflow = f.attempts[32];
    rejects(
      () => f.p.publishCheckpoint(scope(f.p, overflow), request("checkpoint-0", overflow.task + ".txt", "No eviction")),
      "quota",
    );
    assert.deepEqual(f.p.publishCheckpoint(writer, request("checkpoint-0", "item-0.txt", full)), accepted[0]);
    assert.deepEqual(f.p.checkpointHistory(), accepted);
  } finally {
    f.close();
  }
});

test("a new version and attempt may use the same request ID, but never read the old provisional text", () => {
  const f = fixture();
  try {
    const [a, b] = f.attempts;
    const oldWriter = scope(f.p, a),
      reader = scope(f.p, b);
    const old = f.p.publishCheckpoint(oldWriter, request("same-id", "alpha.txt", "Version one draft"));
    f.p.update(owner("revision"), "alpha", 1, {
      goal: "Updated task",
      outputs: task("alpha").outputs,
      regenerate: ["alpha.txt"],
    });
    rejects(() => f.p.readCheckpoint(reader, read(old)), "stale");
    rejects(() => f.p.publishCheckpoint(oldWriter, request("late-id", "alpha.txt", "Obsolete")), "stale");
    f.p.receive(a.run, { outcome: "done" }, { artifact: { "alpha.txt": "final" } }, "started");
    assert.equal(f.p.state().tasks[0].accepted, undefined);
    const fresh = f.p.claim()!;
    assert.equal(fresh.task, "alpha");
    assert.equal(fresh.version, 2);
    const writer = scope(f.p, fresh);
    const current = f.p.publishCheckpoint(writer, request("same-id", "alpha.txt", "Version two draft"));
    assert.notEqual(old.checkpointId, current.checkpointId);
    assert.deepEqual(f.p.readCheckpointIndex(reader, target(fresh)), [current]);
    assert.equal(f.p.readCheckpoint(reader, { ...read(current), checkpointId: old.checkpointId }), undefined);
    rejects(() => f.p.readCheckpoint(reader, read(old)), "stale");
    f.p.receive(b.run, { outcome: "done" }, { artifact: { "beta.txt": "final" } }, "started");
    rejects(() => f.p.readCheckpointIndex(reader, target(fresh)), "stale");
    assert.deepEqual(f.p.checkpointHistory(), [old, current]);
  } finally {
    f.close();
  }
});

test("new checkpoint authority requires the original local start owner; legacy memory settings and revocation retain their existing behavior", () => {
  const f = fixture();
  try {
    for (const a of f.attempts)
      f.p.receive(a.run, { outcome: "done" }, { artifact: { [a.task + ".txt"]: "final" } }, "started");
    const policy = f.p.state().config.memorySharing!;
    const delegate = { entry: "delegate", actor: localActor(), id: "delegate-revoke" };
    f.p.disableMemory(delegate);
    assert.equal(f.p.state().config.memorySharing, undefined);
    // Legacy memory-only sharing remains valid through the existing registered-entry boundary.
    f.p.enableMemory({ ...delegate, id: "legacy" }, { enabled: true, readers: { beta: { tasks: ["alpha"] } } });
    const legacy = f.p.state().config.memorySharing;
    assert.deepEqual(legacy, { enabled: true, readers: { beta: { tasks: ["alpha"] } } });
    assert.throws(
      () => f.p.enableMemory({ ...delegate, id: "delegate-checkpoint" }, policy),
      /original local project owner/,
    );
    assert.throws(
      () => f.p.enableMemory({ ...owner("wrong-actor"), actor: "another" }, policy),
      /original local project owner/,
    );
    assert.throws(
      () =>
        f.p.enableMemory(
          { ...owner("mail"), entry: "gmail" },
          { enabled: true, readers: { beta: { tasks: ["alpha"], checkpoints: true } } },
        ),
      /original local project owner/,
    );
    assert.deepEqual(f.p.state().config.memorySharing, legacy);
    f.p.enableMemory(owner("owner-checkpoint"), policy);
    assert.deepEqual(f.p.state().config.memorySharing, policy);
    f.p.enableMemory(owner("owner-checkpoint"), policy);
    assert.equal(f.p.state().inputs.filter((i) => i.id === "owner-checkpoint").length, 1);
  } finally {
    f.close();
  }
});

test("publisher whitelist cannot restore an output reused from an older attempt and absent from this retry", () => {
  const alpha = { ...task("alpha"), outputs: [...task("alpha").outputs, { name: "alpha-more.txt", equals: "final" }] };
  const c = config([alpha, task("beta"), task("gamma")]);
  c.memorySharing!.checkpointPublishers!.alpha = ["alpha.txt", "alpha-more.txt"];
  const f = fixture(c);
  try {
    const [a, b] = f.attempts;
    const oldScope = scope(f.p, a);
    const old = f.p.publishCheckpoint(oldScope, request("prior-draft", "alpha.txt", "First attempt draft"));
    f.p.receive(
      a.run,
      { outcome: "done" },
      { artifact: { "alpha.txt": "final", "alpha-more.txt": "not verified" } },
      "started",
    );
    assert.equal(f.p.state().tasks[0].reuse?.["alpha.txt"], "final");
    f.p.control(owner("retry-remaining"), "alpha", "retry", { route: "exec", change: "Complete missing output only" });
    const retry = f.p.claim()!;
    assert.equal(retry.task, "alpha");
    assert.equal(retry.version, a.version);
    assert.deepEqual(
      retry.outputs.map((o) => o.name),
      ["alpha-more.txt"],
    );
    const current = scope(f.p, retry),
      reader = scope(f.p, b);
    rejects(
      () => f.p.publishCheckpoint(current, request("reuse-forbidden", "alpha.txt", "Cannot republish reused output")),
      "unauthorized",
    );
    const newDraft = f.p.publishCheckpoint(
      current,
      request("remaining", "alpha-more.txt", "Current unfinished output"),
    );
    assert.deepEqual(f.p.readCheckpointIndex(reader, target(retry)), [newDraft]);
    rejects(() => f.p.readCheckpoint(reader, read(old)), "stale");
    assert.deepEqual(f.p.checkpointHistory(), [old, newDraft]);
  } finally {
    f.close();
  }
});
