// A receipt must have the same terminal meaning whether its worker registration survives or is lost.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Config } from "../plugins/project-manager/project.ts";
const home = mkdtempSync(join(tmpdir(), "terminal-fixture-home-"));
process.env.AGENT_AUTOLOOP_HOME = home;
const { Project } = await import("../plugins/project-manager/project.ts");
const { scheduler } = await import("../plugins/project-manager/run.ts");
after(() => rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

const config: Config = {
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
const good = { artifact: { "one.txt": "ready" }, report: "actual result" };
const blocked = {
  blocked: true,
  kind: "permission",
  report: "Source unavailable",
  tried: "Looked for file",
  suggest: "Restore access",
};
function stdout(body: unknown, failed = false) {
  return (
    [
      { type: "thread.started", thread_id: "fixture-session" },
      { type: "turn.started" },
      { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(body) } },
      failed
        ? { type: "turn.failed", error: { message: "Vendor declared failure" } }
        : { type: "turn.completed", usage: { input_tokens: 11, output_tokens: 3 } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n") + "\n"
  );
}

async function scenario(body: unknown, exit: number, missing: boolean, failed = false) {
  const root = mkdtempSync(join(tmpdir(), "terminal-receipt-"));
  const project = new Project(root);
  const runner = scheduler(project, root);
  try {
    project.create(config, { entry: "owner", actor: "owner", id: "start" });
    const output = stdout(body, failed);
    if (missing) {
      const run = project.claim()!.run;
      const dir = join(root, "runs", run + "-1");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "stdout-1.log"), output);
      writeFileSync(join(dir, "exit-1"), String(exit));
      await runner.tick();
    } else {
      // The Codex adapter invokes "node exec ...". This executable is our local fixture, not Codex.
      const cwd = join(root, "workspace", "run-1");
      mkdirSync(cwd, { recursive: true });
      writeFileSync(
        join(cwd, "exec"),
        "process.stdout.write(" + JSON.stringify(output) + "); process.exitCode=" + exit + ";",
      );
      const end = Date.now() + 20_000;
      while (Date.now() < end) {
        await runner.tick();
        const attempt = project.state().attempts[0];
        if (attempt && attempt.status !== "reserved" && !runner.queue().active && !runner.queue().receipts) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      const logs = Object.fromEntries(
        ["entry.json", "stdout-1.log", "stderr-1.log", "exit-1"].flatMap((file) => {
          const path = join(root, "runs", "1-1", file);
          return existsSync(path) ? [[file, readFileSync(path, "utf8").slice(0, 2500)]] : [];
        }),
      );
      assert.ok(
        project.state().attempts[0]?.status !== "reserved",
        "fixture did not terminate " +
          JSON.stringify({ attempt: project.state().attempts[0], queue: runner.queue(), logs }),
      );
    }
    await runner.tick();
    await runner.tick();
    const state = project.state();
    assert.equal(state.attempts.length, 1);
    const attempt = state.attempts[0];
    return {
      status: attempt.status,
      outcome: attempt.result?.outcome,
      error: attempt.result?.error,
      session: attempt.result?.session,
      budget: [state.budget.p.spent, state.budget.p.reserved],
      delivery: state.delivery,
      incidents: state.incidents.map((i) => ({ kind: i.kind, tried: i.tried, suggest: i.suggest })),
    };
  } finally {
    runner.close();
    project.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}
test("nonzero exit and explicit vendor failure cannot be overwritten by a successful-looking artifact", async () => {
  for (const [code, failed] of [
    [17, false],
    [0, true],
  ] as const) {
    const live = await scenario(good, code, false, failed);
    const recovered = await scenario(good, code, true, failed);
    for (const item of [live, recovered]) {
      assert.equal(item.status, "done");
      assert.equal(item.outcome, "failed");
      assert.equal(item.delivery, undefined);
      assert.deepEqual(item.budget, [1, 0]);
      assert.match(item.error ?? "", code === 17 ? /17/ : /Vendor declared failure/);
    }
  }
});
test("declared blocked plus artifact and incomplete success remain unresolved, while coherent blocked preserves evidence", async () => {
  for (const body of [{ ...blocked, ...good }, { report: "missing artifact" }]) {
    const live = await scenario(body, 0, false);
    const recovered = await scenario(body, 0, true);
    for (const item of [live, recovered]) {
      assert.equal(item.status, "unknown");
      assert.equal(item.delivery, undefined);
      assert.deepEqual(item.budget, [0, 1]);
      assert.equal(item.incidents.length, 0);
    }
  }
  for (const missing of [false, true]) {
    const stopped = await scenario(blocked, 0, missing);
    assert.equal(stopped.status, "done");
    assert.equal(stopped.outcome, "failed");
    assert.equal(stopped.delivery, undefined);
    assert.deepEqual(stopped.budget, [1, 0]);
    assert.deepEqual(stopped.incidents, [{ kind: "permission", tried: blocked.tried, suggest: blocked.suggest }]);
    const success = await scenario(good, 0, missing);
    assert.equal(success.outcome, "done");
    assert.deepEqual(success.delivery, good.artifact);
    assert.deepEqual(success.budget, [1, 0]);
  }
});
