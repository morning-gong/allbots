// The opt-in memory view is a bounded projection of authoritative project state, never a copy of raw prompts,
// model receipts, conversations, filesystem locators or private input. Snapshots are derived caches, not audit events.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { MAX_MEMORY_CLAIMS, verifyMemoryClaim, type MemoryClaim } from "./memory-claims.ts";
import { checkpointName } from "./memory-checkpoint.ts";

export type MemorySharing = {
  enabled: true;
  readers?: Record<string, { tasks: string[]; source?: true; checkpoints?: true }>;
  summaries?: true;
  checkpointPublishers?: Record<string, string[]>;
};
type MemoryConfig = {
  tasks: readonly { id: string; outputs?: readonly { name: string }[] }[];
  memorySharing?: unknown;
};
const ID = /^[a-z][a-z0-9-]{0,47}$/;
const FILE = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const GIT_DIGEST = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const FORMAT = "allbots-project-memory-v1";
export const MEMORY_BYTES = 64 * 1024;
export const MEMORY_HISTORY = 128;
export const MEMORY_TASK_LIMIT = 128;
const MAX_READERS = 64;
const MAX_GRANTS = 64;
const MAX_CHECKPOINT_PUBLISHERS = 64;
const MAX_CHECKPOINT_NAMES = 4;
const SECTION_LIMIT = { tasks: 128, attempts: 128, incidents: 128, decisions: 128, artifacts: 256 };
const SECTION_BYTES = { tasks: 24_000, attempts: 10_000, incidents: 8_000, decisions: 6_000, artifacts: 14_000 };
const IDEA_LIMIT = 128;
const IDEA_BYTES = 8_000;
const IDEA_AFFECTED_LIMIT = 32;
const TAKEAWAY_LIMIT = 32;
const TAKEAWAY_BYTES = 8_000;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const own = Object.hasOwn;
const plainRecord = (v: unknown): v is Record<string, unknown> =>
  object(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
function required(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Owner-only pre-DAG validation: fully check policy structure and collect the exact task/output requirements.
 * This does not authorize publication or prove that a not-yet-existing DAG contains the named outputs. */
export function memoryPolicyRequirements(policy: unknown): {
  taskIds: string[];
  checkpointOutputs: Record<string, string[]>;
} {
  const taskIds = new Set<string>();
  const checkpointOutputs: Record<string, string[]> = Object.create(null);
  if (policy === undefined) return { taskIds: [], checkpointOutputs };
  required(
    plainRecord(policy) &&
      own(policy, "enabled") &&
      policy.enabled === true &&
      Reflect.ownKeys(policy).every(
        (k) => k === "enabled" || k === "readers" || k === "summaries" || k === "checkpointPublishers",
      ) &&
      (!own(policy, "summaries") || policy.summaries === true) &&
      (own(policy, "checkpointPublishers") || policy.checkpointPublishers === undefined),
    "Memory sharing requires explicit owner policy {enabled:true, readers?..., summaries?:true, checkpointPublishers?...}",
  );
  if (policy.readers !== undefined) {
    required(
      own(policy, "readers") && plainRecord(policy.readers) && Object.keys(policy.readers).length <= MAX_READERS,
      "Invalid memory readers",
    );
    for (const [reader, grant] of Object.entries(policy.readers)) {
      required(ID.test(reader), "Memory reader must be a registered task ID");
      required(
        plainRecord(grant) &&
          Reflect.ownKeys(grant).every((key) => key === "tasks" || key === "source" || key === "checkpoints") &&
          own(grant, "tasks") &&
          Array.isArray(grant.tasks) &&
          grant.tasks.length > 0 &&
          grant.tasks.length <= MAX_GRANTS &&
          new Set(grant.tasks).size === grant.tasks.length &&
          Array.from(grant.tasks).every(
            (target) => typeof target === "string" && ID.test(target) && target !== reader,
          ) &&
          (grant.source === undefined || (own(grant, "source") && grant.source === true)) &&
          (own(grant, "checkpoints") ? grant.checkpoints === true : grant.checkpoints === undefined),
        "Memory grant requires exact other registered task IDs and optional explicit source:true / checkpoints:true",
      );
      taskIds.add(reader);
      for (const target of grant.tasks) taskIds.add(target);
    }
  }
  if (own(policy, "checkpointPublishers")) {
    const publishers = policy.checkpointPublishers;
    required(
      plainRecord(publishers) && Object.keys(publishers).length <= MAX_CHECKPOINT_PUBLISHERS,
      "Invalid memory checkpoint publishers",
    );
    // Real output ownership is case-insensitively unique across the DAG, though permission matches the exact name.
    const names = new Set<string>();
    for (const [publisher, allowed] of Object.entries(publishers)) {
      required(ID.test(publisher), "Memory checkpoint publisher must be a registered task ID");
      required(
        Array.isArray(allowed) &&
          allowed.length > 0 &&
          allowed.length <= MAX_CHECKPOINT_NAMES &&
          Array.from(allowed).every((name) => typeof name === "string" && checkpointName(name)),
        "Memory checkpoint publishing requires 1..4 exact safe ordinary output names",
      );
      for (const name of allowed) {
        const folded = name.toLowerCase();
        required(!names.has(folded), "Memory checkpoint output names must have unique ownership");
        names.add(folded);
      }
      taskIds.add(publisher);
      checkpointOutputs[publisher] = [...allowed];
    }
  }
  return { taskIds: [...taskIds], checkpointOutputs };
}

function policyMembership(config: MemoryConfig) {
  const requirements = memoryPolicyRequirements(config.memorySharing);
  if (config.memorySharing === undefined) return requirements;
  const ids = new Set(config.tasks.map((t) => t.id));
  required(
    config.tasks.length <= MEMORY_TASK_LIMIT && ids.size === config.tasks.length && [...ids].every((id) => ID.test(id)),
    "Memory sharing task limit or invalid task ID",
  );
  required(
    requirements.taskIds.every((id) => ids.has(id)),
    "Memory policy must name registered tasks",
  );
  return requirements;
}

/** Actual project validation is mandatory after planning and on owner policy change. */
export function validateMemorySharing(config: MemoryConfig): void {
  const requirements = policyMembership(config);
  if (!Object.keys(requirements.checkpointOutputs).length) return;
  const owners = new Map<string, { task: string; name: string }[]>();
  for (const task of config.tasks)
    for (const out of task.outputs ?? []) {
      if (typeof out?.name !== "string") continue;
      const key = out.name.toLowerCase();
      owners.set(key, [...(owners.get(key) ?? []), { task: task.id, name: out.name }]);
    }
  for (const [publisher, outputs] of Object.entries(requirements.checkpointOutputs))
    for (const name of outputs) {
      const matches = owners.get(name.toLowerCase());
      required(
        matches?.length === 1 && matches[0].task === publisher && matches[0].name === name,
        "Memory checkpoint publisher must own each exact declared output name",
      );
    }
}

export function memoryGrant(
  config: MemoryConfig,
  reader: string,
): { tasks: string[]; source?: true; checkpoints?: true } | undefined {
  // Accepted-artifact readers do not gain publication authority. The checkpoint endpoint separately
  // checks current Work/Attempt ownership, so a stale publisher registration cannot break ordinary reads.
  policyMembership(config);
  if (!ID.test(reader) || !config.tasks.some((t) => t.id === reader)) return;
  const policy = config.memorySharing as MemorySharing | undefined;
  if (!policy?.enabled || !policy.readers || !own(policy.readers, reader)) return;
  const grant = policy.readers[reader];
  return {
    tasks: [...grant.tasks],
    ...(grant.source && { source: true }),
    ...(own(grant, "checkpoints") && grant.checkpoints === true && { checkpoints: true }),
  };
}

type Objective = { text?: string; redacted?: true; truncated?: true };
type ConfigView = MemoryConfig & {
  goal: string;
  acceptance: string;
  manager: string;
  reviewRoute?: string;
  finalReview?: boolean;
  humanAcceptance?: boolean;
  sourceReview?: true;
  workspace?: { base: string; tasks: readonly string[] };
};
type TaskView = {
  id: string;
  goal: string;
  version: number;
  dependencies: readonly string[];
  outputs?: readonly { name: string }[];
  route?: string;
  priority?: number;
  paused?: boolean;
  cancelled?: boolean;
  accepted?: Record<string, string>;
  acceptedRun?: number;
  problem?: string;
};
type AttemptView = {
  run: number;
  task: string;
  version: number;
  route: { id: string };
  status: string;
  at?: string;
  finished?: string;
  launch?: string;
  result?: { outcome?: string };
  artifact?: Record<string, string>;
  memoryClaims?: readonly MemoryClaim[];
  sourceSha256?: string;
  reviewEvidence?: readonly unknown[];
  codeReviewBinding?: string;
};
type IncidentView = {
  id: number;
  task: string;
  run: number;
  version: number;
  kind: string;
  status: string;
  at?: string;
};
type DecisionView = { id: number; task: string; kind: string; decision?: string };
type IdeaView = {
  key: string;
  request: { targetTask?: string; baseVersion?: number; mode: string; priority?: number };
  receivedAt?: string;
  status: string;
  targetRun?: number;
  attempt?: number;
  proposal?: { sha256?: string; affected?: readonly string[]; advice?: unknown };
  decision?: string;
  automatic?: { task?: string; calls?: number };
};
export type MemoryState = {
  config: ConfigView;
  status: string;
  tasks: readonly TaskView[];
  attempts: readonly AttemptView[];
  incidents: readonly IncidentView[];
  approvals: readonly DecisionView[];
  ideas?: readonly IdeaView[];
  inputs?: readonly { at?: string }[];
  review?: boolean;
  confirmed?: boolean;
  codeValidation?: { id?: string; sha256?: string; proofSha256?: string; target?: { expectedHead?: string } };
};

type MemoryTask = {
  id: string;
  goal: Objective;
  version: number;
  route?: string;
  priority?: number;
  dependencies: string[];
  omittedDependencies: number;
  status: string;
  acceptedRun?: number;
  sourceVersion?: string;
};
type MemoryAttempt = {
  run: number;
  task: string;
  version: number;
  route?: string;
  status: string;
  outcome?: string;
  launch?: string;
  at?: string;
  finished?: string;
  sourceVersion?: string;
};
type MemoryIncident = {
  id: number;
  task: string;
  run: number;
  version: number;
  kind: string;
  status: string;
  at?: string;
};
type MemoryDecision = { id: number; task: string; kind: string; status: string };
type MemoryIdea = {
  key: string;
  mode: "manager" | "suggestion";
  targetTask?: string;
  baseVersion?: number;
  /** Absent in historical records means zero; preserving absence keeps old snapshots byte-compatible. */
  priority?: number;
  coding?: true;
  receivedAt?: string;
  status: string;
  targetRun?: number;
  attempt?: number;
  proposal?: { sha256: string; affected: string[]; omittedAffected: number };
  decision?: string;
  automatic?: { task: string; calls: number };
};
/** A proven descriptor from the existing, authoritative memory-evidence index. No raw text is accepted here. */
export type MemoryArtifactDescriptor = {
  kind: "artifact" | "source";
  task: string;
  version: number;
  producerVersion: number;
  name: string;
  sha256?: string;
  bytes?: number;
  run: number;
};
export type MemoryEvidenceIndex = (task: string) => readonly MemoryArtifactDescriptor[];
type MemoryArtifact = MemoryArtifactDescriptor & {
  /** Source snapshot identity, not a digest of the rendered virtual summary. */
  sourceSnapshotSha256?: string;
};
/** Literal accepted-artifact excerpt; the project's output checks do not prove its substantive truth. */
type MemoryTakeaway = MemoryClaim & {
  kind: "accepted-artifact-excerpt";
  task: string;
  version: number;
  producerVersion: number;
  run: number;
};
type MemoryContent = {
  project: { goal: Objective; acceptance: Objective; status: string; manager?: string; reviewer?: string };
  verification: {
    review: "not-requested" | "pending" | "passed" | "failed";
    acceptance: "not-required" | "pending" | "confirmed";
    reviewEvidenceCount: number;
    sourceReview: boolean;
    baseVersion?: string;
    candidateVersion?: string;
    sourceBinding?: string;
    validationProof?: string;
  };
  tasks: MemoryTask[];
  attempts: MemoryAttempt[];
  incidents: MemoryIncident[];
  decisions: MemoryDecision[];
  /** Present only when the project actually has idea records; old no-idea snapshots remain byte-compatible. */
  ideas?: MemoryIdea[];
  artifacts: MemoryArtifact[];
  /** Only present under explicit project-wide owner opt-in; historical no-flag snapshots stay byte-compatible. */
  takeaways?: MemoryTakeaway[];
  omitted: Record<keyof typeof SECTION_LIMIT | "dependencies" | "historicalAttempts" | "unindexedArtifacts", number> & {
    ideas?: number;
    takeaways?: number;
  };
};
export type ProjectMemory = MemoryContent & { format: typeof FORMAT; revision: string; updatedAt: string | null };

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const safeId = (id: unknown) => (typeof id === "string" && ID.test(id) ? id : undefined);
const safeHash = (hash: unknown, git = false) =>
  typeof hash === "string" && (git ? GIT_DIGEST : DIGEST).test(hash) ? hash : undefined;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const byteSize = (value: unknown) => bytes(JSON.stringify(value));
const oneOf = (v: unknown, choices: string[], fallback = "unknown") =>
  typeof v === "string" && choices.includes(v) ? v : fallback;
const projectStates = ["planning", "working", "awaiting-acceptance", "accepted", "blocked"];
const incidentKinds = [
  "adapter-error",
  "timeout",
  "invalid-output",
  "acceptance-failed",
  "blocked",
  "dependency",
  "permission",
  "environment",
  "budget",
  "unknown",
];
const approvalKinds = ["budget", "conflict", "quality", "acceptance"];
const decisionIds = ["accept", "revise", "keep", "pause", "increase", "retry", "triaged", "superseded"];
const referenceTask = (value: string, known: Set<string>, knownIdeas: Set<string>) =>
  typeof value === "string" &&
  (known.has(value) ||
    knownIdeas.has(value) ||
    ["@plan", "@review", "@triage", "@accept"].includes(value) ||
    (value.startsWith("@triage:") && known.has(value.slice("@triage:".length))));
const ideaStates = [
  "queued",
  "reviewing",
  "awaiting-decision",
  "applied",
  "dismissed",
  "noted",
  "stale",
  "failed",
  "superseded",
];
const ideaDecisions = [
  "adopt",
  "adopt-code",
  "dismiss",
  "choice",
  "automatic-owner-policy",
  "superseded",
  "pause",
  "increase",
];
const ideaId = (key: unknown) =>
  typeof key === "string" && /^@idea:[1-9][0-9]{0,15}$/.test(key) && positive(Number(key.slice(6))) ? key : undefined;
const safeIdeaDecision = (decision: unknown, coding = false) =>
  typeof decision === "string" && decision
    ? decision === "adopt-code" && !coding
      ? "decided"
      : oneOf(decision, ideaDecisions, "decided")
    : undefined;
const safeTime = (v: unknown) => {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(v)) return;
  const at = Date.parse(v);
  if (Number.isFinite(at)) return new Date(at).toISOString();
};

// Only the owner's explicit objective fields are eligible text. Never copy arbitrary model messages, and fail closed
// for recognizable secrets/paths/chat or opaque token-shaped strings. This is NOT a general PII classifier.
const sensitive =
  /(?:[\\/]|https?:|www\.|[a-z]+:\/\/|(?:api[\s_-]*key|access[\s_-]*token|auth(?:orization)?[\s_-]*(?:key|token)|bearer|password|passwd|credentials?|secret|private[\s_-]*key|system[\s_-]*prompt|private[\s_-]*reasoning|chain[\s_-]*of[\s_-]*thought|chat[\s_-]*(?:history|transcript)|-----BEGIN|密钥|口令|密码|私钥|凭据|令牌|私有推理|系统提示词|聊天记录)|\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[A-Za-z0-9_-]+|[A-Za-z0-9_+=-]{24,}|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/iu;
function objective(value: unknown, max = 512): Objective {
  if (typeof value !== "string" || !value.trim()) return {};
  // Normalize first; obscured controls are a reason to withhold rather than publish a misleading partial redaction.
  const normalized = value.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (
    /[\p{Cc}\p{Cf}]/u.test(normalized) ||
    sensitive.test(normalized) ||
    /\b(?:token|key|pwd|pass|authorization)\b\s*[:=]/iu.test(normalized)
  )
    return { redacted: true };
  let used = 0;
  let text = "";
  for (const point of normalized) {
    const n = bytes(point);
    if (used + n > max) return { text, truncated: true };
    used += n;
    text += point;
  }
  return { text };
}

function timeOf(state: MemoryState, ideas: readonly MemoryIdea[]) {
  let latest: string | null = null;
  const include = (value: unknown) => {
    const date = safeTime(value);
    if (date && (!latest || date > latest)) latest = date;
  };
  for (const item of state.inputs ?? []) include(item.at);
  for (const attempt of state.attempts) {
    include(attempt.at);
    include(attempt.finished);
  }
  for (const incident of state.incidents) include(incident.at);
  for (const idea of ideas) include(idea.receivedAt);
  return latest;
}
const revisionFor = (content: MemoryContent) => hash(JSON.stringify({ format: FORMAT, ...content }));
function taskStatus(task: TaskView, current?: AttemptView) {
  if (task.cancelled) return "cancelled";
  if (task.accepted) return "output-checks-passed";
  if (current && current.version !== task.version && current.status !== "done") return "waiting-stale-attempt";
  if (current?.status === "unknown") return "unknown";
  if (current?.status === "reserved") return "running";
  if (task.paused) return "paused";
  if (task.problem) return "blocked";
  return task.route ? "queued" : "unassigned";
}

// Mutable source state stays outside the returned view. Bounded sections contain only short owner objectives,
// enums, stable IDs, counters, and immutable index digests. Each section's omitted count is explicit.
export function buildProjectMemory(state: MemoryState, index?: MemoryEvidenceIndex): ProjectMemory | undefined {
  if (state.config.memorySharing === undefined) return;
  // Provisional checkpoints are deliberately not projected; their effective output ownership is checked
  // by the owner-admission validator and the current-attempt checkpoint protocol, not by snapshot reads.
  policyMembership(state.config);
  const summaries =
    own(state.config.memorySharing as MemorySharing, "summaries") &&
    (state.config.memorySharing as MemorySharing).summaries === true;
  // Count candidates before projection, including malformed, historical or otherwise unverifiable ones. No-flag
  // projects never read claims or change their existing snapshot contents/revision.
  const countClaims = summaries
    ? state.attempts.reduce(
        (n, a) => n + (Array.isArray(a.memoryClaims) ? a.memoryClaims.length : a.memoryClaims === undefined ? 0 : 1),
        0,
      )
    : 0;
  const metadataLimit = MEMORY_BYTES - 1024 - (countClaims ? TAKEAWAY_BYTES : 0);
  const known = new Set(state.config.tasks.map((task) => task.id));
  const tasks = state.tasks.filter((t) => known.has(t.id) && positive(t.version));
  const attemptsByRun = new Map<number, AttemptView | null>();
  for (const attempt of state.attempts) attemptsByRun.set(attempt.run, attemptsByRun.has(attempt.run) ? null : attempt);
  const rawIdeas: readonly IdeaView[] = Array.isArray(state.ideas) ? state.ideas : [];
  const ideaCounts = new Map<string, number>();
  for (const i of rawIdeas) {
    const key = ideaId(i?.key);
    if (key) ideaCounts.set(key, (ideaCounts.get(key) ?? 0) + 1);
  }
  const ideas: MemoryIdea[] = [];
  for (const i of rawIdeas) {
    const key = ideaId(i?.key),
      req = i?.request;
    if (!key || ideaCounts.get(key) !== 1 || !req || (req.mode !== "manager" && req.mode !== "suggestion")) continue;
    const targetTask = req.targetTask,
      baseVersion = req.baseVersion;
    if (targetTask !== undefined || baseVersion !== undefined || req.mode === "suggestion") {
      if (typeof targetTask !== "string" || !known.has(targetTask) || !positive(baseVersion)) continue;
    }
    const target = positive(i.targetRun) ? attemptsByRun.get(i.targetRun) : undefined;
    const advice = positive(i.attempt) ? attemptsByRun.get(i.attempt) : undefined;
    const proposalHash = safeHash(i.proposal?.sha256);
    const rawAffected: readonly unknown[] = Array.isArray(i.proposal?.affected) ? i.proposal.affected : [];
    const affected = [...new Set(rawAffected.filter((id): id is string => typeof id === "string" && known.has(id)))]
      .sort(order)
      .slice(0, IDEA_AFFECTED_LIMIT);
    const autoTask = i.automatic?.task,
      autoCalls = i.automatic?.calls;
    const advicePayload = i.proposal?.advice;
    const coding =
      !!proposalHash && object(advicePayload) && advicePayload.action === "add" && advicePayload.coding === true;
    const priority =
      typeof req.priority === "number" && Number.isInteger(req.priority) && req.priority >= 0 && req.priority <= 10
        ? req.priority
        : undefined;
    ideas.push({
      key,
      mode: req.mode,
      targetTask,
      baseVersion,
      ...(priority !== undefined && { priority }),
      ...(coding && { coding: true as const }),
      receivedAt: safeTime(i.receivedAt),
      status: oneOf(i.status, ideaStates),
      targetRun: target && target.task === targetTask && target.version === baseVersion ? target.run : undefined,
      attempt: advice && advice.task === key && positive(advice.version) ? advice.run : undefined,
      ...(proposalHash && {
        proposal: { sha256: proposalHash, affected, omittedAffected: rawAffected.length - affected.length },
      }),
      decision: safeIdeaDecision(i.decision, coding),
      ...(!coding &&
        i.status === "applied" &&
        typeof autoTask === "string" &&
        known.has(autoTask) &&
        positive(autoCalls) && { automatic: { task: autoTask, calls: autoCalls } }),
    });
  }
  const knownIdeas = new Set(ideas.map((i) => i.key));
  const codingIdeas = new Set(ideas.filter((idea) => idea.coding).map((idea) => idea.key));
  const latest = new Map<string, AttemptView>();
  const system = new Set(["@plan", "@review", "@triage"]);
  let ignoredHistory = 0;
  for (const attempt of state.attempts) {
    if (
      !positive(attempt.run) ||
      !positive(attempt.version) ||
      !(
        known.has(attempt.task) ||
        knownIdeas.has(attempt.task) ||
        system.has(attempt.task) ||
        (attempt.task.startsWith("@triage:") && known.has(attempt.task.slice("@triage:".length)))
      )
    )
      continue;
    const task = tasks.find((t) => t.id === attempt.task);
    if (task && task.version !== attempt.version && attempt.status === "done") {
      ignoredHistory++;
      continue;
    }
    const previous = latest.get(attempt.task);
    if (previous) ignoredHistory++;
    if (!previous || previous.run < attempt.run) latest.set(attempt.task, attempt);
  }
  const reviewed = latest.get("@review");
  const content: MemoryContent = {
    project: {
      goal: objective(state.config.goal),
      acceptance: objective(state.config.acceptance),
      status: oneOf(state.status, projectStates),
      manager: safeId(state.config.manager),
      reviewer: safeId(state.config.reviewRoute),
    },
    verification: {
      review: !state.config.finalReview
        ? "not-requested"
        : state.review === true
          ? "passed"
          : state.review === false
            ? "failed"
            : "pending",
      acceptance: !state.config.humanAcceptance ? "not-required" : state.confirmed === true ? "confirmed" : "pending",
      reviewEvidenceCount: state.review === true ? (reviewed?.reviewEvidence?.length ?? 0) : 0,
      sourceReview: state.config.sourceReview === true,
      baseVersion: safeHash(state.config.workspace?.base, true),
      candidateVersion: safeHash(state.codeValidation?.target?.expectedHead, true),
      sourceBinding: safeHash(state.codeValidation?.sha256),
      validationProof: safeHash(state.codeValidation?.proofSha256),
    },
    tasks: [],
    attempts: [],
    incidents: [],
    decisions: [],
    artifacts: [],
    omitted: {
      tasks: 0,
      attempts: 0,
      incidents: 0,
      decisions: 0,
      artifacts: 0,
      dependencies: 0,
      historicalAttempts: ignoredHistory,
      unindexedArtifacts: 0,
    },
  };
  const sizes = { tasks: 0, attempts: 0, incidents: 0, decisions: 0, artifacts: 0 };
  if (summaries) {
    content.takeaways = [];
    content.omitted.takeaways = countClaims;
  }
  let takeawaySize = 0;
  const publishedClaims = new Set<string>();
  function appendTakeaway(entry: MemoryTakeaway) {
    const target = content.takeaways;
    if (!target || target.length >= TAKEAWAY_LIMIT) return;
    const identity = `${entry.run}\0${entry.artifact}\0${entry.quoteHash}`;
    if (publishedClaims.has(identity)) return;
    const size = byteSize(entry) + 1;
    if (takeawaySize + size > TAKEAWAY_BYTES) return;
    target.push(entry);
    if (byteSize(content) > MEMORY_BYTES - 1024) {
      target.pop();
      return;
    }
    takeawaySize += size;
    publishedClaims.add(identity);
    content.omitted.takeaways = (content.omitted.takeaways ?? 0) - 1;
  }
  function append<K extends keyof typeof SECTION_LIMIT>(section: K, entry: MemoryContent[K][number]) {
    const target = content[section] as MemoryContent[K][number][];
    const size = byteSize(entry) + 1;
    if (target.length >= SECTION_LIMIT[section] || sizes[section] + size > SECTION_BYTES[section]) {
      content.omitted[section]++;
      return false;
    }
    target.push(entry);
    // Reserve space for the envelope and growing omission counters. Never slice serialised JSON.
    if (byteSize(content) <= metadataLimit + takeawaySize) {
      sizes[section] += size;
      return true;
    }
    target.pop();
    content.omitted[section]++;
    return false;
  }
  if (rawIdeas.length) {
    content.ideas = [];
    content.omitted.ideas = rawIdeas.length - ideas.length;
    const rank = (i: MemoryIdea) =>
      i.status === "awaiting-decision" ? 0 : i.status === "reviewing" ? 1 : i.status === "queued" ? 2 : 3;
    let size = 0;
    // Give pending owner decisions a bounded place before historical work can consume the snapshot.
    for (const idea of ideas.sort(
      (a, b) =>
        rank(a) - rank(b) || (b.priority ?? 0) - (a.priority ?? 0) || Number(b.key.slice(6)) - Number(a.key.slice(6)),
    )) {
      const n = byteSize(idea) + 1;
      if (content.ideas.length >= IDEA_LIMIT || size + n > IDEA_BYTES) {
        content.omitted.ideas++;
        continue;
      }
      content.ideas.push(idea);
      if (byteSize(content) > metadataLimit) {
        content.ideas.pop();
        content.omitted.ideas++;
        continue;
      }
      size += n;
    }
  }
  const currentTasks = [...tasks].sort((a, b) => order(a.id, b.id));
  const sourceTasks = new Set(state.config.workspace?.tasks ?? []);
  // The project evidence resolver owns provenance, dependency and regeneration checks. The pure view may not infer
  // a producer just from a byte match or assume every ordinary reused output came from the task's acceptedRun.
  // A caller without an index gets explicit omissions, not candidate evidence from an unchecked raw receipt.
  const descriptors = new Map<string, readonly MemoryArtifactDescriptor[]>();
  const sourceDescriptors = new Map<string, MemoryArtifact>();
  const producer = (task: TaskView, descriptor: MemoryArtifactDescriptor) => {
    if (
      descriptor.task !== task.id ||
      descriptor.version !== task.version ||
      !positive(descriptor.run) ||
      !positive(descriptor.producerVersion) ||
      descriptor.producerVersion > task.version
    )
      return;
    const attempt = attemptsByRun.get(descriptor.run);
    if (
      attempt &&
      attempt.task === task.id &&
      attempt.version === descriptor.producerVersion &&
      attempt.status === "done" &&
      attempt.result?.outcome === "done" &&
      attempt.launch !== "not-started"
    )
      return attempt;
  };
  for (const task of currentTasks) {
    if (!task.accepted || task.cancelled || task.problem) continue;
    let supplied: readonly MemoryArtifactDescriptor[] = [];
    try {
      supplied = index?.(task.id) ?? [];
    } catch {
      // Index failures cannot make any evidence addressable or block the authoritative project mutation.
    }
    descriptors.set(task.id, supplied);
    if (!sourceTasks.has(task.id) || !positive(task.acceptedRun)) continue;
    const sources = supplied.filter((d) => d.kind === "source");
    if (sources.length !== 1) continue;
    const d = sources[0];
    const a = producer(task, d);
    const digest = safeHash(a?.sourceSha256);
    if (a && digest && a.run === task.acceptedRun && a.version === task.version && d.name === "@source/run-" + a.run)
      sourceDescriptors.set(task.id, {
        kind: "source",
        task: task.id,
        version: task.version,
        producerVersion: a.version,
        name: d.name,
        run: a.run,
        sourceSnapshotSha256: digest,
      });
  }
  for (const task of currentTasks) {
    const current = latest.get(task.id);
    const source = sourceDescriptors.get(task.id);
    const dependencies = [...new Set(task.dependencies.filter((id) => known.has(id)))].sort(order);
    const omittedDependencies = dependencies.length - Math.min(32, dependencies.length);
    const kept = append("tasks", {
      id: task.id,
      goal: objective(task.goal, 256),
      version: task.version,
      route: safeId(task.route),
      priority: Number.isSafeInteger(task.priority) ? task.priority : undefined,
      dependencies: dependencies.slice(0, 32),
      omittedDependencies,
      status: taskStatus(task, current),
      acceptedRun: source?.run,
      sourceVersion: source?.sourceSnapshotSha256,
    });
    content.omitted.dependencies += kept ? omittedDependencies : dependencies.length;
  }
  for (const attempt of [...latest.values()].sort((a, b) => a.run - b.run)) {
    append("attempts", {
      run: attempt.run,
      task: attempt.task,
      version: attempt.version,
      route: safeId(attempt.route.id),
      status: oneOf(attempt.status, ["reserved", "unknown", "done"]),
      outcome: attempt.result?.outcome
        ? oneOf(attempt.result.outcome, ["done", "failed", "nothing", "cancelled"])
        : undefined,
      launch: attempt.launch ? oneOf(attempt.launch, ["started", "not-started", "unconfirmed"]) : undefined,
      at: safeTime(attempt.at),
      finished: safeTime(attempt.finished),
      sourceVersion: safeHash(attempt.sourceSha256),
    });
  }
  // Latest/open decisions and incidents first so an old resolved history cannot push current blockers off the view.
  for (const incident of [...state.incidents]
    .filter((i) => referenceTask(i.task, known, knownIdeas) && positive(i.id) && positive(i.run) && positive(i.version))
    .sort((a, b) => Number(a.status === "resolved") - Number(b.status === "resolved") || b.id - a.id)) {
    append("incidents", {
      id: incident.id,
      task: incident.task,
      run: incident.run,
      version: incident.version,
      kind: oneOf(incident.kind, incidentKinds),
      status: oneOf(incident.status, ["open", "triaging", "resolved", "human"]),
      at: safeTime(incident.at),
    });
  }
  for (const approval of [...state.approvals]
    .filter(
      (a) =>
        referenceTask(a.task, known, knownIdeas) && positive(a.id) && (a.kind !== "idea" || knownIdeas.has(a.task)),
    )
    .sort((a, b) => Number(!!a.decision) - Number(!!b.decision) || b.id - a.id)) {
    append("decisions", {
      id: approval.id,
      task: approval.task,
      kind: approval.kind === "idea" ? "idea" : oneOf(approval.kind, approvalKinds),
      status:
        approval.kind === "idea"
          ? (safeIdeaDecision(approval.decision, codingIdeas.has(approval.task)) ?? "pending")
          : approval.decision
            ? /^apply-\d{1,8}$/.test(approval.decision)
              ? "applied-revision"
              : oneOf(approval.decision, decisionIds, "decided")
            : "pending",
    });
  }
  for (const task of currentTasks) {
    if (!task.accepted || task.cancelled) continue;
    const outputs = new Set(task.outputs?.map((o) => o.name) ?? []);
    const supplied = descriptors.get(task.id) ?? [];
    const omitUnindexed = () => {
      content.omitted.artifacts++;
      content.omitted.unindexedArtifacts++;
    };
    for (const [name, text] of Object.entries(task.accepted).sort(([a], [b]) => order(a, b))) {
      if (!FILE.test(name) || !outputs.has(name) || typeof text !== "string") {
        omitUnindexed();
        continue;
      }
      const candidates = supplied.filter((d) => d.kind === "artifact" && d.name === name);
      const d = candidates.length === 1 ? candidates[0] : undefined;
      const a = d && producer(task, d);
      if (!d || !a || !safeHash(d.sha256) || d.bytes !== bytes(text) || d.sha256 !== hash(text)) {
        omitUnindexed();
        continue;
      }
      append("artifacts", {
        kind: "artifact",
        task: task.id,
        version: task.version,
        producerVersion: a.version,
        name,
        sha256: d.sha256,
        bytes: d.bytes,
        run: a.run,
      });
      // The exact current descriptor above establishes the unique origin, including legitimate older text reuse.
      // Also require the original receipt bytes so a forged callback cannot lend its identity to another file.
      if (
        summaries &&
        a.artifact &&
        own(a.artifact, name) &&
        a.artifact[name] === text &&
        Array.isArray(a.memoryClaims) &&
        a.memoryClaims.length <= MAX_MEMORY_CLAIMS
      ) {
        const unique = new Set<string>();
        const verified = a.memoryClaims
          .flatMap((claim) => {
            const checked = verifyMemoryClaim(claim, name, text);
            if (!checked || checked.artifactSha256 !== d.sha256 || unique.has(checked.quoteHash)) return [];
            unique.add(checked.quoteHash);
            return [checked];
          })
          .sort((x, y) => order(x.quoteHash, y.quoteHash));
        for (const checked of verified)
          appendTakeaway({
            kind: "accepted-artifact-excerpt",
            task: task.id,
            version: task.version,
            producerVersion: a.version,
            run: a.run,
            ...checked,
          });
      }
    }
    if (sourceTasks.has(task.id)) {
      const source = sourceDescriptors.get(task.id);
      if (source) append("artifacts", source);
      else omitUnindexed();
    }
  }
  const result: ProjectMemory = {
    format: FORMAT,
    revision: revisionFor(content),
    updatedAt: timeOf(state, ideas),
    ...content,
  };
  required(byteSize(result) <= MEMORY_BYTES, "Memory snapshot exceeded bounded representation");
  return result;
}

const TABLE = "project_memory_snapshots_v1";
function available(db: DatabaseSync) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(TABLE));
}
const selectLatest = "SELECT revision, snapshot FROM " + TABLE + " ORDER BY seq DESC LIMIT 1";
type Stored = { revision: string; snapshot: string };
function readStored(row: Stored | undefined): ProjectMemory | undefined {
  if (!row) return;
  const parsed = JSON.parse(row.snapshot);
  required(
    object(parsed) &&
      parsed.format === FORMAT &&
      parsed.revision === row.revision &&
      typeof parsed.revision === "string" &&
      DIGEST.test(parsed.revision) &&
      byteSize(parsed) <= MEMORY_BYTES,
    "Invalid stored project memory snapshot",
  );
  const { format: _format, revision, updatedAt: _updatedAt, ...content } = parsed;
  required(revisionFor(content as MemoryContent) === revision, "Stored project memory revision mismatch");
  return parsed as ProjectMemory;
}

