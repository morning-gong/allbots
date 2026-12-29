// Run the real PowerShell inspection/removal script against in-memory, exact-name task fixtures. No fixture registers,
// stops or removes an OS task. A separate real-environment lookup checks the fail-closed uninstall boundary.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { powershell, psQuote } from "../host/command.ts";

const windows = process.platform === "win32";
const scratch = mkdtempSync(path.join(tmpdir(), "allbots-windows-service-safety-"));
const home = path.join(scratch, "isolated ' home");
mkdirSync(home);
process.env.AGENT_AUTOLOOP_HOME = home;
const { windowsTaskCommand, windowsLauncher, windowsUpIdentity, stopUp } = await import("../host/service.ts");
const taskName = "agent-autoloop-" + createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 8);
const launcher = windowsLauncher();
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

type Action = { Execute: string; Arguments: string; WorkingDirectory: string };
const ownAction: Action = { Execute: launcher.program, Arguments: launcher.args, WorkingDirectory: launcher.directory };
const foreign: Action = {
  Execute: "C:\\Windows\\System32\\notepad.exe",
  Arguments: "unrelated.txt",
  WorkingDirectory: "C:\\",
};
const obj = (a: Action) =>
  `[PSCustomObject]@{Execute=${psQuote(a.Execute)};Arguments=${psQuote(a.Arguments)};WorkingDirectory=${psQuote(a.WorkingDirectory)}}`;
function fixture(
  options: {
    actions?: Action[];
    error?: "missing" | "denied" | "directory";
    state?: string;
    wrongPath?: boolean;
    race?: boolean;
    sticky?: boolean;
  } = {},
  operation: "inspect" | "status" | "remove" | "stop" = "remove",
) {
  const actions = options.actions ?? [];
  const task = actions.length
    ? `[PSCustomObject]@{TaskName=${psQuote(taskName)};TaskPath=${psQuote(options.wrongPath ? "\\Other\\" : "\\")};State=${psQuote(options.state ?? "Running")};Actions=@(${actions.map(obj).join(",")})}`
    : "$null";
  const output = powershell(`
    $script:fakeTask = ${task}
    $script:calls = New-Object 'System.Collections.Generic.List[string]'
    function Get-ScheduledTask {
      [CmdletBinding()] param([string]$TaskName,[string]$TaskPath)
      if ($TaskName -ne ${psQuote(taskName)} -or $TaskPath -ne '\\') { throw 'Broad or wrong task lookup' }
      ${
        options.error === "missing"
          ? "Write-Error 'Absent' -ErrorId 'CmdletizationQuery_NotFound_TaskName' -Category ObjectNotFound -ErrorAction Stop"
          : options.error === "denied"
            ? "Write-Error 'Denied' -ErrorId 'HRESULT 0x80041003' -Category PermissionDenied -ErrorAction Stop"
            : options.error === "directory"
              ? "Write-Error 'Root folder missing' -ErrorId 'DirectoryNotFound' -Category ObjectNotFound -ErrorAction Stop"
              : ""
      }
      if ($null -ne $script:fakeTask) { $script:fakeTask }
    }
    function Stop-ScheduledTask {
      [CmdletBinding()] param([Parameter(ValueFromPipeline=$true)]$InputObject)
      process { $script:calls.Add('stop'); $script:fakeTask.State = 'Ready'; ${options.race ? `$script:fakeTask.Actions = @(${obj(foreign)})` : ""} }
    }
    function Unregister-ScheduledTask {
      [CmdletBinding(SupportsShouldProcess=$true)] param([Parameter(ValueFromPipeline=$true)]$InputObject)
      process { $script:calls.Add('remove'); ${options.sticky ? "" : "$script:fakeTask = $null"} }
    }
    $answer = $null; $problem = $null
    try { $answer = & { ${windowsTaskCommand(operation)} } } catch { $problem = $_.Exception.Message }
    [PSCustomObject]@{answer=$answer;problem=$problem;calls=@($script:calls);present=($null -ne $script:fakeTask)} | ConvertTo-Json -Compress
  `);
  return JSON.parse(output) as { answer: string | null; problem: string | null; calls: string[]; present: boolean };
}

