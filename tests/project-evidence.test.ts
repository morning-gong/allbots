// A missing receipt must not cause a replay; an index must still locate every named source when the prompt is full.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { test } from "node:test";
import { stageContext } from "../plugins/project-manager/context.ts";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

const cfg: Config = {
  goal: "recover exactly once",
  inputs: "",
  acceptance: "recorded",
  manager: "fixture",
  routes: [{ id: "fixture", app: "Test", use: "command", pool: "p", command: [process.execPath, "--version"] }],
  pools: { p: 3 },
  entries: ["owner"],
  direct: true,
  tasks: [{ id: "one", goal: "write", input: "", dependencies: [], outputs: [{ name: "one.txt", equals: "ok" }] }],
};

async function recoverFixture(stdout: string, exit?: string) {
  const root = mkdtempSync(join(tmpdir(), "evidence-"));
  const project = new Project(root);
  const runner = scheduler(project, root);
  try {
    project.create(cfg, { entry: "owner", actor: "owner", id: "start" });
    const run = project.claim()!.run;
    const dir = join(root, "runs", run + "-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "stdout-1.log"), stdout);
    if (exit !== undefined) writeFileSync(join(dir, "exit-1"), exit);
    await runner.tick();
    await runner.tick();
    assert.equal(project.claim(), undefined);
    const s = project.state();
    assert.equal(s.attempts.length, 1);
    return { attempt: s.attempts[0], budget: s.budget.p, delivery: s.delivery };
  } finally {
    runner.close();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
}
const large = "x".repeat(2 * 1024 * 1024 + 1);

test("a nonzero exit settles even an oversized log once, while zero or missing proof cannot replay it", async () => {
  const bad = await recoverFixture(large, "17\n");
  assert.equal(bad.attempt.status, "done");
  assert.equal(bad.attempt.result?.outcome, "failed");
  assert.match(bad.attempt.result?.error ?? "", /17/);
  assert.deepEqual([bad.budget.spent, bad.budget.reserved], [1, 0]);
  for (const [stdout, exit] of [
    [large, "0"],
    [large, undefined],
    ["partial response", "0"],
    ["{}", "0"],
    ["", "invalid"],
  ] as const) {
    const pending = await recoverFixture(stdout, exit);
    assert.equal(pending.attempt.status, "unknown");
    assert.deepEqual([pending.budget.spent, pending.budget.reserved], [0, 1]);
  }
  const good = await recoverFixture(JSON.stringify({ artifact: { "one.txt": "ok" } }), "0");
  assert.equal(good.attempt.result?.outcome, "done");
  assert.equal(good.delivery?.["one.txt"], "ok");
  assert.deepEqual([good.budget.spent, good.budget.reserved], [1, 0]);
});

type Ref = { path: string; sha256: string; firstKey: string; lastKey: string };
type Row = {
  key: string;
  kind: string;
  value?: unknown;
  file?: { path: string; sha256: string; sections: { heading: string; line: number }[] };
};
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("a wide project gets a bounded, portable manifest tree rather than a single flattened JSON artifact", () => {
  const root = mkdtempSync(join(tmpdir(), "manifest-"));
  try {
    const inputs = Object.fromEntries(
      Array.from({ length: 140 }, (_, i) => ["part-" + String(i).padStart(3, "0"), "facts ".repeat(250) + i]),
    );
    const long = "# Intro\n" + "字".repeat(8100) + "\n# Evidence\n唯一的末尾🥝";
    const input = { artifacts: inputs, "a/b~c": [long, null, {}, []] };
    const one = stageContext(join(root, "one"), input);
    const two = stageContext(join(root, "two"), input);
    assert.ok(JSON.stringify(one).length < 12_000);
    assert.equal(one.files.length, 1);
    const top = one.files[0];
    assert.match(top.path, /\.json$/);
    assert.equal(top.sha256, two.files[0].sha256);
    const rows = new Map<string, Row>();
    let directories = 0;
    function visit(path: string, sha: string): string[] {
      const body = readFileSync(path);
      assert.equal(hash(body), sha);
      const page = JSON.parse(body.toString("utf8"));
      if (page.pages) {
        directories++;
        return (page.pages as Ref[]).flatMap((child) => {
          assert.ok(!isAbsolute(child.path));
          const keys = visit(join(dirname(path), child.path), child.sha256);
          assert.equal(keys[0], child.firstKey);
          assert.equal(keys.at(-1), child.lastKey);
          return keys;
        });
      }
      return (page.entries as Row[]).map((row) => {
        assert.ok(!rows.has(row.key));
        rows.set(row.key, row);
        return row.key;
      });
    }
    visit(top.path, top.sha256);
    assert.ok(directories >= 2);
    for (const [name, value] of Object.entries(inputs)) assert.equal(rows.get("/artifacts/" + name)?.value, value);
    const item = rows.get("/a~1b~0c/0")!.file!;
    assert.ok(!isAbsolute(item.path));
    const bytes = readFileSync(join(dirname(top.path), item.path));
    assert.equal(hash(bytes), item.sha256);
    assert.equal(bytes.toString("utf8"), long);
    assert.deepEqual(item.sections.at(-1), { heading: "Evidence", line: 3 });
    assert.equal(rows.get("/a~1b~0c/1")?.value, null);
    assert.equal(rows.get("/a~1b~0c/2")?.kind, "object");
    assert.equal(rows.get("/a~1b~0c/3")?.kind, "array");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the scheduler sends a paged index through the actual final-review job and can deliver a referenced tail", async () => {
  const root = mkdtempSync(join(tmpdir(), "manifest-review-"));
  const project = new Project(root);
  const runner = scheduler(project, root);
  try {
    // The adapter invokes "node exec ..."; this is a local fixture, not a vendor CLI.
    const cwd = join(root, "workspace", "run-2");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      join(cwd, "exec"),
      [
        'const {readFileSync} = require("node:fs");',
        'const {dirname,join} = require("node:path");',
        'const index = JSON.parse(process.argv.at(-1).split("\\n").at(-1));',
        'const top = index.files[0].path, dir = dirname(top), key = "/artifacts/tail.txt";',
        'let page = JSON.parse(readFileSync(top,"utf8"));',
        'if (page.format !== "allbots-context-v1") throw Error("expected paged index");',
        'while (page.pages) { const p=page.pages.find(p=>p.firstKey<=key && key<=p.lastKey); page=JSON.parse(readFileSync(join(dir,p.path),"utf8")); }',
        "const row = page.entries.find(r=>r.key===key);",
        'const last = readFileSync(join(dir,row.file.path),"utf8").split("\\n").at(-1);',
        'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify({pass:last==="TAIL-OK",report:last})}}));',
        'console.log(JSON.stringify({type:"turn.completed"}));',
      ].join("\n"),
    );
    const files: Record<string, string> = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => ["out" + i + ".txt", "fact ".repeat(220) + i]),
    );
    files["tail.txt"] = "fact ".repeat(2000) + "\nTAIL-OK";
    project.create(
      {
        ...cfg,
        finalReview: true,
        routes: [{ id: "fixture", app: "Local fixture", use: "codex", program: process.execPath, pool: "p" }],
        tasks: [{ ...cfg.tasks[0], outputs: Object.keys(files).map((name) => ({ name, contains: ["fact"] })) }],
      },
      { entry: "owner", actor: "owner", id: "start" },
    );
    const work = project.claim()!;
    project.receive(work.run, { outcome: "done" }, { artifact: files }, "started");
    const end = Date.now() + 15_000;
    do {
      await runner.tick();
      if (project.state().attempts[1]?.status === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    } while (Date.now() < end);
    const s = project.state();
    assert.equal(s.attempts.length, 2);
    assert.equal(s.attempts[1].task, "@review");
    assert.equal(s.attempts[1].report, "TAIL-OK", s.attempts[1].result?.error ?? "Missing indexed tail");
    assert.equal(s.status, "accepted");
  } finally {
    runner.close();
    project.close();
    // The Windows supervisor can briefly retain its cwd after publishing the exit marker.
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
