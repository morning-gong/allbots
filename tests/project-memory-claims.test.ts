import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { validateMemoryClaims, verifyMemoryClaim, type MemoryClaim } from "../plugins/project-manager/memory-claims.ts";
import {
  buildProjectMemory,
  storeProjectMemory,
  readProjectMemory,
  validateMemorySharing,
  MEMORY_BYTES,
  type MemoryEvidenceIndex,
  type MemoryState,
} from "../plugins/project-manager/memory-view.ts";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const takeaway = "The checked component returned the expected result.";
const full = "An opening sentence not selected.\n" + takeaway + "\nA final unselected sentence.";
const artifact = "result.txt";
const raw = { artifact, takeaway };
const claim = validateMemoryClaims([raw], { [artifact]: full })[0];

test("only literal short selections of own output survive optional terminal claim validation", () => {
  assert.deepEqual(claim, { ...raw, artifactSha256: sha(full), quoteHash: sha(takeaway) });
  assert.deepEqual(verifyMemoryClaim(claim, artifact, full), claim);
  assert.equal(verifyMemoryClaim(claim, artifact, full + " changed"), undefined);
  assert.equal(verifyMemoryClaim({ ...claim, quoteHash: "0".repeat(64) }, artifact, full), undefined);
  assert.deepEqual(validateMemoryClaims([{ artifact: "a.txt", takeaway: "alpha" }], { "a.txt": "alpha" }), [
    {
      artifact: "a.txt",
      takeaway: "alpha",
      artifactSha256: sha("alpha"),
      quoteHash: sha("alpha"),
    },
  ]);
  assert.deepEqual(validateMemoryClaims([{ artifact: "a.txt", takeaway: "alpha" }], { "a.txt": "alpha beta" }), []);
  for (const value of [
    null,
    undefined,
    {},
    raw,
    [raw, raw],
    [raw, null],
    [raw, { ...raw, source: "report" }],
    [{ ...raw, artifact: "other.txt" }],
    [{ ...raw, takeaway: takeaway.toUpperCase() }],
    [{ ...raw, takeaway: "The checked" }],
    [{ ...raw, takeaway: full }],
    Array.from({ length: 5 }, () => raw),
    [{ ...raw, artifact: "../result.txt" }],
    [{ ...raw, artifactSha256: sha(full) }],
    [{ ...raw, takeaway: " " + takeaway }],
  ])
    assert.deepEqual(validateMemoryClaims(value, { [artifact]: full }), [], JSON.stringify(value));
  const unicode = "结构验证通过".repeat(40); // 240 code points, no replacement or normalization.
  assert.equal(validateMemoryClaims([{ artifact, takeaway: unicode }], { [artifact]: unicode }).length, 1);
  assert.deepEqual(validateMemoryClaims([{ artifact, takeaway: unicode + "完" }], { [artifact]: unicode + "完" }), []);
  assert.deepEqual(
    validateMemoryClaims([{ artifact, takeaway: "The checked component returned the expected result.\ud800" }], {
      [artifact]: full + "\ud800",
    }),
    [],
  );
  assert.deepEqual(validateMemoryClaims([raw], Object.create({ [artifact]: full })), []);
});

test("quote-only secrets, paths, emails, opaque tokens, hidden reasoning and raw transcripts fail closed", () => {
  for (const bad of [
    "A password is embedded in this output.",
    "API key: illustrative-value",
    "The access token is exposed.",
    "The address is sample@example.test.",
    "The address is 示例＠域名.test.",
    "Open C:\\private\\notes.txt after checking.",
    "Read /home/sample/private.txt.",
    "Read ..／private／notes.txt.",
    "Only https://example.test/path is relevant.",
    "The key is abcdefghijklmnopqrstuvwxyz1234.",
    "Secret value was copied.",
    "The hidden\u200bstring is not safe.",
    "A control\u0001 must be rejected.",
    "Assistant: draft analysis text goes here.",
    "This is private reasoning text.",
    "密钥：示例秘密值不得共享",
    "The provider token is ｔｏｋｅｎ：sample.",
  ]) {
    assert.deepEqual(validateMemoryClaims([{ artifact, takeaway: bad }], { [artifact]: bad }), [], bad);
  }
  for (const file of ["credentials.txt", "system-prompt.txt", "chat-log.txt", "sessions.txt", "signing.key"])
    assert.deepEqual(validateMemoryClaims([{ artifact: file, takeaway }], { [file]: full }), [], file);
  for (const body of [
    "User: private question\n" + takeaway,
    "<think>" + takeaway + "</think>",
    '{"role":"assistant","content":"' + takeaway + '"}',
    "password: sample-unshared\n" + full,
  ])
    assert.deepEqual(validateMemoryClaims([raw], { [artifact]: body }), [], body);
});

