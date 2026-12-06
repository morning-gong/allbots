// A chat or CLI can resume structured intake, and a prepared proposal never starts model work by itself.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("draft exposes the questionnaire and requires confirmation of the current proposal", () => {
  const home = mkdtempSync(join(tmpdir(), "autoloop-intake-"));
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
  const configFile = join(home, "config.json");
  try {
    const created = cli("draft", "sample", "codex");
    assert.equal(created.status, 0, created.stderr);
    const draft = JSON.parse(created.stdout);
    assert.equal(draft.status, "awaiting-answers");
    assert.deepEqual(
      draft.questions.map((item: { id: string }) => item.id),
      ["goal", "acceptance", "manager", "budget"],
    );
    const answer = join(home, "answer.txt");
    writeFileSync(answer, "User supplied answer");
    const first = JSON.parse(cli("answer", "sample", "goal", answer).stdout);
    assert.equal(first.answers.goal.text, "User supplied answer");
    assert.deepEqual(
      JSON.parse(cli("status", "sample").stdout).questions.map((item: { id: string }) => item.id),
      ["acceptance", "manager", "budget"],
    );
    for (const question of ["acceptance", "manager", "budget"])
      assert.equal(cli("answer", "sample", question, answer).status, 0);
    const config = JSON.parse(
      readFileSync(join(import.meta.dirname, "../skills/project-manager/example.json"), "utf8"),
    );
    writeFileSync(configFile, JSON.stringify(config));
    const proposal = JSON.parse(cli("prepare", "sample", configFile).stdout);
    assert.equal(proposal.status, "awaiting-confirmation");
    config.goal += " Revised by user.";
    writeFileSync(configFile, JSON.stringify(config));
    const newer = JSON.parse(cli("prepare", "sample", configFile).stdout);
    assert.notEqual(proposal.revision, newer.revision);
    assert.deepEqual(newer.changes, [
      {
        field: "goal",
        before: proposal.changes.find((item: { field: string }) => item.field === "goal").after,
        after: config.goal,
      },
    ]);
    assert.match(cli("confirm", "sample", proposal.revision).stderr, /确认编号/);
    writeFileSync(answer, "New authorized budget");
    assert.equal(cli("answer", "sample", "budget", answer).status, 0);
    assert.match(cli("confirm", "sample", newer.revision).stderr, /确认编号/);
    const changedAnswer = JSON.parse(cli("prepare", "sample", configFile).stdout);
    assert.deepEqual(changedAnswer.changes, [
      { field: "answers.budget", before: "User supplied answer", after: "New authorized budget" },
    ]);
    assert.match(cli("start", "sample", configFile, "codex").stderr, /confirm/);
    assert.match(cli("run", "sample").stderr, /确认/);
    assert.equal(existsSync(join(home, "projects", "sample", "project.db")), false);
    assert.equal(JSON.parse(cli("status", "sample").stdout).revision, changedAnswer.revision);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
