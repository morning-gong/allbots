// Real Windows processes, but no vendor, account, model, network or paid tokens.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { Project } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

const owner = { entry: "owner", actor: "owner", id: "start" };
async function until(ready: () => boolean, tick: () => Promise<unknown>, context: () => string) {
  const deadline = Date.now() + 20_000;
  while (!ready() && Date.now() < deadline) {
    await tick();
    await delay(30);
  }
  assert.ok(ready(), context());
}

test(
  "Windows project timeout stops a witnessed parent, child and grandchild before delivering its receipt",
  { skip: process.platform !== "win32" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "allbots-job-tree-"));
    const project = new Project(root);
    let clock = Date.now();
    const runner = scheduler(project, root, undefined, () => clock);
    const script = join(root, "tree.mjs");
    try {
      writeFileSync(
        script,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync, existsSync } from "node:fs";',
          'import { dirname, join } from "node:path";',
          "const root = dirname(process.argv[1]);",
          'const n = Number(process.argv[2] || "0");',
          'if (n < 2) spawn(process.execPath, [process.argv[1], String(n + 1)], { stdio: "ignore" });',
          'writeFileSync(join(root, n + ".pid"), String(process.pid));',
          "const deadline = Date.now() + 90000;",
          'setInterval(() => { if (existsSync(join(root, "release")) || Date.now() > deadline) process.exit(0); }, 50);',
        ].join("\n"),
      );
      project.create(
        {
          goal: "Offline process-tree fixture",
          inputs: "",
          acceptance: "Stopped cleanly",
          manager: "a",
          direct: true,
          entries: ["owner"],
          pools: { test: 1 },
          routes: [
            {
              id: "a",
              app: "Fixture",
              use: "command",
              pool: "test",
              command: [process.execPath, script, "0"],
              timeout: 1,
            },
          ],
          tasks: [
            { id: "task", goal: "wait", input: "", dependencies: [], outputs: [{ name: "a.txt", equals: "unused" }] },
          ],
        },
        owner,
      );
      const tick = () => runner.tick();
      const context = () => JSON.stringify(project.state().attempts.map((a) => [a.status, a.result?.error]));
      const files = [0, 1, 2].map((n) => join(root, n + ".pid"));
      await until(() => files.every((f) => existsSync(f) && /^\d+$/.test(readFileSync(f, "utf8"))), tick, context);
      const pids = files.map((f) => Number(readFileSync(f, "utf8")));
      for (const pid of pids) assert.doesNotThrow(() => process.kill(pid, 0), "fixture must be live before timeout");
      clock += 61_000;
      await until(() => project.state().attempts[0]?.status === "done", tick, context);
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.equal(runner.queue().active, 0);
      const { attempts, budget } = project.state();
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].result?.outcome, "failed");
      assert.match(attempts[0].result?.error ?? "", /1 分钟/);
      assert.equal(budget.test.spent, 1);
    } finally {
      writeFileSync(join(root, "release"), "exit fixture if a check failed");
      runner.close();
      project.close();
      // Do not terminate by a possibly recycled PID; a failed fixture has its own bounded lifetime.
      // Keep its release marker until each survivor (if any) has observed it.
      await delay(150);
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  },
);

test("WorkBuddy's scheduled long Unicode input reaches the offline CLI intact with tools and MCP disabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "allbots-cli-input-"));
  const project = new Project(root);
  const runner = scheduler(project, root);
  const program = join(root, "fixture.mjs");
  const input = '中🌒"% &\\\r\n'.repeat(5000) + "\nEND-OF-INPUT-7ca1";
  try {
    writeFileSync(
      program,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'import { dirname, join } from "node:path";',
        "const args = process.argv.slice(2), after = (key) => args[args.indexOf(key) + 1];",
        'const prompt = readFileSync(0, "utf8");',
        'const data = JSON.parse(JSON.parse(prompt.split("\\n").at(-1)).data);',
        'if (!args.includes("--tools") || after("--tools") !== "" || after("--permission-mode") !== "dontAsk" ||',
        '    !args.includes("--strict-mcp-config") || after("--mcp-config") !== \'{"mcpServers":{}}\' ||',
        '    !args.includes("--input-format") || after("--input-format") !== "text" ||',
        '    args.some(a => a.includes("END-OF-INPUT-7ca1"))) process.exit(5);',
        'writeFileSync(join(dirname(process.argv[1]), "handoff.txt"), data.input);',
        'const session_id = "fixture-session", model = after("--model");',
        'for (const msg of [{ type: "system", subtype: "init", apiKeySource:"www.workbuddy.cn" },',
        '  { type: "assistant", message: { model } },',
        '  { type: "result", subtype:"success", result:JSON.stringify({artifact:{"checked.txt":"checked"}}), total_cost_usd:0 }])',
        "  console.log(JSON.stringify({session_id,...msg}));",
      ].join("\n"),
    );
    project.create(
      {
        goal: "Offline transport check",
        inputs: "",
        acceptance: "Exact input",
        manager: "offline",
        direct: true,
        entries: ["owner"],
        pools: { test: 1 },
        routes: [{ id: "offline", app: "Fixture", use: "workbuddy", model: "offline-fixture", program, pool: "test" }],
        tasks: [
          {
            id: "task",
            goal: "verify transport",
            input,
            dependencies: [],
            outputs: [{ name: "checked.txt", equals: "checked" }],
          },
        ],
      },
      owner,
    );
    await until(
      () => project.state().status === "accepted" || !!project.state().tasks[0].problem,
      () => runner.tick(),
      () => JSON.stringify(project.state().attempts.map((a) => [a.status, a.result?.error])),
    );
    assert.equal(
      project.state().status,
      "accepted",
      project.state().tasks[0].problem ?? "offline fixture did not pass",
    );
    assert.equal(readFileSync(join(root, "handoff.txt"), "utf8"), input);
    assert.equal(project.state().attempts.length, 1);
  } finally {
    runner.close();
    project.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test(
  "concurrent cold Windows workers build separate trusted supervisors and reject a changed cache",
  { skip: process.platform !== "win32" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "allbots-supervisor-validation-"));
    try {
      // Inert text, never an executable. The worker must not search its working directory for a pre-existing helper.
      writeFileSync(join(root, "turn.exe"), "test sentinel");
      const helper = new URL("../worker/windows-supervisor.ts", import.meta.url).href;
      const probe = [
        "import { windowsSupervisor } from " + JSON.stringify(helper) + ";",
        'import { appendFileSync } from "node:fs";',
        "const exe = windowsSupervisor();",
        "if (exe !== windowsSupervisor()) process.exit(2);",
        'appendFileSync(exe, "validation-only");',
        "let rejected = false; try { windowsSupervisor(); } catch (e) { rejected = /changed/.test(e.message); }",
        "if (!rejected) process.exit(3); console.log(JSON.stringify(exe));",
      ].join("\n");
      const start = () =>
        promisify(execFile)(process.execPath, ["--input-type=module", "-e", probe], {
          cwd: root,
          encoding: "utf8",
          windowsHide: true,
          timeout: 20000,
        });
      const output = await Promise.all([start(), start()]);
      const paths = output.map((r) => JSON.parse(r.stdout) as string);
      assert.notEqual(paths[0], paths[1]);
      assert.ok(paths.every((p) => p !== join(root, "turn.exe")));
      assert.equal(readFileSync(join(root, "turn.exe"), "utf8"), "test sentinel");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
