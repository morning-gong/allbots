// Real adapter parsers and project accounting with offline, synthetic CLI JSON receipts only.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  addUsage,
  chargedTokens,
  mergeUsage,
  parseResult,
  usageMeasured,
  usageReported,
  type Usage,
} from "../protocol/validate.ts";
import { freshReadingUsage, usageDelta, ZERO_USAGE } from "../worker/usage.ts";
import codex from "../plugins/codex/agent.ts";
import claude from "../plugins/claude/agent.ts";
import antigravity from "../plugins/antigravity/agent.ts";
import { inspect } from "../plugins/workbuddy/agent.ts";
import dsh from "../plugins/dsh/agent.ts";
import zcode from "../plugins/zcode/agent.ts";
import { Project } from "../plugins/project-manager/project.ts";

const emit = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
const artifact = JSON.stringify({ artifact: { "first.txt": "ok" } });
const codexReceipt = (usage?: object) =>
  codex.read(
    emit(
      { type: "thread.started", thread_id: "offline" },
      { type: "turn.started" },
      { type: "item.completed", item: { type: "agent_message", text: artifact } },
      { type: "turn.completed", usage },
    ),
    0,
    "",
  );
const claudeReceipt = (usage?: object, total_cost_usd?: number) =>
  claude.read(
    emit(
      { type: "system", subtype: "init", session_id: "offline" },
      { type: "result", subtype: "success", session_id: "offline", result: artifact, usage, total_cost_usd },
    ),
    0,
    "",
  );
const agyReceipt = (usage?: object) =>
  antigravity.read(
    emit({
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: "offline",
        response: artifact,
        usage,
      },
    }),
    0,
    "",
  );
const workbuddyReceipt = (usage?: object, total_cost_usd?: number) =>
  inspect(
    emit(
      { type: "autoloop-workbuddy-model", model: "offline-fixture" },
      { type: "system", subtype: "init", apiKeySource: "www.workbuddy.cn", session_id: "offline" },
      { type: "assistant", message: { model: "offline-fixture" } },
      { type: "result", subtype: "success", result: artifact, usage, total_cost_usd },
    ),
    0,
  );

test("only explicit zero releases a reservation; missing, partial and inconsistent inputs are conservative", () => {
  assert.equal(chargedTokens(undefined, 100), 100);
  assert.equal(chargedTokens({}, 100), 100);
  assert.equal(chargedTokens({ input: 0 }, 100), 100);
  assert.equal(chargedTokens({ input: 0, output: 0 }, 100), 0);
  assert.equal(chargedTokens({ input: 3, output: 4, partial: ["input"] }, 100), 100);
  assert.equal(chargedTokens({ input: 140, output: 3, partial: ["input"] }, 100), 143);
  assert.equal(chargedTokens({ input: 20, output: 5, cached: 10 }, 100), 25, "cache must not count twice");
  assert.equal(chargedTokens({ cached: 130 }, 100), 130);
  assert.equal(
    chargedTokens({ input: 2, output: 5, cached: 130 }, 100),
    135,
    "inconsistent input cannot prove exact low usage",
  );
  assert.equal(usageMeasured({ cost: 0 }, "cost"), true);
  assert.equal(usageMeasured({ cost: 0, partial: ["cost"] }, "cost"), false);
  assert.equal(usageReported(undefined, "cost"), undefined);
});

test("same-launch reconciliation never sums overlapping usage or erases greater known lower bounds", () => {
  assert.deepEqual(mergeUsage({ input: 10, output: 3 }, { input: 90, partial: ["input"] }), {
    input: 90,
    output: 3,
    partial: ["input"],
  });
  assert.deepEqual(mergeUsage({ input: 90, partial: ["input"] }, { input: 10, output: 3 }), {
    input: 90,
    output: 3,
    partial: ["input"],
  });
  assert.deepEqual(mergeUsage({ input: 90, output: 3 }, { input: 80, output: 3 }), {
    input: 90,
    output: 3,
    partial: ["input"],
  });
  assert.deepEqual(mergeUsage({ input: 90, output: 3 }, { input: 80, partial: ["input"] }), { input: 90, output: 3 });
  assert.deepEqual(mergeUsage({ input: 90, output: 3 }, { cost: 0 }), { input: 90, output: 3, cost: 0 });
  assert.deepEqual(mergeUsage({ input: 90, output: 3 }, { input: 90, output: 3 }), { input: 90, output: 3 });
});

