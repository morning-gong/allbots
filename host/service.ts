// Login services: launchd on macOS, systemd on Linux, Task Scheduler on Windows. Each starts the hub at login and again if
// it stops.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { HOME } from "./home.ts";
import { stablePath } from "./node-path.ts";
import { powershell, processCommandSync, psQuote } from "./command.ts";

const PROGRAM = path.join(import.meta.dirname, "..", "bin", "agent-autoloop.ts");
/** Another install on this machine (another AGENT_AUTOLOOP_HOME) has a service of its own. */
const label = () =>
  HOME === path.join(homedir(), ".agent-autoloop")
    ? "agent-autoloop"
    : `agent-autoloop-${createHash("sha256").update(HOME).digest("hex").slice(0, 8)}`;
const plistFile = () => path.join(homedir(), "Library/LaunchAgents", `${label()}.plist`);
const unitFile = () => path.join(homedir(), ".config/systemd/user", `${label()}.service`);
const BACKGROUND = path.join(import.meta.dirname, "background.ts");
const LAUNCHER = path.join(import.meta.dirname, "background.js");
const windowsArgument = (word: string) => `"${word.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;

/** What the login task starts. Started straight from it, node gets a console window on the desktop, and the task doesn't
 * start it again when it exits. wscript has no console: background.js starts the hub hidden and again when it stops. */
export function windowsLauncher() {
  return {
    program: path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wscript.exe"),
    args: ["//B", "//Nologo", "//E:JScript"]
      .concat(
        [LAUNCHER, process.execPath, "--disable-warning=ExperimentalWarning", BACKGROUND, HOME].map(windowsArgument),
      )
      .join(" "),
    directory: HOME,
  };
}

const regexEscape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Query only this exact task, not the whole Task Scheduler namespace. A denied, unavailable or ambiguous query is
 * never evidence of absence. Keep the action ownership check in the same script as any OS mutation. */
function windowsTaskInspection() {
  const { program, directory } = windowsLauncher();
  // Updating Node may change its executable path. Match the original launcher, flags, background entry and home
  // exactly, while accepting the old quoted Node executable (not arbitrary additional actions or arguments).
  const prefix = `//B //Nologo //E:JScript ${windowsArgument(LAUNCHER)} `;
  const suffix = ` ${["--disable-warning=ExperimentalWarning", BACKGROUND, HOME].map(windowsArgument).join(" ")}`;
  const argsPattern = `^${regexEscape(prefix)}(?:${regexEscape(windowsArgument(process.execPath))}|"[^"\\r\\n]+[\\\\/]node\\.exe")${regexEscape(suffix)}$`;
  return `
    $foundTasks = @()
    try {
      $foundTasks = @(Get-ScheduledTask -TaskName ${psQuote(label())} -TaskPath '\\' -ErrorAction Stop)
    } catch {
      # Only the specific cmdlet's exact-name not-found result establishes absence. Access denied, provider/filesystem
      # errors, missing Task Scheduler root and other ObjectNotFound errors must not be treated as no service.
      if ($_.FullyQualifiedErrorId -ne 'CmdletizationQuery_NotFound_TaskName,Get-ScheduledTask' -or $_.CategoryInfo.Category -ne 'ObjectNotFound') { throw "Task lookup failed: $($_.FullyQualifiedErrorId)" }
    }
    if ($foundTasks.Count -gt 1) { throw 'Ambiguous exact scheduled task lookup' }
    $task = if ($foundTasks.Count -eq 1) { $foundTasks[0] } else { $null }
    $disposition = 'absent'
    if ($null -ne $task) {
      if ($task.TaskName -ine ${psQuote(label())} -or $task.TaskPath -ne '\\') { throw 'Unexpected scheduled task identity' }
      $actions = @($task.Actions)
      $owned = $actions.Count -eq 1 -and $actions[0].Execute -ieq ${psQuote(program)} -and
        $actions[0].WorkingDirectory -ieq ${psQuote(directory)} -and [string]$actions[0].Arguments -imatch ${psQuote(argsPattern)}
      if ($owned) { $disposition = 'owned' }
      else {
        $references = $false
        foreach ($action in $actions) {
          foreach ($value in @($action.Execute, $action.Arguments, $action.WorkingDirectory)) {
            if ($null -ne $value -and ([string]$value).IndexOf(${psQuote(HOME)}, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $references = $true }
          }
        }
        $disposition = if ($references) { 'ambiguous' } else { 'foreign' }
      }
    }
  `;
}

