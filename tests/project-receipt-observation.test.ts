// Losing a terminal payload must not erase independently observed launch/session/usage evidence.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Config } from "../plugins/project-manager/project.ts";
const home = mkdtempSync(join(tmpdir(), "receipt-observation-home-"));
process.env.AGENT_AUTOLOOP_HOME = home;
const { Project } = await import("../plugins/project-manager/project.ts");
const { scheduler } = await import("../plugins/project-manager/run.ts");
after(() => rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

const source = { entry: "owner", actor: "owner", id: "start" };
const cfg: Config = {
  goal: "deliver once",
  inputs: "",
  acceptance: "ready",
  manager: "local",
  routes: [{ id: "local", app: "Offline fixture", use: "codex", program: process.execPath, pool: "p" }],
  pools: { p: 1 },
  entries: ["owner"],
  direct: true,
  tasks: [{ id: "one", goal: "write", input: "", dependencies: [], outputs: [{ name: "one.txt", equals: "ready" }] }],
};
const eventLog = (events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";
const start = { type: "turn.started" };
const bad = {
  type: "item.completed",
  item: { type: "agent_message", text: JSON.stringify({ report: "missing an artifact" }) },
};
const terminal = { type: "turn.completed", usage: { input_tokens: 13, output_tokens: 4, cached_input_tokens: 2 } };
async function withProject(
  run: (root: string, project: InstanceType<typeof Project>, runner: ReturnType<typeof scheduler>) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "receipt-observation-"));
  const project = new Project(root);
  const runner = scheduler(project, root);
  try {
    project.create(cfg, source);
    await run(root, project, runner);
  } finally {
    runner.close();
    project.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}
function assertHeld(project: InstanceType<typeof Project>, launch: "started" | "unconfirmed") {
  const state = project.state(),
    attempt = state.attempts[0];
  assert.equal(state.attempts.length, 1);
  assert.equal(attempt.status, "unknown");
  assert.equal(attempt.launch, launch);
  assert.deepEqual([state.budget.p.spent, state.budget.p.reserved], [0, 1]);
  assert.equal(state.delivery, undefined);
  return attempt;
}
function refuseFalseNonexecution(project: InstanceType<typeof Project>) {
  const run = project.state().attempts[0].run;
  assert.throws(() =>
    project.receive(run, { outcome: "failed", error: "claimed not executed" }, undefined, "not-started", {
      source: { ...source, id: "false-nonexecution" },
      evidence: "owner claims no call",
    }),
  );
  assertHeld(project, "started");
}

test("live adapter started without a session cannot lose its reservation through not-executed reconciliation", async () => {
  await withProject(async (root, project, runner) => {
    const cwd = join(root, "workspace", "run-1");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "exec"), "process.stdout.write(" + JSON.stringify(eventLog([start, bad, terminal])) + ");");
    const end = Date.now() + 20_000;
    do {
      await runner.tick();
      if (project.state().attempts[0]?.status === "unknown" && !runner.queue().active && !runner.queue().receipts)
        break;
      await new Promise((r) => setTimeout(r, 80));
    } while (Date.now() < end);
    const attempt = assertHeld(project, "started");
    assert.equal(attempt.result?.usage?.input, 13);
    assert.equal(attempt.result?.usage?.output, 4);
    refuseFalseNonexecution(project);
  });
});
test("recovery records partial launch/session then late usage; later missing logs cannot downgrade observed start", async () => {
  await withProject(async (root, project, runner) => {
    const run = project.claim()!.run;
    const dir = join(root, "runs", run + "-1");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "stdout-1.log");
    const thread = { type: "thread.started", thread_id: "known-original-session" };
    writeFileSync(file, eventLog([thread, start]));
    await runner.tick();
    assert.equal(assertHeld(project, "started").result?.session, "known-original-session");
    writeFileSync(file, eventLog([thread, start, bad, terminal]));
    writeFileSync(join(dir, "exit-1"), "0");
    await runner.tick();
    await runner.tick();
    const attempt = assertHeld(project, "started");
    assert.equal(attempt.result?.session, "known-original-session");
    assert.equal(attempt.result?.usage?.input, 13);
    assert.equal(attempt.result?.usage?.output, 4);
    assert.equal(attempt.result?.usage?.cached, 2);
    writeFileSync(file, "");
    await runner.tick();
    const still = assertHeld(project, "started");
    assert.equal(still.result?.session, "known-original-session");
    assert.equal(still.result?.usage?.input, 13);
    refuseFalseNonexecution(project);
  });
});
test("exit-zero alone establishes uncertain process execution, not a provider call or free retry", async () => {
  await withProject(async (root, project, runner) => {
    const run = project.claim()!.run;
    const dir = join(root, "runs", run + "-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "exit-1"), "0");
    await runner.tick();
    await runner.tick();
    const a = assertHeld(project, "unconfirmed");
    assert.equal(a.result?.usage, undefined);
    assert.equal(project.claim(), undefined);
  });
});
