// An owner-run validation is tied to the actual checkout and exact source bytes, not a claimed test result.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  runCodeValidation,
  renderValidationEvidence,
  verifyCodeValidation,
  type CodeValidationRequest,
} from "../plugins/project-manager/code-validation.ts";

const sources = {
  ".gitattributes": "data.txt filter=allbots-validation-tripwire\n",
  "green.mjs": 'console.log("actual stdout"); console.error("actual stderr");',
  "red.mjs": 'console.error("test failed"); process.exitCode=7;',
  "timeout.mjs": "setInterval(()=>{},100);",
  "overflow.mjs": 'process.stdout.write("x".repeat(3*1024*1024));',
  "data.txt": "committed source",
  "mutate.mjs": 'import {writeFileSync} from "node:fs"; writeFileSync("data.txt","changed");',
  "restore.mjs":
    'import {readFileSync,writeFileSync} from "node:fs"; const b=readFileSync("data.txt"); writeFileSync("data.txt","transient"); await new Promise(r=>setTimeout(r,40)); writeFileSync("data.txt",b);',
  "fixture.test.mjs":
    'import {test} from "node:test"; import assert from "node:assert/strict"; test("real check",()=>assert.equal(2+2,4));',
};
async function fixture(run: (request: CodeValidationRequest) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "code-validation-"));
  const repo = join(root, "repo");
  const checkout = join(root, "integration");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  try {
    git("init");
    for (const [name, body] of Object.entries(sources)) writeFileSync(join(repo, name), body);
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "core.hooksPath=" + join(root, "no-hooks"),
      "commit",
      "-m",
      "fixture",
    );
    const baseline = git("rev-parse", "HEAD");
    git("worktree", "add", "-b", "integration", checkout, baseline);
    const integratedGit = (...args: string[]) =>
      execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
    writeFileSync(join(checkout, "data.txt"), "merged integration source");
    integratedGit("add", "data.txt");
    integratedGit(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "core.hooksPath=" + join(root, "no-hooks"),
      "commit",
      "-m",
      "integration changes",
    );
    await run({
      repository: repo,
      checkout,
      baseline,
      expectedHead: integratedGit("rev-parse", "HEAD"),
      evidenceDir: join(root, "evidence"),
      argv: ["green.mjs", "example-private-option"],
      timeoutMs: 5000,
    });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}
test("actual success has complete immutable logs and verification fails after evidence or tracked files change", async () => {
  await fixture(async (req) => {
    const record = await runCodeValidation(req);
    assert.equal(record.passed, true, record.reason ?? "Validation did not pass");
    assert.equal(record.exitCode, 0);
    const proof = verifyCodeValidation(req.evidenceDir, record.id, req);
    assert.ok(proof);
    assert.match(proof.stdout, /actual stdout/);
    assert.match(proof.stderr, /actual stderr/);
    assert.match(proof.diff, /\+merged integration source/);
    assert.match(renderValidationEvidence(proof)["integration.diff"], /\+merged integration source/);
    const visible = renderValidationEvidence(proof)["integration-validation.json"];
    assert.ok(record.argv.includes("example-private-option"));
    assert.ok(
      !visible.includes("example-private-option") && !visible.includes("checkout") && !visible.includes("repository"),
    );
    assert.equal(proof.record.sourceSha256, record.sourceSha256);
    assert.equal(verifyCodeValidation(req.evidenceDir, record.id, { ...req, argv: ["red.mjs"] }), undefined);
    const data = join(req.checkout, "data.txt");
    const original = readFileSync(data);
    writeFileSync(data, "new source");
    assert.equal(verifyCodeValidation(req.evidenceDir, record.id, req), undefined);
    writeFileSync(data, original);
    writeFileSync(join(req.evidenceDir, record.id, "stdout.log"), "model claimed success");
    assert.equal(verifyCodeValidation(req.evidenceDir, record.id, req), undefined);
  });
});
test("failed, timed-out, overflowed, permanently and transiently mutated validation never become accepted proof", async () => {
  await fixture(async (req) => {
    for (const [file, timeout] of [
      ["red.mjs", 5000],
      ["timeout.mjs", 100],
      ["overflow.mjs", 5000],
      ["restore.mjs", 5000],
      ["mutate.mjs", 5000],
    ] as const) {
      const record = await runCodeValidation({ ...req, argv: [file], timeoutMs: timeout });
      assert.equal(record.passed, false, file);
      assert.equal(verifyCodeValidation(req.evidenceDir, record.id, req), undefined, file);
      if (file === "red.mjs") assert.equal(record.exitCode, 7);
      if (file === "overflow.mjs") assert.match(record.reason ?? "", /output/i);
      if (file === "timeout.mjs") assert.match(record.reason ?? "", /timeout/i);
    }
  });
});
test("source identity and exact Node command are checked before any user code runs", async () => {
  await fixture(async (req) => {
    for (const invalid of [
      { ...req, checkout: req.repository },
      { ...req, expectedHead: "f".repeat(40) },
      { ...req, forbiddenCheckouts: [req.checkout] },
      { ...req, argv: ["-e", "process.exit(0)"] },
      { ...req, argv: ["--test"] },
      { ...req, argv: ["../repo/green.mjs"] },
      { ...req, argv: ["not-tracked.mjs"] },
    ])
      await assert.rejects(runCodeValidation(invalid));
    const testReq = { ...req, argv: ["--test", "fixture.test.mjs"] };
    const record = await runCodeValidation(testReq);
    assert.equal(record.passed, true, record.reason ?? "Validation did not pass");
    const proof = verifyCodeValidation(req.evidenceDir, record.id, testReq);
    assert.ok(proof);
    assert.match(proof.stdout + proof.stderr, /real check/);
    // A clean-looking status from an assume-unchanged index must not bypass exact Git blob checks.
    execFileSync("git", ["-C", req.checkout, "update-index", "--assume-unchanged", "data.txt"]);
    writeFileSync(join(req.checkout, "data.txt"), "hidden local modification");
    await assert.rejects(runCodeValidation(req), /Git blob/);
  });
});

