// The loopback reader token authorizes one current launch, not the host filesystem or another project's memory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createMemoryAccess,
  readMemoryAudit,
  type MemoryAccessState,
  type MemoryReadRequest,
} from "../plugins/project-manager/memory-access.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const snapshotRevision = hash("initial snapshot");
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "memory-access-"));
  const state: MemoryAccessState = {
    config: { memorySharing: { enabled: true, readers: { reader: { tasks: ["writer"] } } } },
    tasks: [
      { id: "reader", version: 1, route: "route-r" },
      { id: "writer", version: 1, route: "route-w", accepted: { "one.txt": "original" } },
      { id: "summary", version: 1, route: "route-s" },
    ],
    attempts: [
      { run: 1, task: "writer", version: 1, route: { id: "route-w" }, status: "done" },
      { run: 2, task: "reader", version: 1, route: { id: "route-r" }, status: "reserved" },
      { run: 3, task: "summary", version: 1, route: { id: "route-s" }, status: "reserved" },
      { run: 4, task: "@review", version: 1, route: { id: "qa" }, status: "reserved" },
    ],
  };
  let text = "original";
  let revision = snapshotRevision;
  let reads = 0;
  const callbacks = {
    state: () => state,
    snapshot: (requested?: string) =>
      requested && requested !== revision
        ? undefined
        : { format: "allbots-project-memory-v1", revision, summary: "shared" },
    readEvidence: (req: MemoryReadRequest) => {
      reads++;
      return {
        text,
        sha256: hash(text),
        bytes: Buffer.byteLength(text),
        task: req.targetTask,
        run: req.run,
        version: req.version,
        producerVersion: req.version,
        name: req.name,
        kind: req.kind,
      };
    },
  };
  return {
    root,
    state,
    callbacks,
    setText: (value: string) => {
      text = value;
    },
    setRevision: (value: string) => {
      revision = value;
    },
    reads: () => reads,
  };
}
const request = (id: string, extra: Partial<MemoryReadRequest> = {}) => ({
  id,
  kind: "artifact",
  targetTask: "writer",
  run: 1,
  version: 1,
  name: "one.txt",
  ...extra,
});
async function post(url: string, token: string | undefined, body: unknown, options: RequestInit = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token && { authorization: "Bearer " + token }),
      ...options.headers,
    },
    body: JSON.stringify(body),
    ...options,
  });
  const value = (await response.json()) as {
    ok: boolean;
    data?: { text?: string; revision?: string };
    sha256?: string;
    error?: string;
  };
  return { status: response.status, value, headers: response.headers };
}

