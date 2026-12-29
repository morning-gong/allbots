// Read-only, current-version evidence. The caller authenticates, limits and audits each request using a fresh
// project snapshot. Logical evidence names never become paths. This is not an OS sandbox or a complete secret scanner.
import { createHash } from "node:crypto";
import type { Attempt, Output, Project } from "./project.ts";
import { acceptedCodingAttempt, codingTask } from "./source-review.ts";
import { captureSourceEvidence, sourceReviewFiles, type SourceEvidence } from "./source-evidence.ts";

export const MAX_MEMORY_EVIDENCE_BYTES = 128 * 1024;
const MAX_INDEX = 256;
const MAX_DEPENDENCIES = 64;
export type MemoryEvidenceState = Pick<ReturnType<Project["state"]>, "config" | "tasks" | "attempts" | "approvals">;
type State = MemoryEvidenceState;
type Work = State["tasks"][number];
export type MemoryReadRequest = {
  id: string;
  kind: "artifact" | "source";
  targetTask: string;
  run: number;
  /** Current accepted task version, even when a text-only file was legitimately reused from an older producer. */
  version: number;
  name: string;
  expectedSha256?: string;
};
export type MemoryEvidenceDescriptor = {
  kind: MemoryReadRequest["kind"];
  task: string;
  run: number;
  version: number;
  producerVersion: number;
  name: string;
  sha256?: string;
  bytes?: number;
};
export type MemoryEvidence = MemoryEvidenceDescriptor & { text: string; sha256: string; bytes: number };
const errors = {
  "invalid-request": "Invalid evidence request",
  "stale-version": "The requested task version is not current",
  "not-accepted": "The task or a dependency does not have current accepted work",
  "unproven-origin": "A unique current accepted evidence origin could not be established",
  "stale-run": "The requested run does not own this current evidence",
  "source-changed": "The accepted source snapshot is unavailable or has changed",
  "not-found": "The requested logical evidence name does not exist",
  secret: "Evidence may contain sensitive or private information",
  oversize: "The complete evidence exceeds the bounded read limit",
  "hash-mismatch": "The complete evidence digest does not match the request",
  "unsafe-content": "Evidence is not safe UTF-8 text",
} as const;
export class MemoryEvidenceError extends Error {
  readonly code: keyof typeof errors;
  constructor(code: keyof typeof errors) {
    super(errors[code]);
    this.code = code;
    this.name = "MemoryEvidenceError";
  }
}
const fail = (code: keyof typeof errors): never => {
  throw new MemoryEvidenceError(code);
};
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const taskId = /^[a-z][a-z0-9-]{0,47}$/;
const artifactName = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const sourceName = /^@source\/run-[1-9][0-9]{0,15}(?:\/change-[1-9][0-9]{0,3})?$/;
function validateRequest(r: MemoryReadRequest) {
  if (
    !r ||
    typeof r.id !== "string" ||
    !/^[a-z0-9_.:-]{1,80}$/i.test(r.id) ||
    typeof r.targetTask !== "string" ||
    !taskId.test(r.targetTask) ||
    !positive(r.run) ||
    !positive(r.version) ||
    typeof r.name !== "string" ||
    (r.kind === "artifact" ? !artifactName.test(r.name) : r.kind === "source" ? !sourceName.test(r.name) : true) ||
    (r.expectedSha256 !== undefined &&
      (typeof r.expectedSha256 !== "string" || !/^[a-f0-9]{64}$/.test(r.expectedSha256)))
  )
    fail("invalid-request");
}

