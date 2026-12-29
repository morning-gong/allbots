import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// Drop a calling Git process's repository selection, but keep transport restrictions and user security policy.
export const gitLocationVariable = (name: string) =>
  /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|IMPLICIT_WORK_TREE|GRAFT_FILE|SHALLOW_FILE|NAMESPACE|REPLACE_REF_BASE|PREFIX|INTERNAL_SUPER_PREFIX|QUARANTINE_PATH)$/i.test(
    name,
  );

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["--no-optional-locks", "--no-replace-objects", "-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    // The scheduler may itself have been launched from Git. Never reuse a caller's work tree, index or object store.
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !gitLocationVariable(key))),
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).replace(/\r?\n$/, "");
const same = (a: string, b: string) => relative(a, b) === "";
const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};

// A project pins a real commit, not a moving ref, a tag object or an uncommitted owner checkout.
export function pinnedRoot(repository: string, base: string) {
  if (
    typeof repository !== "string" ||
    !isAbsolute(repository) ||
    (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(repository)) ||
    typeof base !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)
  )
    throw new Error("Worktree requires an absolute local repository root and a full commit ID");
  try {
    const root = realpathSync(git(repository, "rev-parse", "--show-toplevel"));
    if (same(root, realpathSync(repository)) && git(root, "rev-parse", "--verify", base + "^{commit}") === base)
      return root;
  } catch {}
  throw new Error("Worktree repository root or pinned commit could not be verified");
}

// The log entry expires; the named working copy and branch remain for the owner to inspect or integrate.
export function worktreeLocation(runDir: string) {
  const dir = resolve(runDir);
  const branch = "autoloop-" + createHash("sha256").update(dir).digest("hex").slice(0, 24);
  return { path: join(dirname(dirname(dir)), "worktrees", branch), branch };
}

export function isolatedCwd(cwd: string, runDir: string, base?: string) {
  const root = base === undefined ? realpathSync(git(cwd, "rev-parse", "--show-toplevel")) : pinnedRoot(cwd, base);
  const nested = relative(root, realpathSync(cwd));
  const { path: target, branch } = worktreeLocation(runDir);
  const storage = dirname(target);
  if (within(root, realpathSync(dirname(storage))) || lstatSync(storage, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error("Worktree storage must be outside the source checkout and not a symbolic link");
  mkdirSync(storage, { recursive: true, mode: 0o700 });
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) throw new Error("Invalid worktree directory");
  if (!existing)
    git(
      root,
      "-c",
      "core.hooksPath=" + devNull,
      "-c",
      "submodule.recurse=false",
      "worktree",
      "add",
      "-b",
      branch,
      target,
      base ?? "HEAD",
    );
  const isolated = realpathSync(resolve(validateExisting(root, runDir, base), nested));
  if (!within(realpathSync(target), isolated)) throw new Error("Invalid worktree directory");
  return isolated;
}

// Review must never create a missing checkout or follow a replaced working-directory link.
export function registeredWorktree(repository: string, runDir: string, base: string) {
  return validateExisting(pinnedRoot(repository, base), runDir, base);
}

function validateExisting(root: string, runDir: string, base?: string) {
  const { path: target, branch } = worktreeLocation(runDir);
  const storage = dirname(target);
  const present = lstatSync(target, { throwIfNoEntry: false });
  if (
    !present?.isDirectory() ||
    present.isSymbolicLink() ||
    lstatSync(storage).isSymbolicLink() ||
    within(root, realpathSync(dirname(storage)))
  )
    throw new Error("Registered worktree missing or unsafe");
  // NUL output also preserves checkout paths containing non-ASCII, spaces or newlines.
  const physicalTarget = realpathSync(target);
  const common = realpathSync(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const registered = git(root, "worktree", "list", "--porcelain", "-z")
    .split("\0\0")
    .map((b) => b.split("\0"));
  if (
    !registered.some(
      (lines) =>
        lines.some(
          (line) =>
            line.startsWith("worktree ") && (same(line.slice(9), target) || same(line.slice(9), physicalTarget)),
        ) && lines.includes("branch refs/heads/" + branch),
    )
  )
    throw new Error("Isolated worktree is not registered on the expected branch");
  // Check the linked-checkout pointer before running a Git command there. The pointer must address this repository's
  // worktree metadata, not an arbitrary model-chosen repository or symlink outside it.
  const link = join(physicalTarget, ".git");
  const metadata = lstatSync(link);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1 || metadata.size > 8192)
    throw new Error("Unsafe worktree metadata");
  const destination = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(link, "utf8"))?.[1];
  const directory = destination && resolve(physicalTarget, destination);
  const managed = join(common, "worktrees");
  if (
    !directory ||
    !same(dirname(directory), managed) ||
    !within(common, realpathSync(directory)) ||
    !same(directory, realpathSync(directory))
  )
    throw new Error("Worktree metadata points outside registered Git directory");
  if (
    !same(realpathSync(git(target, "rev-parse", "--show-toplevel")), physicalTarget) ||
    !same(realpathSync(git(target, "rev-parse", "--path-format=absolute", "--git-common-dir")), common) ||
    git(target, "symbolic-ref", "HEAD") !== "refs/heads/" + branch
  )
    throw new Error("Isolated worktree is not registered on the expected branch");
  if (base !== undefined) git(target, "merge-base", "--is-ancestor", base, "HEAD");
  return physicalTarget;
}
