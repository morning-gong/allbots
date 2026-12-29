import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { localActor } from "./local-actor.ts";
import type { Project } from "./project.ts";
import { validationDir } from "./source-review.ts";
import { runCodeValidation } from "./code-validation.ts";

/** Explicit local-owner command only. No project entry/prompt/tool or scheduler calls this. */
export async function codeValidationCommand(
  project: Project,
  root: string,
  file: string,
  extra: string | undefined,
  show: (value: unknown) => void,
) {
  if (!file || extra !== undefined) throw new Error("Usage: project code-validate <project> <owner-test-request.json>");
  const request = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    Object.keys(request).some(
      (k) => !["checkout", "expectedHead", "argv", "timeoutMs", "acknowledgeLocalCode"].includes(k),
    ) ||
    request.acknowledgeLocalCode !== true ||
    typeof request.checkout !== "string" ||
    typeof request.expectedHead !== "string" ||
    !Array.isArray(request.argv) ||
    !request.argv.every((s: unknown) => typeof s === "string")
  ) {
    throw new Error(
      "Supply an owner-authored request with independent clean checkout, exact expectedHead, explicit Node argv and acknowledgeLocalCode:true; this executes local project test code with your permissions",
    );
  }
  const preparation = project.prepareCodeValidation(request.checkout, request.expectedHead, request.argv);
  const receipt = await runCodeValidation({
    ...preparation.target,
    timeoutMs: request.timeoutMs,
    evidenceDir: validationDir(root),
  });
  show(receipt);
  if (!receipt.passed) throw new Error("Combined validation did not pass; no review was authorized");
  // Rechecks the actual candidate and all component worktrees before attaching the record.
  project.registerCodeValidation(
    { entry: project.state().config.entries[0], actor: localActor(), id: randomUUID() },
    preparation,
    receipt.id,
  );
}
