// A model selection echo is not evidence of the model that actually generated an answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect, parseCatalog } from "../plugins/workbuddy/agent.ts";
test("discover concrete models without a fixed list", () => {
  assert.deepEqual(
    parseCatalog(
      "Usage:\n  --model <model> Model. Currently supported: (auto, glm-5.1, qwen-new, qwen-new)\n  --resume <id>",
    ),
    ["glm-5.1", "qwen-new"],
  );
});
test("accept only a completed reply that proves the requested model and source", () => {
  const run = (model?: string, apiKeySource = "www.workbuddy.cn") =>
    inspect(
      [
        { type: "autoloop-workbuddy-model", model: "glm-5.1" },
        { type: "system", subtype: "init", apiKeySource, session_id: "abc", model: "glm-5.1" },
        { type: "assistant", message: { model } },
        { type: "result", subtype: "success", result: "ok", usage: { input_tokens: 12 } },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
      0,
    );
  assert.equal(run("glm-5.1").text, "ok");
  assert.equal(run("glm-5.1", "copilot.tencent.com").text, "ok");
  assert.equal(run("glm-4.7").text, undefined);
  assert.equal(run().text, undefined);
  assert.equal(run("glm-5.1", "third-party").text, undefined);
});

import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout } from "node:timers/promises";
import { Project } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

test("eight configured WorkBuddy models take independent tasks before any is released", async () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-concurrency-"));
  const worker = join(root, "agent.mjs");
  const release = join(root, "release");
  const ids = Array.from({ length: 8 }, (_, i) => "m" + i);
  writeFileSync(
    worker,
    [
      'import { existsSync, writeFileSync } from "node:fs";',
      'import { join, dirname } from "node:path";',
      'import { setTimeout } from "node:timers/promises";',
      "const root = dirname(process.argv[1]);",
      'const a = process.argv.slice(2), model = a[a.indexOf("--model") + 1];',
      'const input = JSON.parse(a.at(-1).split("\\n").at(-1));',
      'const id = input.task || "plan";',
      'const session_id = id + "-session";',
      "const emit = (type, event) => console.log(JSON.stringify({type, session_id, ...event}));",
      'emit("system", {subtype:"init", apiKeySource:"www.workbuddy.cn"});',
      "if (input.task) {",
      '  writeFileSync(join(root, id + ".started"), model);',
      '  const deadline = Date.now() + (process.platform === "win32" ? 60000 : 20000);',
      '  while (!existsSync(join(root, "release")) && Date.now() < deadline) await setTimeout(35);',
      '  if (!existsSync(join(root, "release"))) process.exit(2);',
      "}",
      'emit("assistant", {message:{model}});',
      'const result = input.task ? {artifact:{[id+".txt"]:"verified " + model}} :',
      '  {tasks: input.tasks.map(t=>({id:t.id,route:t.id,reason:"fixture"}))};',
      'emit("result", {subtype:"success", result: JSON.stringify(result), usage:{input_tokens:1},total_cost_usd:0});',
    ].join("\n"),
  );
  const project = new Project(root);
  const runner = scheduler(project, root);
  let verified = false;
  const evidence = () =>
    project.state().attempts.map((a) => {
      const file = join(root, "runs", a.run + "-1", "stderr-1.log");
      return {
        task: a.task,
        status: a.status,
        outcome: a.result?.outcome,
        stderr: existsSync(file) ? readFileSync(file, "utf8").trim().slice(0, 240) : "",
      };
    });
  const until = async (ok: () => boolean) => {
    const deadline = Date.now() + (process.platform === "win32" ? 60000 : 20000);
    while (!ok() && Date.now() < deadline) {
      await runner.tick();
      if (project.state().attempts.some((a) => a.status === "done" && a.result?.outcome === "failed"))
        assert.fail("An offline fixture failed before the barrier: " + JSON.stringify(evidence()));
      await setTimeout(50);
    }
    assert.ok(ok(), "Offline barrier was not reached: " + JSON.stringify(evidence()));
  };
  try {
    project.create(
      {
        goal: "Deliver one text from each model",
        inputs: "",
        acceptance: "Match exact model",
        manager: "m0",
        entries: ["owner"],
        pools: { tencent: 9 },
        maxConcurrent: 8,
        routes: ids.map((id) => ({
          id,
          model: id,
          use: "workbuddy",
          app: "WorkBuddy",
          pool: "tencent",
          program: worker,
        })),
        tasks: ids.map((id) => ({
          id,
          goal: id,
          input: "",
          dependencies: [],
          allowedRoutes: [id],
          outputs: [{ name: id + ".txt", equals: "verified " + id }],
        })),
      },
      { entry: "owner", actor: "owner", id: "start" },
    );
    await until(() => ids.every((id) => existsSync(join(root, id + ".started"))));
    assert.deepEqual(
      ids.map((id) => readFileSync(join(root, id + ".started"), "utf8")),
      ids,
    );
    assert.equal(runner.queue().active, 8);
    writeFileSync(release, "go");
    await until(() => project.state().status === "accepted");
    assert.equal(project.state().budget.tencent.spent, 9);
    verified = true;
  } finally {
    if (!existsSync(release)) writeFileSync(release, "unblock fixture");
    runner.close();
    project.close();
    if (verified) rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test("only reconcile an observed provider alias when the official receipt names the exact requested route", () => {
  const run = (actual: string, billed: string) =>
    inspect(
      [
        { type: "autoloop-workbuddy-model", model: "hy4flash-free" },
        { type: "system", subtype: "init", apiKeySource: "copilot.tencent.com", session_id: "abc" },
        { type: "assistant", message: { model: actual } },
        { type: "result", subtype: "success", result: "ok", modelUsage: { [billed]: {} } },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
      0,
    );
  assert.equal(run("hy4-flash-free", "hy4flash-free").text, "ok");
  assert.equal(run("hy4-flash", "hy4flash-free").text, undefined);
  assert.equal(run("hy4-flash-free", "hy4flash").text, undefined);
});