test("integration proof ignores Git replacement objects and never invokes an automatic clean filter", async () => {
  await fixture(async (req) => {
    const git = (...args: string[]) => execFileSync("git", ["-C", req.checkout, ...args], { encoding: "utf8" }).trim();
    git("config", "--local", "filter.allbots-validation-tripwire.clean", "nonexistent-allbots-clean-tripwire");
    git("config", "--local", "filter.allbots-validation-tripwire.required", "true");
    // A real status query could invoke this driver. The direct tree/index/blob check needs no filter.
    const data = join(req.checkout, "data.txt");
    writeFileSync(data, readFileSync(data));
    const before = await runCodeValidation(req);
    assert.equal(before.passed, true, before.reason ?? "Clean source with a configured filter should validate");
    assert.ok(verifyCodeValidation(req.evidenceDir, before.id, req));
    // Remove the filter so the replace-object attack is independently observable.
    git("config", "--local", "--remove-section", "filter.allbots-validation-tripwire");

    // Construct a replacement commit with the same legitimate parent but unapproved source.
    // The index is set to its tree while the checkout HEAD still names the approved commit.
    writeFileSync(data, "unapproved replacement");
    const oid = execFileSync("git", ["-C", req.checkout, "hash-object", "-w", "--no-filters", "data.txt"], {
      encoding: "utf8",
    }).trim();
    git("update-index", "--cacheinfo", "100644," + oid + ",data.txt");
    const replacedTree = git("write-tree");
    const fake = git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      replacedTree,
      "-p",
      req.baseline,
      "-m",
      "replacement",
    );
    git("replace", req.expectedHead, fake);
    assert.equal(git("rev-parse", "HEAD"), req.expectedHead);
    assert.equal(git("rev-parse", "HEAD^{tree}"), replacedTree);
    assert.equal(git("status", "--porcelain"), "");
    await assert.rejects(runCodeValidation(req), /approved Git tree/);
    assert.equal(verifyCodeValidation(req.evidenceDir, before.id, req), undefined);
  });
});

test("owner validation refuses a physically shared tracked source even when Git bytes and HEAD are unchanged", async () => {
  await fixture(async (req) => {
    const before = await runCodeValidation(req);
    assert.equal(before.passed, true);
    assert.ok(verifyCodeValidation(req.evidenceDir, before.id, req));
    // Replace an unchanged tracked script with a hard link to the original owner checkout. Both
    // paths still contain the approved Git blob, but an integration write would now mutate the owner.
    const original = join(req.repository, "green.mjs");
    const shared = join(req.checkout, "green.mjs");
    const bytes = readFileSync(original);
    unlinkSync(shared);
    linkSync(original, shared);
    assert.ok(lstatSync(shared).nlink > 1);
    assert.deepEqual(readFileSync(shared), bytes);
    assert.equal(verifyCodeValidation(req.evidenceDir, before.id, req), undefined);
    await assert.rejects(runCodeValidation(req), /hard.link|shared|regular file/i);
    assert.deepEqual(readFileSync(original), bytes);
  });
});

test("a validation proof cannot point at a hard-linked log outside its private evidence directory", async () => {
  await fixture(async (req) => {
    const before = await runCodeValidation(req);
    assert.equal(before.passed, true);
    const log = join(req.evidenceDir, before.id, "stdout.log");
    const aliased = join(req.evidenceDir, "outside-record.log");
    writeFileSync(aliased, readFileSync(log));
    unlinkSync(log);
    linkSync(aliased, log);
    assert.ok(lstatSync(log).nlink > 1);
    assert.equal(verifyCodeValidation(req.evidenceDir, before.id, req), undefined);
  });
});