/** Pure script builder, also used by offline Windows tests with isolated in-memory Task Scheduler stand-ins. */
export function windowsTaskCommand(action: "inspect" | "remove" | "stop" | "status") {
  const inspection = windowsTaskInspection();
  if (action === "inspect") return `${inspection}\n$disposition`;
  const guard = `if ($disposition -eq 'ambiguous') { throw 'A same-name scheduled task references this installation but ownership is not verified' }`;
  if (action === "status")
    return `${inspection}\n${guard}\nif ($disposition -eq 'owned' -and $task.State -eq 'Running') { 'running' } else { $disposition }`;
  return `${inspection}\n${guard}
    if ($disposition -eq 'owned') {
      if ($task.State -eq 'Running') { $task | Stop-ScheduledTask -ErrorAction Stop | Out-Null }
      ${
        action === "remove"
          ? `${inspection}
      if ($disposition -ne 'owned') { throw 'Scheduled task changed before removal' }
      $task | Unregister-ScheduledTask -Confirm:$false -ErrorAction Stop | Out-Null
      ${inspection}
      if ($disposition -ne 'absent' -and $disposition -ne 'foreign') { throw 'Scheduled task removal is not confirmed' }
      'removed'`
          : "'owned'"
      }
    } else { $disposition }
  `;
}

function windowsTaskError(operation: string, error: unknown) {
  const details = String((error as { stderr?: string } | undefined)?.stderr ?? error);
  const code = /0x[\da-f]{8}/i.exec(details)?.[0];
  return new Error(
    `Windows 无法安全${operation}任务计划（${label()}${code ? `，${code}` : ""}）。任务不存在与查询被拒绝是不同状态；请不要强制删除程序或结束其他进程。` +
      `\n请在你平时登录账号的 Windows PowerShell（不需要提权）运行：\nGet-ScheduledTask -TaskName ${psQuote(label())} -TaskPath '\\' -ErrorAction Stop` +
      `\n确认任务属于本项目、查询权限正常后重试。若仍拒绝访问，请保留安装与数据，先检查任务计划程序访问权限；--no-service 只是不注册新任务，不能证明旧任务不存在。`,
    { cause: error },
  );
}
function runWindowsTask(action: "inspect" | "remove" | "stop" | "status", operation: string) {
  try {
    const result = powershell(windowsTaskCommand(action));
    const allowed =
      action === "inspect"
        ? ["absent", "owned", "foreign", "ambiguous"]
        : action === "status"
          ? ["absent", "owned", "foreign", "running"]
          : action === "remove"
            ? ["absent", "foreign", "removed"]
            : ["absent", "foreign", "owned"];
    if (!allowed.includes(result)) throw new Error("Unrecognized scheduled task response");
    return result;
  } catch (error) {
    throw windowsTaskError(operation, error);
  }
}

/** PowerShell that puts a shortcut starting the same thing in `folder` (a PowerShell expression). */
export function startupShortcut(folder = "[Environment]::GetFolderPath('Startup')") {
  const { program, args, directory } = windowsLauncher();
  return (
    `$s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path (${folder}) ${psQuote(`${label()}.lnk`)})); ` +
    `$s.TargetPath = ${psQuote(program)}; $s.Arguments = ${psQuote(args)}; $s.WorkingDirectory = ${psQuote(directory)}; $s.Save()`
  );
}

