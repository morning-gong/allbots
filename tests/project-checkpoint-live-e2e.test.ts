// A genuine managed scheduler runs independent offline CLI workers and the real loopback memory service.
// Marker files coordinate timing only. A random draft is generated in the producer and transferred solely by HTTP.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { localActor } from "../plugins/project-manager/local-actor.ts";
import { scheduler } from "../plugins/project-manager/run.ts";
import { readMemoryAudit } from "../plugins/project-manager/memory-access.ts";

const owner = (id: string) => ({ entry: "owner", actor: localActor(), id });
const marker = "PROVISIONAL-CHECKPOINT-FIXTURE:";
const finalText = "Canonical terminal producer artifact";
const secretTail = "random draft only on the scoped localhost API";
const cli = join(import.meta.dirname, "../bin/agent-autoloop.ts");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ids = ["producer", "reader", "denied"] as const;

// The extended policy is intentionally structural while independently developed production interfaces are pending.
type CheckpointPolicy = NonNullable<Config["memorySharing"]> & {
  checkpointPublishers: Record<string, string[]>;
  readers: Record<string, { tasks: string[]; source?: true; checkpoints?: true }>;
};
type Descriptor = {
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
type CheckpointProject = Project & { checkpointHistory(): Descriptor[] };

function fake(area: string) {
  const file = join(area, "fake-checkpoint.mjs");
  writeFileSync(
    file,
    [
      "#!/usr/bin/env node",
      'import assert from "node:assert/strict";',
      'import {createHash,randomBytes} from "node:crypto";',
      'import {existsSync,readFileSync,writeFileSync} from "node:fs";',
      'import {dirname,join} from "node:path";',
      'import {fileURLToPath} from "node:url";',
      'import {setTimeout as delay} from "node:timers/promises";',
      "const here=dirname(fileURLToPath(import.meta.url)), arg=name=>process.argv[process.argv.indexOf(name)+1];",
      'if(process.argv[2]==="models"){console.log("offline-fixture\\tOffline");process.exit(0)}',
      'if(arg("-p")==="/model"){console.log(JSON.stringify({command:{data:{id:arg("--model")}}}));process.exit(0)}',
      'const raw=arg("-p"), packet=JSON.parse(raw.split("\\n").at(-1));',
      'const rows=new Map(), digest=b=>createHash("sha256").update(b).digest("hex");',
      'const load=(f,p)=>{const path=p?join(p,f.path):f.path,b=readFileSync(path);assert.equal(b.length,f.bytes);assert.equal(digest(b),f.sha256);return {path,text:b.toString("utf8")}};',
      "const walk=(f,p)=>{const {path,text}=load(f,p),page=JSON.parse(text);for(const c of page.pages??[])walk(c,dirname(path));for(const row of page.entries??[])rows.set(row.key,{...row,parent:dirname(path)})};",
      'const manifest=packet.data?.format==="allbots-context-v1";if(manifest)walk(packet.files[0]);',
      'const indexed=Array.isArray(packet.files)&&Object.hasOwn(packet,"data"),request=indexed?packet.data:packet;',
      'const decode=k=>k.replaceAll("~1","/").replaceAll("~0","~");',
      'const get=k=>{if(manifest){const r=rows.get(k);if(!r)return;if(r.kind==="text")return load(r.file,r.parent).text;if(r.kind==="value")return r.value;return r.kind==="array"?[]:{}}if(indexed){const f=packet.files.find(f=>f.key===k);if(f)return load(f).text}return k.slice(1).split("/").map(decode).reduce((v,k)=>v?.[k],request)};',
      'const planning=!!get("/routes"), task=get("/task")??(planning?"plan":undefined);assert.ok(task);',
      "const url=process.env.AGENT_AUTOLOOP_MEMORY_URL,token=process.env.AGENT_AUTOLOOP_MEMORY_TOKEN;",
      "const pubURL=process.env.AGENT_AUTOLOOP_MEMORY_PUBLISH_URL,pubToken=process.env.AGENT_AUTOLOOP_MEMORY_PUBLISH_TOKEN;",
      "const marker=" +
        JSON.stringify(marker) +
        ",tail=" +
        JSON.stringify(secretTail) +
        ",finalText=" +
        JSON.stringify(finalText) +
        ";",
      'const post=async(url,token,body)=>{const r=await fetch(url,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(body)});return {status:r.status,body:await r.json()}};',
      "const read=body=>post(url,token,body), denied=r=>assert.ok(r.status>=400&&r.body.ok!==true,JSON.stringify(r));",
      'const mark=name=>writeFileSync(join(here,name),"ready",{flag:"wx"});',
      'const abort=()=>{if(existsSync(join(here,"abort.fixture")))throw Error("Fixture aborted")};',
      'const wait=async name=>{const end=Date.now()+90000;while(!existsSync(join(here,name))&&Date.now()<end){abort();await delay(70)}abort();assert.ok(existsSync(join(here,name)),"Missing fixture marker "+name)};',
      'const metadata=(row,run,version)=>{assert.equal(row.kind,"checkpoint");assert.equal(row.provisional,true);assert.equal(row.task,"producer");assert.equal(row.run,run);assert.equal(row.version,version);assert.equal(row.name,"draft.txt");assert.match(row.sha256,/^[a-f0-9]{64}$/);assert.ok(Number.isInteger(row.bytes)&&row.bytes>0);assert.ok(typeof row.checkpointId==="string"&&row.checkpointId.length>0);assert.ok(!Number.isNaN(Date.parse(row.publishedAt)));assert.equal(row.text,undefined)};',
      "let result;",
      'if(planning){assert.equal(token,undefined);assert.equal(pubToken,undefined);assert.equal(pubURL,undefined);result={tasks:["producer","reader","denied"].map(id=>({id,route:"worker",reason:"independent offline task"}))}}',
      "else {",
      'assert.ok(url&&token);assert.equal(get("/version"),1);assert.ok(!raw.includes(token));assert.ok(!raw.includes(marker));assert.ok(!JSON.stringify(get("/data")??null).includes(marker));',
      'if(task==="producer"){assert.ok(pubURL&&pubToken,"Missing scoped checkpoint publish grant");assert.notEqual(pubToken,token);assert.ok(!raw.includes(pubToken));}',
      "else {assert.equal(pubURL,undefined);assert.equal(pubToken,undefined)}",
      'mark(task+".entered");',
      'await wait("start-publish");',
      'const snap=await read({id:task+"-before-snapshot",kind:"snapshot"});assert.equal(snap.status,200,JSON.stringify(snap));',
      'const active=snap.body.data.attempts.find(a=>a.task==="producer");assert.ok(active&&active.run>0);assert.equal(active.status,"reserved");',
      'const source={targetTask:"producer",run:active.run,version:active.version};',
      'const originalIndex=await read({id:task+"-before-index",kind:"index",targetTask:"producer",version:active.version});',
      'if(originalIndex.status===200)assert.ok(!originalIndex.body.data.some(x=>x.name==="draft.txt"));else denied(originalIndex);',
      'if(task==="producer"){',
      // Producer randomness is not written into the fake script, marker files, or terminal artifact.
      'const text=marker+"\\n"+tail+"\\n"+randomBytes(32).toString("hex")+"\\nUnicode draft: \u2603";',
      'const req={id:"publish-one",name:"draft.txt",text};',
      'assert.equal((await post(pubURL,token,{...req,id:"read-token-cannot-publish"})).status,401);',
      'assert.equal((await post(url,pubToken,{id:"publish-token-cannot-read",kind:"snapshot"})).status,401);',
      "const published=await post(pubURL,pubToken,req);assert.equal(published.status,200,JSON.stringify(published));assert.equal(published.body.ok,true);metadata(published.body.data,active.run,active.version);assert.equal(published.body.data.sha256,digest(text));assert.equal(published.body.data.bytes,Buffer.byteLength(text));",
      "assert.deepEqual(await post(pubURL,pubToken,req),published);",
      'const changed=await post(pubURL,pubToken,{...req,text:text+" changed"});assert.equal(changed.status,409);',
      'mark("producer.published");await wait("reader.seen");await wait("denied.seen");',
      'mark("producer.continued");await wait("release-producer");',
      'result={artifact:{"draft.txt":finalText},report:"Canonical producer receipt; draft was not accepted evidence"};',
      '}else if(task==="reader"){',
      'await wait("producer.published");',
      'const idx=await read({id:"checkpoint-index-live",kind:"checkpoint-index",...source});assert.equal(idx.status,200,JSON.stringify(idx));assert.equal(idx.body.ok,true);assert.equal(idx.body.data.length,1);const row=idx.body.data[0];metadata(row,active.run,active.version);',
      'const readReq={id:"checkpoint-read-live",kind:"checkpoint",...source,name:row.name,checkpointId:row.checkpointId,expectedSha256:row.sha256};',
      'const checked=await read(readReq);assert.equal(checked.status,200,JSON.stringify(checked));const data=checked.body.data;assert.equal(data.checkpointId,row.checkpointId);assert.equal(data.kind,"checkpoint");assert.equal(data.provisional,true);assert.match(data.text,new RegExp("^"+marker));assert.ok(data.text.includes(tail));assert.match(data.text,/[a-f0-9]{64}/);assert.equal(digest(data.text),row.sha256);assert.equal(Buffer.byteLength(data.text),row.bytes);assert.equal(data.sha256,row.sha256);assert.equal(data.bytes,row.bytes);',
      "assert.deepEqual(await read(readReq),checked);",
      'const before=await read({id:"reader-after-draft-snapshot",kind:"snapshot"});assert.equal(before.status,200);assert.ok(!JSON.stringify(before.body.data).includes(marker));assert.ok(!before.body.data.artifacts.some(x=>x.task==="producer"&&x.name==="draft.txt"));',
      'const accepted=await read({id:"premature-artifact",kind:"artifact",...source,name:"draft.txt"});denied(accepted);',
      'mark("reader.seen");await wait("producer-terminal");',
      // A previously successful, identical request may not replay content once the producer becomes terminal.
      'denied(await read(readReq));denied(await read({...readReq,id:"checkpoint-read-terminal"}));',
      'const terminalIndex=await read({id:"checkpoint-index-terminal",kind:"checkpoint-index",...source});if(terminalIndex.status===200)assert.deepEqual(terminalIndex.body.data,[]);else denied(terminalIndex);',
      'const artifact=await read({id:"terminal-artifact",kind:"artifact",...source,name:"draft.txt"});assert.equal(artifact.status,200,JSON.stringify(artifact));assert.equal(artifact.body.data.text,finalText);assert.notEqual(artifact.body.data.sha256,row.sha256);',
      'mark("reader.expired");await wait("owner-revoked");',
      'const revoked=await read({id:"reader-after-revoke",kind:"snapshot"});assert.equal(revoked.status,401);',
      'mark("reader.revoked");result={artifact:{"reader.txt":"Reader verified provisional and final evidence separately"},report:"Authorized active reference was not a contract or a dependency"};',
      '}else {assert.equal(task,"denied");await wait("producer.published");',
      'const index=await read({id:"denied-checkpoint-index",kind:"checkpoint-index",...source});assert.equal(index.status,403);denied(index);',
      'mark("denied.seen");await wait("release-denied");',
      'result={artifact:{"denied.txt":"Unauthorized checkpoint access rejected"},report:"Ordinary artifact grant did not grant checkpoints"};',
      "}",
      "}",
      'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"offline-"+task,response:JSON.stringify(result),usage:{input_tokens:5,output_tokens:2,cache_read_tokens:1}}}));',
    ].join("\n"),
    { mode: 0o755 },
  );
  if (process.platform !== "win32") return file;
  const shim = join(area, "fake-checkpoint.cmd");
  writeFileSync(shim, '@"node" "%~dp0\\fake-checkpoint.mjs" %*\r\n');
  return shim;
}

test("active independent workers publish and read one scoped provisional checkpoint through real managed HTTP", async () => {
  const area = mkdtempSync(join(tmpdir(), "allbots-checkpoint-live-"));
  const root = join(area, "projects", "demo");
  const p = new Project(root) as CheckpointProject;
  const runner = scheduler(p, root);
  const policy: CheckpointPolicy = {
    enabled: true,
    checkpointPublishers: { producer: ["draft.txt"] },
    readers: {
      reader: { tasks: ["producer"], checkpoints: true },
      denied: { tasks: ["producer"], source: true },
    },
  };
  const program = fake(area);
  const config: Config = {
    goal: "Work independently with explicitly shared provisional reference",
    inputs: "",
    acceptance: "All three original final artifacts pass",
    manager: "manager",
    entries: ["owner"],
    maxConcurrent: 3,
    humanAcceptance: true,
    pools: { m: 2, e: 6 },
    routes: [
      { id: "manager", app: "Offline planner", use: "antigravity", model: "offline-fixture", program, pool: "m" },
      { id: "worker", app: "Offline worker", use: "antigravity", model: "offline-fixture", program, pool: "e" },
    ],
    memorySharing: policy,
    tasks: [
      {
        id: "producer",
        goal: "Produce canonical evidence",
        input: "",
        dependencies: [],
        outputs: [{ name: "draft.txt", equals: finalText }],
        allowedRoutes: ["worker"],
        maxCalls: 1,
      },
      {
        id: "reader",
        goal: "Read an authorized optional reference",
        input: "",
        dependencies: [],
        outputs: [{ name: "reader.txt", equals: "Reader verified provisional and final evidence separately" }],
        allowedRoutes: ["worker"],
        maxCalls: 1,
      },
      {
        id: "denied",
        goal: "Complete independent result under narrower grant",
        input: "",
        dependencies: [],
        outputs: [{ name: "denied.txt", equals: "Unauthorized checkpoint access rejected" }],
        allowedRoutes: ["worker"],
        maxCalls: 1,
      },
    ],
  };
  const marked = (name: string) => existsSync(join(area, name));
  const mark = (name: string) => writeFileSync(join(area, name), "ready", { flag: "wx" });
  const tickUntil = async (ready: () => boolean) => {
    const end = Date.now() + 90000;
    while (!ready() && Date.now() < end) {
      await runner.tick();
      const failed = p.state().attempts.find((a) => a.status === "done" && a.result?.outcome !== "done");
      if (failed) {
        const path = join(root, "runs", failed.run + "-1", "stderr-1.log");
        throw Error(
          JSON.stringify({
            task: failed.task,
            error: failed.result?.error,
            stderr: existsSync(path) ? readFileSync(path, "utf8") : "",
          }),
        );
      }
      await delay(80);
    }
    assert.ok(
      ready(),
      JSON.stringify({
        attempts: p.state().attempts.map((a) => [a.task, a.status, a.result?.outcome]),
        markers: readdirSync(area).filter(
          (name) => name.endsWith(".entered") || name.endsWith(".seen") || name.startsWith("producer."),
        ),
      }),
    );
  };
  const commandCLI = (action: string) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "project", action, "demo"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_AUTOLOOP_HOME: area },
      timeout: 15000,
      windowsHide: true,
    });
  const historyCLI = (): Descriptor[] => {
    const result = commandCLI("checkpoint-list");
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.ok(!result.stdout.includes(marker));
    assert.ok(!result.stdout.includes(secretTail));
    return JSON.parse(result.stdout);
  };
  try {
    p.create(config, owner("start"));
    await tickUntil(() => ids.every((id) => marked(id + ".entered")));
    const initial = p.state();
    assert.equal(runner.queue().active, 3);
    assert.deepEqual([initial.budget.e.spent, initial.budget.e.reserved], [0, 3]);
    const runs = initial.attempts.filter((a) => ids.some((id) => id === a.task));
    assert.equal(runs.length, 3);
    assert.ok(runs.every((a) => a.status === "reserved" && a.version === 1));
    assert.ok(initial.tasks.every((t) => !t.accepted && t.dependencies.length === 0));
    assert.deepEqual(p.checkpointHistory(), []);
    mark("start-publish");
    await tickUntil(() => marked("producer.continued") && marked("reader.seen") && marked("denied.seen"));
    const live = p.state();
    assert.deepEqual([live.budget.e.spent, live.budget.e.reserved], [0, 3]);
    assert.equal(live.attempts.length, 4);
    assert.ok(live.tasks.every((t) => !t.accepted && t.dependencies.length === 0 && t.version === 1));
    assert.ok(live.attempts.every((a) => !a.artifact));
    assert.ok(!JSON.stringify(live).includes(marker));
    assert.ok(!JSON.stringify(p.memory()).includes(marker));
    assert.equal(p.memory().artifacts.length, 0);
    const history = p.checkpointHistory();
    assert.equal(history.length, 1, "An identical publication must not admit a second checkpoint");
    const descriptor = history[0];
    assert.equal(descriptor.kind, "checkpoint");
    assert.equal(descriptor.provisional, true);
    assert.equal(descriptor.task, "producer");
    assert.equal(descriptor.name, "draft.txt");
    assert.equal(descriptor.run, runs.find((a) => a.task === "producer")?.run);
    assert.equal(descriptor.version, 1);
    assert.match(descriptor.sha256, /^[a-f0-9]{64}$/);
    assert.notEqual(descriptor.sha256, hash(finalText));
    assert.equal(Object.hasOwn(descriptor, "text"), false);
    assert.deepEqual(historyCLI(), history);
    const audit = readMemoryAudit(root);
    const publishAudit = audit.filter(
      (a) => String(a.kind) === "checkpoint-publish" && a.idHash === hash("publish-one"),
    );
    const readAudit = audit.filter((a) => String(a.kind) === "checkpoint" && a.idHash === hash("checkpoint-read-live"));
    assert.equal(publishAudit.length, 1);
    assert.equal(readAudit.length, 1);
    assert.equal(publishAudit[0].readerTask, "producer");
    assert.equal(readAudit[0].readerTask, "reader");
    assert.equal(readAudit[0].targetTask, "producer");
    assert.equal(readAudit[0].targetRun, descriptor.run);
    assert.equal(readAudit[0].resultSha256, descriptor.sha256);
    assert.equal(readAudit[0].state, "ok");
    assert.ok(!JSON.stringify(audit).includes(marker));
    assert.ok(!JSON.stringify(audit).includes(secretTail));
    mark("release-producer");
    await tickUntil(() => p.state().attempts.some((a) => a.task === "producer" && a.status === "done"));
    const terminal = p.state();
    assert.equal(terminal.attempts.find((a) => a.task === "reader")?.status, "reserved");
    assert.equal(terminal.tasks.find((t) => t.id === "producer")?.accepted?.["draft.txt"], finalText);
    assert.deepEqual([terminal.budget.e.spent, terminal.budget.e.reserved], [1, 2]);
    mark("producer-terminal");
    await tickUntil(() => marked("reader.expired"));
    p.disableMemory(owner("revoke-live"));
    mark("owner-revoked");
    mark("release-denied");
    await tickUntil(() => marked("reader.revoked") && p.state().tasks.every((t) => t.accepted));
    const complete = p.state();
    assert.equal(complete.attempts.length, 4);
    assert.deepEqual([complete.budget.e.spent, complete.budget.e.reserved], [3, 0]);
    assert.ok(complete.tasks.every((t) => t.version === 1 && t.dependencies.length === 0));
    assert.equal(complete.tasks.find((t) => t.id === "producer")?.accepted?.["draft.txt"], finalText);
    assert.equal(
      complete.tasks.find((t) => t.id === "reader")?.accepted?.["reader.txt"],
      "Reader verified provisional and final evidence separately",
    );
    assert.ok(!JSON.stringify(complete).includes(marker));
    assert.deepEqual(p.checkpointHistory(), history, "Revocation keeps only owner-visible metadata history");
    assert.deepEqual(historyCLI(), history);
    const deniedMemory = commandCLI("memory");
    assert.notEqual(deniedMemory.status, 0, "Revocation must not allow the normal memory view");
    assert.notEqual(commandCLI("memory-history").status, 0, "Revocation must not allow the normal snapshot history");
    const ownerAudit = commandCLI("memory-audit");
    assert.equal(ownerAudit.status, 0, ownerAudit.stderr + ownerAudit.stdout);
    assert.ok(!ownerAudit.stdout.includes(marker));
    assert.ok(!ownerAudit.stdout.includes(secretTail));
    const afterAudit: ReturnType<typeof readMemoryAudit> = JSON.parse(ownerAudit.stdout);
    assert.deepEqual(
      afterAudit,
      readMemoryAudit(root).map((row) => ({ ...row })),
    );
    assert.equal(
      afterAudit.filter((a) => String(a.kind) === "checkpoint-publish" && a.idHash === hash("publish-one")).length,
      1,
    );
    assert.equal(
      afterAudit.filter((a) => String(a.kind) === "checkpoint" && a.idHash === hash("checkpoint-read-live")).length,
      1,
    );
  } finally {
    if (!marked("abort.fixture")) mark("abort.fixture");
    runner.close();
    p.close();
    await delay(100);
    await rm(area, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
