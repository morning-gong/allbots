// An authenticated alternate owner entry can advise one running worker and ask its manager for an independent
// bounded task without restarting either worker. A fake CLI exercises the real scheduler and loopback service.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../plugins/project-manager/project.ts";

const ownerText = "Keep the original acceptance. Consider this exact new observation:\n先保留原要求，再补充细节。";
const ideaText = "Add one independent fact sheet without changing alpha or beta.";
const cliPath = join(import.meta.dirname, "../bin/agent-autoloop.ts");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function fake(area: string) {
  const path = join(area, "fake-dynamic.mjs");
  const lines = [
    "#!/usr/bin/env node",
    'import assert from "node:assert/strict";',
    'import {existsSync,writeFileSync,readFileSync} from "node:fs";',
    'import {dirname,join} from "node:path";',
    'import {fileURLToPath} from "node:url";',
    'import {createHash} from "node:crypto";',
    'import {setTimeout as delay} from "node:timers/promises";',
    "const here=dirname(fileURLToPath(import.meta.url)), arg=name=>process.argv[process.argv.indexOf(name)+1];",
    'if(process.argv[2]==="models"){console.log("planner-fixture\\tPlanner\\nworker-fixture\\tWorker");process.exit(0)}',
    'if(arg("-p")==="/model"){console.log(JSON.stringify({command:{data:{id:arg("--model")}}}));process.exit(0)}',
    'const abort=()=>{if(existsSync(join(here,"abort.fixture")))throw new Error("Fixture aborted")}; abort();',
    'const raw=arg("-p"), packet=JSON.parse(raw.split("\\n").at(-1));',
    'const rows=new Map(), digest=b=>createHash("sha256").update(b).digest("hex");',
    'const load=(f,parent)=>{const file=parent?join(parent,f.path):f.path,b=readFileSync(file);assert.equal(b.length,f.bytes);assert.equal(digest(b),f.sha256);return {file,text:b.toString("utf8")}};',
    "const walk=(f,parent)=>{const {file,text}=load(f,parent),page=JSON.parse(text);for(const child of page.pages??[])walk(child,dirname(file));for(const row of page.entries??[])rows.set(row.key,{...row,parent:dirname(file)})};",
    'const manifest=packet.data?.format==="allbots-context-v1";if(manifest)walk(packet.files[0]);',
    'const indexed=Array.isArray(packet.files)&&Object.hasOwn(packet,"data"), request=indexed?packet.data:packet;',
    'const unescape=k=>k.replaceAll("~1","/").replaceAll("~0","~");',
    'const get=k=>{if(manifest){const r=rows.get(k);if(!r)return;if(r.kind==="text")return load(r.file,r.parent).text;if(r.kind==="value")return r.value;return r.kind==="array"?[]:{}}if(indexed){const f=packet.files.find(f=>f.key===k);if(f)return load(f).text}return k.slice(1).split("/").map(unescape).reduce((v,k)=>v?.[k],request)};',
    'const id=get("/idea/id"), plan=!id&&!!get("/routes"), task=get("/task")??(id?"idea-"+id:plan?"plan":undefined); assert.ok(task);',
    "const token=process.env.AGENT_AUTOLOOP_MEMORY_TOKEN,url=process.env.AGENT_AUTOLOOP_MEMORY_URL;",
    'assert.equal(arg("--model"),plan||id?"planner-fixture":"worker-fixture");assert.equal(arg("--mode"),"plan");',
    'writeFileSync(join(here,task+".entered"),String(process.pid),{flag:"wx"});',
    'console.log(JSON.stringify({event:"start",conversation_id:"offline-"+task}));',
    "let result;",
    'if(plan){assert.equal(token,undefined);result={tasks:["alpha","beta"].map(id=>({id,route:"worker",reason:"registered independent route"})),report:"two original tasks"}}',
    'else if(id){assert.equal(token,undefined);assert.ok(get("/basis/fingerprint"));',
    'if(id==="advice-1"){assert.equal(get("/idea/mode"),"suggestion");assert.equal(get("/idea/targetTask"),"alpha");assert.equal(get("/idea/baseVersion"),1);assert.equal(get("/idea/text"),' +
      JSON.stringify(ownerText) +
      ');result={action:"none",report:"Advisory observation only; retain both contracts"}}',
    'else{assert.equal(id,"manager-idea-1");assert.equal(get("/idea/text"),' +
      JSON.stringify(ideaText) +
      ');assert.equal(get("/idea/mode"),"manager");result={action:"add",report:"One independent bounded fact sheet; no existing task changed",newTask:{id:"gamma",goal:"Independent fact sheet",input:"",dependencies:[],outputs:[{name:"gamma.txt",equals:"ready gamma"}],allowedRoutes:["worker"],maxCalls:1},route:"worker"}}}',
    'else{assert.ok(token&&url);assert.ok(!raw.includes(token));assert.equal(get("/version"),1);',
    "assert.ok(!raw.includes(" + JSON.stringify(ownerText.split("\n")[0]) + "));",
    'const post=async(body)=>{const r=await fetch(url,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(body)});return {status:r.status,data:await r.json()}};',
    'writeFileSync(join(here,task+".lease"),JSON.stringify({url,token}),{mode:0o600,flag:"wx"});',
    'const initial={id:"initial-"+task,kind:"suggestions"}, before=await post(initial);assert.equal(before.status,200);assert.deepEqual(before.data.data,[]);',
    'writeFileSync(join(here,task+".before"),"read empty suggestions",{flag:"wx"});',
    'const wait=async(name)=>{const end=Date.now()+60000;while(!existsSync(join(here,name))&&Date.now()<end){abort();await delay(100)}abort();assert.ok(existsSync(join(here,name)),"Missing fixture marker "+name)};',
    'if(task==="alpha"||task==="beta"){await wait("owner-input.ready");',
    'const replay=await post(initial);if(task==="alpha")assert.equal(replay.status,409);else {assert.equal(replay.status,200);assert.deepEqual(replay.data.data,[])}',
    'const after=await post({id:"later-"+task,kind:"suggestions"});assert.equal(after.status,200,JSON.stringify(after));',
    'if(task==="alpha"){assert.equal(after.data.data.length,1);const s=after.data.data[0];assert.equal(s.targetTask,"alpha");assert.equal(s.version,1);assert.equal(s.mode,"suggestion");assert.equal(s.text,' +
      JSON.stringify(ownerText) +
      ");assert.ok(s.id);assert.equal(s.source,undefined);}",
    "else assert.deepEqual(after.data.data,[]);",
    'const cross=await post({id:"cross-"+task,kind:"suggestions",targetTask:task==="alpha"?"beta":"alpha"});assert.equal(cross.status,400);',
    'writeFileSync(join(here,task+".observed"),JSON.stringify({count:after.data.data.length,sha256:after.data.sha256,replay:replay.status}),{flag:"wx"});await wait("release-original");',
    '}else assert.equal(task,"gamma");',
    'result={artifact:{[task+".txt"]:"ready "+task},report:"Finished unchanged task contract"};',
    "}",
    'console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"offline-"+task,response:JSON.stringify(result),usage:{input_tokens:5,output_tokens:2,cache_read_tokens:1}}}));',
  ];
  writeFileSync(path, lines.join("\n"), { mode: 0o755 });
  if (process.platform !== "win32") return path;
  const shim = join(area, "fake-dynamic.cmd");
  writeFileSync(shim, '@"node" "%~dp0\\fake-dynamic.mjs" %*\r\n');
  return shim;
}

