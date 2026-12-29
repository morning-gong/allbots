import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  checkpointContent,
  checkpointHash,
  checkpointName,
  CHECKPOINT_CONTENT_BYTES,
  CHECKPOINT_RUN_COUNT,
  CHECKPOINT_RUN_BYTES,
  type MemoryCheckpointDescriptor,
  type MemoryCheckpointEvidence,
  type MemoryCheckpointPublish,
  type MemoryCheckpointRead,
  type MemoryCheckpointScope,
  type MemoryCheckpointTarget,
} from "./memory-checkpoint.ts";

const KEY = "memory-access.key";
const DB = "memory-access.sqlite";
const LIMIT = 8192;
const PUBLISH_LIMIT = 16 * 1024;
const MAX_EVIDENCE = 128 * 1024;
const MAX_RESPONSE = 512 * 1024;
const MAX_REQUESTS = 512;
const SHA = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_.:-]{1,96}$/;
const TASK = /^[a-z][a-z0-9-]{0,47}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export type MemorySharingPolicy = {
  enabled: boolean;
  readers?: Record<string, { tasks: string[]; source?: true; checkpoints?: true }>;
  checkpointPublishers?: Record<string, string[]>;
};
export type MemoryReaderAttempt = {
  run: number;
  task: string;
  version: number;
  route: { id: string };
  status: "reserved" | "unknown" | "done";
  dependencyVersions?: Record<string, number>;
};
export type MemoryAccessState = {
  config: { memorySharing?: MemorySharingPolicy };
  tasks: {
    id: string;
    version: number;
    route?: string;
    accepted?: unknown;
    acceptedRun?: number;
    dependencies?: string[];
    cancelled?: boolean;
    paused?: boolean;
  }[];
  attempts: MemoryReaderAttempt[];
  approvals?: { task: string; decision?: string }[];
  ideas?: { status: string; proposal?: { affected: string[] } }[];
};
export type MemoryReadRequest = {
  id: string;
  kind: "artifact" | "source";
  targetTask: string;
  run: number;
  version: number;
  name: string;
  expectedSha256?: string;
};
export type MemorySnapshotRequest = { id: string; kind: "snapshot"; revision?: string };
export type MemoryIndexRequest = { id: string; kind: "index"; targetTask: string; version: number };
export type MemorySuggestionsRequest = { id: string; kind: "suggestions" };
type NamedRequest = MemoryReadRequest | MemoryIndexRequest;
export type MemoryCheckpointIndexRequest = MemoryCheckpointTarget & { id: string; kind: "checkpoint-index" };
export type MemoryCheckpointReadRequest = MemoryCheckpointRead & { id: string; kind: "checkpoint" };
type CheckpointRequest = MemoryCheckpointIndexRequest | MemoryCheckpointReadRequest;
type PublishRequest = { id: string; kind: "checkpoint-publish"; name: string; text: string };
type Request = NamedRequest | MemorySnapshotRequest | MemorySuggestionsRequest | CheckpointRequest | PublishRequest;
function checkpointRequest(req: Request): req is CheckpointRequest {
  return req.kind === "checkpoint" || req.kind === "checkpoint-index";
}
function namedRequest(req: Request): req is NamedRequest {
  return req.kind === "artifact" || req.kind === "source" || req.kind === "index";
}
export type MemorySuggestionScope = { task: string; run: number; version: number; route: string };
export type MemorySuggestion = {
  id: string;
  text: string;
  targetTask: string;
  version: number;
  submittedAt: string;
  mode: "suggestion";
};
export type MemoryEvidenceDescriptor = {
  kind: "artifact" | "source";
  task: string;
  run: number;
  version: number;
  producerVersion: number;
  name: string;
  sha256?: string;
  bytes?: number;
};
export type MemoryEvidence = {
  text: string;
  sha256: string;
  bytes: number;
  task: string;
  run: number;
  version: number;
  producerVersion: number;
  name: string;
  kind: "artifact" | "source";
};
export type MemoryAccessCallbacks = {
  state: () => MemoryAccessState;
  snapshot: (revision?: string) => unknown | Promise<unknown>;
  readEvidence: (request: MemoryReadRequest) => MemoryEvidence | undefined | Promise<MemoryEvidence | undefined>;
  readIndex?: (request: {
    targetTask: string;
    version: number;
    includeSource: boolean;
  }) => readonly MemoryEvidenceDescriptor[] | undefined | Promise<readonly MemoryEvidenceDescriptor[] | undefined>;
  readSuggestions?: (
    scope: MemorySuggestionScope,
  ) => readonly MemorySuggestion[] | undefined | Promise<readonly MemorySuggestion[] | undefined>;
  publishCheckpoint?: (
    source: MemoryCheckpointScope,
    request: MemoryCheckpointPublish,
  ) => MemoryCheckpointDescriptor | undefined | Promise<MemoryCheckpointDescriptor | undefined>;
  readCheckpointIndex?: (
    reader: MemoryCheckpointScope,
    target: MemoryCheckpointTarget,
  ) => readonly MemoryCheckpointDescriptor[] | undefined | Promise<readonly MemoryCheckpointDescriptor[] | undefined>;
  readCheckpoint?: (
    reader: MemoryCheckpointScope,
    target: MemoryCheckpointRead,
  ) => MemoryCheckpointEvidence | undefined | Promise<MemoryCheckpointEvidence | undefined>;
};
export type MemoryGrant = { url: string; token: string; readerRun: number; publish?: { url: string; token: string } };
export type MemoryAuditRecord = {
  readerRun: number;
  readerTask: string;
  readerVersion: number;
  readerRoute: string;
  idHash: string;
  scopeHash: string;
  requestHash: string;
  kind: Request["kind"];
  targetTask: string | null;
  targetRun: number | null;
  targetVersion: number | null;
  targetName: string | null;
  requestedRevision: string | null;
  requestedSha256: string | null;
  resultRevision: string | null;
  resultSha256: string | null;
  resultBytes: number | null;
  responseSha256: string | null;
  state: string;
  status: number;
  at: string;
};
type Scope = MemoryCheckpointScope & {
  hash: string;
  publishHash: string;
  allowed: Set<string>;
  source: boolean;
  checkpoints: boolean;
  publishNames: Set<string>;
};
type Success = {
  status: 200;
  state: "ok";
  data: unknown;
  sha256: string;
  bytes: number;
  responseSha256: string;
  revision?: string;
};
type Failure = { status: number; state: string };
type Outcome = Success | Failure;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Canonical JSON keeps policy and response identity independent of property insertion order. Source strings are
// never normalized or truncated: the evidence digest covers precisely the UTF-8 returned to the reader.
function stableJson(value: unknown): string {
  function sort(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(sort);
    if (object(item))
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .filter((key) => item[key] !== undefined)
          .map((key) => [key, sort(item[key])]),
      );
    return item;
  }
  const encoded = JSON.stringify(sort(value));
  assert(typeof encoded === "string", "Non-JSON memory data");
  return encoded;
}
function checkPrivate(path: string) {
  const stat = lstatSync(path);
  assert(stat.isFile() && !stat.isSymbolicLink(), "Invalid memory access file");
  // Windows privacy is inherited from the owner-controlled project directory; Unix files must be owner-only.
  assert(process.platform === "win32" || !(stat.mode & 0o077), "Memory access file must be private");
  return stat;
}
function privateCreate(path: string, data: Buffer) {
  try {
    writeFileSync(path, data, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return checkPrivate(path);
}
function readKey(root: string) {
  const path = join(root, KEY);
  const stat = privateCreate(path, randomBytes(32));
  assert(stat.size === 32, "Invalid memory access key");
  const key = readFileSync(path);
  assert(key.length === 32, "Invalid memory access key");
  return key;
}
function openAudit(root: string): DatabaseSync {
  const path = join(root, DB);
  privateCreate(path, Buffer.alloc(0));
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=2000; PRAGMA journal_mode=DELETE;");
  db.exec(
    "CREATE TABLE IF NOT EXISTS reads (" +
      "readerRun INTEGER NOT NULL, readerTask TEXT NOT NULL, readerVersion INTEGER NOT NULL, readerRoute TEXT NOT NULL," +
      "idHash TEXT NOT NULL, scopeHash TEXT NOT NULL, requestHash TEXT NOT NULL, kind TEXT NOT NULL," +
      "targetTask TEXT, targetRun INTEGER, targetVersion INTEGER, targetName TEXT, requestedRevision TEXT, requestedSha256 TEXT," +
      "resultRevision TEXT, resultSha256 TEXT, resultBytes INTEGER, responseSha256 TEXT," +
      "state TEXT NOT NULL, status INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY(readerRun,idHash))",
  );
  return db;
}
function auditRows(db: DatabaseSync, limit = 200): MemoryAuditRecord[] {
  assert(Number.isSafeInteger(limit) && limit > 0 && limit <= 1000, "Invalid audit limit");
  return db.prepare("SELECT * FROM reads ORDER BY rowid DESC LIMIT ?").all(limit) as unknown as MemoryAuditRecord[];
}
export function readMemoryAudit(root: string, limit = 200): MemoryAuditRecord[] {
  if (!existsSync(root)) return [];
  const path = join(realpathSync(root), DB);
  if (!existsSync(path)) return [];
  checkPrivate(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return auditRows(db, limit);
  } finally {
    db.close();
  }
}

function scopes(root: string, state: MemoryAccessState): Scope[] {
  const policy = state.config.memorySharing;
  if (policy?.enabled !== true) return [];
  const policyHash = checkpointHash(policy);
  const result: Scope[] = [];
  for (const attempt of state.attempts) {
    if (
      attempt.status !== "reserved" ||
      !positive(attempt.run) ||
      !positive(attempt.version) ||
      !TASK.test(attempt.task)
    )
      continue;
    const task = state.tasks.find((t) => t.id === attempt.task);
    if (
      !task ||
      task.version !== attempt.version ||
      task.route !== attempt.route.id ||
      task.accepted !== undefined ||
      task.cancelled ||
      task.paused ||
      state.attempts.some((a) => a.task === attempt.task && a.version === attempt.version && a.run > attempt.run)
    )
      continue;
    const rule =
      policy.readers && Object.hasOwn(policy.readers, attempt.task) ? policy.readers[attempt.task] : undefined;
    const routeHash = checkpointHash(attempt.route);
    const allowed =
      Array.isArray(rule?.tasks) && rule.tasks.every((id) => typeof id === "string" && TASK.test(id)) ? rule.tasks : [];
    const scopeHash = digest(
      stableJson({
        format: "allbots-memory-access-v1",
        root,
        run: attempt.run,
        task: attempt.task,
        version: attempt.version,
        route: attempt.route.id,
        routeHash,
        policyHash,
      }),
    );
    const declared =
      Object.hasOwn(policy, "checkpointPublishers") &&
      policy.checkpointPublishers &&
      Object.hasOwn(policy.checkpointPublishers, attempt.task)
        ? policy.checkpointPublishers[attempt.task]
        : undefined;
    const publishNames =
      Array.isArray(declared) && declared.length > 0 && declared.length <= 4 && declared.every(checkpointName)
        ? declared
        : [];
    result.push({
      run: attempt.run,
      task: attempt.task,
      version: attempt.version,
      route: attempt.route.id,
      routeHash,
      policyHash,
      hash: scopeHash,
      publishHash: checkpointHash({ format: "allbots-memory-publish-v1", scopeHash }),
      allowed: new Set(allowed),
      source: rule?.source === true,
      checkpoints:
        !!rule &&
        Object.hasOwn(policy, "readers") &&
        Object.hasOwn(rule, "checkpoints") &&
        Object.hasOwn(rule, "tasks") &&
        rule.checkpoints === true,
      publishNames: new Set(publishNames),
    });
  }
  return result;
}
function checkpointHeld(state: MemoryAccessState, task: string) {
  return (
    !!state.approvals?.some((a) => a.task === task && !a.decision) ||
    !!state.ideas?.some((i) => i.status === "awaiting-decision" && i.proposal?.affected.includes(task))
  );
}
function scopeIdentity(scope: Scope): MemoryCheckpointScope {
  const { task, run, version, route, routeHash, policyHash } = scope;
  return { task, run, version, route, routeHash, policyHash };
}
function checkpointTarget(root: string, state: MemoryAccessState, request: CheckpointRequest) {
  const source = scopes(root, state).find(
    (s) => s.task === request.targetTask && s.run === request.run && s.version === request.version,
  );
  if (!source || checkpointHeld(state, source.task) || !source.publishNames.size) return;
  return source;
}
function validName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.isWellFormed() &&
    name.length > 0 &&
    name.length <= 512 &&
    !/[\x00-\x1f\x7f\\:%]/.test(name) &&
    name.split("/").every((part) => part.length > 0 && part !== "." && part !== "..")
  );
}
function logicalName(kind: "artifact" | "source", run: number, name: unknown): name is string {
  return (
    validName(name) &&
    (kind === "artifact"
      ? /^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(name)
      : new RegExp("^@source/run-" + run + "(?:/change-[1-9][0-9]{0,3})?$").test(name))
  );
}
const onlyKeys = (value: Record<string, unknown>, fields: string[]) =>
  Object.keys(value).every((key) => fields.includes(key));