test("measured numbers stay lower bounds across an unreported attempt or a partial session delta", () => {
  const exact = { input: 10, output: 2, cost: 0 };
  const missing = addUsage({}, exact);
  assert.deepEqual(missing, { ...exact, partial: ["input", "output", "cost"] });
  assert.deepEqual(addUsage(exact, {}), missing);
  assert.deepEqual(addUsage(exact, { input: 3, output: 1 }), { input: 13, output: 3, cost: 0, partial: ["cost"] });
  assert.deepEqual(usageDelta({ input: 90, output: 8, partial: ["input"] }, ZERO_USAGE), {
    input: 90,
    output: 8,
    partial: ["input"],
  });
  assert.deepEqual(usageDelta({ input: 100, output: 20 }, { input: 90, output: 8, partial: ["input"] }), {
    output: 12,
  });
  assert.equal(usageDelta({ input: 9, output: 1 }, { input: 10, output: 1 }), undefined);
});

test("the protocol accepts partial known amounts, not fabricated flags, arbitrary fields or invalid quantities", () => {
  const usage = { input: 0, output: 12, partial: ["input"] };
  assert.deepEqual(parseResult({ outcome: "done", usage }).usage, usage);
  for (const bad of [
    { partial: ["cost"] },
    { input: 1, partial: ["unrelated"] },
    { input: 1, partial: ["input", "input"] },
    { input: -1 },
    { cost: Infinity },
    { input: 0, partial: [] },
    { output: 5, arbitrary: 0 },
  ])
    assert.throws(() => parseResult({ outcome: "done", usage: bad }));
});