test("exact lookup distinguishes authoritative absence from denied/other not-found errors", { skip: !windows }, () => {
  for (const options of [{}, { error: "missing" as const }]) {
    const found = fixture(options);
    assert.equal(found.problem, null, JSON.stringify(found));
    assert.equal(found.answer, "absent");
    assert.deepEqual(found.calls, []);
  }
  for (const error of ["denied", "directory"] as const) {
    const found = fixture({ error });
    assert.match(found.problem ?? "", /Task lookup failed/);
    assert.equal(found.answer, null);
    assert.deepEqual(found.calls, []);
  }
  assert.match(fixture({ actions: [ownAction], wrongPath: true }).problem ?? "", /Unexpected scheduled task identity/);
});

test(
  "only exact owned launcher is stopped/removed, and same-name foreign task remains untouched",
  { skip: !windows },
  () => {
    const owned = fixture({ actions: [ownAction] });
    assert.equal(owned.problem, null, JSON.stringify(owned));
    assert.equal(owned.answer, "removed");
    assert.deepEqual(owned.calls, ["stop", "remove"]);
    assert.equal(owned.present, false);
    const stopped = fixture({ actions: [ownAction], state: "Ready" });
    assert.equal(stopped.answer, "removed");
    assert.deepEqual(stopped.calls, ["remove"]);
    const previousNode = {
      ...ownAction,
      Arguments: ownAction.Arguments.replace(`"${process.execPath}"`, '"C:\\Program Files\\previous node\\node.exe"'),
    };
    assert.equal(fixture({ actions: [previousNode] }, "inspect").answer, "owned");
    assert.equal(fixture({ actions: [ownAction] }, "status").answer, "running");
    const notOurs = fixture({ actions: [foreign] });
    assert.equal(notOurs.problem, null);
    assert.equal(notOurs.answer, "foreign");
    assert.deepEqual(notOurs.calls, []);
    assert.equal(notOurs.present, true);
  },
);

test("path-referencing ambiguous tasks, multiple actions and changed ownership fail closed", { skip: !windows }, () => {
  for (const actions of [
    [{ ...ownAction, Execute: foreign.Execute }],
    [{ ...ownAction, Arguments: ownAction.Arguments + ' "unexpected"' }],
    [ownAction, foreign],
  ]) {
    const found = fixture({ actions });
    assert.match(found.problem ?? "", /ownership is not verified/);
    assert.deepEqual(found.calls, []);
    assert.equal(found.present, true);
  }
  const changed = fixture({ actions: [ownAction], race: true });
  assert.match(changed.problem ?? "", /changed before removal/);
  assert.deepEqual(changed.calls, ["stop"]);
  assert.equal(changed.present, true);
  const sticky = fixture({ actions: [ownAction], sticky: true });
  assert.match(sticky.problem ?? "", /removal is not confirmed/);
  assert.deepEqual(sticky.calls, ["stop", "remove"]);
  assert.equal(sticky.present, true);
});

test(
  "Windows process identity is an actual exact Node program invocation, not an argument substring",
  { skip: !windows },
  () => {
    const program = path.join(home, "bin", "agent-autoloop.ts"),
      other = path.join(scratch, "different", "agent-autoloop.ts");
    mkdirSync(path.dirname(program), { recursive: true });
    mkdirSync(path.dirname(other), { recursive: true });
    writeFileSync(program, "fixture");
    writeFileSync(other, "fixture");
    assert.equal(
      windowsUpIdentity(
        `"${process.execPath}" --disable-warning=ExperimentalWarning "${program}" up --home "${home}"`,
        program,
      ),
      "owned",
    );
    assert.equal(windowsUpIdentity(`"${process.execPath}" "${program}" up`, program), "legacy");
    assert.equal(windowsUpIdentity(`"${process.execPath}" "${program}" up --home "${scratch}"`, program), "other-home");
    assert.equal(
      windowsUpIdentity(`"${process.execPath}" "${program}" up --home "${home}" --home "${home}"`, program),
      "ambiguous",
    );
    assert.equal(windowsUpIdentity(`"${process.execPath}" "${other}" up`, program), "foreign");
    assert.equal(windowsUpIdentity(`"${process.execPath}" -e "console.log(1)" "${program}" up`, program), "ambiguous");
    assert.equal(windowsUpIdentity("node bin\\agent-autoloop.ts up", program), "ambiguous");
    assert.equal(windowsUpIdentity("", program), "ambiguous");
    assert.equal(windowsUpIdentity("notepad.exe unrelated.txt", program), "foreign");
  },
);

