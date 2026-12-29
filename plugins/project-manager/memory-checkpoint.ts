// Bounded provisional checkpoint receipts. Logical names are not paths; this module never reads the
// filesystem or promotes content into accepted artifacts, memory snapshots, review, or delivery.
// The trusted Project layer owns current-attempt authorization and the surrounding SQLite transaction.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type MemoryCheckpointScope = {
  task: string;
  run: number;
  version: number;
  route: string;
  routeHash: string;
  policyHash: string;
};
export type MemoryCheckpointDescriptor = {
  kind: "checkpoint";
  provisional: true;
  checkpointId: string;
  task: string;
  run: number;
  version: number;
  name: string;
  sha256: string;
  bytes: number;
  publishedAt: string;
};
export type MemoryCheckpointEvidence = MemoryCheckpointDescriptor & { text: string };
export type MemoryCheckpointPublish = {
  idHash: string;
  requestHash: string;
  name: string;
  text: string;
  sha256: string;
  bytes: number;
};
export type MemoryCheckpointTarget = { targetTask: string; run: number; version: number };
export type MemoryCheckpointRead = MemoryCheckpointTarget & {
  name: string;
  checkpointId: string;
  expectedSha256: string;
};

const messages = {
  invalid: "Invalid provisional checkpoint request or content",
  unauthorized: "Provisional checkpoint access is not authorized",
  stale: "Provisional checkpoint scope or digest is stale",
  conflict: "Provisional checkpoint request ID was already used for different content or scope",
  quota: "Provisional checkpoint limit reached",
  integrity: "Provisional checkpoint integrity could not be established",
} as const;
export class MemoryCheckpointError extends Error {
  readonly code: keyof typeof messages;
  constructor(code: keyof typeof messages) {
    super(messages[code]);
    this.code = code;
    this.name = "MemoryCheckpointError";
  }
}
function requireThat(c: unknown, code: keyof typeof messages = "invalid"): asserts c {
  if (!c) throw new MemoryCheckpointError(code);
}

export const CHECKPOINT_CONTENT_BYTES = 8 * 1024;
export const CHECKPOINT_RUN_COUNT = 8;
export const CHECKPOINT_RUN_BYTES = 64 * 1024;
export const CHECKPOINT_PROJECT_COUNT = 256;
export const CHECKPOINT_PROJECT_BYTES = 2 * 1024 * 1024;
const SHA = /^[a-f0-9]{64}$/;
const ID = /^[a-z][a-z0-9-]{0,47}$/;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const isHash = (v: unknown): v is string => typeof v === "string" && SHA.test(v);
const plain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const exact = (v: unknown, fields: string[]): v is Record<string, unknown> =>
  plain(v) && Reflect.ownKeys(v).length === fields.length && fields.every((k) => Object.hasOwn(v, k));
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The canonical JSON hash matches the transport policy/route identity; raw text is never normalized. */
export function checkpointHash(value: unknown): string {
  function canonical(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(canonical);
    if (plain(v))
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .filter((k) => v[k] !== undefined)
          .map((k) => [k, canonical(v[k])]),
      );
    requireThat(
      v === null ||
        v === undefined ||
        typeof v === "string" ||
        typeof v === "boolean" ||
        (typeof v === "number" && Number.isFinite(v)),
    );
    return v;
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(canonical(value));
  } catch {
    throw new MemoryCheckpointError("invalid");
  }
  requireThat(typeof json === "string");
  return digest(json);
}

// Conservative recognizable-secret filters, not a general PII detector or a sandbox. Allow real
// hexadecimal digests used as evidence, but never an opaque 43-character access bearer.
const privateName =
  /(?:^|[._-])(?:env|secrets?|credentials?|passwd|passwords?|private|private[-_]?keys?|api[-_]?keys?|access[-_]?tokens?|refresh[-_]?tokens?|auth[-_]?tokens?|id[-_](?:rsa|dsa|ecdsa|ed25519)|authorized[-_]?keys|known[-_]?hosts|chats?|chat[-_]?history|raw[-_]?chats?|messages?|conversations?|transcripts?|sessions?|prompts?|system[-_]?prompts?|private[-_]?reasoning|chain[-_]?of[-_]?thought|reasoning[-_]?logs?)(?:$|[._-])/i;
const knownToken =
  /-----BEGIN [^\r\n-]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[pousr]_[a-z0-9]{20,}\b|\bgithub_pat_[a-z0-9_]{20,}\b|\bglpat-[a-z0-9_-]{15,}\b|\bsk[-_][a-z0-9_-]{20,}\b|\bxox[baprs]-[a-z0-9-]{15,}\b|\bAIza[a-z0-9_-]{30,}\b|\beyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/i;
