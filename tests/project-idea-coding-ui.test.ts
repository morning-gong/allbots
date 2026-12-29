import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { nextProjectActions, projectIdeaProgress } from "../plugins/project-manager/attention.ts";
import { applyMessage, fingerprintOf } from "../plugins/project-manager/gmail.ts";
import { buildProjectMemory } from "../plugins/project-manager/memory-view.ts";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { progressText, summarize } from "../plugins/project-manager/summary.ts";
import { projectTimeline } from "../plugins/project-manager/timeline.ts";

const sha = "a".repeat(64),
  other = "b".repeat(64);
const privatePayload = "PRIVATE_IDEA_AND_REPORT_CANARY";
const privatePath = "C:\\private\\repository\\credential.txt";
const owner = { entry: "desktop", actor: "owner", id: "start" };
const email = { entry: "gmail", actor: "owner@example.test", id: "mail-1" };
const key = "@idea:1";
const codingIdea = {
  key,
  request: { id: "owner-coding", mode: "manager", text: privatePayload, priority: 9 },
  status: "awaiting-decision",
  proposal: {
    sha256: sha,
    affected: [],
    autoAddEligible: false,
    advice: { action: "add", coding: true, report: privatePayload, repository: privatePath, priority: 1 },
  },
};
const approval = {
  id: 10,
  task: key,
  kind: "idea",
  evidence: { idea: key, sha256: sha, payload: privatePayload, path: privatePath },
  options: [
    { id: "adopt-code", calls: 1 },
    { id: "dismiss", calls: 0 },
  ],
};
const pure = { status: "working", ideas: [codingIdea], approvals: [approval] };
const localCommand = "agent-autoloop project idea-code-adopt <项目> <owner-request.json>";
const request = { id: `idea-code-adopt-1-${sha}`, key, sha256: sha, acknowledgePinnedWorkspace: true };

test("coding idea exposes exact local-only request and an ordinary dismiss, never a mail adoption", () => {
  const [item] = projectIdeaProgress(pure);
  assert.equal(item.priority, 9, "manager advice priority must not replace owner priority");
  assert.equal(item.coding, true);
  assert.deepEqual(item.options, [
    { id: "adopt-code", channel: "local", command: localCommand, request },
    { id: "dismiss", command: `idea-decision ${key} ${sha} dismiss` },
  ]);
  const [action] = nextProjectActions(pure);
  assert.equal(action.kind, "owner-idea-code-adoption");
  assert.equal(action.command, localCommand);
  assert.deepEqual(action.request, request);
  assert.equal(action.dismissCommand, `idea-decision ${key} ${sha} dismiss`);
  assert.ok(!JSON.stringify(action).includes(`idea-decision ${key} ${sha} adopt`));
  for (const payload of [JSON.stringify(item), JSON.stringify(action)]) {
    assert.ok(!payload.includes(privatePayload));
    assert.ok(!payload.includes(privatePath));
  }
  const ordinary = {
    ...codingIdea,
    proposal: { ...codingIdea.proposal, advice: { ...codingIdea.proposal.advice, coding: false } },
  };
  const ordinaryApproval = {
    ...approval,
    options: [
      { id: "adopt", calls: 1 },
      { id: "dismiss", calls: 0 },
    ],
  };
  assert.deepEqual(projectIdeaProgress({ ideas: [ordinary], approvals: [ordinaryApproval] })[0].options, [
    { id: "adopt", command: `idea-decision ${key} ${sha} adopt` },
    { id: "dismiss", command: `idea-decision ${key} ${sha} dismiss` },
  ]);
  for (const priority of [undefined, -1, 11, 1.5, NaN])
    assert.equal(
      projectIdeaProgress({ ideas: [{ ...codingIdea, request: { ...codingIdea.request, priority } }] })[0].priority,
      0,
    );
});

test("stale, duplicate or wrong-kind coding gates cannot publish an actionable adoption command", () => {
  for (const approvals of [
    [{ ...approval, evidence: { ...approval.evidence, sha256: other } }],
    [{ ...approval, task: "@idea:2" }],
    [{ ...approval, decision: "dismiss" }],
    [approval, { ...approval, id: 11 }],
    [
      {
        ...approval,
        options: [
          { id: "adopt", calls: 1 },
          { id: "adopt-coding", calls: 1 },
        ],
      },
    ],
    [
      {
        ...approval,
        options: [
          { id: "adopt-code", calls: 1 },
          { id: "adopt-code", calls: 1 },
        ],
      },
    ],
  ]) {
    assert.deepEqual(projectIdeaProgress({ ...pure, approvals })[0].options, []);
    assert.deepEqual(nextProjectActions({ ...pure, approvals }), []);
  }
  const wrongKind = {
    ...codingIdea,
    proposal: { ...codingIdea.proposal, advice: { ...codingIdea.proposal.advice, action: "revise" } },
  };
  assert.equal(projectIdeaProgress({ ...pure, ideas: [wrongKind] })[0].coding, undefined);
  assert.deepEqual(projectIdeaProgress({ ...pure, ideas: [wrongKind] })[0].options, [
    { id: "dismiss", command: `idea-decision ${key} ${sha} dismiss` },
  ]);
  const dismissed = { ...codingIdea, status: "dismissed", decision: "dismiss" };
  assert.deepEqual(projectIdeaProgress({ ...pure, ideas: [dismissed] })[0].options, []);
});

