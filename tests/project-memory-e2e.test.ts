// A non-dependent live worker actively reads previously accepted full evidence through the real scheduler and localhost capability.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Project, type Config } from "../plugins/project-manager/project.ts";
import { scheduler } from "../plugins/project-manager/run.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const owner = { entry: "owner", actor: "offline-owner", id: "start" };
const cli = join(import.meta.dirname, "../bin/agent-autoloop.ts");
const tail = "LAST-EVIDENCE-LINE-21A-GREEN";
const longText = "An exact accepted artifact line.\n".repeat(350) + tail;
const changed = "Actual source from the immutable accepted attempt.\n";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function fake(area: string) {
  const path = join(area, "fake-memory.mjs");
  writeFileSync(
    path,
    [
      "#!/usr/bin/env node",
      'import assert from "node:assert/strict";',
      'import {createHash} from "node:crypto";',
      'import {readFileSync,writeFileSync} from "node:fs";',
      'import {dirname,join} from "node:path";',
      'import {fileURLToPath} from "node:url";',
      "const here=dirname(fileURLToPath(import.meta.url));",
      "const arg=name=>process.argv[process.argv.indexOf(name)+1];",
      'const raw=arg("-p"); const packet=JSON.parse(raw.split("\\n").at(-1));',
      'const rows=new Map(), digest=text=>createHash("sha256").update(text).digest("hex");',
      'const load=(f,p)=>{const path=p?join(p,f.path):f.path,bytes=readFileSync(path);assert.equal(bytes.length,f.bytes);assert.equal(digest(bytes),f.sha256); return {path,text:bytes.toString("utf8")}};',
      "const walk=(f,p)=>{const {path,text}=load(f,p), page=JSON.parse(text); for(const child of page.pages??[])walk(child,dirname(path));for(const row of page.entries??[])rows.set(row.key,{...row,parent:dirname(path)})};",
      'const manifest=packet.data?.format==="allbots-context-v1"; if(manifest)walk(packet.files[0]);',
      'const indexed=Array.isArray(packet.files)&&Object.hasOwn(packet,"data"), request=indexed?packet.data:packet;',
      'const decode=k=>k.replaceAll("~1","/").replaceAll("~0","~");',
      'const get=k=>{if(manifest){const row=rows.get(k);if(!row)return;if(row.kind==="text")return load(row.file,row.parent).text;if(row.kind==="value")return row.value;return row.kind==="array"?[]:{}}if(indexed){const f=packet.files.find(f=>f.key===k);if(f)return load(f).text}return k.slice(1).split("/").map(decode).reduce((v,k)=>v?.[k],request)};',
      'const planning=!!get("/routes"), task=get("/task")??(planning?"plan":undefined);assert.ok(task);',
      "const token=process.env.AGENT_AUTOLOOP_MEMORY_TOKEN, url=process.env.AGENT_AUTOLOOP_MEMORY_URL;",
      "let result;",
      'if(planning){assert.equal(token,undefined);result={tasks:["producer","hidden","reader"].map(id=>({id,route:"agent",reason:"registered offline route"}))}}',
      'else if(task==="producer"){assert.ok(token&&url);assert.equal(readFileSync("same.txt","utf8"),"base\\n");writeFileSync("same.txt",' +
        JSON.stringify(changed) +
        ');result={artifact:{"proof.txt":' +
        JSON.stringify(longText) +
        '},report:"edited exact tree"}}',
      'else if(task==="hidden"){result={artifact:{"other.txt":"private by policy, not by filename"},report:"fixture"}}',
      "else {",
      'assert.equal(task,"reader");assert.ok(token&&url);assert.ok(!raw.includes(token));assert.ok(!raw.includes(' +
        JSON.stringify(tail) +
        '));assert.ok(get("/projectMemory/revision"));',
      'const post=async(body,method="POST")=>{const r=await fetch(url,{method,headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},...(method==="GET"?{}:{body:JSON.stringify(body)})});return {status:r.status,body:await r.json()}};',
      'const snap=await post({id:"snapshot-1",kind:"snapshot"});assert.equal(snap.status,200);assert.ok(snap.body.ok);',
      'const view=snap.body.data;assert.equal(view.format,"allbots-project-memory-v1");assert.equal(view.revision,get("/projectMemory/revision"));assert.ok(!JSON.stringify(view).includes(' +
        JSON.stringify(tail) +
        "));",
      'const producer=view.artifacts.find(a=>a.task==="producer"&&a.kind==="artifact");assert.ok(producer.run);const other=view.tasks.find(a=>a.id==="hidden");assert.ok(other);',
      'const request={id:"artifact-1",kind:"artifact",targetTask:"producer",run:producer.run,version:producer.version,name:producer.name,expectedSha256:producer.sha256};',
      "const a=await post(request);assert.equal(a.status,200,JSON.stringify(a));assert.equal(a.body.data.text," +
        JSON.stringify(longText) +
        ");assert.equal(a.body.data.sha256,digest(a.body.data.text));assert.equal(a.body.data.bytes,Buffer.byteLength(a.body.data.text));",
      "const retry=await post(request);assert.deepEqual(retry,a);",
      "const denied=(r)=>assert.ok(r.status>=400&&r.body.ok!==true);",
      'denied(await post({...request,name:"../project.db",id:"path-1"}));denied(await post({...request,name:"different.txt"}));',
      'denied(await post({id:"foreign-1",kind:"artifact",targetTask:"hidden",run:other.acceptedRun??producer.run+1,version:other.version,name:"other.txt"}));',
      'denied(await post({id:"foreign-index",kind:"index",targetTask:"hidden",version:other.version}));',
      'denied(await post({...request,id:"bad-hash",expectedSha256:"0".repeat(64)}));',
      'denied(await post({...request,id:"wrong-version",version:producer.version+1}));',
      'denied(await post({id:"write-1",kind:"write",targetTask:"producer"}));denied(await post(request,"PUT"));',
      'const index=await post({id:"index-1",kind:"index",targetTask:"producer",version:producer.version});assert.equal(index.status,200,JSON.stringify(index));assert.ok(index.body.data.some(i=>i.kind==="artifact"&&i.name==="proof.txt"&&i.sha256===producer.sha256));const descriptor=index.body.data.find(i=>i.kind==="source"&&i.name.endsWith("/change-1"));assert.ok(descriptor?.sha256);const source=await post({id:"source-1",kind:"source",targetTask:"producer",run:descriptor.run,version:descriptor.version,name:descriptor.name,expectedSha256:descriptor.sha256});assert.equal(source.status,200,JSON.stringify(source));assert.ok(source.body.data.text.includes(' +
        JSON.stringify(changed) +
        "));assert.equal(digest(source.body.data.text),source.body.data.sha256);",
      'writeFileSync(join(here,"private-test-lease.json"),JSON.stringify({url,token}),{mode:0o600});',
      'result={artifact:{"receipt.txt":"Full artifact tail and actual Git change verified through scoped API"},report:"read complete evidence"};',
      "}",
      'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"offline-"+task,response:JSON.stringify(result)}}));',
    ].join("\n"),
    { mode: 0o755 },
  );
  if (process.platform !== "win32") return path;
  const shim = join(area, "fake-memory.cmd");
  writeFileSync(shim, '@"node" "%~dp0\\fake-memory.mjs" %*\r\n');
  return shim;
}

