// Source evidence must bind actual repository content, not just an executor's textual receipt.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import {
  captureSourceEvidence,
  verifySourceEvidence,
  sourceReviewFiles,
} from "../plugins/project-manager/source-evidence.ts";
import { isolatedCwd } from "../worker/worktree.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function setup() {
  const area = mkdtempSync(join(tmpdir(), "source-evidence-"));
  const repository = join(area, "repo");
  const root = join(area, "project");
  mkdirSync(repository);
  mkdirSync(root);
  git(repository, "init", "-q");
  git(repository, "config", "core.autocrlf", "false");
  const commit = (cwd: string) =>
    git(
      cwd,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "fixture",
    );
  const old = {
    "edit.txt": "base\n",
    "delete.txt": "remove me\n",
    "rename.txt": "same name change\n",
    ".gitignore": "ignored.tmp\n",
  };
  for (const [name, body] of Object.entries(old)) writeFileSync(join(repository, name), body);
  git(repository, "add", ".");
  commit(repository);
  const base = git(repository, "rev-parse", "HEAD");
  const workspace = { repository, base, tasks: ["code"] };
  const attempt = { run: 1, task: "code", version: 2 };
  const runDir = join(root, "runs", "1-1");
  const create = () => isolatedCwd(repository, runDir, base);
  return { area, root, repository, base, workspace, attempt, create, commit };
}

