import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

const source = (id: string) => ({ entry: "owner", actor: "offline test owner", id });
const conclusion = "The final fixture retained every expected independent check.";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const config = (summaries?: true): Config => ({
  goal: "Shared conclusion fixture",
  acceptance: "Current checked output",
  inputs: "",
  manager: "agent",
  direct: true,
  humanAcceptance: true,
  entries: ["owner"],
  pools: { p: 4 },
  routes: [{ id: "agent", app: "Offline test", use: "antigravity", pool: "p" }],
  memorySharing: { enabled: true, ...(summaries && { summaries }) },
  tasks: [
    {
      id: "task",
      goal: "Generate checked note",
      input: "",
      dependencies: [],
      outputs: [{ name: "result.txt", contains: [conclusion] }],
    },
  ],
});

test("Project stores only opted-in accepted claims; narrowing sharing rejects old excerpt snapshots while owner history stays exact", () => {
  const root = mkdtempSync(join(tmpdir(), "allbots-claims-revoke-"));
  const p = new Project(root);
  try {
    p.create(config(true), source("start"));
    const a = p.claim()!;
    const text = conclusion + "\nComplete supporting details remain in the artifact.";
    p.receive(
      a.run,
      { outcome: "done" },
      { artifact: { "result.txt": text }, memorySummary: [{ artifact: "result.txt", takeaway: conclusion }] },
      "started",
    );
    assert.equal(p.state().attempts[0].memoryClaims?.[0].artifactSha256, digest(text));
    const prior = p.memory();
    assert.equal(prior.takeaways?.length, 1);
    assert.equal(prior.takeaways?.[0].takeaway, conclusion);
    assert.equal(p.sharedMemory(prior.revision).revision, prior.revision);
    p.enableMemory(source("metadata-only"), { enabled: true });
    assert.equal(p.memory().takeaways, undefined);
    assert.equal(p.memory(prior.revision).takeaways?.[0].takeaway, conclusion);
    assert.throws(() => p.sharedMemory(prior.revision), /Current owner policy/);
    p.enableMemory(source("share-again"), { enabled: true, summaries: true });
    assert.equal(p.sharedMemory(prior.revision).revision, prior.revision);
    p.update(source("revision"), "task", 1, {
      goal: "Different accepted result",
      outputs: [{ name: "result.txt", contains: ["Replacement proof"] }],
      regenerate: ["result.txt"],
    });
    assert.equal(p.memory().takeaways?.length ?? 0, 0);
    const b = p.claim()!;
    p.receive(
      b.run,
      { outcome: "done" },
      {
        artifact: { "result.txt": "Replacement proof" },
        memorySummary: [{ artifact: "result.txt", takeaway: "not a literal selected result" }],
      },
      "started",
    );
    assert.equal(p.state().attempts.at(-1)?.result?.outcome, "done");
    assert.ok(p.state().tasks[0].accepted);
    assert.equal(p.state().attempts.at(-1)?.memoryClaims, undefined);
  } finally {
    p.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("an unopted ordinary receipt never persists an optional model summary", () => {
  const root = mkdtempSync(join(tmpdir(), "allbots-claims-disabled-"));
  const p = new Project(root);
  try {
    p.create(config(), source("start"));
    const a = p.claim()!;
    p.receive(
      a.run,
      { outcome: "done" },
      { artifact: { "result.txt": conclusion }, memorySummary: [{ artifact: "result.txt", takeaway: conclusion }] },
      "started",
    );
    assert.ok(p.state().tasks[0].accepted);
    assert.equal(p.state().attempts[0].memoryClaims, undefined);
    assert.equal(p.memory().takeaways, undefined);
  } finally {
    p.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("real managed workers publish two accepted artifact summaries, and a non-dependent reader gets those excerpts not whole private outputs", async () => {
  const area = mkdtempSync(join(tmpdir(), "allbots-claims-live-")),
    root = join(area, "project");
  const first = "The first fixture demonstrates a complete accepted result.";
  const second = "The second fixture independently validates its own output.";
  const bulk = "Unshared detailed appendix for this particular task.\n".repeat(300);
  const payload = {
    a: { file: "a.txt", takeaway: first, text: first + "\n" + bulk },
    b: { file: "b.txt", takeaway: second, text: second + "\n" + bulk },
  };
  const fake = join(area, "summary-worker.mjs");
  writeFileSync(
    fake,
    [
      "#!/usr/bin/env node",
      'import assert from "node:assert/strict";',
      'import {createHash} from "node:crypto";',
      'import {readFileSync} from "node:fs";',
      'import {dirname,join} from "node:path";',
      'const arg=name=>process.argv[process.argv.indexOf(name)+1];const raw=arg("-p");const packet=JSON.parse(raw.split("\\n").at(-1));const request=Array.isArray(packet.files)&&Object.hasOwn(packet,"data")?packet.data:packet;',
      "const payload=" +
        JSON.stringify(payload) +
        '; const bulkMarker="Unshared detailed appendix for this particular task.";',
      'let result; if(request.routes){result={tasks:["a","b","reader"].map(id=>({id,route:"agent",reason:"offline assignment"}))};}',
      'else {const task=request.task;assert.ok(task);assert.ok(raw.includes("memorySummary"));if(task==="a"||task==="b"){const p=payload[task];result={artifact:{[p.file]:p.text},memorySummary:[{artifact:p.file,takeaway:p.takeaway}],report:"accepted local fixture"};}',
      'else {assert.equal(task,"reader");const memory=request.projectMemory;assert.ok(memory?.takeaways);assert.equal(memory.takeaways.length,2);assert.ok(!raw.includes(bulkMarker));assert.ok(!JSON.stringify(memory).includes(bulkMarker));',
      'for(const id of ["a","b"]){const p=payload[id],item=memory.takeaways.find(x=>x.task===id);assert.equal(item.kind,"accepted-artifact-excerpt");assert.equal(item.takeaway,p.takeaway);assert.equal(item.artifactSha256,createHash("sha256").update(p.text).digest("hex"));assert.equal(item.version,1);assert.ok(item.run);}',
      'result={artifact:{"reader.txt":"Both evidence-linked task takeaways were present without full appendix"},report:"checked shared summary"};}}',
      'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"offline-summary",response:JSON.stringify(result)}}));',
    ].join("\n"),
    { mode: 0o755 },
  );
  let program = fake;
  if (process.platform === "win32") {
    program = join(area, "summary-worker.cmd");
    writeFileSync(program, '@"node" "%~dp0\\summary-worker.mjs" %*\r\n');
  }
  const p = new Project(root),
    runner = scheduler(p, root);
  try {
    const cfg: Config = {
      goal: "Consolidate two independent task findings",
      inputs: "No private raw context",
      acceptance: "Reader has both findings",
      manager: "agent",
      entries: ["owner"],
      pools: { p: 5 },
      maxConcurrent: 1,
      humanAcceptance: true,
      routes: [
        { id: "agent", app: "Offline summary fixture", use: "antigravity", pool: "p", model: "fixture", program },
      ],
      memorySharing: { enabled: true, summaries: true },
      tasks: [
        ...Object.entries(payload).map(([id, val]) => ({
          id,
          goal: "Produce accepted evidence",
          input: "",
          dependencies: [],
          outputs: [{ name: val.file, contains: [val.takeaway] }],
          allowedRoutes: ["agent"],
        })),
        {
          id: "reader",
          goal: "Inspect shared takeaways, not task outputs",
          input: "",
          dependencies: [],
          outputs: [{ name: "reader.txt", contains: ["Both evidence-linked task takeaways"] }],
          allowedRoutes: ["agent"],
        },
      ],
    };
    p.create(cfg, source("start"));
    const deadline = Date.now() + 90000;
    while (!p.state().tasks.every((t) => t.accepted) && Date.now() < deadline) {
      await runner.tick();
      const failed = p.state().attempts.find((a) => a.status === "done" && a.result?.outcome !== "done");
      if (failed) {
        const file = join(root, "runs", failed.run + "-1", "stderr-1.log");
        throw Error(
          JSON.stringify({
            task: failed.task,
            error: failed.result?.error,
            stderr: existsSync(file) ? readFileSync(file, "utf8") : "",
          }),
        );
      }
      await delay(80);
    }
    assert.ok(p.state().tasks.every((t) => t.accepted));
    assert.equal(p.state().attempts.length, 4);
    assert.equal(p.state().tasks.at(-1)?.dependencies.length, 0);
    assert.deepEqual(
      p
        .memory()
        .takeaways?.map((x) => x.takeaway)
        .sort(),
      [first, second].sort(),
    );
    assert.ok(!JSON.stringify(p.memory()).includes("Unshared detailed appendix"));
  } finally {
    runner.close();
    p.close();
    await delay(100);
    rmSync(area, { recursive: true, force: true, maxRetries: 5 });
  }
});
