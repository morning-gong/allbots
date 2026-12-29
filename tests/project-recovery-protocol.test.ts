// Lost registrations must preserve the exact manager/blocked terminal protocol, not accept conflicting decisions.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { recoverAttempt } from "../plugins/project-manager/recovery.ts";
import type { Attempt } from "../plugins/project-manager/project.ts";

const block = {
  blocked: true,
  kind: "permission",
  report: "Access denied",
  tried: "Read the source",
  suggest: "Restore access",
};
const context = JSON.stringify({
  incidents: [{ id: 1, task: "one", version: 1, status: "triaging" }],
  tasks: [
    { id: "one", version: 1, route: "a", allowedRoutes: ["a", "b"], problem: "Access denied", accepted: false },
    { id: "two", version: 1, route: "a", allowedRoutes: ["a", "b"], problem: "", accepted: false },
  ],
  routes: [{ id: "a" }, { id: "b" }, { id: "review-only" }],
});
const route = { id: "a", app: "Local", use: "command", pool: "test" };
async function receipt(task: string, body: unknown, { input = context, exit = "0", use = "command" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "protocol-recovery-"));
  const attempt: Pick<Attempt, "task" | "route" | "input"> = { task, route: { ...route, use }, input };
  try {
    const text = JSON.stringify(body);
    writeFileSync(
      join(root, "stdout-1.log"),
      use === "codex"
        ? [
            JSON.stringify({ type: "thread.started", thread_id: "saved-session" }),
            JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
          ].join("\n")
        : text,
    );
    writeFileSync(join(root, "exit-1"), exit);
    return await recoverAttempt(root, attempt, JSON.parse);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("aggregate triage recovers only decisions about an original pending incident and allowed route", async () => {
  const good = [
    { task: "one", action: "retry", route: "a", change: "Use the read-only source", report: "Access fixed" },
    { task: "one", action: "reroute", route: "b", change: "Use the available alternate", report: "Route a blocked" },
    { task: "one", action: "human", report: "Owner permission needed" },
  ];
  for (const decision of good) {
    const recovered = await receipt("@triage", decision);
    assert.equal(recovered?.result.outcome, "done");
    assert.deepEqual(recovered?.payload, decision);
  }
  for (const bad of [
    { ...good[0], task: "two" },
    { ...good[0], task: "missing" },
    { ...good[1], route: "review-only" },
    { ...good[1], route: undefined },
    { ...good[0], report: "" },
    { ...good[0], change: " " },
    { ...good[0], action: "delete" },
    { ...good[0], artifact: { "one.txt": "ok" } },
    { ...good[0], blocked: true },
    { artifact: { "one.txt": "ok" } },
  ])
    assert.equal(await receipt("@triage", bad), undefined, JSON.stringify(bad));
  assert.equal(await receipt("@triage", good[0], { input: '{"truncated":true}' }), undefined);
});
test("direct triage retains its versioned retry contract and rejects an incomplete or unrelated decision", async () => {
  const input = JSON.stringify({ task: "one", problem: "Access denied" });
  for (const body of [
    { retry: true, change: "Use alt", report: "Reason" },
    { retry: false, report: "Stop" },
  ]) {
    assert.deepEqual((await receipt("@triage:one", body, { input }))?.payload, body);
  }
  for (const body of [
    { retry: true },
    { retry: false },
    { retry: true, change: "Use alt", report: "Reason", task: "two" },
    { retry: true, change: "Use alt", report: "Reason", artifact: { "one.txt": "ok" } },
  ]) {
    assert.equal(await receipt("@triage:one", body, { input }), undefined, JSON.stringify(body));
  }
});
test("executor blocked receipts remain failure evidence and cannot smuggle an artifact", async () => {
  const value = await receipt("one", block);
  assert.equal(value?.result.outcome, "failed");
  assert.deepEqual(value?.payload, block);
  for (const bad of [
    { ...block, kind: "arbitrary" },
    { ...block, tried: "" },
    { ...block, suggest: undefined },
    { ...block, report: " " },
    { ...block, artifact: { "one.txt": "ok" } },
  ]) {
    assert.equal(await receipt("one", bad), undefined, JSON.stringify(bad));
  }
});
test("nonzero recorded exit overrides even a vendor success terminal record", async () => {
  const value = await receipt("one", { artifact: { "one.txt": "ok" } }, { use: "codex", exit: "17" });
  assert.equal(value?.result.outcome, "failed");
  assert.match(value?.result.error ?? "", /17/);
  assert.equal(value?.payload, undefined);
});
