// Offline owner/Gmail and progress projections. No network, live CLI or vendor account is contacted.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { fingerprintOf, syncGmail, type Gmail, type Mail } from "../plugins/project-manager/gmail.ts";
import { projectIdeaProgress } from "../plugins/project-manager/attention.ts";
import { progressText, summarize } from "../plugins/project-manager/summary.ts";
import { readTimeline } from "../plugins/project-manager/timeline.ts";

const owner = { entry: "desktop", actor: "owner", id: "start" };
const canary = "PRIVATE_IDEA_CANARY_DO_NOT_ECHO";
const task = (id: string, dependencies: string[] = []) => ({
  id,
  goal: id,
  input: "",
  dependencies,
  outputs: [{ name: id + ".txt", equals: "ok" }],
  allowedRoutes: ["editor"],
  maxCalls: 1,
});
function fixture(tasks = [task("one"), task("down", ["one"]), task("side")], memory = true) {
  const root = mkdtempSync(join(tmpdir(), "project-idea-entry-"));
  const project = new Project(root);
  const config: Config = {
    goal: "Deliver isolated work",
    inputs: "",
    acceptance: "files pass",
    manager: "manager",
    entries: ["desktop"],
    routes: [
      { id: "manager", app: "Fixture manager", use: "antigravity", pool: "p", program: process.execPath },
      { id: "editor", app: "Fixture editor", use: "antigravity", pool: "p", program: process.execPath },
    ],
    pools: { p: 24 },
    tasks,
    humanAcceptance: true,
    dynamicIntent: { enabled: true, maxIdeas: 32 },
    ...(memory && { memorySharing: { enabled: true } }),
  };
  project.create(config, owner);
  const planned = project.claim()!;
  assert.equal(planned.task, "@plan");
  project.receive(
    planned.run,
    { outcome: "done" },
    { tasks: tasks.map((t) => ({ id: t.id, route: "editor", reason: "fixture" })) },
    "started",
  );
  return {
    root,
    project,
    close: () => {
      project.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

test("progress/timeline distinguish active-read eligibility, scoped proposal holds and exact owner hash choices", () => {
  const { root, project, close } = fixture();
  try {
    const running = project.claim()!;
    assert.equal(running.task, "one");
    const before = fingerprintOf(summarize(project.state(), root));
    const submitted = project.idea(
      { ...owner, id: "suggest-1" },
      { id: "suggest-1", mode: "suggestion", targetTask: "one", baseVersion: 1, text: canary },
    );
    const queued = summarize(project.state(), root);
    assert.equal(queued.ideas[0].targetRun, running.run);
    assert.equal(queued.ideas[0].availability, "eligible-active-read");
    assert.deepEqual(queued.ideaGate?.heldTasks, []);
    assert.notEqual(fingerprintOf(queued), before);
    assert.match(progressText(queued), /不保证模型已读取/);
    const pure = project.state();
    assert.equal(
      projectIdeaProgress({ ...pure, config: { ...pure.config, memorySharing: undefined } })[0].availability,
      "safe-checkpoint",
    );
    assert.equal(
      projectIdeaProgress({ ...pure, tasks: pure.tasks.map((t) => (t.id === "one" ? { ...t, version: 2 } : t)) })[0]
        .availability,
      "stale-checkpoint",
    );
    const manager = project.claim()!;
    assert.equal(manager.task, submitted.key);
    const reviewing = summarize(project.state(), root);
    assert.notEqual(fingerprintOf(reviewing), fingerprintOf(queued));
    project.receive(
      manager.run,
      { outcome: "done", session: canary },
      {
        action: "revise",
        report: canary,
        task: "one",
        baseVersion: 1,
        patch: { goal: "Adjusted requirement", outputs: [{ name: "one.txt", equals: "new" }] },
        affected: ["one", "down"],
      },
      "started",
    );
    const state = project.state();
    const item = state.ideas!.find((i) => i.key === submitted.key)!;
    assert.equal(item.status, "awaiting-decision");
    const hash = item.proposal!.sha256;
    const view = summarize(state, root),
      timeline = readTimeline(root);
    assert.deepEqual(view.ideaGate?.heldTasks, ["down", "one"]);
    assert.deepEqual(view.waits.find((t) => t.task === "one")?.ideaHolds, [item.key]);
    assert.equal(view.waits.find((t) => t.task === "down")?.reason, "idea-decision");
    assert.deepEqual(view.waits.find((t) => t.task === "side")?.ideaHolds, []);
    assert.equal(view.waits.find((t) => t.task === "side")?.reason, "queued");
    assert.ok(!view.approvals.some((a) => a.kind === "idea"));
    assert.ok(!timeline.approvals.some((a) => a.kind === "idea"));
    assert.equal(timeline.ideas[0].proposalSha256, hash);
    assert.deepEqual(timeline.ideas[0].holds, ["down", "one"]);
    const text = progressText(view);
    assert.match(text, new RegExp("idea-decision " + item.key + " " + hash + " adopt"));
    assert.match(text, new RegExp("idea-decision " + item.key + " " + hash + " dismiss"));
    assert.doesNotMatch(text, /审批 \\d+ adopt/);
    for (const content of [JSON.stringify(view), JSON.stringify(timeline), text]) assert.ok(!content.includes(canary));
    const previous = fingerprintOf(view);
    project.ideaDecision({ ...owner, id: "dismiss-1" }, item.key, hash, "dismiss");
    const after = summarize(project.state(), root);
    assert.equal(after.ideas[0].status, "dismissed");
    assert.equal(after.ideas[0].availability, "closed-checkpoint");
    assert.deepEqual(after.ideas[0].options, []);
    assert.equal(after.ideaGate, undefined);
    assert.ok(!progressText(after).includes("idea-decision " + item.key + " " + hash));
    assert.notEqual(fingerprintOf(after), previous);
    assert.equal(project.state().tasks[0].version, 1);
    // The original worker was not cancelled and unrelated work remains available.
    assert.equal(project.state().attempts.find((a) => a.run === running.run)?.status, "reserved");
    assert.equal(project.claim()?.task, "side");
  } finally {
    close();
  }
});

test("the authenticated Gmail entry deduplicates explicit ideas and accepts only exact current decision commands", async () => {
  const { root, project, close } = fixture([task("one")], false);
  const email = "owner@example.test",
    subject = "[agent-autoloop:demo]",
    thread = "thread-ideas";
  const mailbox: Mail[] = [],
    texts: string[] = [];
  const make = (id: string, body: string, from = email, labels = ["SENT"], threadId = thread): Mail => ({
    id,
    threadId,
    labelIds: labels,
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: from },
        { name: "To", value: email },
        { name: "Subject", value: subject },
      ],
      body: { data: Buffer.from(body).toString("base64url") },
    },
  });
  const gmail: Gmail = {
    email,
    async request<T>(path: string, body?: unknown) {
      if (path === "messages/send") {
        const { raw, threadId } = body as { raw: string; threadId?: string };
        if (texts.length) assert.equal(threadId, thread);
        const decoded = Buffer.from(raw, "base64url").toString(),
          [headers, encoded] = decoded.split("\r\n\r\n");
        assert.match(headers, /To: owner@example.test/);
        const text = Buffer.from(encoded, "base64").toString();
        texts.push(text);
        const sent = make("generated-" + texts.length, text);
        sent.payload!.headers!.push({ name: "X-Agent-Autoloop", value: "project" });
        mailbox.push(sent);
        return { id: sent.id, threadId: thread } as T;
      }
      if (path.startsWith("threads/")) return { messages: mailbox } as T;
      const id = decodeURIComponent(path.split("/")[1].split("?")[0]);
      if (id === "mismatch") return make("different", "idea unauthenticated mismatch") as T;
      const found = mailbox.find((m) => m.id === id);
      assert.ok(found, id);
      return found as T;
    },
  };
  const flush = async (times = 8) => {
    for (let i = 0; i < times; i++) await syncGmail(root, "demo", project, gmail);
  };
  try {
    await syncGmail(root, "demo", project, gmail, true);
    mailbox.push(make("spoof-inbox", "idea malicious inbox", email, ["INBOX"]));
    mailbox.push(make("wrong-owner", "idea fake owner", "other@example.test"));
    mailbox.push(make("wrong-thread", "idea fake thread", email, ["SENT"], "unbound"));
    mailbox.push(make("quoted-only", "> idea quoted history"));
    mailbox.push(make("forwarded-only", "---------- Forwarded message ---------\nidea quoted history"));
    mailbox.push(make("mismatch", "idea listing mismatch"));
    await flush(4);
    assert.equal(project.state().ideas?.length ?? 0, 0);
    mailbox.splice(
      mailbox.findIndex((m) => m.id === "mismatch"),
      1,
    );
    const inbound = make("stable/id", "idea " + canary + "\n\n> idea-decision @idea:99 " + "a".repeat(64) + " adopt");
    mailbox.push(inbound, inbound);
    mailbox.push(make("bad-command", "idea-decision @idea:1 wrong-hash adopt"));
    mailbox.push(make("bad-colon-command", "idea-decision: @idea:1 wrong-hash adopt"));
    mailbox.push(make("bad-suggest", "suggest one 99 wrong version"));
    mailbox.push(make("ordinary", "问 当前进度？"));
    await flush(10);
    const registered = project.state().ideas!;
    assert.equal(registered.length, 1);
    assert.equal(registered[0].request.text, canary);
    assert.match(registered[0].source.id, /^gmail-[a-f0-9]{64}$/);
    assert.equal(registered[0].request.id, registered[0].source.id);
    assert.equal(registered[0].source.entry, "gmail");
    assert.equal(
      project.state().inputs.filter((i) => i.kind === "ask-manager").length,
      1,
      "malformed idea commands never become ordinary @ask",
    );
    const analysis = project.claim()!;
    assert.equal(analysis.task, registered[0].key);
    project.receive(
      analysis.run,
      { outcome: "done" },
      {
        action: "add",
        report: canary,
        newTask: task("extra"),
        route: "editor",
      },
      "started",
    );
    const proposed = project.state().ideas![0];
    assert.equal(proposed.status, "awaiting-decision");
    const hash = proposed.proposal!.sha256,
      approval = project.state().approvals.find((a) => a.kind === "idea" && !a.decision)!;
    await flush(8);
    assert.ok(texts.some((t) => t.includes("idea-decision " + proposed.key + " " + hash + " adopt")));
    mailbox.push(make("generic", "审批 " + approval.id + " adopt"));
    mailbox.push(make("stale", "idea-decision " + proposed.key + " " + "f".repeat(64) + " adopt"));
    mailbox.push(make("quote-decide", "> idea-decision " + proposed.key + " " + hash + " adopt"));
    mailbox.push(make("foreign-decide", "idea-decision " + proposed.key + " " + hash + " adopt", "other@example.test"));
    await flush(8);
    assert.equal(project.state().ideas![0].status, "awaiting-decision");
    assert.equal(
      project.state().tasks.some((t) => t.id === "extra"),
      false,
    );
    const accept = make("exact", "idea-decision " + proposed.key + " " + hash + " adopt");
    mailbox.push(accept, accept);
    await flush(10);
    assert.equal(project.state().ideas![0].status, "applied");
    assert.equal(project.state().tasks.filter((t) => t.id === "extra").length, 1);
    assert.equal(project.state().inputs.filter((i) => i.kind === "idea-decision").length, 1);
    assert.equal(project.state().inputs.filter((i) => i.kind === "idea").length, 1);
    assert.ok(
      texts.every((t) => !t.includes(canary)),
      "private idea text or model report must not leak in progress mail",
    );
    // An authenticated versioned suggestion is separate from manager idea and ordinary questions.
    mailbox.push(make("suggest-valid", "suggest one 1 " + canary));
    await flush(8);
    assert.equal(project.state().ideas!.length, 2);
    assert.equal(project.state().ideas![1].request.mode, "suggestion");
    assert.equal(project.state().ideas![1].request.targetTask, "one");
    assert.equal(project.state().ideas![1].request.baseVersion, 1);
    assert.equal(summarize(project.state(), root).ideas[1].availability, "safe-checkpoint");
    assert.ok(texts.every((t) => !t.includes(canary)));
  } finally {
    close();
  }
});