/** Called inside the project mutation transaction. Only explicitly opted-in projects create this table. */
export function storeProjectMemory(
  db: DatabaseSync,
  state: MemoryState,
  index?: MemoryEvidenceIndex,
): ProjectMemory | undefined {
  const memory = buildProjectMemory(state, index);
  if (!memory) return;
  db.exec(
    "CREATE TABLE IF NOT EXISTS " +
      TABLE +
      " (seq INTEGER PRIMARY KEY, revision TEXT NOT NULL, updated_at TEXT, snapshot TEXT NOT NULL)",
  );
  const prior = readStored(db.prepare(selectLatest).get() as Stored | undefined);
  if (prior?.revision === memory.revision) return prior;
  db.prepare("INSERT INTO " + TABLE + " (revision,updated_at,snapshot) VALUES (?,?,?)").run(
    memory.revision,
    memory.updatedAt,
    JSON.stringify(memory),
  );
  // Only discard redundant derived history; the original project state and audit remain intact.
  db.prepare(
    "DELETE FROM " + TABLE + " WHERE seq NOT IN (SELECT seq FROM " + TABLE + " ORDER BY seq DESC LIMIT ?)",
  ).run(MEMORY_HISTORY);
  return memory;
}

/** Read-only. Unknown or expired revisions return undefined; the caller must never substitute current memory. */
export function readProjectMemory(db: DatabaseSync, revision?: string): ProjectMemory | undefined {
  if (revision !== undefined)
    required(typeof revision === "string" && DIGEST.test(revision), "Invalid memory revision");
  if (!available(db)) return;
  return readStored(
    (revision === undefined
      ? db.prepare(selectLatest).get()
      : db
          .prepare("SELECT revision,snapshot FROM " + TABLE + " WHERE revision=? ORDER BY seq DESC LIMIT 1")
          .get(revision)) as Stored | undefined,
  );
}
export function listProjectMemoryRevisions(db: DatabaseSync): { revision: string; updatedAt: string | null }[] {
  if (!available(db)) return [];
  return db
    .prepare("SELECT revision,updated_at AS updatedAt FROM " + TABLE + " ORDER BY seq DESC LIMIT ?")
    .all(MEMORY_HISTORY) as { revision: string; updatedAt: string | null }[];
}