function requestFrom(value: unknown, publish = false): Request | undefined {
  if (!object(value) || typeof value.id !== "string" || !ID.test(value.id)) return;
  if (publish) {
    if (!onlyKeys(value, ["id", "name", "text"]) || !checkpointName(value.name) || typeof value.text !== "string")
      return;
    return { id: value.id, kind: "checkpoint-publish", name: value.name, text: value.text };
  }
  if (value.kind === "suggestions")
    return onlyKeys(value, ["id", "kind"]) ? { id: value.id, kind: "suggestions" } : undefined;
  if (value.kind === "snapshot") {
    if (
      !onlyKeys(value, ["id", "kind", "revision"]) ||
      (value.revision !== undefined && (typeof value.revision !== "string" || !SHA.test(value.revision)))
    )
      return;
    return { id: value.id, kind: value.kind, ...(value.revision !== undefined && { revision: value.revision }) };
  }
  if (value.kind === "index") {
    if (
      !onlyKeys(value, ["id", "kind", "targetTask", "version"]) ||
      typeof value.targetTask !== "string" ||
      !TASK.test(value.targetTask) ||
      !positive(value.version)
    )
      return;
    return { id: value.id, kind: "index", targetTask: value.targetTask, version: value.version };
  }
  if (value.kind === "checkpoint-index" || value.kind === "checkpoint") {
    const target =
      typeof value.targetTask === "string" &&
      TASK.test(value.targetTask) &&
      positive(value.run) &&
      positive(value.version);
    if (!target) return;
    const base = {
      id: value.id,
      targetTask: value.targetTask as string,
      run: value.run as number,
      version: value.version as number,
    };
    if (value.kind === "checkpoint-index")
      return onlyKeys(value, ["id", "kind", "targetTask", "run", "version"])
        ? { ...base, kind: "checkpoint-index" }
        : undefined;
    if (
      !onlyKeys(value, ["id", "kind", "targetTask", "run", "version", "name", "checkpointId", "expectedSha256"]) ||
      !checkpointName(value.name) ||
      typeof value.checkpointId !== "string" ||
      !SHA.test(value.checkpointId) ||
      typeof value.expectedSha256 !== "string" ||
      !SHA.test(value.expectedSha256)
    )
      return;
    return {
      ...base,
      kind: "checkpoint",
      name: value.name,
      checkpointId: value.checkpointId,
      expectedSha256: value.expectedSha256,
    };
  }
  if (value.kind !== "artifact" && value.kind !== "source") return;
  if (
    !onlyKeys(value, ["id", "kind", "targetTask", "run", "version", "name", "expectedSha256"]) ||
    typeof value.targetTask !== "string" ||
    !TASK.test(value.targetTask) ||
    !positive(value.run) ||
    !positive(value.version) ||
    !logicalName(value.kind, value.run, value.name) ||
    (value.expectedSha256 !== undefined &&
      (typeof value.expectedSha256 !== "string" || !SHA.test(value.expectedSha256)))
  )
    return;
  return {
    id: value.id,
    kind: value.kind,
    targetTask: value.targetTask,
    run: value.run,
    version: value.version,
    name: value.name,
    ...(value.expectedSha256 !== undefined && { expectedSha256: value.expectedSha256 }),
  };
}
function targetStamp(state: MemoryAccessState, req: MemoryReadRequest | MemoryIndexRequest): string | undefined {
  const task = state.tasks.find((t) => t.id === req.targetTask);
  const producers = state.attempts.filter(
    (a) => (req.kind === "index" || a.run === req.run) && a.task === req.targetTask && a.status === "done",
  );
  if (
    !task ||
    task.version !== req.version ||
    task.accepted === undefined ||
    task.cancelled ||
    !producers.length ||
    state.approvals?.some((a) => a.task === req.targetTask && !a.decision)
  )
    return;
  // Recheck the same accepted data and dependency identities after IO. A version number alone does not pin
  // the accepted producer/bytes when an owner or another worker changes state concurrently.
  return digest(
    stableJson({
      version: task.version,
      acceptedRun: task.acceptedRun,
      accepted: task.accepted,
      producers: producers.map((producer) => ({
        run: producer.run,
        version: producer.version,
        route: producer.route.id,
        dependencyVersions: producer.dependencyVersions,
      })),
      dependencies: (task.dependencies ?? []).map((id) => {
        const dep = state.tasks.find((t) => t.id === id);
        return {
          id,
          version: dep?.version,
          acceptedRun: dep?.acceptedRun,
          accepted: dep?.accepted,
          cancelled: dep?.cancelled,
        };
      }),
    }),
  );
}
const failure = (status: number, state: string): Failure => ({ status, state });
function callbackFailure(error: unknown): Failure {
  const code = object(error) ? error.code : undefined;
  switch (code) {
    case "invalid":
      return failure(400, "invalid-request");
    case "unauthorized":
      return failure(403, "forbidden");
    case "stale":
    case "integrity":
      return failure(409, "stale-read");
    case "conflict":
      return failure(409, "request-id-conflict");
    case "quota":
      return failure(429, "request-limit");
    case "invalid-request":
      return failure(400, "invalid-request");
    case "secret":
    case "unsafe-content":
      return failure(403, "forbidden");
    case "oversize":
      return failure(413, "oversize");
    case "not-found":
      return failure(404, "not-found");
    case "stale-version":
    case "not-accepted":
    case "unproven-origin":
    case "stale-run":
    case "source-changed":
    case "hash-mismatch":
      return failure(409, "stale-read");
    default:
      return failure(404, "unavailable");
  }
}
class BodyError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
function body(req: IncomingMessage, limit = LIMIT): Promise<unknown> {
  const length = req.headers["content-length"];
  if (typeof length === "string" && Number(length) > limit) return Promise.reject(new BodyError(413, "oversize"));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0,
      ended = false;
    req.on("data", (chunk: Buffer) => {
      if (ended) return;
      size += chunk.length;
      if (size > limit) {
        ended = true;
        reject(new BodyError(413, "oversize"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (ended) return;
      ended = true;
      try {
        resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
      } catch {
        reject(new BodyError(400, "invalid-request"));
      }
    });
    req.on("error", () => {
      if (!ended) {
        ended = true;
        reject(new BodyError(400, "invalid-request"));
      }
    });
    req.on("aborted", () => {
      if (!ended) {
        ended = true;
        reject(new BodyError(400, "invalid-request"));
      }
    });
  });
}
function respond(res: ServerResponse, status: number, value: unknown) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    connection: "close",
  });
  res.end(stableJson(value));
}
const outBody = (outcome: Outcome) =>
  outcome.state === "ok" && "data" in outcome
    ? { ok: true, data: outcome.data, sha256: outcome.sha256 }
    : { ok: false, error: outcome.state };