function opaqueToken(text: string) {
  return /(?:^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/.test(text);
}
export function checkpointName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(name) &&
    !name.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name) &&
    !/\.(?:pem|key|pfx|p12|kdbx|jks|keystore|sqlite|sqlite3|db)(?:\.|$)/i.test(name) &&
    !privateName.test(name) &&
    !knownToken.test(name) &&
    !opaqueToken(name)
  );
}
const control = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\p{Cf}/u;
function sensitiveContent(text: string) {
  return (
    knownToken.test(text) ||
    opaqueToken(text) ||
    /\b(?:bearer|basic)\s+[^\s"']{12,}/i.test(text) ||
    /\b(?:authorization|password|passwd|pwd|secret|token|credential|secret[_ -]?key|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|session[_ -]?token|client[_ -]?secret|private[_ -]?key)["']?\s*[:=]\s*(?:["'][^"'\r\n]+["']|[^\s,;}]{4,})/i.test(
      text,
    ) ||
    /(?:^|\n)\s*(?:export\s+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*\s*=\s*[^\s#]+/.test(
      text,
    ) ||
    /(?:密码|密钥|私钥|凭据)\s*[:=：]\s*\S+/u.test(text) ||
    /[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]+:[^\/\s@]+@/i.test(text) ||
    /(?:\b[a-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:home|Users|root|private|mnt\/[a-z])\/)/i.test(text) ||
    /"role"\s*:\s*"(?:user|assistant|system|developer)"/i.test(text) ||
    /["'](?:analysis|reasoning|private[_-]?reasoning|chain[_-]?of[_-]?thought|system[_-]?prompt)["']\s*:/i.test(text) ||
    /<\/?(?:analysis|think|reasoning|system|assistant|user|developer)(?:\s[^>]*)?>/i.test(text) ||
    /^\s*(?:#{1,6}\s*)?(?:user|human|assistant|system|developer|用户|助手|系统|开发者)\s*[:：]/im.test(text) ||
    /(?:\bsystem[\s_-]*prompt\b|\bprivate[\s_-]*reasoning\b|\bchain[\s_-]*of[\s_-]*thought\b|系统提示词|私有推理|私人推理|思维链|聊天记录|会话记录)/iu.test(
      text,
    )
  );
}
/** Validate logical name and exact UTF-8 draft bytes; no normalization, redaction or truncation on return. */
export function checkpointContent(name: unknown, text: unknown): { sha256: string; bytes: number } {
  requireThat(checkpointName(name) && typeof text === "string" && text.isWellFormed() && !!text.trim());
  const bytes = Buffer.byteLength(text, "utf8");
  requireThat(bytes <= CHECKPOINT_CONTENT_BYTES && !control.test(text));
  const checked = text.normalize("NFKC").replace(/[\u2028\u2029]/g, "\n");
  requireThat(!control.test(checked) && !sensitiveContent(checked));
  return { sha256: digest(text), bytes };
}

export function assertCheckpointScope(scope: unknown): asserts scope is MemoryCheckpointScope {
  requireThat(
    exact(scope, ["task", "run", "version", "route", "routeHash", "policyHash"]) &&
      typeof scope.task === "string" &&
      ID.test(scope.task) &&
      positive(scope.run) &&
      positive(scope.version) &&
      typeof scope.route === "string" &&
      ID.test(scope.route) &&
      isHash(scope.routeHash) &&
      isHash(scope.policyHash),
  );
}
export function assertCheckpointTarget(target: unknown, read = false): asserts target is MemoryCheckpointTarget {
  requireThat(
    exact(
      target,
      read
        ? ["targetTask", "run", "version", "name", "checkpointId", "expectedSha256"]
        : ["targetTask", "run", "version"],
    ) &&
      typeof target.targetTask === "string" &&
      ID.test(target.targetTask) &&
      positive(target.run) &&
      positive(target.version) &&
      (!read || (checkpointName(target.name) && isHash(target.checkpointId) && isHash(target.expectedSha256))),
  );
}
function checkedPublish(request: unknown): asserts request is MemoryCheckpointPublish {
  requireThat(
    exact(request, ["idHash", "requestHash", "name", "text", "sha256", "bytes"]) &&
      isHash(request.idHash) &&
      isHash(request.requestHash),
  );
  const content = checkpointContent(request.name, request.text);
  requireThat(
    request.sha256 === content.sha256 &&
      request.bytes === content.bytes &&
      request.requestHash === checkpointHash({ idHash: request.idHash, name: request.name, text: request.text }),
  );
}

const TABLE = "memory_checkpoints";
// Lazily created only by an authorized publication, in its caller's write transaction.
function ensureTable(db: DatabaseSync) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS " +
      TABLE +
      " (" +
      "seq INTEGER PRIMARY KEY,idHash TEXT NOT NULL,requestHash TEXT NOT NULL,checkpointId TEXT NOT NULL UNIQUE," +
      "task TEXT NOT NULL,run INTEGER NOT NULL CHECK(run>0),version INTEGER NOT NULL CHECK(version>0),route TEXT NOT NULL," +
      "routeHash TEXT NOT NULL,policyHash TEXT NOT NULL,name TEXT NOT NULL,sha256 TEXT NOT NULL,bytes INTEGER NOT NULL," +
      "publishedAt TEXT NOT NULL,text TEXT NOT NULL CHECK(bytes=length(CAST(text AS BLOB)) AND bytes BETWEEN 1 AND " +
      CHECKPOINT_CONTENT_BYTES +
      "),UNIQUE(run,idHash)) STRICT",
  );
}
function tableExists(db: DatabaseSync) {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(TABLE);
}
type Row = MemoryCheckpointScope & MemoryCheckpointPublish & { checkpointId: string; publishedAt: string };
// Limit the text expression as well as the result count so a corrupt SQLite row cannot produce an
// unbounded read or leak raw unexpected data. The full returned bytes must match the receipt.
const FIELDS =
  "idHash,requestHash,checkpointId,task,run,version,route,routeHash,policyHash,name,sha256,bytes,publishedAt," +
  "CASE WHEN length(CAST(text AS BLOB))<=" +
  CHECKPOINT_CONTENT_BYTES +
  " THEN text ELSE NULL END AS text";
function bounds(db: DatabaseSync, run?: number) {
  const row = db
    .prepare(
      "SELECT count(*) AS count,coalesce(sum(bytes),0) AS bytes," +
        "coalesce(sum(length(CAST(text AS BLOB))),0) AS actual FROM (SELECT bytes,text FROM " +
        TABLE +
        (run === undefined ? "" : " WHERE run=?") +
        " LIMIT " +
        (CHECKPOINT_PROJECT_COUNT + 1) +
        ")",
    )
    .get(...(run === undefined ? [] : [run]))!;
  requireThat(
    typeof row.count === "number" &&
      Number.isSafeInteger(row.count) &&
      row.count >= 0 &&
      typeof row.bytes === "number" &&
      Number.isSafeInteger(row.bytes) &&
      row.bytes >= 0 &&
      row.bytes === row.actual &&
      row.count <= (run === undefined ? CHECKPOINT_PROJECT_COUNT : CHECKPOINT_RUN_COUNT) &&
      row.bytes <= (run === undefined ? CHECKPOINT_PROJECT_BYTES : CHECKPOINT_RUN_BYTES),
    "integrity",
  );
  return { count: row.count, bytes: row.bytes };
}
function scopeOf(row: Row): MemoryCheckpointScope {
  return {
    task: row.task,
    run: row.run,
    version: row.version,
    route: row.route,
    routeHash: row.routeHash,
    policyHash: row.policyHash,
  };
}
function rowIdentity(scope: MemoryCheckpointScope, request: MemoryCheckpointPublish, publishedAt: string) {
  return checkpointHash({
    format: "allbots-provisional-checkpoint-v1",
    scope,
    idHash: request.idHash,
    requestHash: request.requestHash,
    sha256: request.sha256,
    bytes: request.bytes,
    publishedAt,
  });
}
function descriptor(row: Row): MemoryCheckpointDescriptor {
  return {
    kind: "checkpoint",
    provisional: true,
    checkpointId: row.checkpointId,
    task: row.task,
    run: row.run,
    version: row.version,
    name: row.name,
    sha256: row.sha256,
    bytes: row.bytes,
    publishedAt: row.publishedAt,
  };
}
function checkedRow(value: unknown): Row {
  const row = value as Row;
  try {
    const scope = scopeOf(row);
    assertCheckpointScope(scope);
    checkedPublish({
      idHash: row.idHash,
      requestHash: row.requestHash,
      name: row.name,
      text: row.text,
      sha256: row.sha256,
      bytes: row.bytes,
    });
    requireThat(
      typeof row.publishedAt === "string" &&
        new Date(Date.parse(row.publishedAt)).toISOString() === row.publishedAt &&
        row.checkpointId === rowIdentity(scope, row, row.publishedAt),
    );
  } catch {
    throw new MemoryCheckpointError("integrity");
  }
  return row;
}
function sameScope(a: MemoryCheckpointScope, b: MemoryCheckpointScope) {
  return checkpointHash(a) === checkpointHash(b);
}
/** Caller has already verified the current writer scope and name permission in the same transaction. */
export function storeCheckpoint(
  db: DatabaseSync,
  scope: MemoryCheckpointScope,
  request: MemoryCheckpointPublish,
): MemoryCheckpointDescriptor {
  assertCheckpointScope(scope);
  checkedPublish(request);
  ensureTable(db);
  const total = bounds(db);
  const prior = db
    .prepare("SELECT " + FIELDS + " FROM " + TABLE + " WHERE run=? AND idHash=?")
    .get(scope.run, request.idHash);
  if (prior) {
    const row = checkedRow(prior);
    requireThat(
      sameScope(scopeOf(row), scope) &&
        row.requestHash === request.requestHash &&
        row.name === request.name &&
        row.text === request.text &&
        row.sha256 === request.sha256 &&
        row.bytes === request.bytes,
      "conflict",
    );
    return descriptor(row);
  }
  const current = bounds(db, scope.run);
  requireThat(
    current.count < CHECKPOINT_RUN_COUNT &&
      current.bytes + request.bytes <= CHECKPOINT_RUN_BYTES &&
      total.count < CHECKPOINT_PROJECT_COUNT &&
      total.bytes + request.bytes <= CHECKPOINT_PROJECT_BYTES,
    "quota",
  );
  const publishedAt = new Date().toISOString();
  const checkpointId = rowIdentity(scope, request, publishedAt);
  db.prepare(
    "INSERT INTO " +
      TABLE +
      " (idHash,requestHash,checkpointId,task,run,version,route,routeHash,policyHash,name,sha256,bytes,publishedAt,text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    request.idHash,
    request.requestHash,
    checkpointId,
    scope.task,
    scope.run,
    scope.version,
    scope.route,
    scope.routeHash,
    scope.policyHash,
    request.name,
    request.sha256,
    request.bytes,
    publishedAt,
    request.text,
  );
  return descriptor({ ...scope, ...request, checkpointId, publishedAt });
}
function storedFor(db: DatabaseSync, scope: MemoryCheckpointScope, allowed: readonly string[], id?: string): Row[] {
  if (!tableExists(db)) return [];
  bounds(db);
  bounds(db, scope.run);
  const where = " WHERE task=? AND run=? AND version=?" + (id === undefined ? "" : " AND checkpointId=?");
  const rows = db
    .prepare("SELECT " + FIELDS + " FROM " + TABLE + where + " ORDER BY seq LIMIT " + (CHECKPOINT_RUN_COUNT + 1))
    .all(scope.task, scope.run, scope.version, ...(id === undefined ? [] : [id]));
  requireThat(rows.length <= CHECKPOINT_RUN_COUNT, "integrity");
  return rows.map((r) => {
    const row = checkedRow(r);
    requireThat(sameScope(scopeOf(row), scope), "stale");
    requireThat(allowed.includes(row.name), "unauthorized");
    return row;
  });
}
export function storedCheckpointIndex(
  db: DatabaseSync,
  scope: MemoryCheckpointScope,
  allowed: readonly string[],
): MemoryCheckpointDescriptor[] {
  return storedFor(db, scope, allowed).map(descriptor);
}
export function storedCheckpoint(
  db: DatabaseSync,
  scope: MemoryCheckpointScope,
  allowed: readonly string[],
  request: MemoryCheckpointRead,
): MemoryCheckpointEvidence | undefined {
  assertCheckpointTarget(request, true);
  requireThat(allowed.includes(request.name), "unauthorized");
  const [row] = storedFor(db, scope, allowed, request.checkpointId);
  if (!row) return;
  requireThat(row.name === request.name && row.sha256 === request.expectedSha256, "stale");
  return { ...descriptor(row), text: row.text };
}
/** Owner-local history returns only validated metadata, never raw text, tokens, request IDs or scope hashes. */
export function storedCheckpointHistory(db: DatabaseSync): MemoryCheckpointDescriptor[] {
  if (!tableExists(db)) return [];
  bounds(db);
  return db
    .prepare("SELECT " + FIELDS + " FROM " + TABLE + " ORDER BY seq LIMIT " + CHECKPOINT_PROJECT_COUNT)
    .all()
    .map((r) => descriptor(checkedRow(r)));
}