test(
  "Windows CLI refuses duplicate, missing, mismatched or relative up home before starting a hub",
  { skip: !windows },
  () => {
    const program = path.join(import.meta.dirname, "../bin/agent-autoloop.ts");
    for (const args of [
      ["--home"],
      ["--home", "relative"],
      ["--home", scratch],
      ["--home", home, "--home", home],
      ["extra"],
    ]) {
      const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", program, "up", ...args], {
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /--home/);
      assert.ok(!existsSync(path.join(home, "up.pid")));
    }
  },
);

test("a live unrelated PID or inaccessible CIM process query is never killed", { skip: !windows }, async (t) => {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
  await once(child, "spawn");
  const file = path.join(home, "up.pid");
  writeFileSync(file, String(child.pid));
  try {
    try {
      stopUp();
    } catch (error) {
      assert.match(String(error), /Windows 无法安全确认本安装的中台进程/);
      t.diagnostic("CIM process identity unavailable: destructive stop refused.");
    }
    assert.equal(child.exitCode, null);
    assert.doesNotThrow(() => process.kill(child.pid!, 0));
  } finally {
    rmSync(file, { force: true });
    if (child.exitCode === null) {
      const ended = once(child, "exit");
      child.kill();
      await ended;
    }
  }
});

test(
  "actual Windows uninstall respects real Task Scheduler visibility; denied lookup keeps installed app and data",
  { skip: !windows },
  (t) => {
    const root = path.resolve(import.meta.dirname, "..");
    const app = path.join(home, "app");
    // New random temporary home, no registration or live hub. Copy actual CLI; do not touch user's links/config/tasks.
    for (const part of ["bin", "cli", "host", "kernel", "plugins", "protocol", "skills", "worker", "package.json"])
      cpSync(path.join(root, part), path.join(app, part), { recursive: true });
    const data = path.join(home, "preserve.txt");
    writeFileSync(data, "fixture data");
    writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ url: "http://127.0.0.1:9", worker: { name: "fixture", key: "offline" } }),
    );
    let lookup: string | undefined;
    try {
      lookup = powershell(windowsTaskCommand("inspect"));
    } catch (error) {
      t.diagnostic(
        `Task Scheduler lookup unavailable: ${/0x[\da-f]{8}/i.exec(String((error as { stderr?: string }).stderr ?? error))?.[0] ?? "unverified"}`,
      );
    }
    assert.ok(
      lookup === undefined || lookup === "absent" || lookup === "foreign",
      "unexpected existing task for random fixture home",
    );
    if (lookup === undefined) {
      const doctor = spawnSync(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", path.join(app, "bin/agent-autoloop.ts"), "doctor"],
        {
          env: { ...process.env, USERPROFILE: path.join(scratch, "person"), AGENT_AUTOLOOP_HOME: home },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      assert.notEqual(doctor.status, 0);
      assert.match(doctor.stdout, /Windows 系统服务状态待核实/);
      assert.match(doctor.stdout, /http:\/\/127\.0\.0\.1:9/);
    }
    const run = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", path.join(app, "bin/agent-autoloop.ts"), "uninstall", "--yes"],
      {
        env: { ...process.env, USERPROFILE: path.join(scratch, "person"), AGENT_AUTOLOOP_HOME: home },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    if (lookup === undefined) {
      assert.notEqual(run.status, 0, "inaccessible task lookup must not become a successful uninstall");
      assert.match(run.stderr, /Get-ScheduledTask -TaskName/);
      assert.match(run.stderr, /--no-service/);
      assert.ok(existsSync(app), "unconfirmed service visibility must preserve installed app");
      t.diagnostic("Restricted environment: uninstall correctly blocked, not a successful uninstall.");
    } else {
      assert.equal(run.status, 0, run.stderr || String(run.error));
      assert.ok(!existsSync(app));
      t.diagnostic("Authoritative no-owned-task lookup: real isolated uninstall completed.");
    }
    assert.equal(readFileSync(data, "utf8"), "fixture data");
  },
);
