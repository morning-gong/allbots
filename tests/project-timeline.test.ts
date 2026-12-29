import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Project } from "../plugins/project-manager/project.ts";

test("CLI timeline reads persisted runs and open approvals without mutating state or exposing payloads", () => {
  const home = mkdtempSync(join(tmpdir(), "autoloop-timeline-"));
  const root = join(home, "projects", "sample");
  const secret = "PRIVATE_EVIDENCE_CANARY";
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        join(import.meta.dirname, "../bin/agent-autoloop.ts"),
        "project",
        ...args,
      ],
      { encoding: "utf8", env: { ...process.env, AGENT_AUTOLOOP_HOME: home } },
    );
  const project = new Project(root);
  try {
    const source = { entry: "owner", actor: secret, id: "start" };
    project.create(
      {
        goal: secret,
        inputs: secret,
        acceptance: secret,
        entries: ["owner"],
        manager: "fixture",
        routes: [
          { id: "fixture", app: secret, use: "command", program: join(home, secret), command: [secret], pool: "p" },
        ],
        pools: { p: 20 },
        tasks: [
          { id: "up", goal: secret, input: secret, dependencies: [], outputs: [{ name: "up.txt", equals: secret }] },
          {
            id: "down",
            goal: secret,
            input: secret,
            dependencies: ["up"],
            outputs: [{ name: "down.txt", equals: secret }],
          },
          {
            id: "bad",
            goal: secret,
            input: secret,
            dependencies: [],
            maxCalls: 1,
            outputs: [{ name: "bad.txt", equals: secret }],
          },
          {
            id: "side",
            goal: secret,
            input: secret,
            dependencies: [],
            outputs: [{ name: "side.txt", equals: secret }],
          },
        ],
      },
      source,
    );
    const plan = project.claim()!;
    project.receive(
      plan.run,
      { outcome: "done", session: secret },
      { tasks: ["up", "down", "bad", "side"].map((id) => ({ id, route: "fixture", reason: secret })), report: secret },
    );
    const up = project.claim()!;
    assert.equal(up.task, "up");
    project.receive(up.run, { outcome: "done", session: secret }, { artifact: { "up.txt": secret } }, "started");
    const down = project.claim()!;
    assert.equal(down.task, "down");
    project.recover([]);
    const bad = project.claim()!;
    assert.equal(bad.task, "bad");
    project.receive(bad.run, { outcome: "failed", error: secret }, undefined, "started");
    const side = project.claim()!;
    assert.equal(side.task, "side");
    project.ask({ ...source, id: secret }, secret);
    const ask = project.claim()!;
    assert.match(ask.task, /^@ask:/);
    project.receive(ask.run, { outcome: "done", session: secret }, { report: secret });
    const before = project.state();
    const response = cli("timeline", "sample");
    assert.equal(response.status, 0, response.stderr);
    assert.ok(!response.stdout.includes(secret));
    assert.ok(!response.stdout.includes(home));
    const timeline = JSON.parse(response.stdout);
    assert.equal(timeline.view, "persisted-attempts");
    assert.deepEqual(
      timeline.attempts.map((a: { run: number }) => a.run),
      [1, 2, 3, 4, 5, 6],
    );
    assert.equal(timeline.attempts[1].outcome, "done");
    assert.deepEqual(timeline.attempts[2].dependencyVersions, { up: 1 });
    assert.equal(timeline.attempts[2].status, "unknown");
    assert.match(timeline.attempts[2].nextAction, /reconcile/);
    assert.equal(timeline.attempts[2].outcome, undefined);
    assert.equal(timeline.attempts[3].outcome, "failed");
    assert.equal(timeline.attempts[4].status, "reserved");
    assert.match(timeline.attempts[4].nextAction, /not proof/);
    assert.equal(timeline.attempts[5].task, "@ask");
    assert.equal(timeline.approvals.length, 1);
    assert.equal(timeline.approvals[0].task, "bad");
    assert.equal(timeline.approvals[0].kind, "quality");
    assert.deepEqual(project.state(), before);
    assert.notEqual(cli("timeline", "missing").status, 0);
    assert.equal(existsSync(join(home, "projects", "missing")), false);
    assert.notEqual(cli("timeline", "../invalid").status, 0);
  } finally {
    project.close();
    rmSync(home, { recursive: true, force: true });
  }
});