test("captures committed, staged, working, deleted, renamed and untracked UTF-8 text and invalidates changed evidence", () => {
  const f = setup();
  try {
    const cwd = f.create();
    writeFileSync(join(cwd, "edit.txt"), "committed\n");
    git(cwd, "add", "edit.txt");
    f.commit(cwd);
    writeFileSync(join(cwd, "edit.txt"), "staged\n");
    git(cwd, "add", "edit.txt");
    writeFileSync(join(cwd, "edit.txt"), "working\n");
    rmSync(join(cwd, "delete.txt"));
    renameSync(join(cwd, "rename.txt"), join(cwd, "renamed.txt"));
    git(cwd, "add", "-A");
    writeFileSync(join(cwd, "edit.txt"), "working\n"); // Re-establish distinct unstaged and staged content below.
    writeFileSync(join(cwd, "edit.txt"), "staged\n");
    git(cwd, "add", "edit.txt");
    writeFileSync(join(cwd, "edit.txt"), "working\n");
    const long = "# 中文\n" + "完整正文".repeat(5000) + "\n真实末尾\t证据";
    writeFileSync(join(cwd, "新文件.txt"), long);
    writeFileSync(join(cwd, "ignored.tmp"), "ignored");
    const a = captureSourceEvidence(f.root, f.workspace, f.attempt);
    assert.equal(a.base, f.base);
    assert.equal(a.head, git(cwd, "rev-parse", "HEAD"));
    assert.equal(a.version, 2);
    assert.equal(a.run, 1);
    assert.equal(a.task, "code");
    const byPath = Object.fromEntries(a.changes.map((c) => [c.path, c]));
    assert.deepEqual(
      ["edit.txt", "delete.txt", "rename.txt", "renamed.txt", "新文件.txt"].sort(),
      Object.keys(byPath).sort(),
    );
    assert.equal(byPath["edit.txt"].base?.text, "base\n");
    assert.equal(byPath["edit.txt"].head?.text, "committed\n");
    assert.equal(byPath["edit.txt"].index?.text, "staged\n");
    assert.equal(byPath["edit.txt"].working?.text, "working\n");
    assert.equal(byPath["delete.txt"].working, null);
    assert.equal(byPath["新文件.txt"].working?.text, long);
    assert.ok(a.renames.some((r) => r.from === "rename.txt" && r.to === "renamed.txt"));
    assert.ok(Object.values(sourceReviewFiles(a)).some((t) => t.includes(long)));
    assert.ok(!JSON.stringify(a).includes(f.repository));
    assert.equal(verifySourceEvidence(f.root, f.workspace, f.attempt, a.sha256), true);
    writeFileSync(join(cwd, "edit.txt"), "different\n");
    assert.equal(verifySourceEvidence(f.root, f.workspace, f.attempt, a.sha256), false);
    assert.equal(readFileSync(join(f.repository, "edit.txt"), "utf8"), "base\n");
  } finally {
    rmSync(f.area, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("refuses missing and wrong-branch worktrees instead of creating them", () => {
  const f = setup();
  try {
    assert.throws(() => captureSourceEvidence(f.root, f.workspace, f.attempt));
    assert.equal(verifySourceEvidence(f.root, f.workspace, f.attempt, "0".repeat(64)), false);
    const cwd = f.create();
    assert.equal(captureSourceEvidence(f.root, f.workspace, f.attempt).changes.length, 0);
    assert.ok(
      Object.values(sourceReviewFiles(captureSourceEvidence(f.root, f.workspace, f.attempt))).some((t) =>
        /no.*changes/i.test(t),
      ),
    );
    git(cwd, "switch", "-c", "wrong");
    assert.throws(() => captureSourceEvidence(f.root, f.workspace, f.attempt));
    assert.throws(() => captureSourceEvidence(f.root, f.workspace, { ...f.attempt, task: "other" }));
  } finally {
    rmSync(f.area, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("binary, oversized or escaping source files fail closed", () => {
  const f = setup();
  try {
    const cwd = f.create();
    const path = join(cwd, "edit.txt");
    writeFileSync(path, Buffer.from([0, 255, 1]));
    assert.throws(() => captureSourceEvidence(f.root, f.workspace, f.attempt), /UTF-8|binary/i);
    writeFileSync(path, "x".repeat(1024 * 1024));
    assert.throws(() => captureSourceEvidence(f.root, f.workspace, f.attempt), /limit/i);
    rmSync(path);
    try {
      symlinkSync(join(f.repository, "edit.txt"), path, "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    assert.throws(() => captureSourceEvidence(f.root, f.workspace, f.attempt), /symbolic|link/i);
  } finally {
    rmSync(f.area, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("source evidence does not execute repository filters and rejects submodules and forged Git metadata", () => {
  const f = setup();
  try {
    const cwd = f.create();
    // Configure an actual executable clean filter which would create a marker if a diff/status command invoked it.
    const script = join(f.area, "filter.mjs");
    const marker = join(f.area, "executed");
    writeFileSync(
      script,
      `import {writeFileSync} from "node:fs"; writeFileSync(${"$"}{JSON.stringify(marker)},"bad"); process.stdin.pipe(process.stdout);`,
    );
    writeFileSync(join(cwd, ".gitattributes"), "edit.txt filter=trap\n");
    git(cwd, "config", "filter.trap.clean", `"${"$"}{process.execPath}" "${"$"}{script}"`);
    writeFileSync(join(cwd, "edit.txt"), "changed without filter\n");
    assert.equal(
      captureSourceEvidence(f.root, f.workspace, f.attempt).changes.find((c) => c.path === "edit.txt")?.working?.text,
      "changed without filter\n",
    );
    assert.throws(() => readFileSync(marker), /ENOENT/);
    git(cwd, "update-index", "--add", "--cacheinfo", "160000," + f.base + ",module");
    assert.throws(() => captureSourceEvidence(f.root, f.workspace, f.attempt), /submodule/i);
    // Rename first: Git marks .git hidden on Windows, where overwriting a hidden file with CREATE_ALWAYS fails.
    // A linked metadata replacement must fail instead of accepting another repository with similar files.
    renameSync(join(cwd, ".git"), join(cwd, "dot-git-original"));
    writeFileSync(join(cwd, ".git"), "gitdir: " + join(f.repository, ".git") + "\n");
    assert.throws(() => captureSourceEvidence(f.root, f.workspace, f.attempt), /metadata|registered/);
  } finally {
    rmSync(f.area, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a concurrently mutating checkout cannot establish stable evidence", async () => {
  const f = setup();
  const cwd = f.create();
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    `
    const { workerData } = require("node:worker_threads");
    const { writeFileSync } = require("node:fs");
    const signal = new Int32Array(workerData.signal);
    for(let n=1;;n++){
      writeFileSync(workerData.path,String(n).padStart(12,"0"));
      Atomics.add(signal,0,1);
      Atomics.notify(signal,0);
      Atomics.wait(signal,0,Atomics.load(signal,0),5);
    }
  `,
    { eval: true, workerData: { path: join(cwd, "edit.txt"), signal: signal.buffer } },
  );
  try {
    if (!Atomics.load(signal, 0)) Atomics.wait(signal, 0, 0, 5000);
    assert.ok(Atomics.load(signal, 0) > 0, "fixture did not begin mutating");
    assert.throws(() => captureSourceEvidence(f.root, f.workspace, f.attempt), /changed/i);
  } finally {
    await worker.terminate();
    rmSync(f.area, { recursive: true, force: true, maxRetries: 5 });
  }
});
