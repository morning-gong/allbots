// Real loopback transport; the callback fixture is deliberately separate from Project's transactional store tests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createMemoryAccess,
  readMemoryAudit,
  type MemoryAccessCallbacks,
  type MemoryAccessState,
} from "../plugins/project-manager/memory-access.ts";
import {
  checkpointHash,
  checkpointContent,
  type MemoryCheckpointDescriptor,
  type MemoryCheckpointEvidence,
  type MemoryCheckpointPublish,
  type MemoryCheckpointScope,
  type MemoryCheckpointTarget,
  type MemoryCheckpointRead,
} from "../plugins/project-manager/memory-checkpoint.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const fail = (code: string): never => {
  throw Object.assign(Error("private callback diagnostic never belongs in HTTP"), { code });
};
const target = { targetTask: "writer", run: 1, version: 1 };
const index = (id: string) => ({ id, kind: "checkpoint-index", ...target });
const read = (id: string, descriptor: MemoryCheckpointDescriptor) => ({
  id,
  kind: "checkpoint",
  ...target,
  name: descriptor.name,
  checkpointId: descriptor.checkpointId,
  expectedSha256: descriptor.sha256,
});
const publish = (id: string, text: string, name = "draft.txt") => ({ id, name, text });
async function post(url: string, token: string | undefined, data: unknown, options: RequestInit = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
    body: JSON.stringify(data),
    ...options,
  });
  return { status: response.status, value: await response.json(), headers: response.headers };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "checkpoint-http-"));
  const state: MemoryAccessState = {
    config: {
      memorySharing: {
        enabled: true,
        checkpointPublishers: { writer: ["draft.txt", "notes.txt"] },
        readers: {
          reader: { tasks: ["writer"], checkpoints: true },
          ordinary: { tasks: ["writer"] },
          outsider: { tasks: ["reader"], checkpoints: true },
        },
      },
    },
    tasks: ["writer", "reader", "ordinary", "outsider"].map((id) => ({ id, version: 1, route: "route-" + id })),
    attempts: ["writer", "reader", "ordinary", "outsider"].map((task, i) => ({
      run: i + 1,
      task,
      version: 1,
      route: { id: "route-" + task },
      status: "reserved",
    })),
    approvals: [],
    ideas: [],
  };
  const stored = new Map<
    string,
    { request: MemoryCheckpointPublish; source: MemoryCheckpointScope; evidence: MemoryCheckpointEvidence }
  >();
  let publishCalls = 0,
    indexCalls = 0,
    readCalls = 0;
  const callbacks: MemoryAccessCallbacks = {
    state: () => state,
    snapshot: () => ({ revision: hash("summary"), summary: "ordinary overview" }),
    readEvidence: () => undefined,
    publishCheckpoint(source, request) {
      publishCalls++;
      assert.deepEqual(source, {
        task: "writer",
        run: 1,
        version: 1,
        route: "route-writer",
        routeHash: checkpointHash(state.attempts[0].route),
        policyHash: checkpointHash(state.config.memorySharing),
      });
      assert.equal(
        request.requestHash,
        checkpointHash({ idHash: request.idHash, name: request.name, text: request.text }),
      );
      assert.deepEqual({ sha256: request.sha256, bytes: request.bytes }, checkpointContent(request.name, request.text));
      const previous = stored.get(request.idHash);
      if (previous) {
        if (
          checkpointHash(previous.request) !== checkpointHash(request) ||
          checkpointHash(previous.source) !== checkpointHash(source)
        )
          fail("conflict");
        return { ...previous.evidence, privatePath: "hidden-in-callback" };
      }
      if (stored.size >= 8) fail("quota");
      const evidence: MemoryCheckpointEvidence = {
        kind: "checkpoint",
        provisional: true,
        checkpointId: checkpointHash({ request: request.requestHash, source }),
        task: source.task,
        run: source.run,
        version: source.version,
        name: request.name,
        sha256: request.sha256,
        bytes: request.bytes,
        publishedAt: new Date().toISOString(),
        text: request.text,
      };
      stored.set(request.idHash, { source, request, evidence });
      // The transport must sanitize callback extras, not serialize arbitrary Project objects/raw text.
      return { ...evidence, privatePath: "hidden-in-callback" };
    },
    readCheckpointIndex(reader, request) {
      indexCalls++;
      assert.equal(reader.task, "reader");
      assert.deepEqual(request, target);
      return [...stored.values()].map(({ evidence }) => ({ ...evidence, privatePath: "hidden-in-callback" }));
    },
    readCheckpoint(reader, request) {
      readCalls++;
      assert.equal(reader.task, "reader");
      assert.deepEqual({ targetTask: request.targetTask, run: request.run, version: request.version }, target);
      const exact = [...stored.values()].find(
        ({ evidence }) => evidence.checkpointId === request.checkpointId,
      )?.evidence;
      if (!exact) return;
      if (exact.name !== request.name || exact.sha256 !== request.expectedSha256) fail("integrity");
      return { ...exact, privatePath: "hidden-in-callback" };
    },
  };
  return { root, state, callbacks, stored, calls: () => [publishCalls, indexCalls, readCalls] };
}