test("authorized active memory skips prompt truncation, checks actual Git, rejects unauthorized writes and expires after receipt", async () => {
  const area = mkdtempSync(join(tmpdir(), "allbots-memory-live-"));
  const root = join(area, "projects", "demo"),
    repo = join(area, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "same.txt"), "base\n");
  git(repo, "add", ".");
  git(
    repo,
    "-c",
    "user.name=Offline Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "base",
  );
  const base = git(repo, "rev-parse", "HEAD");
  const project = new Project(root);
  const runner = scheduler(project, root);
  try {
    const config: Config = {
      goal: "Shared reference fixture",
      inputs: "RAW PRIVATE CHAT sentinel not shared",
      acceptance: "proof and confirmed read",
      manager: "agent",
      humanAcceptance: true,
      entries: ["owner"],
      pools: { p: 5 },
      maxConcurrent: 1,
      routes: [
        {
          id: "agent",
          app: "Offline fixture",
          use: "antigravity",
          pool: "p",
          model: "offline-fixture",
          program: fake(area),
        },
      ],
      workspace: { repository: repo, base, tasks: ["producer"] },
      memorySharing: { enabled: true, readers: { reader: { tasks: ["producer"], source: true } } },
      tasks: [
        {
          id: "producer",
          goal: "Prepare accepted text and actual code",
          input: "",
          outputs: [{ name: "proof.txt", contains: [tail] }],
          dependencies: [],
          allowedRoutes: ["agent"],
        },
        {
          id: "hidden",
          goal: "Produce independent text",
          input: "",
          outputs: [{ name: "other.txt", contains: ["private by policy"] }],
          dependencies: [],
          allowedRoutes: ["agent"],
        },
        {
          id: "reader",
          goal: "Read grant evidence without a DAG dependency",
          input: "",
          outputs: [{ name: "receipt.txt", contains: ["Full artifact tail and actual Git change verified"] }],
          dependencies: [],
          allowedRoutes: ["agent"],
        },
      ],
    };
    project.create(config, owner);
    const first = project.memory(),
      deadline = Date.now() + 90000;
    while (!project.state().tasks.every((t) => t.accepted) && Date.now() < deadline) {
      await runner.tick();
      const failed = project.state().attempts.find((a) => a.status === "done" && a.result?.outcome !== "done");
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
      await delay(100);
    }
    assert.ok(
      project.state().tasks.every((t) => t.accepted),
      JSON.stringify(project.state().tasks.map((t) => [t.id, t.problem])),
    );
    assert.equal(project.state().attempts.length, 4);
    assert.equal(project.state().tasks.find((t) => t.id === "reader")?.dependencies.length, 0);
    const snapshot = project.memory();
    assert.notEqual(snapshot.revision, first.revision);
    assert.equal(project.memory(first.revision).revision, first.revision);
    assert.ok(project.memoryHistory().length > 2);
    assert.ok(!JSON.stringify(snapshot).includes(tail));
    assert.equal(readFileSync(join(repo, "same.txt"), "utf8"), "base\n");
    const lease = JSON.parse(readFileSync(join(area, "private-test-lease.json"), "utf8"));
    const expired = await fetch(lease.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + lease.token },
      body: JSON.stringify({ id: "after-receipt", kind: "snapshot" }),
    });
    assert.equal(expired.status, 401);
    const inspect = (args: string[]) => {
      const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], {
        env: { ...process.env, AGENT_AUTOLOOP_HOME: area },
        encoding: "utf8",
        windowsHide: true,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.ok(!run.stdout.includes(lease.token));
      return JSON.parse(run.stdout);
    };
    assert.equal(inspect(["project", "memory", "demo"]).revision, snapshot.revision);
    assert.equal(inspect(["project", "memory", "demo", first.revision]).revision, first.revision);
    assert.ok(inspect(["project", "memory-history", "demo"]).length > 2);
    const audit = inspect(["project", "memory-audit", "demo"]);
    const requests = audit.filter((row: { idHash: string }) => row.idHash === hash("artifact-1"));
    assert.equal(requests.length, 1, "identical replay must not append a second audit record");
    assert.equal(requests[0].readerTask, "reader");
    assert.equal(requests[0].targetTask, "producer");
    assert.equal(requests[0].state, "ok");
    assert.ok(!JSON.stringify(audit).includes(tail));
  } finally {
    runner.close();
    project.close();
    await delay(100);
    rmSync(area, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("owner can revoke sharing immediately during an active attempt but cannot silently expand active grants", () => {
  const area = mkdtempSync(join(tmpdir(), "allbots-memory-revoke-"));
  const project = new Project(area);
  try {
    const config: Config = {
      goal: "Memory revoke fixture",
      inputs: "",
      acceptance: "proof",
      manager: "agent",
      direct: true,
      entries: ["owner"],
      pools: { p: 2 },
      routes: [{ id: "agent", app: "Offline route", use: "antigravity", pool: "p" }],
      tasks: [
        {
          id: "task",
          goal: "work",
          input: "",
          dependencies: [],
          outputs: [{ name: "proof.txt", contains: ["proof"] }],
          allowedRoutes: ["agent"],
        },
      ],
      memorySharing: { enabled: true },
    };
    project.create(config, owner);
    const active = project.claim()!;
    assert.equal(active.status, "reserved");
    assert.throws(() => project.enableMemory({ ...owner, id: "expand" }, { enabled: true }), /active or unconfirmed/);
    project.disableMemory({ ...owner, id: "revoke" });
    assert.equal(project.state().config.memorySharing, undefined);
    assert.throws(() => project.memory(), /not enabled/);
    assert.equal(project.state().attempts[0].status, "reserved");
    assert.throws(() => project.enableMemory({ ...owner, id: "reenable" }, { enabled: true }), /active or unconfirmed/);
  } finally {
    project.close();
    rmSync(area, { recursive: true, force: true, maxRetries: 5 });
  }
});