function fixture(summaries = true): MemoryState {
  return {
    config: {
      goal: "Checked component",
      acceptance: "Compare the reported results",
      manager: "manager",
      tasks: [{ id: "a" }],
      memorySharing: { enabled: true, ...(summaries && { summaries: true }) },
    },
    status: "working",
    tasks: [
      {
        id: "a",
        goal: "Check component",
        version: 2,
        dependencies: [],
        outputs: [{ name: artifact }],
        accepted: { [artifact]: full },
      },
    ],
    attempts: [
      {
        run: 1,
        task: "a",
        version: 1,
        route: { id: "exec" },
        status: "done",
        launch: "started",
        result: { outcome: "done" },
        artifact: { [artifact]: full },
        memoryClaims: [claim],
      },
      {
        run: 2,
        task: "a",
        version: 2,
        route: { id: "exec" },
        status: "done",
        launch: "started",
        result: { outcome: "done" },
        artifact: { [artifact]: full },
        memoryClaims: [claim],
      },
    ],
    approvals: [],
    incidents: [],
  };
}
const indexFor =
  (state: MemoryState, run = 2): MemoryEvidenceIndex =>
  (id) => {
    const task = state.tasks.find((t) => t.id === id)!;
    if (!task.accepted || task.cancelled) return [];
    const producer = state.attempts.find((a) => a.run === run)!;
    return [
      {
        kind: "artifact",
        task: id,
        run,
        version: task.version,
        producerVersion: producer.version,
        name: artifact,
        sha256: sha(full),
        bytes: Buffer.byteLength(full),
      },
    ];
  };

test("explicit owner opt-in exposes only exact accepted evidence with revision, producer and digest binding", () => {
  const state = fixture();
  validateMemorySharing(state.config);
  for (const summaries of [false, "true", 1, {}, undefined])
    assert.throws(
      () => validateMemorySharing({ ...state.config, memorySharing: { enabled: true, summaries } }),
      /memory sharing/i,
    );
  const index = indexFor(state);
  const view = buildProjectMemory(state, index)!;
  assert.deepEqual(view.takeaways, [
    { kind: "accepted-artifact-excerpt", task: "a", version: 2, producerVersion: 2, run: 2, ...claim },
  ]);
  assert.equal(view.omitted.takeaways, 1, "historical claim is not represented as current evidence");
  assert.ok(!JSON.stringify(view).includes("An opening sentence not selected"));
  assert.ok(!JSON.stringify(view).includes("A final unselected sentence"));
  const old = fixture(false),
    disabled = buildProjectMemory(old, indexFor(old))!;
  const stripped = { ...old, attempts: old.attempts.map(({ memoryClaims: _, ...a }) => a) };
  assert.deepEqual(disabled, buildProjectMemory(stripped, indexFor(stripped)), "old no-flag snapshot byte-compatible");
  assert.equal(Object.hasOwn(disabled, "takeaways"), false);
  assert.equal(Object.hasOwn(disabled.omitted, "takeaways"), false);
  assert.notEqual(disabled.revision, view.revision);
  assert.deepEqual(buildProjectMemory(state)!.takeaways, []);
  // Proven legitimate reused older bytes are not stale, but report both versions rather than relabeling the producer.
  const reused = buildProjectMemory(state, indexFor(state, 1))!;
  assert.deepEqual(
    reused.takeaways?.map((t) => [t.version, t.producerVersion, t.run]),
    [[2, 1, 1]],
  );
  assert.equal(reused.omitted.takeaways, 1);
  assert.notEqual(reused.revision, view.revision);
  const db = new DatabaseSync(":memory:");
  try {
    storeProjectMemory(db, old, indexFor(old));
    storeProjectMemory(db, state, index);
    assert.deepEqual(readProjectMemory(db, disabled.revision), JSON.parse(JSON.stringify(disabled)));
    assert.deepEqual(readProjectMemory(db, view.revision), JSON.parse(JSON.stringify(view)));
  } finally {
    db.close();
  }
});