function checkedCheckpoint(value: unknown, source: Scope): MemoryCheckpointDescriptor | undefined {
  if (
    !object(value) ||
    value.kind !== "checkpoint" ||
    value.provisional !== true ||
    value.task !== source.task ||
    value.run !== source.run ||
    value.version !== source.version ||
    !checkpointName(value.name) ||
    !source.publishNames.has(value.name) ||
    typeof value.checkpointId !== "string" ||
    !SHA.test(value.checkpointId) ||
    typeof value.sha256 !== "string" ||
    !SHA.test(value.sha256) ||
    !positive(value.bytes) ||
    value.bytes > CHECKPOINT_CONTENT_BYTES ||
    typeof value.publishedAt !== "string" ||
    value.publishedAt.length > 64 ||
    !Number.isFinite(Date.parse(value.publishedAt)) ||
    new Date(value.publishedAt).toISOString() !== value.publishedAt
  )
    return;
  return {
    kind: "checkpoint",
    provisional: true,
    checkpointId: value.checkpointId,
    task: source.task,
    run: source.run,
    version: source.version,
    name: value.name,
    sha256: value.sha256,
    bytes: value.bytes,
    publishedAt: value.publishedAt,
  };
}
function checkpointSuccess(
  data: MemoryCheckpointDescriptor | MemoryCheckpointEvidence | readonly MemoryCheckpointDescriptor[],
): Success {
  const json = stableJson(data);
  const descriptor = Array.isArray(data) ? undefined : (data as MemoryCheckpointDescriptor);
  return {
    status: 200,
    state: "ok",
    data,
    sha256: descriptor?.sha256 ?? digest(json),
    bytes: descriptor?.bytes ?? bytes(json),
    responseSha256: digest(json),
    ...(descriptor && { revision: descriptor.checkpointId }),
  };
}