test("live owner suggestions and manager auto-add flow through authenticated CLI, real workers and separate budgets", async () => {
  const area = mkdtempSync(join(tmpdir(), "allbots-dynamic-live-"));
  process.env.AGENT_AUTOLOOP_HOME = area;
  const { Project } = await import("../plugins/project-manager/project.ts");
  const { scheduler } = await import("../plugins/project-manager/run.ts");
  const root = join(area, "projects", "dynamic"),
    file = join(area, "request.json"),
    program = fake(area);
  const config: Config = {
    goal: "Deliver two original independent outputs",
    inputs: "",
    acceptance: "Each approved task has its exact ready artifact",
    manager: "manager",
    routes: [
      {
        id: "manager",
        app: "Offline fixture planner",
        use: "antigravity",
        model: "planner-fixture",
        program,
        pool: "m",
      },
      { id: "worker", app: "Offline fixture worker", use: "antigravity", model: "worker-fixture", program, pool: "e" },
    ],
    pools: { m: 3, e: 3 },
    entries: ["owner", "alternate"],
    maxConcurrent: 3,
    memorySharing: { enabled: true },
    dynamicIntent: {
      enabled: true,
      maxIdeas: 8,
      autoAdd: { routes: ["worker"], maxNewTasks: 1, maxCallsPerTask: 1, maxTotalCalls: 1 },
    },
    tasks: ["alpha", "beta"].map((id) => ({
      id,
      goal: "Original " + id,
      input: "",
      dependencies: [],
      outputs: [{ name: id + ".txt", equals: "ready " + id }],
      allowedRoutes: ["worker"],
      maxCalls: 1,
    })),
  };
  const command = (args: string[], token?: string) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cliPath, "project", ...args], {
      encoding: "utf8",
      env: { ...process.env, AGENT_AUTOLOOP_HOME: area, AGENT_AUTOLOOP_PROJECT_TOKEN: token ?? "" },
      windowsHide: true,
      timeout: 30000,
    });
  const call = (args: string[], token?: string) => {
    const r = command(args, token);
    assert.equal(r.status, 0, r.stderr ?? "CLI failed");
    return r.stdout;
  };
  const submit = (request: unknown, token: string) => {
    writeFileSync(file, JSON.stringify(request));
    const r = command(["input", "dynamic", "alternate", file], token);
    return r;
  };
  const parse = (r: ReturnType<typeof command>) => {
    assert.equal(r.status, 0, r.stderr ?? "Input rejected");
    return JSON.parse(r.stdout);
  };
  let project: InstanceType<typeof Project> | undefined, runner: ReturnType<typeof scheduler> | undefined;
  try {
    writeFileSync(file, JSON.stringify(config));
    call(["start", "dynamic", file, "owner"]);
    const alternate = call(["grant", "dynamic", "alternate"]).trim();
    assert.match(alternate, /^[a-f0-9]{64}$/);
    project = new Project(root);
    runner = scheduler(project, root);
    const tickUntil = async (ready: () => boolean) => {
      const end = Date.now() + 60000;
      while (!ready() && Date.now() < end) {
        await runner!.tick();
        const failed = project!.state().attempts.find((a) => a.status === "done" && a.result?.outcome !== "done");
        if (failed) {
          const stderr = join(root, "runs", failed.run + "-1", "stderr-1.log");
          throw new Error(
            JSON.stringify({
              task: failed.task,
              error: failed.result?.error,
              stderr: existsSync(stderr) ? readFileSync(stderr, "utf8") : "",
            }),
          );
        }
        await delay(80);
      }
      assert.ok(
        ready(),
        JSON.stringify({
          attempts: project!.state().attempts.map((a) => ({
            run: a.run,
            task: a.task,
            status: a.status,
            outcome: a.result?.outcome,
            error: a.result?.error,
          })),
          approvals: project!.state().approvals,
          ideas: project!.state().ideas?.map((i) => ({ id: i.request.id, status: i.status, detail: i.detail })),
          markers: readdirSync(area).filter((f) => !f.endsWith(".lease")),
        }),
      );
    };
    await tickUntil(() => ["alpha", "beta"].every((t) => existsSync(join(area, t + ".before"))));
    const original = Object.fromEntries(
      ["alpha", "beta"].map((id) => [id, project!.state().attempts.find((a) => a.task === id)!.run]),
    );
    assert.equal(runner.queue().active, 2);
    assert.ok(
      ["alpha", "beta"].every((id) => project!.state().attempts.find((a) => a.task === id)?.status === "reserved"),
    );
    const suggestion = {
      kind: "idea",
      id: "advice-1",
      mode: "suggestion",
      targetTask: "alpha",
      baseVersion: 1,
      text: ownerText,
    };
    assert.notEqual(submit(suggestion, "bad-token").status, 0);
    assert.equal(project.state().ideas?.length ?? 0, 0);
    const first = parse(submit(suggestion, alternate));
    assert.equal(first.targetRun, original.alpha);
    assert.deepEqual(parse(submit(suggestion, alternate)), first);
    writeFileSync(join(area, "owner-input.ready"), "authenticated owner suggestion available");
    const managerIdea = { kind: "idea", id: "manager-idea-1", mode: "manager", text: ideaText };
    const second = parse(submit(managerIdea, alternate));
    assert.equal(second.status, "queued");
    assert.equal(project.state().ideas?.length, 2);

    // Original processes wait on a fixture barrier. The manager and new worker must use the spare slot first.
    await tickUntil(
      () =>
        ["alpha", "beta"].every((t) => existsSync(join(area, t + ".observed"))) &&
        !!project!.state().tasks.find((t) => t.id === "gamma")?.accepted,
    );
    const middle = project.state();
    assert.deepEqual(
      middle.tasks.map((t) => [t.id, t.version]),
      [
        ["alpha", 1],
        ["beta", 1],
        ["gamma", 1],
      ],
    );
    assert.deepEqual(
      middle.ideas?.map((i) => [i.request.id, i.status]),
      [
        ["advice-1", "noted"],
        ["manager-idea-1", "applied"],
      ],
    );
    assert.equal(middle.ideas?.[1].decision, "automatic-owner-policy");
    assert.equal(middle.ideas?.[1].automatic?.task, "gamma");
    assert.ok(
      ["alpha", "beta"].every((id) =>
        middle.attempts.some((a) => a.task === id && a.run === original[id] && a.status === "reserved"),
      ),
    );
    assert.deepEqual(
      [middle.budget.m.spent, middle.budget.m.reserved, middle.budget.e.spent, middle.budget.e.reserved],
      [3, 0, 1, 2],
    );
    assert.ok(existsSync(join(area, "idea-advice-1.entered")) && existsSync(join(area, "idea-manager-idea-1.entered")));
    assert.deepEqual(JSON.parse(readFileSync(join(area, "alpha.observed"), "utf8")).count, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(area, "beta.observed"), "utf8")).count, 0);
    assert.equal(JSON.parse(readFileSync(join(area, "alpha.observed"), "utf8")).replay, 409);

    writeFileSync(join(area, "release-original"), "release both original workers");
    await tickUntil(() => project!.state().status === "accepted");
    const complete = project.state();
    assert.equal(complete.attempts.length, 6);
    assert.deepEqual(complete.attempts.map((a) => a.task).sort(), [
      "@idea:1",
      "@idea:2",
      "@plan",
      "alpha",
      "beta",
      "gamma",
    ]);
    assert.deepEqual(complete.delivery, {
      "alpha.txt": "ready alpha",
      "beta.txt": "ready beta",
      "gamma.txt": "ready gamma",
    });
    assert.deepEqual(
      [complete.budget.m.spent, complete.budget.e.spent, complete.budget.m.reserved, complete.budget.e.reserved],
      [3, 3, 0, 0],
    );
    for (const a of complete.attempts) {
      assert.equal(a.status, "done");
      assert.equal(a.result?.outcome, "done");
      assert.equal(a.result?.usage?.input, 5);
      assert.equal(a.result?.usage?.output, 2);
      assert.equal(a.result?.usage?.cached, 1);
    }
    assert.deepEqual(
      complete.tasks.map((t) => t.version),
      [1, 1, 1],
    );
    const leases = ["alpha", "beta"].map(
      (t) => JSON.parse(readFileSync(join(area, t + ".lease"), "utf8")) as { url: string; token: string },
    );
    for (const lease of leases) {
      const expired = await fetch(lease.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + lease.token },
        body: JSON.stringify({ id: "expired", kind: "suggestions" }),
      });
      assert.equal(expired.status, 401);
    }
    const auditText = call(["memory-audit", "dynamic"]),
      audit = JSON.parse(auditText);
    const alpha = audit.filter(
      (row: { readerTask: string; idHash: string }) => row.readerTask === "alpha" && row.idHash === hash("later-alpha"),
    );
    assert.equal(alpha.length, 1);
    assert.equal(alpha[0].state, "ok");
    assert.equal(alpha[0].kind, "suggestions");
    assert.ok(!auditText.includes(ownerText));
    assert.ok(ownerText.split("\n").every((line) => !auditText.includes(line)));
    for (const lease of leases) assert.ok(!auditText.includes(lease.token));
    assert.equal(parse(submit(managerIdea, alternate)).key, second.key);
    assert.equal(project.state().ideas?.length, 2);
    assert.equal(project.state().attempts.length, 6);

    // Persisted plans, costs and task versions survive reopening; old-version advice is rejected after a later explicit owner revision.
    runner.close();
    runner = undefined;
    project.close();
    project = new Project(root);
    assert.equal(project.state().status, "accepted");
    assert.equal(project.state().attempts.length, 6);
    assert.deepEqual([project.state().budget.m.spent, project.state().budget.e.spent], [3, 3]);
    const revision = parse(
      submit(
        {
          kind: "update",
          id: "later-owner-revision",
          task: "alpha",
          version: 1,
          patch: {
            goal: "Later approved revision",
            outputs: [{ name: "alpha.txt", equals: "ready alpha" }],
            regenerate: ["alpha.txt"],
          },
        },
        alternate,
      ),
    );
    assert.ok(revision);
    assert.equal(project.state().tasks.find((t) => t.id === "alpha")?.version, 2);
    assert.notEqual(submit({ ...suggestion, id: "late-old-advice" }, alternate).status, 0);
    assert.equal(project.state().ideas?.length, 2);
    assert.equal(project.state().attempts.length, 6);
  } finally {
    writeFileSync(join(area, "abort.fixture"), "1");
    await delay(250);
    runner?.close();
    project?.close();
    await delay(150);
    await rm(area, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