test("Codex and Claude preserve absence, partial counts, and actual zero; inclusive cached input is not counted twice", () => {
  assert.equal(freshReadingUsage(codexReceipt()), undefined);
  assert.equal(freshReadingUsage(codexReceipt({})), undefined);
  assert.deepEqual(freshReadingUsage(codexReceipt({ input_tokens: 20 })), { input: 20 });
  assert.deepEqual(freshReadingUsage(codexReceipt({ input_tokens: 20, output_tokens: 3, cached_input_tokens: 8 })), {
    input: 20,
    output: 3,
    cached: 8,
  });
  assert.deepEqual(freshReadingUsage(codexReceipt({ input_tokens: 3, output_tokens: 1, cached_input_tokens: 120 })), {
    input: 120,
    output: 1,
    cached: 120,
    partial: ["input"],
  });
  assert.deepEqual(freshReadingUsage(codexReceipt({ input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 })), {
    input: 0,
    output: 0,
    cached: 0,
  });
  assert.equal(freshReadingUsage(claudeReceipt()), undefined);
  assert.equal(freshReadingUsage(claudeReceipt({})), undefined);
  assert.deepEqual(freshReadingUsage(claudeReceipt({ input_tokens: 20, output_tokens: 3 })), {
    input: 20,
    output: 3,
    partial: ["input"],
  });
  assert.deepEqual(
    freshReadingUsage(
      claudeReceipt(
        { input_tokens: 20, output_tokens: 3, cache_read_input_tokens: 8, cache_creation_input_tokens: 2 },
        0,
      ),
    ),
    { input: 30, output: 3, cached: 8, cost: 0 },
  );
  assert.deepEqual(
    freshReadingUsage(
      claudeReceipt(
        { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        0,
      ),
    ),
    { input: 0, output: 0, cached: 0, cost: 0 },
  );
});

test("other adapter schemas carry only valid reported amounts, retaining incomplete split counters", () => {
  assert.equal(
    freshReadingUsage(agyReceipt({ input_tokens: null, output_tokens: -1, cache_read_tokens: Infinity })),
    undefined,
  );
  assert.deepEqual(freshReadingUsage(agyReceipt({ input_tokens: 20, output_tokens: 3, cache_read_tokens: 8 })), {
    input: 20,
    output: 3,
    cached: 8,
  });
  assert.equal(freshReadingUsage(workbuddyReceipt()), undefined);
  assert.deepEqual(
    freshReadingUsage(
      workbuddyReceipt(
        { input_tokens: 20, output_tokens: 3, cache_read_input_tokens: 8, cache_creation_input_tokens: 2 },
        0,
      ),
    ),
    { input: 30, output: 3, cached: 8, cost: 0 },
  );
  const partial = freshReadingUsage(
    workbuddyReceipt({ input_tokens: 20, output_tokens: 3, cache_read_input_tokens: 8 }),
  );
  assert.deepEqual(partial, { input: 28, output: 3, cached: 8, partial: ["input"] });
  assert.equal(chargedTokens(partial, 100), 100);
  const dshRead = dsh.read(
    emit(
      { type: "session", sessionId: "offline" },
      {
        type: "status",
        phase: "step_end",
        usage: { inputTokens: 7, outputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 0 },
      },
      { type: "status", phase: "step_end" },
      { type: "final", text: artifact, reason: { kind: "completed" } },
    ),
    0,
    "",
  );
  assert.deepEqual(dshRead.usage, { input: 9, output: 1, cached: 2, partial: ["input", "output", "cached"] });
  const zcodeRead = zcode.read(
    JSON.stringify({
      sessionId: "offline",
      response: artifact,
      usage: { inputTokens: 20, outputTokens: 2, cacheReadTokens: 5 },
    }),
    0,
    "",
  );
  assert.deepEqual(zcodeRead.usage, { input: 20, output: 2, cached: 5 });
});

test("an omitted Codex/Claude usage receipt prevents a second 100-token task being dispatched from a 100-token pool", () => {
  for (const [adapter, usage, allow] of [
    ["codex", freshReadingUsage(codexReceipt()), false],
    ["claude", freshReadingUsage(claudeReceipt({})), false],
    ["codex", freshReadingUsage(codexReceipt({ input_tokens: 0, output_tokens: 0 })), true],
    [
      "claude",
      freshReadingUsage(
        claudeReceipt({
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        }),
      ),
      true,
    ],
  ] as [string, Usage | undefined, boolean][]) {
    const root = mkdtempSync(join(tmpdir(), "allbots-usage-budget-")),
      p = new Project(root);
    try {
      p.create(
        {
          goal: "token fixture",
          inputs: "",
          acceptance: "files",
          manager: "manager",
          entries: ["owner"],
          routes: [
            { id: "manager", app: "fixture", use: "command", pool: "manager" },
            { id: "exec", app: "fixture", use: adapter, pool: "models" },
          ],
          pools: { manager: 1, models: 2 },
          tokenBudgets: { models: { limit: 100, reserve: 100 } },
          maxConcurrent: 1,
          tasks: ["first", "second"].map((id) => ({
            id,
            goal: id,
            input: "",
            dependencies: [],
            outputs: [{ name: id + ".txt", equals: "ok" }],
            allowedRoutes: ["exec"],
          })),
        },
        { entry: "owner", actor: "owner", id: "start" },
      );
      p.receive(
        p.claim()!.run,
        { outcome: "done" },
        { tasks: ["first", "second"].map((id) => ({ id, route: "exec", reason: "fixture" })) },
      );
      const first = p.claim()!;
      assert.equal(first.task, "first");
      p.receive(first.run, { outcome: "done", usage }, { artifact: { "first.txt": "ok" } }, "started");
      assert.equal(p.state().budget.models.tokenBudget?.spent, allow ? 0 : 100);
      assert.equal(p.claim()?.task, allow ? "second" : undefined);
      assert.equal(
        p.state().approvals.some((a) => a.task === "second" && !a.decision),
        !allow,
      );
    } finally {
      p.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});