export function createMemoryAccess(rootPath: string, callbacks: MemoryAccessCallbacks) {
  assert(callbacks.state().config.memorySharing?.enabled === true, "Shared memory access is not enabled by the owner");
  const root = realpathSync(rootPath);
  const secret = readKey(root);
  const db = openAudit(root);
  let url: string | undefined,
    host: string | undefined,
    closing = false,
    closed = false;
  const tokenFor = (scope: Scope, publish = false) =>
    createHmac("sha256", secret)
      .update(publish ? scope.publishHash : scope.hash)
      .digest("base64url");
  function authenticate(token: string, state: MemoryAccessState, publish = false) {
    const candidate = Buffer.from(token, "base64url");
    if (candidate.length !== 32 || candidate.toString("base64url") !== token) return;
    let match: Scope | undefined;
    for (const scope of scopes(root, state)) {
      if (publish && (!scope.publishNames.size || checkpointHeld(state, scope.task))) continue;
      if (timingSafeEqual(candidate, Buffer.from(tokenFor(scope, publish), "base64url"))) match = scope;
    }
    return match;
  }
  function containsGrant(text: string, state: MemoryAccessState) {
    return scopes(root, state).some((scope) => text.includes(tokenFor(scope)) || text.includes(tokenFor(scope, true)));
  }
  const byId = db.prepare("SELECT * FROM reads WHERE readerRun=? AND idHash=?");
  const count = db.prepare("SELECT COUNT(*) AS count FROM reads WHERE readerRun=?");
  const insert = db.prepare(
    "INSERT OR IGNORE INTO reads (readerRun,readerTask,readerVersion,readerRoute,idHash,scopeHash,requestHash,kind,targetTask,targetRun,targetVersion,targetName,requestedRevision,requestedSha256,resultRevision,resultSha256,resultBytes,responseSha256,state,status,at) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM reads WHERE readerRun=?) < ?",
  );
  // The publication's intent and its receipt are separate facts. The same durable read/write ID slot is
  // reserved before invoking any effectful callback; a successful receipt can settle it only once.
  // The Project store owns crash-safe publication idempotence. An unconfirmed transport acknowledgement
  // may be retried with the exact same scope/body, but must never erase a confirmed descriptor.
  const settlePublication = db.prepare(
    "UPDATE reads SET resultRevision=?,resultSha256=?,resultBytes=?,responseSha256=?,state=?,status=? " +
      "WHERE readerRun=? AND idHash=? AND scopeHash=? AND requestHash=? AND kind='checkpoint-publish' AND resultRevision IS NULL",
  );
  const find = (run: number, idHash: string) => byId.get(run, idHash) as unknown as MemoryAuditRecord | undefined;
  function record(scope: Scope, req: Request, idHash: string, requestHash: string, outcome: Outcome) {
    const success = outcome.state === "ok" && "data" in outcome ? outcome : undefined;
    const named = req.kind === "artifact" || req.kind === "source" || req.kind === "checkpoint";
    const own = req.kind === "suggestions" || req.kind === "checkpoint-publish";
    insert.run(
      scope.run,
      scope.task,
      scope.version,
      scope.route,
      idHash,
      req.kind === "checkpoint-publish" ? scope.publishHash : scope.hash,
      requestHash,
      req.kind,
      own ? scope.task : namedRequest(req) || checkpointRequest(req) ? req.targetTask : null,
      own ? scope.run : named || checkpointRequest(req) ? req.run : null,
      own ? scope.version : namedRequest(req) || checkpointRequest(req) ? req.version : null,
      named || req.kind === "checkpoint-publish" ? req.name : null,
      req.kind === "snapshot" ? (req.revision ?? null) : req.kind === "checkpoint" ? req.checkpointId : null,
      named
        ? (req.expectedSha256 ?? null)
        : req.kind === "checkpoint-publish" && req.text.isWellFormed()
          ? digest(req.text)
          : null,
      success?.revision ?? null,
      success?.sha256 ?? null,
      success?.bytes ?? null,
      success?.responseSha256 ?? null,
      outcome.state,
      outcome.status,
      new Date().toISOString(),
      scope.run,
      MAX_REQUESTS,
    );
    return find(scope.run, idHash);
  }
  async function fetchData(
    req: Request,
    state: MemoryAccessState,
    scope: Scope,
    original?: MemoryAuditRecord,
  ): Promise<Outcome> {
    try {
      if (req.kind === "checkpoint-publish") {
        if (!callbacks.publishCheckpoint) return failure(404, "unavailable");
        if (!scope.publishNames.has(req.name)) return failure(403, "forbidden");
        if (bytes(req.text) > CHECKPOINT_CONTENT_BYTES) return failure(413, "oversize");
        const content = checkpointContent(req.name, req.text);
        const idHash = digest(req.id);
        const value = await callbacks.publishCheckpoint(scopeIdentity(scope), {
          idHash,
          requestHash: checkpointHash({ idHash, name: req.name, text: req.text }),
          name: req.name,
          text: req.text,
          ...content,
        });
        if (value === undefined) return failure(404, "unavailable");
        const descriptor = checkedCheckpoint(value, scope);
        if (
          !descriptor ||
          descriptor.name !== req.name ||
          descriptor.sha256 !== content.sha256 ||
          descriptor.bytes !== content.bytes
        )
          return failure(409, "stale-read");
        return checkpointSuccess(descriptor);
      }
      if (checkpointRequest(req)) {
        const source = checkpointTarget(root, state, req);
        if (!source) return failure(409, "stale-read");
        const target = { targetTask: req.targetTask, run: req.run, version: req.version };
        if (req.kind === "checkpoint-index") {
          if (!callbacks.readCheckpointIndex) return failure(404, "unavailable");
          const list = await callbacks.readCheckpointIndex(scopeIdentity(scope), target);
          if (!Array.isArray(list)) return failure(404, "unavailable");
          if (list.length > CHECKPOINT_RUN_COUNT) return failure(413, "oversize");
          const entries = new Map<string, MemoryCheckpointDescriptor>();
          for (const value of list) {
            const descriptor = checkedCheckpoint(value, source);
            if (!descriptor || entries.has(descriptor.checkpointId)) return failure(409, "stale-read");
            entries.set(descriptor.checkpointId, descriptor);
          }
          if ([...entries.values()].reduce((n, entry) => n + entry.bytes, 0) > CHECKPOINT_RUN_BYTES)
            return failure(413, "oversize");
          return checkpointSuccess([...entries.values()].sort((a, b) => a.checkpointId.localeCompare(b.checkpointId)));
        }
        if (!source.publishNames.has(req.name)) return failure(403, "forbidden");
        if (!callbacks.readCheckpoint) return failure(404, "unavailable");
        const value = await callbacks.readCheckpoint(scopeIdentity(scope), {
          ...target,
          name: req.name,
          checkpointId: req.checkpointId,
          expectedSha256: req.expectedSha256,
        });
        if (value === undefined) return failure(404, "not-found");
        const descriptor = checkedCheckpoint(value, source);
        if (
          !descriptor ||
          descriptor.name !== req.name ||
          descriptor.checkpointId !== req.checkpointId ||
          descriptor.sha256 !== req.expectedSha256 ||
          !object(value) ||
          typeof value.text !== "string"
        )
          return failure(409, "stale-read");
        if (bytes(value.text) > CHECKPOINT_CONTENT_BYTES) return failure(413, "oversize");
        let content: { sha256: string; bytes: number };
        try {
          content = checkpointContent(descriptor.name, value.text);
        } catch {
          return failure(409, "stale-read");
        }
        if (content.sha256 !== descriptor.sha256 || content.bytes !== descriptor.bytes)
          return failure(409, "stale-read");
        return checkpointSuccess({ ...descriptor, text: value.text });
      }
      if (req.kind === "suggestions") {
        if (!callbacks.readSuggestions) return failure(404, "unavailable");
        const found = await callbacks.readSuggestions({
          task: scope.task,
          run: scope.run,
          version: scope.version,
          route: scope.route,
        });
        if (!Array.isArray(found)) return failure(404, "unavailable");
        if (found.length > 32) return failure(413, "oversize");
        const list: MemorySuggestion[] = [];
        const ids = new Set<string>();
        for (const value of found) {
          if (
            !object(value) ||
            value.targetTask !== scope.task ||
            value.version !== scope.version ||
            value.mode !== "suggestion"
          )
            return failure(403, "forbidden");
          if (
            typeof value.id !== "string" ||
            !ID.test(value.id) ||
            ids.has(value.id) ||
            typeof value.text !== "string" ||
            !value.text.isWellFormed() ||
            !value.text.trim() ||
            /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value.text) ||
            typeof value.submittedAt !== "string" ||
            value.submittedAt.length > 64 ||
            !Number.isFinite(Date.parse(value.submittedAt))
          )
            return failure(409, "stale-read");
          if (bytes(value.text) > 8192) return failure(413, "oversize");
          ids.add(value.id);
          list.push({
            id: value.id,
            text: value.text,
            targetTask: scope.task,
            version: scope.version,
            submittedAt: value.submittedAt,
            mode: "suggestion",
          });
        }
        const json = stableJson(list);
        if (bytes(json) > 128 * 1024) return failure(413, "oversize");
        return {
          status: 200,
          state: "ok",
          data: list,
          sha256: digest(json),
          bytes: bytes(json),
          responseSha256: digest(json),
        };
      }
      if (req.kind === "snapshot") {
        const asked = req.revision ?? original?.resultRevision ?? undefined;
        const value = await callbacks.snapshot(asked);
        if (value === undefined) return failure(404, "not-found");
        if (
          !object(value) ||
          typeof value.revision !== "string" ||
          !SHA.test(value.revision) ||
          (asked !== undefined && value.revision !== asked)
        )
          return failure(409, "stale-read");
        const json = stableJson(value);
        if (bytes(json) > MAX_RESPONSE) return failure(413, "oversize");
        return {
          status: 200,
          state: "ok",
          data: JSON.parse(json),
          sha256: digest(json),
          bytes: bytes(json),
          responseSha256: digest(json),
          revision: value.revision,
        };
      }
      if (req.kind === "index") {
        if (!callbacks.readIndex) return failure(404, "unavailable");
        const found = await callbacks.readIndex({
          targetTask: req.targetTask,
          version: req.version,
          includeSource: scope.source,
        });
        if (!Array.isArray(found)) return failure(404, "unavailable");
        if (found.length > 512) return failure(413, "oversize");
        const entries = new Map<string, MemoryEvidenceDescriptor>();
        for (const item of found) {
          if (
            !object(item) ||
            (item.kind !== "artifact" && item.kind !== "source") ||
            (item.kind === "source" && !scope.source) ||
            item.task !== req.targetTask ||
            item.version !== req.version ||
            !positive(item.run) ||
            !positive(item.producerVersion) ||
            item.producerVersion > req.version ||
            typeof item.sha256 !== "string" ||
            !SHA.test(item.sha256) ||
            typeof item.bytes !== "number" ||
            !Number.isSafeInteger(item.bytes) ||
            item.bytes < 0 ||
            item.bytes > MAX_EVIDENCE ||
            !validName(item.name)
          )
            continue;
          if (!logicalName(item.kind, item.run, item.name)) continue;
          if (
            !state.attempts.some(
              (a) =>
                a.run === item.run &&
                a.task === req.targetTask &&
                a.version === item.producerVersion &&
                a.status === "done",
            )
          )
            continue;
          const entry: MemoryEvidenceDescriptor = {
            kind: item.kind,
            task: req.targetTask,
            run: item.run,
            version: req.version,
            producerVersion: item.producerVersion,
            name: item.name,
            sha256: item.sha256,
            bytes: item.bytes,
          };
          const key = stableJson([entry.kind, entry.run, entry.name]);
          const previous = entries.get(key);
          if (previous && stableJson(previous) !== stableJson(entry)) return failure(409, "stale-read");
          entries.set(key, entry);
        }
        const data = [...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, entry]) => entry);
        const json = stableJson(data);
        if (bytes(json) > MAX_RESPONSE) return failure(413, "oversize");
        return {
          status: 200,
          state: "ok",
          data,
          sha256: digest(json),
          bytes: bytes(json),
          responseSha256: digest(json),
        };
      }
      const value = await callbacks.readEvidence(req);
      if (value === undefined) return failure(404, "not-found");
      if (
        !object(value) ||
        typeof value.text !== "string" ||
        !value.text.isWellFormed() ||
        typeof value.sha256 !== "string" ||
        !SHA.test(value.sha256) ||
        value.task !== req.targetTask ||
        value.run !== req.run ||
        value.version !== req.version ||
        value.name !== req.name ||
        value.kind !== req.kind ||
        !positive(value.producerVersion) ||
        value.producerVersion > req.version ||
        value.bytes !== bytes(value.text)
      )
        return failure(409, "stale-read");
      if (value.bytes > MAX_EVIDENCE) return failure(413, "oversize");
      if (
        digest(value.text) !== value.sha256 ||
        (req.expectedSha256 !== undefined && req.expectedSha256 !== value.sha256)
      )
        return failure(409, "stale-read");
      const evidence: MemoryEvidence = {
        text: value.text,
        sha256: value.sha256,
        bytes: value.bytes,
        task: value.task,
        run: value.run,
        version: value.version,
        producerVersion: value.producerVersion,
        name: value.name,
        kind: value.kind,
      };
      const json = stableJson(evidence);
      if (bytes(json) > MAX_RESPONSE) return failure(413, "oversize");
      return {
        status: 200,
        state: "ok",
        data: evidence,
        sha256: evidence.sha256,
        bytes: evidence.bytes,
        responseSha256: digest(json),
      };
    } catch (error) {
      return callbackFailure(error);
    }
  }
  async function handlePublication(
    res: ServerResponse,
    token: string,
    scope: Scope,
    input: PublishRequest,
    idHash: string,
    requestHash: string,
  ) {
    // The insert is one atomic SQLite statement, including the per-run quota. A simultaneous ordinary
    // read may win the same ID before this write, but in that case the effectful store is *never* called.
    const claimed =
      find(scope.run, idHash) ?? record(scope, input, idHash, requestHash, failure(202, "pending-publication"));
    if (!claimed) return respond(res, 429, { ok: false, error: "request-limit" });
    if (
      claimed.kind !== "checkpoint-publish" ||
      claimed.scopeHash !== scope.publishHash ||
      claimed.requestHash !== requestHash
    )
      return respond(res, 409, { ok: false, error: "request-id-conflict" });
    // A verified receipt whose original response was denied must not be reissued as a successful read.
    if (claimed.resultRevision !== null && claimed.state !== "ok")
      return respond(res, claimed.status, {
        ok: false,
        error: claimed.status === 401 ? "unauthorized" : "committed-but-denied",
      });

    let result: Outcome;
    let before: MemoryAccessState | undefined;
    try {
      before = callbacks.state();
      const current = authenticate(token, before, true);
      result =
        !current || current.publishHash !== scope.publishHash
          ? failure(401, "unauthorized")
          : await fetchData(input, before, current, claimed);
    } catch {
      result = failure(500, "unavailable");
    }
    // A process/service shutdown may occur after the Project store commits but before acknowledgement.
    // The durable pending row remains; an exact retry through a new listener reconciles the same store receipt.
    if (closed) return;
    const receipt = result.state === "ok" && "data" in result ? result : undefined;
    let denial: Failure | undefined;
    if (closing) denial = failure(503, "closed");
    else {
      try {
        const after = callbacks.state();
        const still = authenticate(token, after, true);
        if (!still || still.publishHash !== scope.publishHash) denial = failure(401, "unauthorized");
        else if (
          receipt &&
          ((before && containsGrant(stableJson(receipt.data), before)) ||
            containsGrant(stableJson(receipt.data), after))
        )
          denial = failure(403, "forbidden");
      } catch {
        denial = failure(500, "unavailable");
      }
    }
    // Preserve the verified publication metadata even when its response is now forbidden. A false or
    // incomplete callback result cannot prove nonpublication, so an exact retry may still reconcile it.
    // A concurrent exact callback that has already settled a receipt wins; later errors cannot wipe it.
    settlePublication.run(
      receipt?.revision ?? null,
      receipt?.sha256 ?? null,
      receipt?.bytes ?? null,
      receipt?.responseSha256 ?? null,
      receipt ? (denial ? "committed-but-denied" : "ok") : "publication-unconfirmed",
      denial?.status ?? result.status,
      scope.run,
      idHash,
      scope.publishHash,
      requestHash,
    );
    if (denial) return respond(res, denial.status, outBody(denial));
    if (!receipt) return respond(res, result.status, outBody(result));
    const settled = find(scope.run, idHash);
    if (
      !settled ||
      settled.scopeHash !== scope.publishHash ||
      settled.requestHash !== requestHash ||
      settled.kind !== "checkpoint-publish"
    )
      return respond(res, 409, { ok: false, error: "request-id-conflict" });
    if (settled.state !== "ok")
      return respond(res, settled.status, {
        ok: false,
        error: settled.status === 401 ? "unauthorized" : "committed-but-denied",
      });
    if (
      settled.resultRevision !== receipt.revision ||
      settled.resultSha256 !== receipt.sha256 ||
      settled.resultBytes !== receipt.bytes ||
      settled.responseSha256 !== receipt.responseSha256
    )
      return respond(res, 409, { ok: false, error: "stale-read" });
    respond(res, receipt.status, outBody(receipt));
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (closing) {
      respond(res, 503, { ok: false, error: "closed" });
      return;
    }
    if (req.socket.remoteAddress !== "127.0.0.1" || req.headers.host !== host || req.headers.origin !== undefined) {
      respond(res, 403, { ok: false, error: "forbidden" });
      return;
    }
    const publishing = req.url === "/publish";
    if (req.url !== "/read" && !publishing) {
      respond(res, 404, { ok: false, error: "not-found" });
      return;
    }
    if (req.method !== "POST") {
      respond(res, 405, { ok: false, error: "method-not-allowed" });
      return;
    }
    const authorization = req.headers.authorization;
    const token =
      typeof authorization === "string" && authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!TOKEN.test(token)) {
      respond(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    const first = callbacks.state();
    const scope = authenticate(token, first, publishing);
    if (!scope) {
      respond(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    if (
      typeof req.headers["content-type"] !== "string" ||
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"]) ||
      req.headers["content-encoding"]
    ) {
      respond(res, 400, { ok: false, error: "invalid-request" });
      return;
    }
    let value: unknown;
    try {
      value = await body(req, publishing ? PUBLISH_LIMIT : LIMIT);
    } catch (error) {
      const reason = error instanceof BodyError ? error : new BodyError(400, "invalid-request");
      respond(res, reason.status, { ok: false, error: reason.code });
      return;
    }
    if (closing) {
      respond(res, 503, { ok: false, error: "closed" });
      return;
    }
    const input = requestFrom(value, publishing);
    if (!input) {
      respond(res, 400, { ok: false, error: "invalid-request" });
      return;
    }
    const state = callbacks.state();
    const current = authenticate(token, state, publishing);
    if (!current || current.hash !== scope.hash) {
      respond(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    const normalized = stableJson(input);
    if (containsGrant(normalized, state)) {
      respond(res, 400, { ok: false, error: "invalid-request" });
      return;
    }
    const idHash = digest(input.id),
      requestHash = digest(normalized);
    // Unlike read callbacks, a publication can mutate the durable Project store. Reserve its exact
    // shared request ID slot before that callback, even if an earlier service died mid-acknowledgement.
    if (input.kind === "checkpoint-publish") return handlePublication(res, token, scope, input, idHash, requestHash);
    const auditScope = publishing ? scope.publishHash : scope.hash;
    const original = find(scope.run, idHash);
    if (original && (original.scopeHash !== auditScope || original.requestHash !== requestHash)) {
      respond(res, 409, { ok: false, error: "request-id-conflict" });
      return;
    }
    if (original && original.state !== "ok") {
      respond(res, original.status, { ok: false, error: original.state });
      return;
    }
    if (!original && Number(count.get(scope.run)?.count ?? 0) >= MAX_REQUESTS) {
      respond(res, 429, { ok: false, error: "request-limit" });
      return;
    }
    let result: Outcome;
    let target: string | undefined;
    if (
      checkpointRequest(input) &&
      (!scope.checkpoints || !scope.allowed.has(input.targetTask) || checkpointHeld(state, scope.task))
    )
      result = failure(403, "forbidden");
    else if (checkpointRequest(input) && !(target = checkpointTarget(root, state, input)?.hash))
      result = failure(409, "stale-read");
    else if (
      namedRequest(input) &&
      (!scope.allowed.has(input.targetTask) || (input.kind === "source" && !scope.source))
    )
      result = failure(403, "forbidden");
    else if (namedRequest(input) && !(target = targetStamp(state, input))) result = failure(409, "stale-read");
    else result = await fetchData(input, state, scope, original);
    // Never hand a response to a grant revoked while an evidence/snapshot callback was running.
    if (closing) {
      respond(res, 503, { ok: false, error: "closed" });
      return;
    }
    let after = callbacks.state();
    let still = authenticate(token, after, publishing);
    if (!still || still.hash !== scope.hash) {
      if (!original) record(scope, input, idHash, requestHash, failure(401, "unauthorized"));
      respond(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    // Same-version advice can be superseded or dismissed without revoking the reader's grant. Re-read its
    // canonical scoped list before publication; only the same complete result is evidence for this request.
    // This is a checked snapshot, not an atomic lock on an independently running owner process.
    if (
      (input.kind === "suggestions" || input.kind === "checkpoint-index") &&
      result.state === "ok" &&
      "data" in result
    ) {
      if (
        input.kind === "checkpoint-index" &&
        (checkpointHeld(after, scope.task) || checkpointTarget(root, after, input)?.hash !== target)
      ) {
        result = failure(409, "stale-read");
      } else {
        const rechecked = await fetchData(input, after, still, original);
        if (closing) {
          respond(res, 503, { ok: false, error: "closed" });
          return;
        }
        after = callbacks.state();
        still = authenticate(token, after, publishing);
        if (!still || still.hash !== scope.hash) {
          if (!original) record(scope, input, idHash, requestHash, failure(401, "unauthorized"));
          respond(res, 401, { ok: false, error: "unauthorized" });
          return;
        }
        result =
          rechecked.state === "ok" &&
          "data" in rechecked &&
          rechecked.responseSha256 === result.responseSha256 &&
          rechecked.sha256 === result.sha256 &&
          rechecked.bytes === result.bytes
            ? rechecked
            : failure(409, "stale-read");
      }
    }
    if (result.state === "ok" && "data" in result) {
      if (namedRequest(input) && targetStamp(after, input) !== target) result = failure(409, "stale-read");
      else if (
        checkpointRequest(input) &&
        (checkpointHeld(after, scope.task) || checkpointTarget(root, after, input)?.hash !== target)
      )
        result = failure(409, "stale-read");
      else if (containsGrant(stableJson(result.data), state) || containsGrant(stableJson(result.data), after))
        result = failure(403, "forbidden");
    }
    const row = original ?? record(scope, input, idHash, requestHash, result);
    if (!row) {
      respond(res, 429, { ok: false, error: "request-limit" });
      return;
    }
    // Another service instance may have committed this request while we were reading. The durable row wins.
    if (row.scopeHash !== auditScope || row.requestHash !== requestHash) {
      respond(res, 409, { ok: false, error: "request-id-conflict" });
      return;
    }
    if (row.state !== "ok") {
      respond(res, row.status, { ok: false, error: row.state });
      return;
    }
    if (
      result.state !== "ok" ||
      !("data" in result) ||
      row.responseSha256 !== result.responseSha256 ||
      row.resultSha256 !== result.sha256 ||
      row.resultBytes !== result.bytes ||
      row.resultRevision !== (result.revision ?? null)
    ) {
      respond(res, 409, { ok: false, error: "stale-read" });
      return;
    }
    respond(res, result.status, outBody(result));
  }
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => respond(res, 500, { ok: false, error: "unavailable" }));
  });
  server.maxHeadersCount = 32;
  server.maxConnections = 32;
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;
  server.setTimeout(30000, (socket) => socket.destroy());
  server.maxRequestsPerSocket = 1;
  const listening = new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Memory loopback listener unavailable"));
        return;
      }
      host = "127.0.0.1:" + address.port;
      url = "http://" + host + "/read";
      resolve(url);
    });
  });
  // The caller must await ready() before issuing a grant.
  let closePromise: Promise<void> | undefined;
  return {
    ready: () => listening,
    grant(attempt: MemoryReaderAttempt): MemoryGrant | undefined {
      if (!url || closing || attempt.status !== "reserved") return;
      const state = callbacks.state();
      const scope = scopes(root, state).find(
        (s) =>
          s.run === attempt.run &&
          s.task === attempt.task &&
          s.version === attempt.version &&
          s.route === attempt.route.id &&
          s.routeHash === digest(stableJson(attempt.route)),
      );
      return (
        scope && {
          url,
          token: tokenFor(scope),
          readerRun: scope.run,
          ...(callbacks.publishCheckpoint &&
            scope.publishNames.size &&
            !checkpointHeld(state, scope.task) && {
              publish: { url: "http://" + host + "/publish", token: tokenFor(scope, true) },
            }),
        }
      );
    },
    audit: (limit = 200) => (closed ? readMemoryAudit(root, limit) : auditRows(db, limit)),
    close(): Promise<void> {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        try {
          await listening;
        } catch {}
        await new Promise<void>((resolve) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
          server.closeAllConnections();
        });
        db.close();
        closed = true;
      })();
      return closePromise;
    },
  };
}
