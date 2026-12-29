import { createHash } from "node:crypto";
import { join } from "node:path";
import { worktreeLocation } from "../../worker/worktree.ts";
import type { Attempt, Config, Task } from "./project.ts";
import { captureSourceEvidence, sourceReviewFiles } from "./source-evidence.ts";
import { verifyCodeValidation, renderValidationEvidence, type CodeValidationTarget } from "./code-validation.ts";

type CurrentTask = Task & { version: number; accepted?: Record<string, string> };
type SourceIdentity = { run: number; task: string; version: number; sha256: string };
export type CodeValidationPreparation = {
  target: CodeValidationTarget & { argv: string[] };
  sources: SourceIdentity[];
  sha256: string;
};
export type CodeValidationBinding = CodeValidationPreparation & { id: string; proofSha256: string };

function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function capture(root: string, config: Config, tasks: CurrentTask[], attempts: Attempt[]) {
  requireThat(config.sourceReview && config.workspace, "Source review was not enabled by the owner");
  const sources = config.workspace.tasks.map((id) => {
    const task = tasks.find((t) => t.id === id);
    requireThat(task?.accepted, `Coding task ${id} has no current accepted work`);
    const attempt = attempts.findLast(
      (a) => a.task === id && a.version === task.version && a.result?.outcome === "done" && a.status === "done",
    );
    requireThat(attempt, `Coding task ${id} needs an actual current-version worktree attempt`);
    const evidence = captureSourceEvidence(root, config.workspace!, attempt);
    return { attempt, evidence };
  });
  const files = Object.assign(
    {},
    ...sources.map(({ attempt, evidence }) =>
      Object.fromEntries(
        Object.entries(sourceReviewFiles(evidence)).map(([name, value]) => [
          name.startsWith(`@source/run-${attempt.run}`) ? name : `@source/run-${attempt.run}/${name}`,
          value,
        ]),
      ),
    ),
  ) as Record<string, string>;
  requireThat(
    Buffer.byteLength(JSON.stringify(files)) <= 2 * 1024 * 1024,
    "Combined code evidence is too large for this bounded review; narrow the project or use human review",
  );
  return {
    files,
    sources: sources.map(({ attempt, evidence }) => ({
      run: attempt.run,
      task: attempt.task,
      version: attempt.version,
      sha256: evidence.sha256,
    })),
  };
}

export function validationDir(root: string) {
  return join(root, "code-validation");
}

function proofDigest(verified: NonNullable<ReturnType<typeof verifyCodeValidation>>) {
  // The durable project binding fixes the *actual* verified record and its raw logs/diff, not the JSON file's own hashes.
  return createHash("sha256")
    .update(JSON.stringify([verified.record, verified.stdout, verified.stderr, verified.diff]))
    .digest("hex");
}

export function bindCodeValidation(
  root: string,
  preparation: CodeValidationPreparation,
  id: string,
): CodeValidationBinding {
  const verified = verifyCodeValidation(validationDir(root), id, preparation.target);
  requireThat(verified, "Missing, failed or modified validation evidence");
  return { ...preparation, id, proofSha256: proofDigest(verified) };
}

export function captureCodeInputs(
  root: string,
  config: Config,
  tasks: CurrentTask[],
  attempts: Attempt[],
  checkout: string,
  expectedHead: string,
  argv: string[],
): CodeValidationPreparation {
  const { sources } = capture(root, config, tasks, attempts);
  const workspace = config.workspace!;
  const target = {
    checkout,
    repository: workspace.repository,
    baseline: workspace.base,
    expectedHead,
    argv,
    forbiddenCheckouts: attempts
      .filter((a) => workspace.tasks.includes(a.task))
      .map((a) => worktreeLocation(join(root, "runs", a.run + "-1")).path),
  };
  const sha256 = createHash("sha256").update(JSON.stringify({ target, sources })).digest("hex");
  return { target, sources, sha256 };
}

export function codeReviewFiles(
  root: string,
  config: Config,
  tasks: CurrentTask[],
  attempts: Attempt[],
  saved: CodeValidationBinding,
) {
  const { target } = saved;
  const actual = captureCodeInputs(root, config, tasks, attempts, target.checkout, target.expectedHead, target.argv);
  requireThat(
    actual.sha256 === saved.sha256,
    "Task source, candidate or validation request has changed since approval",
  );
  const verified = verifyCodeValidation(validationDir(root), saved.id, actual.target);
  requireThat(verified, "Combined code test is missing, failed, changed, or no longer matches the actual checkout");
  requireThat(
    proofDigest(verified) === saved.proofSha256,
    "Validation record or original evidence changed after it was registered",
  );
  const latest = capture(root, config, tasks, attempts);
  requireThat(
    JSON.stringify(latest.sources) === JSON.stringify(actual.sources),
    "Source changed while preparing review evidence",
  );
  const integration = Object.fromEntries(
    Object.entries(renderValidationEvidence(verified)).map(([name, contents]) => [`@validation/${name}`, contents]),
  );
  const files = { ...latest.files, ...integration };
  requireThat(
    Buffer.byteLength(JSON.stringify(files)) <= 3 * 1024 * 1024,
    "Combined source and validation evidence exceeds the bounded review limit",
  );
  return files;
}