test("separate checkpoint bearer, exact named grants, immutable content, replay and restart with hash-only audit", async () => {
  const f = fixture(),
    other = fixture();
  let svc = createMemoryAccess(f.root, f.callbacks);
  const otherSvc = createMemoryAccess(other.root, other.callbacks);
  try {
    const url = await svc.ready(),
      otherUrl = await otherSvc.ready();
    const writer = svc.grant(f.state.attempts[0])!,
      reader = svc.grant(f.state.attempts[1])!,
      ordinary = svc.grant(f.state.attempts[2])!,
      outsider = svc.grant(f.state.attempts[3])!;
    assert.ok(writer.publish);
    assert.notEqual(writer.publish.token, writer.token);
    assert.equal(writer.publish.url, url.replace(/\/read$/, "/publish"));
    for (const grant of [reader, ordinary, outsider]) assert.equal(grant.publish, undefined);
    const body = publish("pinned-1", "Exact provisional note with line breaks\n中文\r\nNo claim of acceptance.");
    assert.equal((await post(writer.publish.url, writer.token, body)).status, 401);
    assert.equal((await post(url, writer.publish.token, { id: "cross-domain", kind: "snapshot" })).status, 401);
    assert.equal((await post(otherUrl.replace(/\/read$/, "/publish"), writer.publish.token, body)).status, 401);
    assert.equal((await post(writer.publish.url, reader.token, body)).status, 401);
    assert.equal((await post(writer.publish.url, undefined, body)).status, 401);
    assert.equal((await post(url, ordinary.token, index("ordinary-denied"))).status, 403);
    assert.equal((await post(url, outsider.token, index("outsider-denied"))).status, 403);
    assert.equal((await post(url, reader.token, { ...index("wrong-run"), run: 2 })).status, 409);
    assert.equal((await post(url, reader.token, { ...index("wrong-version"), version: 2 })).status, 409);
    const empty = await post(url, reader.token, index("empty"));
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.value.data, []);
    assert.equal(f.calls()[0], 0);

    const [p1, p2] = await Promise.all([
      post(writer.publish.url, writer.publish.token, body),
      post(writer.publish.url, writer.publish.token, body),
    ]);
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    assert.deepEqual(p1.value, p2.value);
    assert.equal(f.stored.size, 1);
    const descriptor = p1.value.data as MemoryCheckpointDescriptor;
    assert.deepEqual(
      Object.keys(descriptor).sort(),
      [
        "kind",
        "provisional",
        "checkpointId",
        "task",
        "run",
        "version",
        "name",
        "sha256",
        "bytes",
        "publishedAt",
      ].sort(),
    );
    assert.equal(p1.value.sha256, hash(body.text));
    assert.equal(descriptor.bytes, Buffer.byteLength(body.text));
    assert.equal(descriptor.provisional, true);
    assert.equal(p1.headers.get("access-control-allow-origin"), null);
    assert.equal(p1.headers.get("cache-control"), "no-store");
    assert.equal((await post(writer.publish.url, writer.publish.token, { ...body, text: "changed" })).status, 409);
    assert.equal(f.stored.size, 1);
    assert.equal((await post(url, writer.token, { id: body.id, kind: "snapshot" })).status, 409);
    assert.equal((await post(url, reader.token, index("empty"))).status, 409);
    const listed = await post(url, reader.token, index("list-1"));
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.value.data, [descriptor]);
    const exact = await post(url, reader.token, read("read-1", descriptor));
    assert.equal(exact.status, 200);
    assert.deepEqual(exact.value.data, { ...descriptor, text: body.text });
    assert.equal(
      (await post(url, reader.token, { ...read("bad-hash", descriptor), expectedSha256: hash("wrong") })).status,
      409,
    );
    assert.equal(
      (await post(url, reader.token, { ...read("no-hash", descriptor), expectedSha256: undefined })).status,
      400,
    );
    const newer = await post(
      writer.publish.url,
      writer.publish.token,
      publish("pinned-2", "A newer immutable note with the same declared name"),
    );
    assert.equal(newer.status, 200);
    assert.notEqual(newer.value.data.checkpointId, descriptor.checkpointId);
    assert.equal((await post(url, reader.token, index("list-1"))).status, 409);
    assert.deepEqual((await post(url, reader.token, read("read-1", descriptor))).value, exact.value);
    assert.equal((await post(url, reader.token, index("list-2"))).value.data.length, 2);

    const audit = svc.audit();
    const rows = audit.filter((r) => r.kind === "checkpoint-publish" && r.idHash === hash(body.id));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].resultRevision, descriptor.checkpointId);
    assert.equal(rows[0].resultSha256, descriptor.sha256);
    assert.equal(rows[0].resultBytes, descriptor.bytes);
    assert.equal(rows[0].targetName, "draft.txt");
    const raw = JSON.stringify(audit) + readFileSync(join(f.root, "memory-access.sqlite")).toString("latin1");
    for (const secret of [
      body.text,
      "Exact provisional note",
      writer.token,
      writer.publish.token,
      reader.token,
      "hidden-in-callback",
    ])
      assert.ok(!raw.includes(secret));
    await svc.close();
    svc = createMemoryAccess(f.root, f.callbacks);
    const restarted = await svc.ready();
    const sameWriter = svc.grant(f.state.attempts[0])!,
      sameReader = svc.grant(f.state.attempts[1])!;
    assert.equal(sameWriter.publish?.token, writer.publish.token);
    assert.equal(sameReader.token, reader.token);
    assert.deepEqual((await post(sameWriter.publish!.url, sameWriter.publish!.token, body)).value, p1.value);
    assert.deepEqual((await post(restarted, sameReader.token, read("read-1", descriptor))).value, exact.value);
    assert.equal(f.stored.size, 2);
  } finally {
    await svc.close();
    await otherSvc.close();
    await rm(f.root, { recursive: true, force: true });
    await rm(other.root, { recursive: true, force: true });
  }
});

