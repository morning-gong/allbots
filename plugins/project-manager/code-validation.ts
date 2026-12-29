import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  watch,
  writeFileSync,
} from "node:fs";
import type { FSWatcher, Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const PROVENANCE = "owner-local-node-validation-v1" as const;
const MAX_OUTPUT = 2 * 1024 * 1024;
const MAX_DIFF = 2 * 1024 * 1024;
const MAX_SOURCE = 256 * 1024 * 1024;
const MAX_FILE = 32 * 1024 * 1024;
const SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Digest = { bytes: number; sha256: string };

export type CodeValidationTarget = {
  checkout: string;
  repository: string;
  expectedHead: string;
  baseline: string;
  forbiddenCheckouts?: string[];
};
export type CodeValidationRequest = CodeValidationTarget & { argv: string[]; timeoutMs?: number; evidenceDir: string };
export type CodeValidationRecord = {
  id: string;
  provenance: typeof PROVENANCE;
  passed: boolean;
  checkout: string;
  repository: string;
  head: string;
  tree: string;
  baseline: string;
  sourceSha256: string;
  executable: string;
  nodeVersion: string;
  argv: string[];
  timeoutMs: number;
  startedAt: string;
  finishedAt: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  reason?: string;
  stdout: Digest;
  stderr: Digest;
  diff: Digest;
};
export type VerifiedCodeValidation = { record: CodeValidationRecord; stdout: string; stderr: string; diff: string };

const digest = (data: Buffer): Digest => ({
  bytes: data.length,
  sha256: createHash("sha256").update(data).digest("hex"),
});
function matchesBlob(bytes: Buffer, oid: string) {
  const hash = (data: Buffer) =>
    createHash(oid.length === 40 ? "sha1" : "sha256")
      .update("blob " + data.length + "\0")
      .update(data)
      .digest("hex");
  // Git's Windows CRLF checkout conversion is reversible. No other content filter is assumed trustworthy here.
  return hash(bytes) === oid || hash(Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1")) === oid;
}
const samePath = (a: string, b: string) => relative(a, b) === "";
const contains = (dir: string, path: string) => {
  const rest = relative(dir, path);
  return !rest || (!isAbsolute(rest) && rest !== ".." && !rest.startsWith(".." + sep));
};
function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const unsharedFile = (stat: Stats) => stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
function sameStat(a: Stats, b: Stats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}
/** Git blob equality alone does not establish physical isolation (hard links have identical bytes).
 * Traverse the tracked path without accepting a linked ancestor/reparse point or aliased leaf. */
function trackedFile(checkout: string, path: string) {
  const parts = path.split("/");
  requireThat(
    parts.every((part) => part && part !== "." && part !== ".." && !/[\\:\x00-\x1f\x7f]/.test(part)),
    "Unsafe tracked validation source path",
  );
  let file = checkout;
  for (const [i, part] of parts.entries()) {
    file = join(file, part);
    const stat = lstatSync(file);
    requireThat(!stat.isSymbolicLink(), "Tracked validation source has a linked path");
    if (i < parts.length - 1) {
      requireThat(
        stat.isDirectory() && samePath(file, realpathSync(file)),
        "Tracked validation source has an aliased ancestor",
      );
    } else {
      requireThat(
        unsharedFile(stat) &&
          contains(checkout, realpathSync(file)) &&
          samePath(file, realpathSync(file)) &&
          stat.size <= MAX_FILE,
        "Tracked source is not a bounded, local, unshared regular file",
      );
      return { file, stat };
    }
  }
  throw new Error("Invalid tracked validation source path");
}
const utf8 = (data: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(data);
const gitEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_TERMINAL_PROMPT: "0",
});
function git(cwd: string, args: string[], limit = 4 * 1024 * 1024): Buffer {
  return execFileSync(
    "git",
    [
      "--no-pager",
      "--no-optional-locks",
      "--no-replace-objects",
      "-C",
      cwd,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      ...args,
    ],
    {
      env: gitEnv(),
      timeout: 15_000,
      maxBuffer: limit,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}
const gitText = (cwd: string, ...args: string[]) => utf8(git(cwd, args)).trim();
function root(path: string) {
  const dir = realpathSync(path);
  requireThat(
    lstatSync(dir).isDirectory() && samePath(dir, realpathSync(gitText(dir, "rev-parse", "--show-toplevel"))),
    "Validation target must be the root of a Git checkout",
  );
  return dir;
}
type Snapshot = {
  checkout: string;
  repository: string;
  gitDir: string;
  head: string;
  tree: string;
  sourceSha256: string;
  paths: string[];
};
function snapshot(target: CodeValidationTarget): Snapshot {
  requireThat(
    SHA.test(target.expectedHead) && SHA.test(target.baseline),
    "Expected HEAD and baseline must be full Git object IDs",
  );
  const checkout = root(target.checkout);
  const repository = root(target.repository);
  requireThat(!samePath(checkout, repository), "Validation requires a separate integration worktree");
  for (const blocked of target.forbiddenCheckouts ?? []) {
    const path = existsSync(blocked) ? realpathSync(blocked) : resolve(blocked);
    requireThat(
      !contains(path, checkout) && !contains(checkout, path),
      "Validation cannot run in an executor worktree",
    );
  }
  const common = realpathSync(gitText(repository, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const gitDir = realpathSync(gitText(checkout, "rev-parse", "--absolute-git-dir"));
  requireThat(
    !samePath(common, gitDir) &&
      samePath(common, realpathSync(gitText(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"))),
    "Validation worktree must belong to the approved source repository",
  );
  const registered = utf8(git(repository, ["worktree", "list", "--porcelain", "-z"])).split("\0");
  requireThat(
    registered.some(
      (line) =>
        line.startsWith("worktree ") && existsSync(line.slice(9)) && samePath(realpathSync(line.slice(9)), checkout),
    ),
    "Validation checkout is not a registered worktree",
  );
  const head = gitText(checkout, "rev-parse", "--verify", "HEAD^{commit}");
  requireThat(head === target.expectedHead, "Integration HEAD does not match its approved commit");
  git(checkout, ["merge-base", "--is-ancestor", target.baseline, head]);
  // git status may invoke configured clean drivers. Compare the index and actual file bytes instead.
  requireThat(
    git(checkout, ["ls-files", "--others", "--exclude-standard", "-z"]).length === 0,
    "Integration checkout contains untracked source",
  );
  const tree = gitText(checkout, "rev-parse", "HEAD^{tree}");
  const entries = utf8(git(checkout, ["ls-tree", "-r", "-z", tree], 16 * 1024 * 1024))
    .split("\0")
    .filter(Boolean);
  const index = new Map<string, string>();
  for (const entry of utf8(git(checkout, ["ls-files", "--stage", "-z"], 16 * 1024 * 1024))
    .split("\0")
    .filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const [mode, oid, stage] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    requireThat(
      tab >= 0 && stage === "0" && SHA.test(oid) && !index.has(path),
      "Integration index contains unresolved or invalid entries",
    );
    index.set(path, mode + " " + oid);
  }
  requireThat(index.size === entries.length, "Integration index does not match the approved Git tree");
  const paths: string[] = [];
  const hash = createHash("sha256");
  let total = 0;
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    const info = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    requireThat(
      tab >= 0 && (info[0] === "100644" || info[0] === "100755") && info[1] === "blob" && SHA.test(info[2]),
      "Validation does not support symlink or submodule sources",
    );
    requireThat(index.get(path) === info[0] + " " + info[2], "Integration index does not match the approved Git tree");
    const { file, stat } = trackedFile(checkout, path);
    requireThat(
      process.platform === "win32" || !!(stat.mode & 0o100) === (info[0] === "100755"),
      "Working executable mode does not match the approved Git tree",
    );
    const bytes = readBounded(file, MAX_FILE);
    requireThat(sameStat(stat, trackedFile(checkout, path).stat), "Tracked source changed while reading");
    requireThat(
      matchesBlob(bytes, info[2]),
      "Working source does not match the approved Git blob (or reversible CRLF conversion)",
    );
    total += bytes.length;
    requireThat(bytes.length <= MAX_FILE && total <= MAX_SOURCE, "Source snapshot exceeds validation limits");
    paths.push(path);
    hash.update(JSON.stringify([path, info[0], digest(bytes)]));
  }
  return { checkout, repository, gitDir, head, tree, sourceSha256: hash.digest("hex"), paths };
}
function integrationDiff(source: Snapshot, baseline: string): Buffer {
  const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", baseline, source.head, "--"];
  const stats = utf8(git(source.checkout, [...args.slice(0, 1), "--numstat", "-z", ...args.slice(1)], MAX_DIFF));
  requireThat(
    !stats.split("\0").some((line) => line.startsWith("-\t-\t")),
    "Binary integration changes require owner review outside automatic validation",
  );
  const diff = git(source.checkout, [...args.slice(0, 1), "--full-index", ...args.slice(1)], MAX_DIFF);
  utf8(diff);
  return diff;
}
function checkedArgv(argv: string[], source: Snapshot) {
  requireThat(
    Array.isArray(argv) &&
      argv.length > 0 &&
      argv.length <= 128 &&
      argv.every((arg) => typeof arg === "string" && arg.length > 0 && arg.length <= 2048 && !arg.includes("\0")) &&
      JSON.stringify(argv).length <= 12000,
    "A bounded explicit Node command is required",
  );
  const files = argv[0] === "--test" ? argv.slice(1) : [argv[0]];
  requireThat(files.length > 0, "Explicit Node test files are required");
  for (const name of files) {
    const normal = name.replaceAll("\\", "/").replace(/^\.\//, "");
    requireThat(
      !isAbsolute(name) &&
        !normal.startsWith("-") &&
        !normal.split("/").includes("..") &&
        /\.(?:[cm]?js|[cm]?ts)$/.test(normal) &&
        source.paths.includes(normal),
      "Only an explicit tracked Node script or tracked --test files may run",
    );
  }
  // Node treats leading hyphens as options in test mode. No option-bearing names are accepted.
  return [...argv];
}
function safeEvidenceRoot(path: string, source: Snapshot, create = false) {
  const dir = resolve(path);
  requireThat(
    !contains(source.checkout, dir) && !contains(source.repository, dir),
    "Validation evidence must be outside both source and integration worktrees",
  );
  if (create) {
    // Check the resolved ancestor before creating a directory through a junction.
    let parent = dir;
    while (!existsSync(parent)) parent = dirname(parent);
    const actual = join(realpathSync(parent), relative(parent, dir));
    requireThat(
      !contains(source.checkout, actual) && !contains(source.repository, actual),
      "Evidence path resolves inside a checkout",
    );
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const actual = realpathSync(dir);
  requireThat(
    lstatSync(actual).isDirectory() && !contains(source.checkout, actual) && !contains(source.repository, actual),
    "Invalid validation evidence directory",
  );
  return actual;
}
function observeSources(source: Snapshot) {
  const targets = new Map<string, Set<string>>();
  function mark(dir: string, name: string) {
    if (!targets.has(dir)) targets.set(dir, new Set());
    targets.get(dir)!.add(name);
  }
  for (const path of source.paths) {
    let file = join(source.checkout, path);
    while (!samePath(source.checkout, file)) {
      mark(dirname(file), basename(file));
      file = dirname(file);
    }
  }
  // A transient index or HEAD change can be restored before the final scan.
  mark(source.gitDir, "HEAD");
  mark(source.gitDir, "index");
  const watches: FSWatcher[] = [];
  let changed = false;
  try {
    requireThat(targets.size <= 2000, "Too many source directories to watch safely");
    for (const [dir, names] of targets) {
      const monitored = process.platform === "win32" ? new Set([...names].map((n) => n.toLowerCase())) : names;
      const watcher = watch(dir, (_event, file) => {
        const name = file?.toString();
        if (!name || monitored.has(process.platform === "win32" ? name.toLowerCase() : name)) changed = true;
      });
      watcher.on("error", () => {
        changed = true;
      });
      watches.push(watcher);
    }
  } catch (error) {
    for (const watcher of watches) watcher.close();
    throw error;
  }
  return { changed: () => changed, close: () => watches.forEach((w) => w.close()) };
}
function testEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(?:NODE_OPTIONS|NODE_PATH|NODE_TEST_.*|NODE_V8_COVERAGE|NODE_UNIQUE_ID|GIT_.*)$/i.test(name) &&
        !/(?:API[_-]?KEY|AUTH[_-]?TOKEN|API[_-]?TOKEN|ACCESS[_-]?TOKEN|PASSWORD|SECRET|BASE[_-]?URL)/i.test(name),
    ),
  );
}
type Execution = {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  reason?: string;
};
function execute(checkout: string, argv: string[], timeoutMs: number): Promise<Execution> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let reason: string | undefined;
    let ended = false;
    let hard: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(process.execPath, argv, {
      cwd: checkout,
      env: testEnvironment(),
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    function finish(exitCode: number | null, signal: NodeJS.Signals | null) {
      if (ended) return;
      ended = true;
      if (timer) clearTimeout(timer);
      if (hard) clearTimeout(hard);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode, signal, reason });
    }
    function stop(why: string) {
      if (reason) return;
      reason = why;
      if (child.pid) {
        if (process.platform === "win32") {
          const killer = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
          execFile(killer, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 3000 }, () => {});
        } else {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {}
        }
      }
      hard = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        finish(null, null);
      }, 5000);
    }
    function collect(into: Buffer[], chunk: Buffer) {
      const remaining = MAX_OUTPUT - bytes;
      if (remaining > 0) {
        const kept = chunk.subarray(0, remaining);
        into.push(kept);
        bytes += kept.length;
      }
      if (chunk.length > remaining) stop("Validation output limit exceeded; logs are incomplete");
    }
    child.stdout.on("data", (chunk) => collect(stdout, chunk));
    child.stderr.on("data", (chunk) => collect(stderr, chunk));
    child.once("error", (error) => {
      reason = reason ?? "Validation process could not start: " + error.message;
      finish(null, null);
    });
    child.once("close", finish);
    timer = setTimeout(() => stop("Validation timeout"), timeoutMs);
  });
}
function save(file: string, bytes: Buffer) {
  writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
}
function readBounded(file: string, limit: number) {
  const pathStat = lstatSync(file);
  requireThat(unsharedFile(pathStat) && pathStat.size <= limit, "Invalid or shared validation evidence file");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    requireThat(
      unsharedFile(stat) && stat.size <= limit && sameStat(stat, pathStat) && sameStat(stat, lstatSync(file)),
      "Invalid validation evidence file",
    );
    const data = Buffer.alloc(stat.size);
    let pos = 0;
    while (pos < data.length) {
      const got = readSync(fd, data, pos, data.length - pos, pos);
      requireThat(got > 0, "Validation evidence changed while reading");
      pos += got;
    }
    requireThat(
      readSync(fd, Buffer.alloc(1), 0, 1, pos) === 0 &&
        sameStat(stat, fstatSync(fd)) &&
        sameStat(stat, lstatSync(file)),
      "Validation evidence changed while reading",
    );
    return data;
  } finally {
    closeSync(fd);
  }
}
function sameSnapshot(a: Snapshot, b: Snapshot) {
  return (
    samePath(a.checkout, b.checkout) &&
    samePath(a.repository, b.repository) &&
    samePath(a.gitDir, b.gitDir) &&
    a.head === b.head &&
    a.tree === b.tree &&
    a.sourceSha256 === b.sourceSha256
  );
}

