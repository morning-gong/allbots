// A final human acceptance applies to the currently completed review, never to a future replacement review.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Project, type Config, type Source } from "../plugins/project-manager/project.ts";

const owner = (id: string): Source => ({ entry: "owner", actor: "fixture-owner", id });
const content = "Verified unchanged artifact";
const done = { outcome: "done" } as const;

test("changing manager after a passing review invalidates the old human acceptance and requires renewed approval", () => {
  for (const dedicated of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), "manager-review-approval-"));
    const p = new Project(root);
    try {
      const routes = ["manager", "replacement", "executor", ...(dedicated ? ["qa"] : [])].map((id) => ({
        id,
        app: "Offline fixture " + id,
        use: "command",
        command: ["never-run-fake-provider"],
        pool: id,
      }));
      const config: Config = {
        goal: "Deliver",
        inputs: "",
        acceptance: "Review and approve current output",
        manager: "manager",
        routes,
        pools: Object.fromEntries(routes.map((r) => [r.pool, 4])),
        entries: ["owner"],
        finalReview: true,
        humanAcceptance: true,
        ...(dedicated && { reviewRoute: "qa" }),
        tasks: [
          {
            id: "task",
            goal: "Produce artifact",
            input: "",
            outputs: [{ name: "result.txt", equals: content }],
            dependencies: [],
            allowedRoutes: ["executor"],
            maxCalls: 1,
          },
        ],
      };
      p.create(config, owner("start"));
      const plan = p.claim()!;
      assert.equal(plan.task, "@plan");
      p.receive(
        plan.run,
        done,
        { tasks: [{ id: "task", route: "executor", reason: "Only registered producer" }], report: "Plan" },
        "started",
      );
      const work = p.claim()!;
      assert.equal(work.task, "task");
      p.receive(work.run, done, { artifact: { "result.txt": content } }, "started");
      const first = p.claim()!;
      assert.equal(first.task, "@review");
      assert.equal(first.route.id, dedicated ? "qa" : "manager");
      const review = {
        pass: true,
        report: "Current artifact verified",
        evidence: [{ file: "result.txt", quote: content }],
      };
      p.receive(first.run, done, review, "started");
      assert.equal(p.state().status, "awaiting-acceptance");
      const old = p.state().approvals.find((a) => a.kind === "acceptance" && !a.decision)!;
      assert.ok(old);
      p.changeManager(
        owner("manager-change"),
        "replacement",
        "Use the registered replacement manager and repeat review",
      );
      const afterChange = p.state();
      let oldRejected = false;
      try {
        p.decide(owner("stale-human-acceptance"), old.id, "accept");
      } catch {
        oldRejected = true;
      }
      const second = p.claim()!;
      assert.equal(second.task, "@review");
      assert.notEqual(second.run, first.run);
      assert.equal(second.route.id, dedicated ? "qa" : "replacement");
      p.receive(second.run, done, review, "started");
      const afterReview = p.state();
      // Drain the complete replacement review before asserting, proving an old approval could otherwise
      // silently carry through the new result and deliver without another human decision.
      assert.deepEqual(
        [oldRejected, afterChange.approvals.find((a) => a.id === old.id)?.decision, afterReview.status],
        [true, "superseded", "awaiting-acceptance"],
      );
      assert.equal(afterReview.delivery, undefined);
      assert.notEqual(afterReview.confirmed, true);
      const fresh = afterReview.approvals.find((a) => a.kind === "acceptance" && !a.decision)!;
      assert.ok(fresh && fresh.id !== old.id);
      p.decide(owner("new-human-acceptance"), fresh.id, "accept");
      p.decide(owner("new-human-acceptance"), fresh.id, "accept");
      assert.equal(p.state().status, "accepted");
      assert.deepEqual(p.state().delivery, { "result.txt": content });
      assert.equal(p.state().attempts.length, 4);
      assert.equal(p.state().attempts.filter((a) => a.task === "task").length, 1);
      assert.equal(p.state().budget.executor.spent, 1);
      assert.equal(p.state().budget.executor.reserved, 0);
    } finally {
      p.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});
