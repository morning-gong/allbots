// A Gmail thread must accept only owner-sent replies, preserve authorization, and recover a lost send response.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { syncGmail, type Gmail, type Mail } from "../plugins/project-manager/gmail.ts";
import { Project } from "../plugins/project-manager/project.ts";
import { summarize } from "../plugins/project-manager/summary.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

test("Gmail replies, budget approval, and project progress survive duplicate delivery and an uncertain send", async () => {
  const root = mkdtempSync(join(tmpdir(), "autoloop-gmail-"));
  const project = new Project(root);
  const runner = scheduler(project, root);
  const fixture = join(root, "model.mjs");
  const owner = "owner@example.test";
  const subject = "[agent-autoloop:demo]";
  const thread = "thread-1";
  const mailbox: Mail[] = [];
  const texts: string[] = [];
  let lost = true;
  let sentId = "";
  const make = (id: string, body: string, labels = ["SENT"]): Mail => ({
    id,
    threadId: thread,
    labelIds: labels,
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: owner },
        { name: "To", value: owner },
        { name: "Subject", value: subject },
      ],
      body: { data: Buffer.from(body).toString("base64url") },
    },
  });
  const gmail: Gmail = {
    email: owner,
    async request<T>(path: string, body?: unknown) {
      if (path === "messages/send") {
        const { raw, threadId } = body as { raw: string; threadId?: string };
        if (texts.length) assert.equal(threadId, thread);
        const decoded = Buffer.from(raw, "base64url").toString();
        const [headers, encoded] = decoded.split("\r\n\r\n");
        assert.match(headers, /To: owner@example.test/);
        const text = Buffer.from(encoded, "base64").toString();
        texts.push(text);
        const sent = make("sent-" + texts.length, text);
        sent.payload!.headers!.push({ name: "X-Agent-Autoloop", value: "project" });
        sentId = sent.id;
        mailbox.push(sent);
        if (lost) {
          lost = false;
          throw new Error("response lost after send");
        }
        return { id: sent.id, threadId: thread } as T;
      }
      if (path.startsWith("messages?")) return { messages: [{ id: sentId, threadId: thread }] } as T;
      if (path.startsWith("threads/")) return { messages: mailbox } as T;
      const found = mailbox.find((mail) => path.startsWith("messages/" + mail.id + "?"));
      assert.ok(found, path);
      return found as T;
    },
  };
  try {
    writeFileSync(
      fixture,
      'if (!process.argv[2].includes("这个项目完成了吗？")) process.exit(2);' +
        'console.log(JSON.stringify({report: "文件已通过验收。"}));',
    );
    project.create(
      {
        direct: true,
        goal: "Deliver one file",
        inputs: "",
        acceptance: "Complete file",
        manager: "a",
        entries: ["desktop"],
        routes: [
          { id: "a", app: "Fixture", use: "command", command: [process.execPath, fixture, "{prompt}"], pool: "shared" },
        ],
        pools: { shared: 1 },
        tasks: [
          { id: "one", goal: "Deliver", input: "", dependencies: [], outputs: [{ name: "one.txt", equals: "ready" }] },
        ],
      },
      { entry: "desktop", actor: "owner", id: "start" },
    );
    await assert.rejects(syncGmail(root, "demo", project, gmail, true), /response lost/);
    const persisted = join(root, "gmail-channel.json");
    const binding = JSON.parse(readFileSync(persisted, "utf8"));
    binding.outbox[0].checkAt = 0;
    writeFileSync(persisted, JSON.stringify(binding));
    const reopened = await syncGmail(root, "demo", project, gmail);
    assert.equal(reopened.thread, thread);
    assert.equal(texts.length, 1);
    const task = project.claim()!;
    project.receive(task.run, { outcome: "done" }, { artifact: { "one.txt": "ready" } });
    await syncGmail(root, "demo", project, gmail);
    mailbox.push(make("spoof", "审批 1 increase", ["INBOX"]));
    mailbox.push(make("question", "问 这个项目完成了吗？\n\n> 审批 1 increase"));
    await syncGmail(root, "demo", project, gmail);
    assert.equal(project.state().inputs.filter((event) => event.kind === "ask-manager").length, 1);
    assert.equal(project.claim(), undefined);
    const budget = project.state().approvals[0];
    assert.equal(budget.kind, "budget");
    mailbox.push(make("approval", "审批 " + budget.id + " increase"));
    for (let i = 0; i < 5; i++) await syncGmail(root, "demo", project, gmail);
    assert.equal(project.state().inputs.filter((event) => event.kind === "decision").length, 1);
    assert.equal(
      project.state().inputs.some((event) => event.id === "spoof"),
      false,
    );
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && project.state().attempts.at(-1)?.report !== "文件已通过验收。") {
      await runner.tick();
      await setTimeout(100);
    }
    assert.equal(project.state().attempts.at(-1)?.task, "@ask:gmail:question");
    assert.equal(project.state().attempts.at(-1)?.report, "文件已通过验收。");
    for (let i = 0; i < 5; i++) await syncGmail(root, "demo", project, gmail);
    assert.equal(texts.filter((text) => text === "文件已通过验收。").length, 1);
    assert.equal(project.state().budget.shared.spent, 2);
    assert.equal(project.state().status, "accepted");
    assert.equal(summarize(project.state(), root).waits[0].reason, "passed");
    mailbox.push(
      make(
        "revision",
        "修改 one 1" +
          "\n" +
          JSON.stringify({
            goal: "Updated delivery",
            outputs: [{ name: "one.txt", equals: "revised" }],
          }),
      ),
    );
    await syncGmail(root, "demo", project, gmail);
    assert.equal(project.state().tasks[0].version, 2);
    assert.equal(project.state().tasks[0].accepted, undefined);
  } finally {
    runner.close();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});