test("checkpoint transport refuses malformed, oversized, unlisted, unsafe and corrupt content; old reads remain read-only", async () => {
  const f = fixture(),
    svc = createMemoryAccess(f.root, f.callbacks);
  try {
    const url = await svc.ready(),
      writer = svc.grant(f.state.attempts[0])!,
      reader = svc.grant(f.state.attempts[1])!,
      endpoint = writer.publish!;
    for (const bad of [
      { ...publish("extra", "not allowed"), targetTask: "reader" },
      { ...publish("run-extra", "not allowed"), run: 1 },
      publish("path", "bad", "../draft.txt"),
      publish("private-name", "bad", "credentials.txt"),
      publish("empty-text", ""),
      publish("malformed-utf8", "\ud800"),
      publish("invalid-control", "a\u0000b"),
    ]) {
      assert.ok((await post(endpoint.url, endpoint.token, bad)).status >= 400);
    }
    assert.equal((await post(endpoint.url, endpoint.token, publish("unlisted", "safe text", "other.txt"))).status, 403);
    assert.equal((await post(endpoint.url, endpoint.token, publish("oversize", "x".repeat(8193)))).status, 413);
    assert.equal((await post(endpoint.url, endpoint.token, publish("wire-too-large", "x".repeat(17000)))).status, 413);
    for (const [i, token] of [writer.token, endpoint.token, reader.token, "a".repeat(43)].entries())
      assert.ok((await post(endpoint.url, endpoint.token, publish("token-" + i, token))).status >= 400);
    assert.equal(f.calls()[0], 0);
    const success = await post(endpoint.url, endpoint.token, publish("valid", "Valid exact note"));
    assert.equal(success.status, 200);
    const descriptor = success.value.data as MemoryCheckpointDescriptor;
    const originalPublish = f.callbacks.publishCheckpoint!;
    f.callbacks.publishCheckpoint = () => ({ ...descriptor, task: "reader" });
    assert.equal(
      (await post(endpoint.url, endpoint.token, publish("corrupt-publish", "Different publication"))).status,
      409,
    );
    f.callbacks.publishCheckpoint = originalPublish;
    const old = await post(url, writer.token, { id: "regular", kind: "snapshot" });
    assert.equal(old.status, 200);
    assert.equal((await post(url, reader.token, { ...index("bad-index"), name: "draft.txt" })).status, 400);
    assert.equal((await post(url, reader.token, { ...read("extra-read", descriptor), path: "private" })).status, 400);
    const oldIndex = f.callbacks.readCheckpointIndex!,
      oldRead = f.callbacks.readCheckpoint!;
    f.callbacks.readCheckpointIndex = () => [{ ...descriptor, run: 999 }];
    assert.equal((await post(url, reader.token, index("corrupt-index"))).status, 409);
    f.callbacks.readCheckpointIndex = () => Array.from({ length: 9 }, () => descriptor);
    assert.equal((await post(url, reader.token, index("too-many"))).status, 413);
    f.callbacks.readCheckpointIndex = oldIndex;
    f.callbacks.readCheckpoint = () => ({ ...descriptor, text: "corrupt changed bytes" });
    assert.equal((await post(url, reader.token, read("corrupt-read", descriptor))).status, 409);
    f.callbacks.readCheckpoint = oldRead;
    for (let i = 1; i < 8; i++)
      assert.equal((await post(endpoint.url, endpoint.token, publish("quota-" + i, "Bounded note " + i))).status, 200);
    assert.equal(
      (await post(endpoint.url, endpoint.token, publish("quota-over", "Ninth note must be refused"))).status,
      429,
    );
    assert.equal(f.stored.size, 8);
    assert.ok(!JSON.stringify(readMemoryAudit(f.root)).includes("private callback diagnostic"));
  } finally {
    await svc.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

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
test("source and reader holds/revocation win over in-flight callback; changed index is never published as original", async () => {
  const f = fixture(),
    svc = createMemoryAccess(f.root, f.callbacks);
  try {
    const url = await svc.ready(),
      writer = svc.grant(f.state.attempts[0])!,
      reader = svc.grant(f.state.attempts[1])!,
      endpoint = writer.publish!;
    const success = await post(endpoint.url, endpoint.token, publish("start", "Original active checkpoint"));
    assert.equal(success.status, 200);
    const descriptor = success.value.data as MemoryCheckpointDescriptor;
    const normal = f.callbacks.readCheckpoint!;
    let wait = gate();
    f.callbacks.readCheckpoint = async (reader, request) => {
      const data = await normal(reader, request);
      wait.enter();
      await wait.unblocked;
      return data;
    };
    let pending = post(url, reader.token, read("source-hold-race", descriptor));
    await wait.entered;
    f.state.ideas!.push({ status: "awaiting-decision", proposal: { affected: ["writer"] } });
    wait.release();
    assert.equal((await pending).status, 409);
    assert.equal(svc.grant(f.state.attempts[0])?.publish, undefined);
    assert.equal((await post(endpoint.url, endpoint.token, publish("held", "Held writer cannot publish"))).status, 401);
    f.state.ideas = [];

    wait = gate();
    pending = post(url, reader.token, read("reader-hold-race", descriptor));
    await wait.entered;
    f.state.approvals!.push({ task: "reader" });
    wait.release();
    assert.equal((await pending).status, 409);
    assert.equal((await post(url, reader.token, index("reader-held"))).status, 403);
    assert.equal((await post(url, reader.token, { id: "summary-not-checkpoint", kind: "snapshot" })).status, 200);
    f.state.approvals = [];

    wait = gate();
    pending = post(url, reader.token, read("reader-revoke-race", descriptor));
    await wait.entered;
    f.state.attempts[1].status = "unknown";
    wait.release();
    assert.equal((await pending).status, 401);
    f.state.attempts[1].status = "reserved";
    wait = gate();
    pending = post(url, reader.token, read("source-fingerprint-race", descriptor));
    await wait.entered;
    // Even without an ID change, a full bound route mutation invalidates the source snapshot.
    const changedRoute = { id: "route-writer", model: "different-model" };
    f.state.attempts[0].route = changedRoute;
    wait.release();
    assert.equal((await pending).status, 409);
    assert.equal((await post(endpoint.url, endpoint.token, publish("old-route-token", "Denied"))).status, 401);
    f.state.attempts[0].route = { id: "route-writer" };
    f.callbacks.readCheckpoint = normal;
    for (const status of ["unknown", "done"] as const) {
      f.state.attempts[0].status = status;
      assert.equal((await post(url, reader.token, index("source-" + status))).status, 409);
      assert.equal(svc.grant(f.state.attempts[0]), undefined);
    }
    f.state.attempts[0].status = "reserved";
    f.state.attempts[0].route = { id: "other-route" };
    assert.equal((await post(url, reader.token, index("source-route"))).status, 409);
    f.state.attempts[0].route = { id: "route-writer" };
    f.state.attempts.push({ ...f.state.attempts[0], run: 5 });
    assert.equal((await post(url, reader.token, index("superseded-run"))).status, 409);
    assert.equal(svc.grant(f.state.attempts[0]), undefined);
    f.state.attempts.pop();

    // First index callback observes the original list while another live publication commits. Re-read detects it.
    const list = f.callbacks.readCheckpointIndex!;
    let first = true;
    wait = gate();
    f.callbacks.readCheckpointIndex = async (reader, target) => {
      const found = await list(reader, target);
      if (first) {
        first = false;
        wait.enter();
        await wait.unblocked;
      }
      return found;
    };
    pending = post(url, reader.token, index("index-race"));
    await wait.entered;
    assert.equal(
      (await post(endpoint.url, endpoint.token, publish("during-index", "New concurrent immutable note"))).status,
      200,
    );
    wait.release();
    assert.equal((await pending).status, 409);
    assert.equal((await post(url, reader.token, index("index-race"))).status, 409);
    assert.equal((await post(url, reader.token, index("index-new"))).value.data.length, 2);

    // A publication may commit before an owner revokes the grant; its descriptor must not be handed to the old bearer.
    const standardPublish = f.callbacks.publishCheckpoint!;
    wait = gate();
    f.callbacks.publishCheckpoint = async (scope, request) => {
      const value = await standardPublish(scope, request);
      wait.enter();
      await wait.unblocked;
      return value;
    };
    pending = post(endpoint.url, endpoint.token, publish("publish-revoke-race", "Committed before owner revocation"));
    await wait.entered;
    delete f.state.config.memorySharing!.checkpointPublishers;
    wait.release();
    assert.equal((await pending).status, 401);
    assert.equal(svc.grant(f.state.attempts[0])?.publish, undefined);
    assert.equal((await post(url, reader.token, index("old-policy"))).status, 401);
    assert.equal((await post(endpoint.url, endpoint.token, publish("after-revoke", "Denied"))).status, 401);
    assert.equal(f.stored.size, 3);
    const raw = JSON.stringify(svc.audit());
    assert.ok(
      !raw.includes("Committed before owner revocation") &&
        !raw.includes("Original active checkpoint") &&
        !raw.includes(endpoint.token),
    );
  } finally {
    await svc.close();
    await rm(f.root, { recursive: true, force: true });
  }
});
