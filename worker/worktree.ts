import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Keep worktrees outside the worker's expiring log directory. Only the owner integrates or removes them.
export function isolatedCwd(cwd: string, runDir: string) {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 60_000 }).trim();
  git("rev-parse", "--show-toplevel");
  const nested = git("rev-parse", "--show-prefix");
  const name = "autoloop-" + createHash("sha256").update(resolve(runDir)).digest("hex").slice(0, 24);
  const target = join(dirname(dirname(runDir)), "worktrees", name);
  mkdirSync(dirname(target), { recursive: true });
  if (!existsSync(target)) git("worktree", "add", "-b", name, target, "HEAD");
  const registered = git("worktree", "list", "--porcelain")
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/));
  if (
    !registered.some(
      (lines) =>
        lines.some((line) => line.startsWith("worktree ") && resolve(line.slice(9)) === resolve(target)) &&
        lines.includes("branch refs/heads/" + name),
    )
  )
    throw new Error("Isolated worktree is not registered");
  const isolated = resolve(target, nested);
  if (
    isolated !== resolve(target) &&
    !isolated.startsWith(resolve(target) + (process.platform === "win32" ? "\\" : "/"))
  )
    throw new Error("Invalid worktree directory");
  return isolated;
}