// Deliberately conservative: only obvious private paths/recognizable tokens are detectable. Never send the matched
// path or value in an error or index. An owner-authorized caller must still give least necessary evidence access.
function sensitivePath(path: string) {
  return path
    .normalize("NFKC")
    .toLowerCase()
    .split(/[\\/]/)
    .some(
      (part) =>
        /^(?:\.env(?:[.-]|$)|\.envrc$|\.npmrc$|\.netrc$|\.pypirc$|\.yarnrc(?:\.|$)|\.ssh$|\.aws$|\.gnupg$|\.codex$|\.claude$|\.config$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$))/i.test(
          part,
        ) ||
        /\.(?:pem|key|pfx|p12|kdbx|jks|keystore|sqlite|db)(?:\.|$)/i.test(part) ||
        /(?:^|[._ -])(?:secrets?|credentials?|passwords?|passwd|private[-_ ]?keys?|api[-_ ]?keys?|access[-_ ]?tokens?|refresh[-_ ]?tokens?|chat[-_ ]?history|chat[-_ ]?logs?|raw[-_ ]?chats?|chats?|messages?|conversations?|transcripts?|sessions?)(?:$|[._ -])/i.test(
          part,
        ) ||
        /密码|密钥|凭据|私钥|聊天记录|会话记录/.test(part),
    );
}
function contentProblem(text: string) {
  if (Buffer.byteLength(text) > MAX_MEMORY_EVIDENCE_BYTES) return "oversize";
  if (!text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return "unsafe-content";
  if (
    /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[pousr]_[a-z0-9]{20,}\b|\bgithub_pat_[a-z0-9_]{20,}\b|\bglpat-[a-z0-9_-]{15,}\b|\bsk-[a-z0-9_-]{20,}\b|\bxox[baprs]-[a-z0-9-]{15,}\b|\bAIza[a-z0-9_-]{30,}\b|\beyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/i.test(
      text,
    ) ||
    /\b(?:authorization\s*[:=]\s*|["']authorization["']\s*:\s*["'])(?:bearer|basic)\s+[^\s"']{8,}/i.test(text) ||
    /\bbearer\s+[^\s"']{16,}/i.test(text) ||
    /[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]+:[^\/\s@]+@/i.test(text) ||
    /\b(?:password|passwd|secret|token|credential|secret[_ -]?key|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|session[_ -]?token|client[_ -]?secret|private[_ -]?key)["']?\s*[:=]\s*["'][^"'\r\n]+["']/i.test(
      text,
    ) ||
    /(?:^|\n)\s*(?:export\s+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*\s*=\s*[^\s#]+/.test(
      text,
    ) ||
    /(?:^|\n)\s*(?:Password|Passwd|Secret|API key|Access token|Refresh token|Private key|密码|密钥)\s*[:：]\s*\S{4,}/i.test(
      text,
    ) ||
    (/"role"\s*:\s*"(?:user|assistant|system)"/i.test(text) && /"content"\s*:/.test(text)) ||
    (/^\s*user\s*:/im.test(text) && /^\s*(?:assistant|system)\s*:/im.test(text))
  )
    return "secret";
}
function checkedText(text: string, path?: string) {
  if (path && sensitivePath(path)) fail("secret");
  const problem = contentProblem(text);
  if (problem) fail(problem);
  return { bytes: Buffer.byteLength(text), sha256: digest(text) };
}
function passes(output: Output, text: string) {
  return (
    !!text.trim() &&
    (output.equals === undefined || text === output.equals) &&
    (output.firstLine === undefined || text.split(/\r?\n/, 1)[0] === output.firstLine) &&
    (output.contains ?? []).every((part) => text.includes(part)) &&
    (output.excludes ?? []).every((part) => !text.includes(part))
  );
}
function findTask(state: State, id: string) {
  const matches = state.tasks.filter((t) => t.id === id);
  if (matches.length !== 1) return fail("not-accepted");
  return matches[0];
}
function currentTask(state: State, id: string, version?: number) {
  const target = findTask(state, id);
  if (version !== undefined && target.version !== version) fail("stale-version");
  const seen = new Set<string>(),
    visiting = new Set<string>();
  const visit = (task: Work) => {
    if (visiting.has(task.id)) fail("unproven-origin");
    if (seen.has(task.id)) return;
    visiting.add(task.id);
    if (seen.size + visiting.size > MAX_DEPENDENCIES) fail("oversize");
    if (
      !task.accepted ||
      task.cancelled ||
      task.problem ||
      state.approvals.some((a) => a.task === task.id && !a.decision) ||
      state.attempts.some((a) => a.task === task.id && a.status !== "done")
    )
      fail("not-accepted");
    if (codingTask(state.config, task.id) && !acceptedCodingAttempt(state.config, state.tasks, state.attempts, task))
      fail("unproven-origin");
    for (const dep of task.dependencies) visit(findTask(state, dep));
    visiting.delete(task.id);
    seen.add(task.id);
  };
  visit(target);
  return target;
}
function ownArtifact(task: Work, name: string) {
  const out = task.outputs.find((o) => o.name === name);
  if (!out || !Object.hasOwn(task.accepted!, name)) return fail("not-found");
  const text = task.accepted![name];
  if (typeof text !== "string" || !passes(out, text)) fail("not-accepted");
  return text;
}
function origin(state: State, task: Work, name: string, text: string): Attempt {
  if (codingTask(state.config, task.id)) {
    const a = acceptedCodingAttempt(state.config, state.tasks, state.attempts, task);
    if (!a || a.artifact?.[name] !== text) return fail("unproven-origin");
    return a;
  }
  const dependencies = Object.fromEntries(task.dependencies.map((id) => [id, findTask(state, id).version]));
  // Text reuse keeps a checked file across retries and sometimes revisions. A byte match alone is not enough:
  // require a successful original receipt which was asked for this file, passed its own checks and current checks,
  // is inside the regeneration boundary, and has the current dependency versions. If multiple receipts qualify,
  // historical state does not explicitly identify which one was reused, so fail closed rather than guessing.
  const candidates = state.attempts.filter(
    (a) =>
      a.task === task.id &&
      a.status === "done" &&
      a.result?.outcome === "done" &&
      a.launch !== "not-started" &&
      a.version <= task.version &&
      a.version >= (task.regenerateFrom?.[name] ?? 1) &&
      Object.keys(a.dependencyVersions).length === Object.keys(dependencies).length &&
      Object.entries(dependencies).every(
        ([id, version]) => Object.hasOwn(a.dependencyVersions, id) && a.dependencyVersions[id] === version,
      ) &&
      a.artifact &&
      Object.hasOwn(a.artifact, name) &&
      a.artifact[name] === text &&
      a.outputs.filter((o) => o.name === name && passes(o, text)).length === 1,
  );
  if (candidates.length !== 1) return fail("unproven-origin");
  const a = candidates[0];
  if (!positive(a.run) || !positive(a.version) || state.attempts.filter((other) => other.run === a.run).length !== 1)
    fail("unproven-origin");
  return a;
}
function capture(root: string, state: State, task: Work, a: Attempt): SourceEvidence {
  if (!state.config.workspace || !a.sourceSha256) return fail("unproven-origin");
  try {
    const live = captureSourceEvidence(root, state.config.workspace, a);
    if (live.sha256 === a.sourceSha256) return live;
  } catch {}
  return fail("source-changed");
}
function sourceText(e: SourceEvidence, name: string, files = sourceReviewFiles(e)) {
  const prefix = "@source/run-" + e.run;
  // An exact rename must not launder the sensitivity of its previous filename.
  const sensitive = new Set(e.changes.filter((c) => sensitivePath(c.path)).map((c) => c.path));
  for (let previous = -1; previous !== sensitive.size;) {
    previous = sensitive.size;
    for (const rename of e.renames)
      if (sensitive.has(rename.from) || sensitive.has(rename.to)) {
        sensitive.add(rename.from);
        sensitive.add(rename.to);
      }
  }
  if (name === prefix) {
    // Even summaries contain rename paths. Do not reveal a secret path indirectly through a summary.
    if (sensitive.size) fail("secret");
  } else {
    const change = e.changes[Number(name.slice(prefix.length + 8)) - 1];
    if (!name.startsWith(prefix + "/change-") || !change) fail("not-found");
    if (sensitive.has(change.path)) fail("secret");
  }
  if (!Object.hasOwn(files, name)) return fail("not-found");
  return files[name];
}
function result(task: Work, a: Attempt, kind: MemoryReadRequest["kind"], name: string, text: string): MemoryEvidence {
  return {
    kind,
    task: task.id,
    run: a.run,
    version: task.version,
    producerVersion: a.version,
    name,
    text,
    ...checkedText(text, kind === "artifact" ? name : undefined),
  };
}

/** A read is full, bounded and hash-checked. Never read from a supplied filesystem path. */
export function readProjectEvidence(root: string, state: State, request: MemoryReadRequest): MemoryEvidence {
  validateRequest(request);
  const task = currentTask(state, request.targetTask, request.version);
  let read: MemoryEvidence;
  if (request.kind === "artifact") {
    const text = ownArtifact(task, request.name);
    // Secret and size checks occur before any source filesystem scan.
    checkedText(text, request.name);
    const a = origin(state, task, request.name, text);
    if (a.run !== request.run) fail("stale-run");
    if (codingTask(state.config, task.id)) capture(root, state, task, a);
    read = result(task, a, "artifact", request.name, text);
  } else {
    const a = acceptedCodingAttempt(state.config, state.tasks, state.attempts, task);
    if (!a) return fail("unproven-origin");
    if (a.run !== request.run) fail("stale-run");
    read = result(task, a, "source", request.name, sourceText(capture(root, state, task, a), request.name));
  }
  if (request.expectedSha256 !== undefined && read.sha256 !== request.expectedSha256) fail("hash-mismatch");
  return read;
}
const descriptor = ({ text: _, ...d }: MemoryEvidence): MemoryEvidenceDescriptor => d;

/** Metadata only; does not inspect the filesystem. A coding source summary is a candidate, never an authorization. */
export function evidenceIndex(state: State, id: string): MemoryEvidenceDescriptor[] {
  let task: Work;
  try {
    task = currentTask(state, id);
  } catch {
    return [];
  }
  const list: MemoryEvidenceDescriptor[] = [];
  if (task.outputs.length > MAX_INDEX) return [];
  for (const name of task.outputs.map((o) => o.name).sort()) {
    try {
      const text = ownArtifact(task, name);
      list.push(descriptor(result(task, origin(state, task, name, text), "artifact", name, text)));
    } catch {}
  }
  const a = acceptedCodingAttempt(state.config, state.tasks, state.attempts, task);
  if (a && list.length < MAX_INDEX)
    list.push({
      kind: "source",
      task: task.id,
      run: a.run,
      version: task.version,
      producerVersion: a.version,
      name: "@source/run-" + a.run,
    });
  return list;
}

/** Source-only enumeration after authorization. Captures current actual source once, then filters logical keys. */
export function sourceEvidenceIndex(root: string, state: State, id: string): MemoryEvidenceDescriptor[] {
  const task = currentTask(state, id);
  const a = acceptedCodingAttempt(state.config, state.tasks, state.attempts, task);
  if (!a) return fail("unproven-origin");
  const e = capture(root, state, task, a);
  const files = sourceReviewFiles(e),
    keys = Object.keys(files);
  if (keys.length > MAX_INDEX) fail("oversize");
  return keys.flatMap((name) => {
    try {
      return [descriptor(result(task, a, "source", name, sourceText(e, name, files)))];
    } catch {
      return [];
    }
  });
}