test("stale, wrong, duplicated, tampered, blocked or unaccepted producer evidence is withheld", () => {
  const state = fixture(),
    index = indexFor(state),
    descriptor = index("a")[0];
  for (const changes of [
    [{ ...descriptor, task: "b" }],
    [{ ...descriptor, version: 1 }],
    [{ ...descriptor, producerVersion: 1 }],
    [{ ...descriptor, run: 99 }],
    [{ ...descriptor, sha256: "a".repeat(64) }],
    [{ ...descriptor, bytes: 1 }],
    [descriptor, descriptor],
    [{ ...descriptor, kind: "source" as const }],
  ]) {
    const view = buildProjectMemory(state, () => changes)!;
    assert.deepEqual(view.takeaways, []);
    assert.equal(view.omitted.takeaways, 2);
  }
  for (const changed of [
    { ...state.attempts[1], memoryClaims: [{ ...claim, quoteHash: "a".repeat(64) }] },
    { ...state.attempts[1], memoryClaims: [{ ...claim, artifactSha256: "a".repeat(64) }] },
    { ...state.attempts[1], memoryClaims: [{ ...claim, artifact: "other.txt" }] },
    { ...state.attempts[1], artifact: { [artifact]: full + " changed" } },
    { ...state.attempts[1], artifact: undefined },
    { ...state.attempts[1], result: { outcome: "failed" } },
    { ...state.attempts[1], status: "reserved" },
    { ...state.attempts[1], launch: "not-started" },
  ]) {
    const changedState = { ...state, attempts: [state.attempts[0], changed] };
    assert.deepEqual(buildProjectMemory(changedState, index)!.takeaways, []);
  }
  for (const changed of [
    { ...state.tasks[0], version: 3 },
    { ...state.tasks[0], accepted: undefined },
    { ...state.tasks[0], cancelled: true },
    { ...state.tasks[0], problem: "failed" },
    { ...state.tasks[0], outputs: [{ name: "another.txt" }] },
  ])
    assert.deepEqual(buildProjectMemory({ ...state, tasks: [changed] }, index)!.takeaways, []);
  const secret = "The checked component returned sample@example.test.";
  const forged = { artifact, takeaway: secret, artifactSha256: sha(secret), quoteHash: sha(secret) };
  const record = { ...state.attempts[1], artifact: { [artifact]: secret }, memoryClaims: [forged] };
  const changedState = {
    ...state,
    attempts: [state.attempts[0], record],
    tasks: [{ ...state.tasks[0], accepted: { [artifact]: secret } }],
  };
  assert.deepEqual(
    buildProjectMemory(changedState, () => [{ ...descriptor, sha256: sha(secret), bytes: Buffer.byteLength(secret) }])!
      .takeaways,
    [],
  );
});

test("large accepted claim sets preserve UTF-8 snapshot bound, count omissions and order deterministically", () => {
  const ids = Array.from({ length: 128 }, (_, i) => "task" + String(i).padStart(3, "0"));
  const text = "已验证结构一致且符合目前的试验条件。".repeat(12);
  const tasks = ids.map((id) => ({
    id,
    goal: text,
    version: 1,
    dependencies: ids.filter((x) => x !== id),
    outputs: [{ name: artifact }],
    accepted: { [artifact]: text },
  }));
  const attempts = tasks.map((task, i) => ({
    task: task.id,
    run: i + 1,
    version: 1,
    route: { id: "exec" },
    status: "done",
    result: { outcome: "done" },
    artifact: task.accepted,
    memoryClaims: validateMemoryClaims(
      ["已验证结构一致且符合目前的试验条件。".repeat(5), "已验证结构一致且符合目前的试验条件。".repeat(6)].map(
        (takeaway) => ({ artifact, takeaway }),
      ),
      task.accepted,
    ),
  }));
  const state: MemoryState = {
    config: {
      tasks,
      goal: text,
      acceptance: "Check components",
      manager: "manager",
      memorySharing: { enabled: true, summaries: true },
    },
    tasks,
    attempts,
    approvals: [],
    incidents: [],
    status: "working",
  };
  const index: MemoryEvidenceIndex = (id) => [
    {
      kind: "artifact",
      task: id,
      run: ids.indexOf(id) + 1,
      version: 1,
      producerVersion: 1,
      name: artifact,
      sha256: sha(text),
      bytes: Buffer.byteLength(text),
    },
  ];
  const view = buildProjectMemory(state, index)!;
  assert.ok(view.takeaways!.length > 0 && view.omitted.takeaways! > 0);
  assert.equal(view.takeaways!.length + view.omitted.takeaways!, 256);
  assert.ok(Buffer.byteLength(JSON.stringify(view), "utf8") <= MEMORY_BYTES);
  assert.ok(view.tasks.length && view.attempts.length && view.artifacts.length);
  const reordered = {
    ...state,
    tasks: [...tasks].reverse(),
    attempts: [...attempts].reverse().map((a) => ({ ...a, memoryClaims: [...a.memoryClaims].reverse() })),
  };
  assert.equal(buildProjectMemory(reordered, index)!.revision, view.revision);
});