// Only the explicitly owner-authorized CLI may call this function. This runs trusted project code with local
// privileges, not a sandbox, and does not attest external systems or ignored dependencies.
export async function runCodeValidation(request: CodeValidationRequest): Promise<CodeValidationRecord> {
  request = { ...request, argv: [...request.argv], forbiddenCheckouts: [...(request.forbiddenCheckouts ?? [])] };
  const timeoutMs = request.timeoutMs ?? 60_000;
  requireThat(
    Number.isSafeInteger(timeoutMs) && timeoutMs >= 10 && timeoutMs <= 600_000,
    "Validation timeout must be between 10ms and 10min",
  );
  const before = snapshot(request);
  const argv = checkedArgv(request.argv, before);
  const diff = integrationDiff(before, request.baseline);
  const base = safeEvidenceRoot(request.evidenceDir, before, true);
  const id = randomUUID();
  const dir = join(base, id);
  mkdirSync(dir, { mode: 0o700 });
  const watcher = observeSources(before);
  const startedAt = new Date().toISOString();
  let result: Execution;
  let reason: string | undefined;
  try {
    result = await execute(before.checkout, argv, timeoutMs);
    reason = result.reason;
    // Give queued filesystem notifications a turn before comparing the tracked content and Git identity.
    await new Promise((r) => setTimeout(r, 30));
    try {
      const after = snapshot(request);
      if (!sameSnapshot(before, after)) reason = reason ?? "Integration source changed during validation";
    } catch {
      reason = reason ?? "Integration source is no longer the approved clean checkout";
    }
    if (watcher.changed()) reason = reason ?? "Integration source changed during validation";
  } finally {
    watcher.close();
  }
  if (!reason && result.exitCode !== 0) reason = "Validation exited unsuccessfully";
  try {
    utf8(result.stdout);
    utf8(result.stderr);
  } catch {
    reason = reason ?? "Validation logs are not complete UTF-8 text";
  }
  const record: CodeValidationRecord = {
    id,
    provenance: PROVENANCE,
    passed: !reason && result.exitCode === 0 && result.signal === null,
    checkout: before.checkout,
    repository: before.repository,
    head: before.head,
    tree: before.tree,
    baseline: request.baseline,
    sourceSha256: before.sourceSha256,
    executable: realpathSync(process.execPath),
    nodeVersion: process.version,
    argv,
    timeoutMs,
    startedAt,
    finishedAt: new Date().toISOString(),
    exitCode: result.exitCode,
    signal: result.signal,
    reason,
    stdout: digest(result.stdout),
    stderr: digest(result.stderr),
    diff: digest(diff),
  };
  save(join(dir, "stdout.log"), result.stdout);
  save(join(dir, "stderr.log"), result.stderr);
  save(join(dir, "integration.diff"), diff);
  save(join(dir, "record.json"), Buffer.from(JSON.stringify(record, null, 2)));
  return record;
}

