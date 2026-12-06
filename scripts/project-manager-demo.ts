// Real comparison. The simulator uses the same receipt callback without invoking a provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

const target = process.argv[2] && resolve(process.argv[2]);
if (!target || !process.argv.includes("--run"))
  throw new Error("用法：node scripts/project-manager-demo.ts <新目录> --run");
mkdirSync(target);
const home = join(target, "home");
const cli = (args: string[], token?: string) =>
  execFileSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      join(import.meta.dirname, "../bin/agent-autoloop.ts"),
      "project",
      ...args,
    ],
    { encoding: "utf8", env: { ...process.env, AGENT_AUTOLOOP_HOME: home, AGENT_AUTOLOOP_PROJECT_TOKEN: token ?? "" } },
  ).trim();
const file = (name: string, data: unknown) => {
  const path = join(target, name);
  writeFileSync(path, JSON.stringify(data, null, 2));
  return path;
};
const config = JSON.parse(
  readFileSync(join(import.meta.dirname, "../skills/project-manager/example.json"), "utf8"),
) as Config;
const codex = config.routes.find((route) => route.id === "codex")!;
if (process.env.CODEX_APP_RUNTIME_CLI_PATH) codex.program = process.env.CODEX_APP_RUNTIME_CLI_PATH;
const multi = process.argv.includes("--single") === false;
const name = multi ? "multi" : "single";
const source = "antigravity";
if (!multi) {
  config.direct = true;
  config.finalReview = false;
  config.manager = codex.id;
  config.routes = [codex];
  config.pools = { openai: 2 };
  config.tasks = [
    {
      id: "all-files",
      goal: config.tasks.map((task) => task.goal).join("\n"),
      input: config.inputs,
      dependencies: [],
      outputs: config.tasks.flatMap((task) => task.outputs),
    },
  ];
}
const startOutput = cli(["start", name, file(`${name}-config.json`, config), "codex"]);
writeFileSync(join(target, "startup.txt"), startOutput);
const token = cli(["grant", name, source]);
const input = (data: unknown) => cli(["input", name, source, file("last-input.json", data)], token);
const root = join(home, "projects", name);
const started = Date.now();
let project = new Project(root);
let lost: number | undefined;
let restarted = false;
let stateAtLoss: ReturnType<Project["state"]> | undefined;
const primary = multi ? "checkin" : "all-files";
let worker = scheduler(project, root, (run) => {
  const attempt = project.state().attempts.find((a) => a.run === run)!;
  if (attempt.task === "@plan") return;
  if (attempt.task === primary) lost = run;
  throw new Error("注入故障：Worker 已保存结果，本轮中台收不到回执");
});
try {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await worker.tick();
    const state = project.state();
    const attempts = state.attempts;
    if (lost && !restarted && (!multi || attempts.filter((a) => a.status === "reserved").length === 2)) {
      if (multi) {
        stateAtLoss = state;
        assert.ok(existsSync(join(root, "runs", `${lost}-1`, "entry.json")));
      }
      const task = config.tasks[0];
      const update = task.outputs.map((o) =>
        o.name === "checkin.txt"
          ? {
              ...o,
              contains: o.contains!.map((word) => (word === "09:00" ? "09:10" : word)),
              excludes: [...o.excludes!, "09:00"],
            }
          : o,
      );
      input({
        id: "reschedule",
        kind: "update",
        task: primary,
        version: 1,
        patch: { goal: "柜台开始时间改成 09:10，其他要求和已有合格文件沿用。", outputs: update },
      });
      worker.close();
      project.close();
      project = new Project(root);
      worker = scheduler(project, root);
      restarted = true;
    }
    for (const approval of state.approvals.filter((a) => !a.decision)) {
      assert.equal(approval.kind, "budget", JSON.stringify(approval));
      input({ id: `fixture-approval-${approval.id}`, kind: "decision", approval: approval.id, decision: "increase" });
    }
    if (state.status === "accepted") {
      assert.ok(restarted);
      const delta = attempts.find((a) => a.task === primary && a.version === 2);
      assert.deepEqual(
        delta?.outputs.map((o) => o.name),
        ["checkin.txt"],
      );
      assert.equal(attempts.length, multi ? 5 : 2);
      if (multi) {
        assert.ok(stateAtLoss);
        assert.equal(attempts.filter((a) => a.task === "recovery").length, 1);
        assert.equal(attempts.filter((a) => a.task === "checkin" && a.version === 1).length, 1);
      }
      cli(["export", name, join(target, "delivery")]);
      file("evidence.json", {
        durationMs: Date.now() - started,
        lost,
        restarted,
        stateAtLoss: stateAtLoss?.attempts,
        inputOrigin: "在 Codex 验收会话中调用 CLI；第二入口用独立入口密钥模拟另一 App 发来授权输入",
        fault: "Worker 持久化结果后、项目 SQLite 接收回执前；保存日志，关闭并重新打开调度器与数据库",
        humanInterventions: state.approvals.filter((a) => a.decision).length,
        state,
      });
      console.log(`${name} 通过，证据 ${join(target, "evidence.json")}`);
      break;
    }
    await setTimeout(260);
  }
  assert.equal(project.state().status, "accepted", JSON.stringify(project.state().approvals));
} finally {
  file("last-state.json", project.state());
  worker.close();
  project.close();
}