test("only permitted source slices are returned, authenticated replay is idempotent and mutated evidence stays stale across restarts", async () => {
  const f = fixture();
  let service = createMemoryAccess(f.root, f.callbacks);
  const other = fixture(),
    otherService = createMemoryAccess(other.root, other.callbacks);
  try {
    const url = await service.ready(),
      otherUrl = await otherService.ready();
    const reader = service.grant(f.state.attempts[1])!,
      summary = service.grant(f.state.attempts[2])!;
    assert.equal(reader.url, url);
    assert.equal(reader.readerRun, 2);
    assert.equal(service.grant(f.state.attempts[1])?.token, reader.token);
    assert.equal(service.grant(f.state.attempts[0]), undefined);
    assert.equal(service.grant(f.state.attempts[3]), undefined);
    assert.equal((await post(otherUrl, reader.token, { id: "cross", kind: "snapshot" })).status, 401);
    assert.equal((await post(url, undefined, { id: "unauth", kind: "snapshot" })).status, 401);
    const shared = await post(url, summary.token, { id: "summary", kind: "snapshot" });
    assert.equal(shared.status, 200);
    assert.equal(shared.value.data?.revision, snapshotRevision);
    f.setRevision(hash("later snapshot"));
    assert.equal((await post(url, summary.token, { id: "summary", kind: "snapshot" })).status, 409);
    assert.equal(shared.headers.get("access-control-allow-origin"), null);
    assert.equal((await post(url, summary.token, request("denied"))).status, 403);
    assert.equal(
      (await post(url, reader.token, request("source-denied", { kind: "source", name: "@source/run-1/change-1" })))
        .status,
      403,
    );

    const body = request("one", { expectedSha256: hash("original") });
    const original = await post(url, reader.token, body);
    assert.equal(original.status, 200);
    assert.equal(original.value.data?.text, "original");
    assert.deepEqual((await post(url, reader.token, body)).value, original.value);
    assert.equal(service.audit().filter((row) => row.readerRun === 2 && row.state === "ok").length, 1);
    assert.equal((await post(url, reader.token, request("one", { name: "different.txt" }))).status, 409);
    f.setText("altered");
    assert.equal((await post(url, reader.token, body)).status, 409);
    f.setText(reader.token);
    assert.equal((await post(url, reader.token, request("leaking-evidence"))).status, 403);
    f.setText("altered");
    assert.equal(
      (await post(url, reader.token, request("wrong-hash", { expectedSha256: hash("original") }))).status,
      409,
    );
    await service.close();
    assert.ok(!JSON.stringify(readMemoryAudit(f.root)).includes(reader.token));
    service = createMemoryAccess(f.root, f.callbacks);
    const restarted = await service.ready(),
      newGrant = service.grant(f.state.attempts[1])!;
    assert.equal(newGrant.token, reader.token);
    assert.equal((await post(restarted, newGrant.token, body)).status, 409);
    assert.equal(service.audit().filter((row) => row.readerRun === 2 && row.state === "ok").length, 1);
  } finally {
    await service.close();
    await otherService.close();
    await rm(f.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    await rm(other.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("a still-authorized reader cannot receive a slice whose accepted source changed while evidence was being prepared", async () => {
  const f = fixture();
  f.state.config.memorySharing!.readers!.reader.source = true;
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>((r) => {
    release = r;
  });
  const seen = new Promise<void>((r) => {
    entered = r;
  });
  let wait = false;
  const service = createMemoryAccess(f.root, {
    ...f.callbacks,
    async readEvidence(req) {
      const evidence = f.callbacks.readEvidence(req);
      if (wait) {
        entered();
        await waiting;
      }
      return evidence;
    },
  });
  try {
    const url = await service.ready(),
      token = service.grant(f.state.attempts[1])!.token;
    const selected = request("source", { kind: "source", name: "@source/run-1/change-2" });
    assert.equal((await post(url, token, selected)).status, 200);
    wait = true;
    const pending = post(url, token, request("during-change"));
    await seen;
    f.state.tasks[1].accepted = { "one.txt": "changed despite same version" };
    release();
    const stale = await pending;
    assert.equal(stale.status, 409);
    assert.equal(stale.value.data, undefined);
    assert.equal(service.audit().find((row) => row.state === "stale-read")?.resultSha256, null);
  } finally {
    release();
    await service.close();
    await rm(f.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("grants follow current active task, route, version and policy; in-flight revocation prevents data return", async () => {
  const f = fixture();
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>((r) => {
    release = r;
  });
  const seen = new Promise<void>((r) => {
    entered = r;
  });
  const service = createMemoryAccess(f.root, {
    ...f.callbacks,
    async readEvidence(req) {
      entered();
      await waiting;
      return f.callbacks.readEvidence(req);
    },
  });
  try {
    const url = await service.ready();
    const attempt = f.state.attempts[1],
      task = f.state.tasks[0];
    const token = service.grant(attempt)!.token;
    attempt.status = "unknown";
    assert.equal(service.grant(attempt), undefined);
    assert.equal((await post(url, token, { id: "unknown", kind: "snapshot" })).status, 401);
    attempt.status = "reserved";
    task.version = 2;
    assert.equal((await post(url, token, { id: "version", kind: "snapshot" })).status, 401);
    task.version = 1;
    task.route = "new-route";
    assert.equal((await post(url, token, { id: "route", kind: "snapshot" })).status, 401);
    task.route = "route-r";
    Object.assign(attempt.route, { model: "alternate-model" });
    assert.equal((await post(url, token, { id: "route-config", kind: "snapshot" })).status, 401);
    f.state.config.memorySharing!.readers!.reader.source = true;
    assert.equal((await post(url, token, { id: "policy", kind: "snapshot" })).status, 401);
    const updated = service.grant(attempt)!.token;
    assert.notEqual(updated, token);
    const pending = post(url, updated, request("race", { kind: "source", name: "@source/run-1/change-2" }));
    await seen;
    task.cancelled = true;
    release();
    const stopped = await pending;
    assert.equal(stopped.status, 401);
    assert.equal(stopped.value.data, undefined);
    task.cancelled = false;
    attempt.status = "done";
    assert.equal((await post(url, updated, { id: "done", kind: "snapshot" })).status, 401);
  } finally {
    release();
    await service.close();
    await rm(f.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("HTTP accepts only bounded authenticated structured reads, rejects traversal/extras, and never starts when disabled", async () => {
  const f = fixture();
  f.state.config.memorySharing!.enabled = false;
  assert.throws(() => createMemoryAccess(f.root, f.callbacks));
  assert.deepEqual(readMemoryAudit(f.root), []);
  assert.equal(existsSync(join(f.root, "memory-access.key")), false);
  f.state.config.memorySharing!.enabled = true;
  const service = createMemoryAccess(f.root, f.callbacks);
  try {
    const url = await service.ready(),
      token = service.grant(f.state.attempts[1])!.token;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const alias = token.slice(0, -1) + alphabet[alphabet.indexOf(token.at(-1)!) ^ 1];
    assert.equal((await post(url, alias, { id: "alias", kind: "snapshot" })).status, 401);
    for (const body of [
      { ...request("extra"), absolutePath: "/tmp/secret" },
      request("escape", { name: "../secret.txt" }),
      request("windows", { name: "C:\\secret.txt" }),
      request("abs", { name: "/etc/passwd" }),
      request("nested-escape", { name: "src/../../secret" }),
      request("hash", { expectedSha256: "malformed" }),
      { id: "bad-revision", kind: "snapshot", revision: "latest" },
      { id: token, kind: "snapshot" },
    ])
      assert.equal((await post(url, token, body)).status, 400);
    assert.equal((await post(url, token, { id: "oversized", kind: "snapshot", pad: "x".repeat(9000) })).status, 413);
    const wrongMethod = await fetch(url, { method: "DELETE", headers: { authorization: "Bearer " + token } });
    assert.equal(wrongMethod.status, 405);
    const origin = await fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        origin: "https://outside.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "origin", kind: "snapshot" }),
    });
    assert.equal(origin.status, 403);
    assert.equal(f.reads(), 0);
    assert.ok(!JSON.stringify(service.audit()).includes(token));
  } finally {
    await service.close();
    await rm(f.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("index exposes only current proven logical descriptors for authorized targets and source permission", async () => {
  const f = fixture();
  const descriptor = { task: "writer", run: 1, version: 1, producerVersion: 1, sha256: hash("original"), bytes: 8 };
  let changed = false;
  const include: boolean[] = [];
  const service = createMemoryAccess(f.root, {
    ...f.callbacks,
    readIndex: (req) => {
      include.push(req.includeSource);
      return [
        {
          ...descriptor,
          kind: "artifact" as const,
          name: "one.txt",
          ...(changed && { sha256: hash("else") }),
          text: "not descriptor data",
        },
        { ...descriptor, kind: "source" as const, name: "@source/run-1/change-2", text: "source text must not leak" },
        { ...descriptor, kind: "source" as const, name: "src/private-file.ts" },
        { ...descriptor, kind: "source" as const, name: "@source/run-1", sha256: undefined, bytes: undefined },
        { ...descriptor, kind: "artifact" as const, name: "../private.txt" },
        { ...descriptor, kind: "artifact" as const, name: "other-task.txt", task: "other" },
      ];
    },
  });
  try {
    const url = await service.ready(),
      reader = f.state.attempts[1],
      token = service.grant(reader)!.token,
      summary = service.grant(f.state.attempts[2])!.token;
    const body = { id: "index-read", kind: "index", targetTask: "writer", version: 1 };
    const first = await post(url, token, body);
    assert.equal(first.status, 200);
    assert.deepEqual(first.value.data, [{ ...descriptor, kind: "artifact", name: "one.txt" }]);
    assert.deepEqual(include, [false]);
    assert.equal((await post(url, summary, { ...body, id: "not-permitted" })).status, 403);
    assert.equal((await post(url, token, { ...body, id: "stale-v", version: 2 })).status, 409);
    assert.equal((await post(url, token, { ...body, id: "path", name: "../secret" })).status, 400);
    assert.deepEqual((await post(url, token, body)).value, first.value);
    changed = true;
    assert.equal((await post(url, token, body)).status, 409);
    assert.equal(service.audit().filter((row) => row.kind === "index" && row.state === "ok").length, 1);
    changed = false;
    f.state.config.memorySharing!.readers!.reader.source = true;
    const updated = service.grant(reader)!.token;
    const both = await post(url, updated, { ...body, id: "source-index" });
    assert.equal(both.status, 200);
    assert.ok(include.at(-1));
    assert.deepEqual(both.value.data, [
      { ...descriptor, kind: "artifact", name: "one.txt" },
      { ...descriptor, kind: "source", name: "@source/run-1/change-2" },
    ]);
    assert.ok(
      !JSON.stringify(both.value).includes("private-file") && !JSON.stringify(both.value).includes("source text"),
    );
    const row = service.audit().find((item) => item.kind === "index" && item.state === "ok")!;
    assert.deepEqual([row.targetTask, row.targetVersion, row.targetRun, row.targetName], ["writer", 1, null, null]);
  } finally {
    await service.close();
    await rm(f.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("own suggestion reads are exact, scoped, read-only and require a fresh request id to see later advice", async () => {
  const f = fixture();
  const observed: { task: string; run: number; version: number; route: string }[] = [];
  const first = {
    id: "owner-note-1",
    targetTask: "reader",
    version: 1,
    mode: "suggestion" as const,
    submittedAt: "2026-12-29T17:00:00.000Z",
    text: "Keep the exact line.\n不要改写。",
  };
  let entries = [{ ...first, privateActor: "private owner route", sourceEntry: "private ingress" }];
  const service = createMemoryAccess(f.root, {
    ...f.callbacks,
    readSuggestions: (scope) => {
      observed.push(scope);
      if (scope.task === "summary") return [];
      return entries;
    },
  });
  try {
    const url = await service.ready(),
      token = service.grant(f.state.attempts[1])!.token,
      other = service.grant(f.state.attempts[2])!.token;
    const firstRead = await post(url, token, { id: "own", kind: "suggestions" });
    assert.equal(firstRead.status, 200);
    assert.deepEqual(firstRead.value.data, [first]);
    assert.deepEqual(observed, [
      { task: "reader", run: 2, version: 1, route: "route-r" },
      { task: "reader", run: 2, version: 1, route: "route-r" },
    ]);
    assert.deepEqual((await post(url, token, { id: "own", kind: "suggestions" })).value, firstRead.value);
    assert.equal((await post(url, token, { id: "other-task", kind: "suggestions", targetTask: "writer" })).status, 400);
    assert.deepEqual((await post(url, other, { id: "own-other", kind: "suggestions" })).value.data, []);
    assert.equal(
      (await post(url, token, request("named-source", { kind: "source", name: "@source/run-1/change-1" }))).status,
      403,
    );
    entries.push({
      ...first,
      id: "owner-note-2",
      text: "New suggestion",
      privateActor: "hidden",
      sourceEntry: "hidden",
    });
    assert.equal((await post(url, token, { id: "own", kind: "suggestions" })).status, 409);
    const fresh = await post(url, token, { id: "refresh", kind: "suggestions" });
    assert.equal(fresh.status, 200);
    assert.equal((fresh.value.data as unknown as unknown[]).length, 2);
    entries = [
      {
        ...first,
        targetTask: "writer",
        text: "Other task private text",
        privateActor: "hidden",
        sourceEntry: "hidden",
      },
    ];
    assert.equal((await post(url, token, { id: "wrong-scope", kind: "suggestions" })).status, 403);
    entries = [{ ...first, version: 2, privateActor: "hidden", sourceEntry: "hidden" }];
    assert.equal((await post(url, token, { id: "wrong-version", kind: "suggestions" })).status, 403);
    entries = [{ ...first, text: "x".repeat(9000), privateActor: "hidden", sourceEntry: "hidden" }];
    assert.equal((await post(url, token, { id: "oversize-suggestion", kind: "suggestions" })).status, 413);
    const row = service.audit().find((a) => a.kind === "suggestions" && a.readerRun === 2 && a.state === "ok")!;
    assert.deepEqual([row.targetTask, row.targetRun, row.targetVersion, row.targetName], ["reader", 2, 1, null]);
    const audit = JSON.stringify(service.audit());
    for (const sensitive of [first.text, first.id, "private owner route", "Other task private text", token])
      assert.ok(!audit.includes(sensitive));
  } finally {
    await service.close();
    await rm(f.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("suggestion reads fail closed if not configured or the active grant is revoked during the callback", async () => {
  const f = fixture();
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>((r) => {
    release = r;
  });
  const seen = new Promise<void>((r) => {
    entered = r;
  });
  let service = createMemoryAccess(f.root, f.callbacks);
  try {
    const url = await service.ready(),
      token = service.grant(f.state.attempts[1])!.token;
    const absent = await post(url, token, { id: "missing", kind: "suggestions" });
    assert.equal(absent.status, 404);
    assert.equal(absent.value.error, "unavailable");
    await service.close();
    service = createMemoryAccess(f.root, {
      ...f.callbacks,
      async readSuggestions(scope) {
        entered();
        await waiting;
        return [
          {
            id: "owner-idea",
            text: "Do not expose this after revoke",
            targetTask: scope.task,
            version: scope.version,
            mode: "suggestion",
            submittedAt: "2026-12-29T17:00:00.000Z",
          },
        ];
      },
    });
    const current = await service.ready(),
      newToken = service.grant(f.state.attempts[1])!.token;
    const pending = post(current, newToken, { id: "revoked-suggestion", kind: "suggestions" });
    await seen;
    f.state.attempts[1].status = "unknown";
    release();
    const result = await pending;
    assert.equal(result.status, 401);
    assert.equal(result.value.data, undefined);
    assert.ok(!JSON.stringify(service.audit()).includes("Do not expose this"));
  } finally {
    release();
    await service.close();
    await rm(f.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("same-scope supersede and dismissal during an asynchronous suggestion read never return obsolete advice", async () => {
  const f = fixture();
  const note = {
    id: "idea-old",
    targetTask: "reader",
    version: 1,
    mode: "suggestion" as const,
    submittedAt: "2026-12-29T17:00:00.000Z",
    text: "Old private owner idea",
  };
  const replacement = { ...note, id: "idea-replacement", text: "Current private owner idea" };
  let current = [note];
  let gate: { entered: () => void; wait: Promise<void> } | undefined;
  let reads = 0,
    failOnRead = -1;
  const service = createMemoryAccess(f.root, {
    ...f.callbacks,
    async readSuggestions() {
      if (++reads === failOnRead) throw new Error("Private transient callback failure");
      const snapshot = structuredClone(current),
        pending = gate;
      gate = undefined;
      if (pending) {
        pending.entered();
        await pending.wait;
      }
      return snapshot;
    },
  });
  try {
    const url = await service.ready(),
      token = service.grant(f.state.attempts[1])!.token;
    for (const [id, next] of [
      ["supersede", [replacement]],
      ["dismiss", []],
    ] as const) {
      let release!: () => void, entered!: () => void;
      const wait = new Promise<void>((r) => {
        release = r;
      });
      const seen = new Promise<void>((r) => {
        entered = r;
      });
      gate = { entered, wait };
      const pending = post(url, token, { id, kind: "suggestions" });
      await seen;
      current = [...next];
      release();
      const stale = await pending;
      assert.equal(stale.status, 409);
      assert.equal(stale.value.error, "stale-read");
      assert.equal(stale.value.data, undefined);
      assert.equal((await post(url, token, { id, kind: "suggestions" })).status, 409);
      const fresh = await post(url, token, { id: id + "-fresh", kind: "suggestions" });
      assert.equal(fresh.status, 200);
      assert.deepEqual(fresh.value.data, next);
      const old = service.audit().filter((a) => a.idHash === hash(id));
      assert.equal(old.length, 1);
      assert.equal(old[0].resultSha256, null);
      assert.equal(old[0].state, "stale-read");
    }
    failOnRead = reads + 2;
    const callbackError = await post(url, token, { id: "second-read-error", kind: "suggestions" });
    assert.equal(callbackError.status, 409);
    assert.equal(callbackError.value.data, undefined);
    assert.ok(!JSON.stringify(callbackError.value).includes("Private transient"));
    assert.ok(!JSON.stringify(service.audit()).includes(note.text));
  } finally {
    await service.close();
    await rm(f.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