/** A record ID only has authority if stored by the owner-triggered project operation, never from an agent reply. */
export function verifyCodeValidation(
  evidenceDir: string,
  id: string,
  target: CodeValidationTarget & { argv?: string[] },
): VerifiedCodeValidation | undefined {
  try {
    requireThat(UUID.test(id), "Invalid evidence ID");
    const source = snapshot(target);
    const base = safeEvidenceRoot(evidenceDir, source);
    const dir = join(base, id);
    requireThat(samePath(realpathSync(dir), dir), "Invalid evidence path");
    const record = JSON.parse(utf8(readBounded(join(dir, "record.json"), 64 * 1024))) as CodeValidationRecord;
    requireThat(
      record.id === id &&
        record.provenance === PROVENANCE &&
        record.passed === true &&
        record.exitCode === 0 &&
        record.signal === null &&
        record.reason === undefined &&
        record.head === source.head &&
        record.tree === source.tree &&
        record.baseline === target.baseline &&
        record.sourceSha256 === source.sourceSha256 &&
        samePath(record.checkout, source.checkout) &&
        samePath(record.repository, source.repository) &&
        JSON.stringify(checkedArgv(record.argv, source)) === JSON.stringify(target.argv ?? record.argv),
      "Validation no longer matches its approved source and command",
    );
    const stdout = readBounded(join(dir, "stdout.log"), MAX_OUTPUT);
    const stderr = readBounded(join(dir, "stderr.log"), MAX_OUTPUT);
    const diff = readBounded(join(dir, "integration.diff"), MAX_DIFF);
    for (const [actual, expected] of [
      [stdout, record.stdout],
      [stderr, record.stderr],
      [diff, record.diff],
    ] as const)
      requireThat(
        actual.length === expected.bytes && digest(actual).sha256 === expected.sha256,
        "Validation evidence digest mismatch",
      );
    requireThat(
      stdout.length + stderr.length <= MAX_OUTPUT &&
        digest(integrationDiff(source, target.baseline)).sha256 === record.diff.sha256,
      "Validation integration diff no longer matches",
    );
    return { record, stdout: utf8(stdout), stderr: utf8(stderr), diff: utf8(diff) };
  } catch {
    return undefined;
  }
}

export function renderValidationEvidence(verified: VerifiedCodeValidation): Record<string, string> {
  const { checkout: _checkout, repository: _repository, executable: _executable, argv, ...record } = verified.record;
  // Absolute host locations and non-test arguments stay in the owner-controlled proof, not the model packet.
  const visible = {
    ...record,
    command: argv[0] === "--test" ? ["node", ...argv] : ["node", argv[0]],
    argumentCount: argv.length,
    argvSha256: digest(Buffer.from(JSON.stringify(argv))).sha256,
  };
  return {
    "integration-validation.json": JSON.stringify(visible, null, 2),
    "integration-stdout.log": verified.stdout || "(complete stdout: empty)",
    "integration-stderr.log": verified.stderr || "(complete stderr: empty)",
    "integration.diff": verified.diff || "(no committed baseline-to-HEAD changes)",
  };
}