/** For an account that can't, or shouldn't, have the login task: the desktop starts it, with the desktop's rights. */
export const startupInstead = () =>
  "可以改用「启动」文件夹：在 PowerShell 里运行下面这行，以后登录时由桌面以普通权限拉起中台，退出后照样自动重启，" +
  "现在注销再登录一次就开始跑。这样起的中台不算系统服务：doctor 会说服务没在跑；重新运行安装器更新时加 --no-service，" +
  "不然它又去建登录任务；更新之后注销再登录一次才用上新版。\n\n" +
  startupShortcut();

function installWindowsService() {
  const { program, args, directory } = windowsLauncher();
  // Registering with -Force replaces the task in place, so the old one and the hub it runs are left alone until Windows
  // has taken the new one: a registration it refuses must not leave the person with no hub.
  try {
    powershell(`
    ${windowsTaskInspection()}
    if ($disposition -eq 'foreign' -or $disposition -eq 'ambiguous') { throw 'A same-name scheduled task is not verified as this installation' }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $action = New-ScheduledTaskAction -Execute ${psQuote(program)} -Argument ${psQuote(args)} -WorkingDirectory ${psQuote(directory)}
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName ${psQuote(label())} -TaskPath '\\' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force:($disposition -eq 'owned') | Out-Null
  `);
  } catch (error) {
    // The built-in Administrator with UAC on can't make any task without elevating, however the task is written.
    const detail = String((error as { stderr?: string }).stderr ?? error);
    if (detail.includes("Task lookup failed") || !detail.includes("0x80070005"))
      throw windowsTaskError("安装或更新", error);
    throw new Error(`Windows 不让这个账号建登录任务（拒绝访问）。${startupInstead()}`);
  }
  // Stopping the task ends wscript, not the hub it started; that one, or one started by hand, is stopped after it.
  if (runWindowsTask("stop", "核验并停止") !== "owned")
    throw windowsTaskError("核验新注册的", "Registration no longer identifies this installation");
  stopUp();
  try {
    powershell(`${windowsTaskInspection()}
      if ($disposition -ne 'owned') { throw 'Scheduled task changed before start' }
      Start-ScheduledTask -TaskName ${psQuote(label())} -TaskPath '\\'`);
  } catch (error) {
    throw windowsTaskError("核验并启动", error);
  }
}

/**
 * Whether a process holds an administrator's full token while the desktop of its session doesn't: more than the person
 * signed in has. With UAC off, or an Administrator that isn't filtered, the desktop has it too and the Startup folder
 * gives no less. Not knowing (it ended, or isn't ours to ask about) counts as no.
 */
export function aboveDesktop(pid: number) {
  return (
    powershell(`Add-Type @"
using System; using System.Diagnostics; using System.Runtime.InteropServices;
public static class Token {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int length);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static bool Elevated(int pid) {
    IntPtr process = OpenProcess(0x1000, false, pid), token;
    if (process == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    try {
      if (!OpenProcessToken(process, 0x8, out token)) throw new System.ComponentModel.Win32Exception();
      int value, length;
      try { if (!GetTokenInformation(token, 20, out value, 4, out length)) throw new System.ComponentModel.Win32Exception(); }
      finally { CloseHandle(token); }
      return value != 0;
    } finally { CloseHandle(process); }
  }
  public static bool AboveDesktop(int pid) {
    try {
      if (!Elevated(pid)) return false;
      int session = Process.GetProcessById(pid).SessionId;
      foreach (Process shell in Process.GetProcessesByName("explorer"))
        if (shell.SessionId == session) return !Elevated(shell.Id);
    } catch {}
    return false;
  }
}
"@
[Token]::AboveDesktop(${pid})`) === "True"
  );
}
const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export type UnitOptions = {
  home: string;
  executable: string;
  program: string;
};

const systemdItem = (text: string, escapeDollar = false) => {
  if (/[\u0000-\u001f\u007f]/u.test(text)) throw new Error("systemd unit 的值不能包含控制字符");
  let escaped = text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  if (escapeDollar) escaped = escaped.replaceAll("$", () => "$$");
  return `"${escaped}"`;
};