test("Gmail refuses every coding adoption form before asking a model or writing an approval; exact dismiss stays valid", () => {
  const decisions: unknown[][] = [];
  const fake = {
    state: () => pure,
    ideaDecision(...args: unknown[]) {
      decisions.push(args);
      return { key };
    },
    decide() {
      assert.fail("generic approval was called");
    },
    ask() {
      assert.fail("local coding approval became a manager question");
    },
    idea() {
      assert.fail("local coding approval became a new idea");
    },
  } as unknown as Project;
  for (const text of [
    `idea-decision ${key} ${sha} adopt`,
    `idea-decision ${key} ${sha} adopt-code`,
    `idea-decision ${key} ${sha} adopt-coding`,
    "审批 10 adopt-code",
    "审批 10 adopt",
    "project idea-code-adopt demo owner-request.json",
    "idea-code-adopt demo owner-request.json",
    "agent-autoloop project idea-code-adopt demo owner-request.json",
    "allbots project idea-code-adopt demo owner-request.json",
    "node bin/agent-autoloop.ts project idea-code-adopt demo owner-request.json",
  ])
    assert.throws(() => applyMessage(fake, email, text), /project idea-code-adopt/);
  assert.deepEqual(decisions, []);
  assert.equal(applyMessage(fake, email, `idea-decision ${key} ${sha} dismiss`).key, key);
  assert.deepEqual(decisions, [[email, key, sha, "dismiss"]]);
});

// Build ordinary persisted fields through the real project, then supply a narrow future proposal fixture. The
// production coding admission/dispatch is separately tested; this is a projection test with no vendor execution.
test("summary, timeline, fingerprint and shared memory expose bounded priority/coding metadata without private details", () => {
  const root = mkdtempSync(join(tmpdir(), "coding-idea-ui-"));
  const project = new Project(root);
  try {
    const config: Config = {
      goal: "deliver",
      inputs: "",
      acceptance: "checked",
      manager: "manager",
      entries: ["desktop"],
      routes: [
        { id: "manager", app: "Fixture manager", use: "antigravity", pool: "p" },
        { id: "editor", app: "Fixture editor", use: "antigravity", pool: "p" },
      ],
      pools: { p: 10 },
      memorySharing: { enabled: true },
      humanAcceptance: true,
      tasks: [
        {
          id: "existing",
          goal: "existing",
          input: "",
          dependencies: [],
          outputs: [{ name: "out.txt", equals: "ok" }],
          allowedRoutes: ["editor"],
          maxCalls: 1,
        },
      ],
    };
    project.create(config, owner);
    const state = { ...project.state(), ...pure } as unknown as ReturnType<Project["state"]>;
    const view = summarize(state, root),
      timeline = projectTimeline(state),
      memory = buildProjectMemory(state)!;
    const text = progressText(view);
    assert.equal(timeline.ideas[0].priority, 9);
    assert.equal(timeline.ideas[0].coding, true);
    assert.equal(timeline.nextActions[0].kind, "owner-idea-code-adoption");
    assert.equal(memory.ideas?.[0].priority, 9);
    assert.equal(memory.ideas?.[0].coding, true);
    assert.match(text, /project idea-code-adopt/);
    assert.match(text, /优先级 9/);
    assert.ok(text.includes(JSON.stringify(request)));
    assert.ok(text.includes(`idea-decision ${key} ${sha} dismiss`));
    assert.ok(!text.includes(`idea-decision ${key} ${sha} adopt`));
    assert.equal(view.approvals.length, 0);
    assert.equal(timeline.approvals.length, 0);
    for (const output of [text, JSON.stringify(view), JSON.stringify(timeline), JSON.stringify(memory)]) {
      assert.ok(!output.includes(privatePayload));
      assert.ok(!output.includes(privatePath));
    }
    const changed = {
      ...state,
      ideas: [{ ...codingIdea, request: { ...codingIdea.request, priority: 10 } }],
    } as unknown as typeof state;
    assert.notEqual(fingerprintOf(summarize(changed, root)), fingerprintOf(view));
    assert.notEqual(buildProjectMemory(changed)!.revision, memory.revision);
    const closed = {
      ...state,
      ideas: [{ ...codingIdea, status: "applied", decision: "adopt-code", automatic: { task: "existing", calls: 1 } }],
      approvals: [{ ...approval, decision: "adopt-code" }],
    } as unknown as typeof state;
    const stored = buildProjectMemory(closed)!;
    assert.equal(stored.ideas?.[0].decision, "adopt-code");
    assert.equal(stored.ideas?.[0].automatic, undefined, "never present coding adoption as automatic");
    assert.equal(stored.decisions[0].status, "adopt-code");
    assert.deepEqual(summarize(closed, root).ideas[0].options, []);
    assert.ok(!progressText(summarize(closed, root)).includes("project idea-code-adopt"));
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
