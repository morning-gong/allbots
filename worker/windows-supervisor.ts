import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// ProcessStartInfo expects one Microsoft C-runtime argument string. Never invoke a shell; in particular, do not
// expand %, &, or newlines in an agent's prompt. Double backslashes only before a quote or the closing quote.
export function windowsArgument(value: string): string {
  if (value.length && !/[\s"]/.test(value)) return value;
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1") + '"';
}

const source = path.join(import.meta.dirname, "windows-supervisor.cs");
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
let built: { exe: string; hash: string; revision: string } | undefined;

/** One synchronous build per worker process. No pre-existing binary is ever adopted: separate schedulers use separate
 * new directories in the OS temp folder, outside any agent worktree. A service restart builds the installed source
 * again; supervisors already executing remain independent. */
export function windowsSupervisor(): string {
  const revision = digest(source);
  if (built) {
    if (revision !== built.revision) throw new Error("Windows supervisor source changed; restart the worker to update");
    if (digest(built.exe) !== built.hash) throw new Error("Windows supervisor changed; refusing to launch an agent");
    return built.exe;
  }
  const root = process.env.SystemRoot ?? "C:\\Windows";
  const compiler = ["Framework64", "Framework"]
    .map((framework) => path.join(root, "Microsoft.NET", framework, "v4.0.30319", "csc.exe"))
    .find((program) => existsSync(program));
  if (!compiler) throw new Error("Windows .NET Framework C# compiler is unavailable; no agent was launched");
  const dir = mkdtempSync(path.join(tmpdir(), "agent-autoloop-supervisor-"));
  const exe = path.join(dir, "turn.exe");
  const tidy = () => {
    // A supervisor still serving a turn must survive its worker. Windows keeps a running executable locked.
    try {
      unlinkSync(exe);
    } catch {}
    try {
      rmdirSync(dir);
    } catch {}
  };
  try {
    execFileSync(
      compiler,
      [
        "/nologo",
        "/noconfig",
        "/optimize+",
        "/target:exe",
        "/codepage:65001",
        "/r:System.dll",
        "/r:System.Runtime.Serialization.dll",
        "/r:System.Xml.dll",
        "/out:" + exe,
        source,
      ],
      { cwd: dir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
    );
    if (digest(source) !== revision) throw new Error("Windows supervisor source changed during compilation");
    built = { exe, hash: digest(exe), revision };
    process.once("exit", tidy);
    return exe;
  } catch (error) {
    tidy();
    throw error;
  }
}
