// No current accepted file may be inferred from a guessed name, stale version, or unverified source checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { isolatedCwd } from "../worker/worktree.ts";
import {
  MemoryEvidenceError,
  evidenceIndex,
  readProjectEvidence,
  sourceEvidenceIndex,
  type MemoryReadRequest,
} from "../plugins/project-manager/memory-evidence.ts";

const owner = { entry: "owner", actor: "owner", id: "start" };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const req = (
  run: number,
  version: number,
  name: string,
  kind: "artifact" | "source" = "artifact",
): MemoryReadRequest => ({ id: "read-" + run, kind, targetTask: "task", run, version, name });
const denied = (code: string) => (e: unknown) => e instanceof MemoryEvidenceError && e.code === code;
function fixture(outputs: Config["tasks"][0]["outputs"], coding = false) {
  const area = mkdtempSync(join(tmpdir(), "project-memory-evidence-"));
  const root = join(area, "project");
  const config: Config = {
    goal: "evidence",
    inputs: "private raw chat input never included",
    acceptance: "proof",
    manager: "a",
    routes: [{ id: "a", app: "fixture", use: coding ? "antigravity" : "command", pool: "p", command: ["never-run"] }],
    pools: { p: 8 },
    entries: ["owner"],
    direct: true,
    humanAcceptance: true,
    tasks: [
      {
        id: "task",
        goal: "fixture",
        input: "private raw chat",
        outputs,
        dependencies: [],
        allowedRoutes: ["a"],
        maxCalls: 4,
      },
    ],
  };
  if (coding) {
    const repository = join(area, "repository");
    mkdirSync(repository);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repository, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(repository, "code.txt"), "base\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "base",
    );
    config.workspace = { repository, base: git("rev-parse", "HEAD"), tasks: ["task"] };
  }
  const project = new Project(root);
  project.create(config, owner);
  const close = () => {
    project.close();
    rmSync(area, { recursive: true, force: true, maxRetries: 5 });
  };
  return { area, root, project, config, close };
}

test("ordinary per-file receipts preserve exact producer, accepted revision and full content without exposing raw inputs", () => {
  const outputs = [
    { name: "a.txt", equals: "alpha" },
    { name: "b.txt", equals: "beta" },
  ];
  const f = fixture(outputs);
  try {
    const first = f.project.claim()!;
    f.project.receive(first.run, { outcome: "done" }, { artifact: { "a.txt": "alpha" } }, "started");
    f.project.control({ ...owner, id: "retry" }, "task", "retry", { route: "a", change: "complete remaining text" });
    const second = f.project.claim()!;
    f.project.receive(second.run, { outcome: "done" }, { artifact: { "b.txt": "beta" } }, "started");
    const state = f.project.state(),
      a = req(first.run, 1, "a.txt");
    assert.deepEqual(
      evidenceIndex(state, "task").map((d) => [d.name, d.run]),
      [
        ["a.txt", first.run],
        ["b.txt", second.run],
      ],
    );
    const result = readProjectEvidence(f.root, state, { ...a, expectedSha256: hash("alpha") });
    assert.deepEqual(result, {
      kind: "artifact",
      task: "task",
      run: first.run,
      version: 1,
      producerVersion: 1,
      name: "a.txt",
      text: "alpha",
      bytes: 5,
      sha256: hash("alpha"),
    });
    assert.throws(() => readProjectEvidence(f.root, state, { ...a, run: second.run }), denied("stale-run"));
    assert.throws(
      () => readProjectEvidence(f.root, state, { ...a, expectedSha256: "f".repeat(64) }),
      denied("hash-mismatch"),
    );
    assert.throws(() => readProjectEvidence(f.root, state, { ...a, name: "../project.db" }), denied("invalid-request"));
    assert.throws(() => readProjectEvidence(f.root, state, { ...a, name: "missing.txt" }), denied("not-found"));
    f.project.update({ ...owner, id: "revise" }, "task", 1, { goal: "new wording but same checks", outputs });
    const revised = f.project.state();
    assert.throws(() => readProjectEvidence(f.root, revised, a), denied("stale-version"));
    const current = readProjectEvidence(f.root, revised, { ...a, version: 2 });
    assert.equal(current.version, 2);
    assert.equal(current.producerVersion, 1);
    assert.equal(current.text, "alpha");
    const ambiguous = structuredClone(revised);
    ambiguous.attempts.push({
      ...first,
      status: "done",
      result: { outcome: "done" },
      artifact: { "a.txt": "alpha" },
      run: 88,
    });
    assert.throws(() => readProjectEvidence(f.root, ambiguous, { ...a, version: 2 }), denied("unproven-origin"));
  } finally {
    f.close();
  }
});

