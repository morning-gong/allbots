// Publication mutates durable storage; its shared HTTP request-ID audit slot must be claimed first.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createMemoryAccess,
  readMemoryAudit,
  type MemoryAccessCallbacks,
  type MemoryAccessState,
} from "../plugins/project-manager/memory-access.ts";
import {
  storeCheckpoint,
  storedCheckpointHistory,
  type MemoryCheckpointPublish,
  type MemoryCheckpointScope,
} from "../plugins/project-manager/memory-checkpoint.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const body = (id: string, text = "Exact provisional integration note") => ({ id, name: "draft.txt", text });
async function post(url: string, token: string, value: unknown) {
  const r = await fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(value),
  });
  return { status: r.status, value: await r.json() };
}
function gate() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => {
      enter = r;
    }),
    unblocked = new Promise<void>((r) => {
      release = r;
    });
  return { enter, release, entered, unblocked };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "checkpoint-audit-"));
  const state: MemoryAccessState = {
    config: { memorySharing: { enabled: true, checkpointPublishers: { writer: ["draft.txt"] } } },
    tasks: [{ id: "writer", version: 1, route: "edit" }],
    attempts: [{ run: 1, task: "writer", version: 1, route: { id: "edit" }, status: "reserved" }],
  };
  const storePath = join(root, "project-fixture.sqlite");
  const db = new DatabaseSync(storePath);
  db.exec("PRAGMA busy_timeout=2000");
  let calls = 0;
  const commit = (scope: MemoryCheckpointScope, request: MemoryCheckpointPublish) => {
    calls++;
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = storeCheckpoint(db, scope, request);
      db.exec("COMMIT");
      return result;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  const callbacks: MemoryAccessCallbacks = {
    state: () => state,
    snapshot: () => ({ revision: hash("shared"), summary: "ordinary read" }),
    readEvidence: () => undefined,
    publishCheckpoint: commit,
  };
  const audit = (id: string) => readMemoryAudit(root).filter((r) => r.readerRun === 1 && r.idHash === hash(id));
  return {
    root,
    state,
    callbacks,
    commit,
    history: () => storedCheckpointHistory(db),
    calls: () => calls,
    audit,
    close: async () => {
      db.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("durable preclaim makes a read/publish collision one winner before the actual checkpoint store", async () => {
  const f = fixture();
  const g = gate(),
    readGate = gate();
  const a = createMemoryAccess(f.root, {
    ...f.callbacks,
    publishCheckpoint: async (scope, request) => {
      g.enter();
      await g.unblocked;
      return f.commit(scope, request);
    },
  });
  const b = createMemoryAccess(f.root, {
    ...f.callbacks,
    snapshot: async () => {
      readGate.enter();
      await readGate.unblocked;
      return { revision: hash("shared"), summary: "ordinary read" };
    },
  });
  const direct = createMemoryAccess(f.root, f.callbacks);
  try {
    await a.ready();
    await b.ready();
    await direct.ready();
    const aw = a.grant(f.state.attempts[0])!,
      bw = b.grant(f.state.attempts[0])!,
      dw = direct.grant(f.state.attempts[0])!;
    // First prove the already committed read wins; no side-effecting publish callback is allowed.
    const used = await post(dw.url, dw.token, { id: "read-wins", kind: "snapshot" });
    assert.equal(used.status, 200);
    assert.equal((await post(dw.publish!.url, dw.publish!.token, body("read-wins"))).status, 409);
    assert.equal(f.calls(), 0);
    assert.deepEqual(f.history(), []);
    assert.equal(f.audit("read-wins")[0].kind, "snapshot");

    // Start a real read callback before publication's preclaim, but hold its response. The writing
    // callback is ALSO held; its durable audit slot must already be exclusively bound to publication.
    const oldRead = post(bw.url, bw.token, { id: "publish-wins", kind: "snapshot" });
    await readGate.entered;
    const request = body("publish-wins");
    const writing = post(aw.publish!.url, aw.publish!.token, request);
    await g.entered;
    const [pending] = f.audit(request.id);
    assert.deepEqual(f.history(), []);
    readGate.release();
    const readResult = await oldRead;
    const readReplay = await post(dw.url, dw.token, { id: request.id, kind: "snapshot" });
    const conflict = await post(dw.publish!.url, dw.publish!.token, { ...request, text: "Racing different bytes" });
    assert.equal(f.calls(), 0);
    g.release();
    const written = await writing;
    // On the old implementation this exact ordering produced a successful read plus a 409 write
    // *despite* a real committed checkpoint. Drain both requests before asserting the race result.
    assert.deepEqual(
      [readResult.status, written.status],
      [409, 200],
      "The effectful write must own the audit identity before commit",
    );
    assert.equal(readReplay.status, 409);
    assert.equal(conflict.status, 409);
    assert.ok(pending);
    assert.equal(pending.state, "pending-publication");
    assert.equal(pending.kind, "checkpoint-publish");
    assert.equal(pending.requestedSha256, hash(request.text));
    assert.equal(pending.resultRevision, null);
    assert.equal(pending.resultBytes, null);
    assert.equal(f.calls(), 1);
    assert.equal(f.history().length, 1);
    assert.equal(f.history()[0].checkpointId, written.value.data.checkpointId);
    const audit = f.audit(request.id);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].state, "ok");
    assert.equal(audit[0].resultRevision, written.value.data.checkpointId);
    assert.equal(audit[0].resultSha256, hash(request.text));
    assert.ok(!JSON.stringify(audit).includes(request.text));
  } finally {
    g.release();
    readGate.release();
    await a.close();
    await b.close();
    await direct.close();
    await f.close();
  }
});

test("a failed acknowledgement after store commit is unconfirmed and exact retry repairs the same receipt", async () => {
  const f = fixture();
  let throwOnce = true;
  const svc = createMemoryAccess(f.root, {
    ...f.callbacks,
    publishCheckpoint: (scope, request) => {
      const d = f.commit(scope, request);
      if (throwOnce) {
        throwOnce = false;
        throw Error("Committed before acknowledgement failed");
      }
      return d;
    },
  });
  try {
    await svc.ready();
    const grant = svc.grant(f.state.attempts[0])!,
      request = body("unconfirmed");
    assert.ok((await post(grant.publish!.url, grant.publish!.token, request)).status >= 400);
    assert.equal(f.history().length, 1);
    const descriptor = f.history()[0];
    const [pending] = f.audit(request.id);
    assert.equal(pending.state, "publication-unconfirmed");
    assert.equal(pending.resultRevision, null);
    assert.equal(
      (await post(grant.publish!.url, grant.publish!.token, { ...request, text: "Changed request" })).status,
      409,
    );
    assert.equal(f.calls(), 1);
    const reconciled = await post(grant.publish!.url, grant.publish!.token, request);
    assert.equal(reconciled.status, 200);
    assert.deepEqual(reconciled.value.data, descriptor);
    assert.equal(f.history().length, 1);
    assert.equal(f.calls(), 2);
    assert.equal(f.audit(request.id).length, 1);
    assert.equal(f.audit(request.id)[0].state, "ok");
  } finally {
    await svc.close();
    await f.close();
  }
});

test("a crash after actual commit leaves durable pending intent; exact restart reconciles without another checkpoint", async () => {
  const f = fixture(),
    g = gate();
  const first = createMemoryAccess(f.root, {
    ...f.callbacks,
    publishCheckpoint: async (scope, request) => {
      const descriptor = f.commit(scope, request);
      g.enter();
      await g.unblocked;
      return descriptor;
    },
  });
  let second: ReturnType<typeof createMemoryAccess> | undefined;
  try {
    await first.ready();
    const grant = first.grant(f.state.attempts[0])!;
    const request = body("lost-ack");
    const abandoned = post(grant.publish!.url, grant.publish!.token, request).catch(() => undefined);
    await g.entered;
    assert.equal(f.history().length, 1);
    const descriptor = f.history()[0];
    assert.equal(f.audit(request.id)[0].state, "pending-publication");
    assert.equal(f.audit(request.id)[0].resultRevision, null);
    // Force listener shutdown before the callback can return its already committed descriptor.
    await first.close();
    await abandoned;
    g.release();
    second = createMemoryAccess(f.root, f.callbacks);
    await second.ready();
    const resumed = second.grant(f.state.attempts[0])!;
    assert.equal(resumed.publish!.token, grant.publish!.token);
    assert.equal(
      (await post(resumed.publish!.url, resumed.publish!.token, { ...request, text: "Different content" })).status,
      409,
    );
    assert.equal(f.calls(), 1);
    assert.equal(f.history().length, 1);
    const retried = await post(resumed.publish!.url, resumed.publish!.token, request);
    assert.equal(retried.status, 200);
    assert.deepEqual(retried.value.data, descriptor);
    assert.equal(f.calls(), 2);
    assert.equal(f.history().length, 1);
    const [settled] = f.audit(request.id);
    assert.equal(settled.state, "ok");
    assert.equal(settled.resultRevision, descriptor.checkpointId);
    assert.equal(settled.resultBytes, descriptor.bytes);
    assert.equal(f.audit(request.id).length, 1);
  } finally {
    g.release();
    await first.close();
    await second?.close();
    await f.close();
  }
});

test("concurrent exact store replay cannot erase known receipt metadata; committed-but-denied retains proof", async () => {
  const f = fixture(),
    g = gate(),
    revoked = gate();
  const a = createMemoryAccess(f.root, {
    ...f.callbacks,
    publishCheckpoint: async (scope, request) => {
      f.commit(scope, request);
      g.enter();
      await g.unblocked;
      throw Error("Lost transport acknowledgement");
    },
  });
  const b = createMemoryAccess(f.root, f.callbacks);
  const c = createMemoryAccess(f.root, {
    ...f.callbacks,
    publishCheckpoint: async (scope, request) => {
      const descriptor = f.commit(scope, request);
      revoked.enter();
      await revoked.unblocked;
      return descriptor;
    },
  });
  try {
    await a.ready();
    await b.ready();
    await c.ready();
    const aw = a.grant(f.state.attempts[0])!,
      bw = b.grant(f.state.attempts[0])!,
      cw = c.grant(f.state.attempts[0])!;
    const request = body("concurrent-exact");
    const uncertain = post(aw.publish!.url, aw.publish!.token, request);
    await g.entered;
    const good = await post(bw.publish!.url, bw.publish!.token, request);
    assert.equal(good.status, 200);
    assert.equal(f.history().length, 1);
    assert.equal(f.calls(), 2);
    const settled = f.audit(request.id)[0];
    assert.equal(settled.state, "ok");
    g.release();
    assert.ok((await uncertain).status >= 400);
    assert.deepEqual(f.audit(request.id), [settled]);
    assert.equal(f.history().length, 1);

    const deniedBody = body("revoked-committed", "Another exact provisional note");
    const denied = post(cw.publish!.url, cw.publish!.token, deniedBody);
    await revoked.entered;
    assert.equal(f.history().length, 2);
    const actual = f.history().find((d) => d.sha256 === hash(deniedBody.text))!;
    assert.ok(actual);
    f.state.attempts[0].status = "unknown";
    revoked.release();
    const rejected = await denied;
    assert.equal(rejected.status, 401);
    assert.deepEqual(rejected.value, { ok: false, error: "unauthorized" });
    const [denial] = f.audit(deniedBody.id);
    assert.equal(denial.state, "committed-but-denied");
    assert.equal(denial.status, 401);
    assert.equal(denial.resultRevision, actual.checkpointId);
    assert.equal(denial.resultSha256, actual.sha256);
    assert.equal(denial.resultBytes, actual.bytes);
    const raw =
      readFileSync(join(f.root, "memory-access.sqlite")).toString("latin1") + JSON.stringify(readMemoryAudit(f.root));
    for (const secret of [request.text, deniedBody.text, aw.token, aw.publish!.token]) assert.ok(!raw.includes(secret));
  } finally {
    g.release();
    revoked.release();
    await a.close();
    await b.close();
    await c.close();
    await f.close();
  }
});