export function plist() {
  const logs = path.join(HOME, "logs");
  const systemPaths = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const executable = stablePath(process.execPath);
  const searchPath = [path.dirname(executable), ...systemPaths].join(":");
  const program = [executable, "--disable-warning=ExperimentalWarning", PROGRAM, "up"];
  const programArguments = program.map((part) => `<string>${xml(part)}</string>`).join("");
  const homeEntry = `<key>AGENT_AUTOLOOP_HOME</key><string>${xml(HOME)}</string>`;
  const pathEntry = `<key>PATH</key><string>${xml(searchPath)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label()}</string>
  <key>ProgramArguments</key><array>${programArguments}</array>
  <key>EnvironmentVariables</key><dict>${homeEntry}${pathEntry}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(logs)}/up.log</string>
  <key>StandardErrorPath</key><string>${xml(logs)}/up.log</string>
</dict></plist>
`;
}

export function unit(options: UnitOptions = { home: HOME, executable: process.execPath, program: PROGRAM }) {
  const environment = systemdItem(`AGENT_AUTOLOOP_HOME=${options.home}`);
  const command = [options.executable, "--disable-warning=ExperimentalWarning", options.program, "up"]
    .map((part) => systemdItem(part, true))
    .join(" ");
  return `[Unit]
Description=Agent 自动化中台

[Service]
Environment=${environment}
ExecStart=${command}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;
}

const domain = () => `gui/${process.getuid!()}`;
const launchdHasIt = () =>
  spawnSync("launchctl", ["print", `${domain()}/${label()}`], { stdio: "ignore" }).status === 0;
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function installService() {
  mkdirSync(path.join(HOME, "logs"), { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return installWindowsService();
  if (process.platform === "darwin") {
    mkdirSync(path.dirname(plistFile()), { recursive: true });
    writeFileSync(plistFile(), plist());
    // launchd refuses to load a plist others can write, as an unhelpful "Bootstrap failed: 5"; and rewriting one a
    // umask-0 install left world-writable keeps its mode, so the mode is set on every install.
    chmodSync(plistFile(), 0o644);
    spawnSync("launchctl", ["bootout", `${domain()}/${label()}`], { stdio: "ignore" });
    // bootout returns before the old one is gone; loading before that fails and leaves none.
    for (let tries = 0; tries < 100 && launchdHasIt(); tries++) pause(100);
    execFileSync("launchctl", ["bootstrap", domain(), plistFile()]);
  } else {
    mkdirSync(path.dirname(unitFile()), { recursive: true });
    writeFileSync(unitFile(), unit());
    execFileSync("systemctl", ["--user", "daemon-reload"]);
    execFileSync("systemctl", ["--user", "enable", "--now", label()]);
    execFileSync("systemctl", ["--user", "restart", label()]);
  }
}

export function removeService() {
  if (process.platform === "win32") {
    const removed = runWindowsTask("remove", "核验或移除");
    // Stopping the task ends wscript, not the hub it started, and nothing starts that again now.
    if (removed === "removed") {
      try {
        stopUp();
      } catch (error) {
        throw new Error(
          `已移除本安装自己的登录任务，但还不能确认中台进程已停止；程序与数据保留。\n${(error as Error).message}`,
          { cause: error },
        );
      }
    }
    return;
  }
  const file = process.platform === "darwin" ? plistFile() : unitFile();
  if (!existsSync(file)) return;
  const service = readFileSync(file, "utf8");
  const ownsService =
    process.platform === "darwin"
      ? service.includes(xml(PROGRAM))
      : service.includes(systemdItem(PROGRAM, true)) || service.includes(PROGRAM);
  if (!ownsService) return;
  if (process.platform === "darwin") {
    spawnSync("launchctl", ["bootout", `${domain()}/${label()}`], { stdio: "ignore" });
    rmSync(plistFile(), { force: true });
  } else {
    spawnSync("systemctl", ["--user", "disable", "--now", label()], { stdio: "ignore" });
    rmSync(unitFile(), { force: true });
  }
}

function sameWindowsPath(a: string, b: string) {
  return realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase();
}

/** A scoped Windows up invocation explicitly binds its command line to the already configured home. It never
 * changes HOME or authorizes another directory; old bare up remains usable but cannot prove destructive ownership. */
export function validateWindowsUpHome(args: readonly string[]) {
  if (!args.length) return;
  if (process.platform === "win32" && args.length === 2 && args[0] === "--home" && path.isAbsolute(args[1])) {
    try {
      if (sameWindowsPath(args[1], HOME)) return;
    } catch {}
  }
  throw new Error(
    "用法：agent-autoloop up [--home <本安装的绝对 HOME>]（--home 仅 Windows，必须与当前 AGENT_AUTOLOOP_HOME/默认数据目录完全一致，不能重复或缺值）。",
  );
}

/** Conservatively recognize only an actual Node invocation of this installed program, not a substring in another
 * command's arguments. A bare legacy command cannot establish the home of a live PID. */
export function windowsUpIdentity(
  command: string,
  program = PROGRAM,
  home = HOME,
): "owned" | "legacy" | "other-home" | "foreign" | "ambiguous" {
  const raw = command.trim();
  if (!raw) return "ambiguous";
  const tokens = [...raw.matchAll(/"[^"\r\n]*"|[^\s"]+/g)];
  let end = 0;
  for (const t of tokens) {
    if (t.index > end ? raw.slice(end, t.index).trim() : end !== 0) return "ambiguous";
    end = t.index + t[0].length;
  }
  if (raw.slice(end).trim()) return "ambiguous";
  const words = tokens.map((t) => (t[0].startsWith('"') ? t[0].slice(1, -1) : t[0]));
  const entry = words.findIndex(
    (word, i) => i > 0 && /(?:^|[\\/])agent-autoloop(?:\.ts)?$/i.test(word) && words[i + 1] === "up",
  );
  if (entry < 0) return "foreign";
  if (
    !/^(?:node|node\.exe)$/i.test(path.basename(words[0])) ||
    words.slice(1, entry).some((word) => word !== "--disable-warning=ExperimentalWarning" && word !== "--no-warnings")
  )
    return "ambiguous";
  const actual = words[entry];
  if (!path.isAbsolute(actual)) return "ambiguous";
  try {
    if (
      path.normalize(actual).toLowerCase() !== path.normalize(program).toLowerCase() &&
      !sameWindowsPath(actual, program)
    )
      return "foreign";
    const scope = words.slice(entry + 2);
    if (!scope.length) return "legacy";
    if (scope.length !== 2 || scope[0] !== "--home" || !path.isAbsolute(scope[1])) return "ambiguous";
    return sameWindowsPath(scope[1], home) ? "owned" : "other-home";
  } catch {
    // An alias or inaccessible/deleted script path cannot prove that the live process is unrelated.
    return "ambiguous";
  }
}

function windowsPidError(pid: number, problem: string) {
  return new Error(
    `Windows 无法安全确认本安装的中台进程（PID ${pid}：${problem}）。未确认归属或停止之前不会删除程序。` +
      `\n请在原来启动中台的终端按 Ctrl+C 停止它，或在平时登录账号的 PowerShell 中查验：\n` +
      `Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object ProcessId,CommandLine` +
      `\n如果查询被拒绝，不要按进程名结束其他实例；请保留安装与数据，确认原进程退出后重试。`,
  );
}
function windowsPidExists(pid: number) {
  try {
    process.kill(pid, 0); // Observation only; ESRCH proves that this PID no longer exists.
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw windowsPidError(pid, "进程状态不可查");
  }
}

/** The process that left its number in up.pid, if it still is that process: the number may be someone else's by now. */
export function runningUp(requireScoped = false) {
  const file = path.join(HOME, "up.pid");
  if (!existsSync(file)) return null;
  const pid = readFileSync(file, "utf8").trim();
  if (process.platform === "win32") {
    const number = Number(pid);
    if (!/^\d+$/.test(pid) || !Number.isSafeInteger(number) || number <= 0 || number > 0x7fffffff)
      throw new Error("Windows up.pid 记录无效，无法确认中台是否仍在运行。请先核查原启动终端；不要强制卸载。");
    if (!windowsPidExists(number)) return null;
    let command: string;
    try {
      command = processCommandSync(number);
    } catch {
      if (!windowsPidExists(number)) return null;
      throw windowsPidError(number, "命令行不可查（例如 CIM 拒绝访问）");
    }
    const identity = windowsUpIdentity(command);
    if (identity === "ambiguous") {
      if (!windowsPidExists(number)) return null;
      throw windowsPidError(number, "命令行无法证明归属");
    }
    if (requireScoped && identity === "legacy")
      throw windowsPidError(number, "旧启动命令缺少明确的 --home 范围，无法证明属于此安装");
    if (requireScoped && identity === "other-home")
      throw windowsPidError(number, "同一程序正在另一 HOME 范围运行，不能结束其他实例或删除仍被使用的程序");
    return identity === "owned" || identity === "legacy" ? number : null;
  }
  let command = "";
  try {
    command = processCommandSync(Number(pid));
  } catch {}
  return /agent-autoloop(\.ts)?"? up\b/.test(command) ? Number(pid) : null;
}

/** Stopping a service returns before its process is gone, and one started by hand has no service to stop it. */
export function stopUp() {
  const pid = runningUp(process.platform === "win32");
  if (pid === null) return;
  if (process.platform === "win32") {
    // Recheck immediately before signalling; a reused or inaccessible PID is not a target.
    if (runningUp(true) !== pid) throw windowsPidError(pid, "进程身份已变化");
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw windowsPidError(pid, "停止请求未成功");
    }
    for (let tries = 0; tries < 50; tries++) {
      if (!windowsPidExists(pid)) return;
      pause(100);
    }
    throw windowsPidError(pid, "仍未确认进程退出");
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  for (let tries = 0; tries < 50 && runningUp() !== null; tries++) pause(100);
}

/** The service this program installs and can restart. */
export function serviceRunning() {
  if (process.platform === "win32") return runWindowsTask("status", "查询") === "running";
  if (process.platform === "darwin") return existsSync(plistFile()) && launchdHasIt();
  return spawnSync("systemctl", ["--user", "is-active", "--quiet", label()], { stdio: "ignore" }).status === 0;
}

/** Whether its manager has the service going or starting: one stopped by hand, or no manager at all, isn't waited for. */
function serviceStarting() {
  if (process.platform !== "linux") return serviceRunning();
  const state = spawnSync("systemctl", ["--user", "is-active", label()], { encoding: "utf8" }).stdout?.trim();
  return state === "active" || state === "activating" || state === "reloading";
}

/**
 * A manager says it has started the hub before the hub can answer, and whatever runs next finds nothing there. Waits for
 * it while its manager has it: true once it answers, false if it doesn't in time, null when there's nothing to wait for.
 */
export async function untilAnswering(url: string, patience = 20_000) {
  if (!serviceStarting()) return null;
  const end = Date.now() + patience;
  for (;;) {
    const answered = await fetch(`${url.replace(/\/$/, "")}/healthz`, { signal: AbortSignal.timeout(2_000) }).then(
      (response) => response.ok,
      () => false,
    );
    if (answered) return true;
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Where the service's own output goes. */
export const serviceLogs = () =>
  process.platform === "linux" ? `journalctl --user -u ${label()}` : path.join(HOME, "logs", "up.log");

/** The name of a system-level unit running this, as a server run by root might have. It's its owner's to restart. */
export function systemUnit() {
  if (process.platform === "win32") return null;
  if (process.platform === "darwin") return null;
  return spawnSync("systemctl", ["is-active", "--quiet", label()], { stdio: "ignore" }).status === 0 ? label() : null;
}

/** New code counts once what's running starts again. What can't be restarted from here is said back, for the owner. */
export function restartService() {
  if (serviceRunning()) return void installService();
  if (process.platform === "win32")
    return "未发现本安装正在运行的登录任务；如手动启动了中台，请在原终端停止后使用安装器的带 --home 命令启动新版。";
  const name = systemUnit();
  return name ? `这台电脑用的是系统级服务，运行 systemctl restart ${name} 才会用上新版。` : undefined;
}