test("secret-like filenames and contents, raw chat payloads and oversized text are not offered or returned", () => {
  const values = {
    "credentials.txt": "safe-looking text",
    "normal.txt": "key = ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "chat.json": '{"messages":[{"role":"user","content":"private"}]}',
    "long.txt": "汉".repeat(50000),
    "ok.txt": "visible safe value",
  };
  const f = fixture(
    Object.keys(values).map((name) => ({ name, contains: [values[name as keyof typeof values].slice(0, 3)] })),
  );
  try {
    const a = f.project.claim()!;
    f.project.receive(a.run, { outcome: "done" }, { artifact: values }, "started");
    const state = f.project.state();
    for (const name of ["credentials.txt", "normal.txt", "chat.json"])
      assert.throws(() => readProjectEvidence(f.root, state, req(a.run, 1, name)), denied("secret"));
    assert.throws(() => readProjectEvidence(f.root, state, req(a.run, 1, "long.txt")), denied("oversize"));
    assert.deepEqual(
      evidenceIndex(state, "task").map((d) => d.name),
      ["ok.txt"],
    );
    assert.equal(readProjectEvidence(f.root, state, req(a.run, 1, "ok.txt")).text, values["ok.txt"]);
  } finally {
    f.close();
  }
});

test("actual coding source and artifact reads bind accepted worktree identity and fail if it drifts", () => {
  const f = fixture([{ name: "review.txt", equals: "pass" }], true);
  try {
    const a = f.project.claim()!;
    const w = f.config.workspace!;
    const cwd = isolatedCwd(w.repository, join(f.root, "runs", a.run + "-1"), w.base);
    writeFileSync(join(cwd, "code.txt"), "fresh code from accepted checkout\n");
    f.project.receive(a.run, { outcome: "done" }, { artifact: { "review.txt": "pass" } }, "started");
    const state = f.project.state();
    const name = "@source/run-" + a.run + "/change-1";
    const descriptor = sourceEvidenceIndex(f.root, state, "task").find((d) => d.name === name)!;
    assert.ok(descriptor.sha256);
    const result = readProjectEvidence(f.root, state, {
      ...req(a.run, 1, name, "source"),
      expectedSha256: descriptor.sha256,
    });
    assert.ok(result.text.includes("fresh code from accepted checkout\n"));
    assert.equal(result.sha256, hash(result.text));
    assert.equal(result.bytes, Buffer.byteLength(result.text));
    assert.ok(!result.text.includes(w.repository));
    assert.throws(
      () => readProjectEvidence(f.root, state, req(a.run, 1, w.repository, "source")),
      denied("invalid-request"),
    );
    assert.throws(() => readProjectEvidence(f.root, state, req(a.run + 1, 1, name, "source")), denied("stale-run"));
    assert.equal(readProjectEvidence(f.root, state, req(a.run, 1, "review.txt")).text, "pass");
    writeFileSync(join(cwd, "code.txt"), "new unaccepted contents");
    assert.throws(() => readProjectEvidence(f.root, state, req(a.run, 1, name, "source")), denied("source-changed"));
    assert.throws(() => readProjectEvidence(f.root, state, req(a.run, 1, "review.txt")), denied("source-changed"));
  } finally {
    f.close();
  }
});

test("a secret source path never becomes a readable change or discloses its path via the index", () => {
  const f = fixture([{ name: "review.txt", equals: "pass" }], true);
  try {
    const a = f.project.claim()!,
      w = f.config.workspace!;
    const cwd = isolatedCwd(w.repository, join(f.root, "runs", a.run + "-1"), w.base);
    // A staged secret path renamed to an innocuous name must remain sensitive, even if its content has no token pattern.
    writeFileSync(join(cwd, ".env"), "opaque confidential content");
    execFileSync("git", ["-C", cwd, "add", ".env"], { stdio: "ignore" });
    renameSync(join(cwd, ".env"), join(cwd, "public.txt"));
    writeFileSync(join(cwd, "code.txt"), "nonsecret edited code\n");
    f.project.receive(a.run, { outcome: "done" }, { artifact: { "review.txt": "pass" } }, "started");
    const state = f.project.state(),
      prefix = "@source/run-" + a.run;
    assert.deepEqual(
      sourceEvidenceIndex(f.root, state, "task").map((d) => d.name),
      [prefix + "/change-2"],
    );
    assert.throws(
      () => readProjectEvidence(f.root, state, req(a.run, 1, prefix + "/change-1", "source")),
      denied("secret"),
    );
    assert.throws(
      () => readProjectEvidence(f.root, state, req(a.run, 1, prefix + "/change-3", "source")),
      denied("secret"),
    );
    assert.throws(() => readProjectEvidence(f.root, state, req(a.run, 1, prefix, "source")), denied("secret"));
    assert.ok(
      readProjectEvidence(f.root, state, req(a.run, 1, prefix + "/change-2", "source")).text.includes(
        "nonsecret edited code",
      ),
    );
  } finally {
    f.close();
  }
});
