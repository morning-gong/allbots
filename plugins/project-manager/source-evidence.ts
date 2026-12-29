// Capture committed, staged and working content independently of model receipts. Never execute a Git filter/diff driver.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { gitLocationVariable, registeredWorktree, worktreeLocation } from "../../worker/worktree.ts";
import type { ProjectWorkspace } from "./project-workspace.ts";

// Hard limits are explicit blockers, never silently clipped. Ignored files are intentionally outside Git source review.
const PATHS = 12_000;
const SCAN = 64 * 1024 * 1024;
const FILE = 256 * 1024;
const EVIDENCE = 2 * 1024 * 1024;
const LIST = 4 * 1024 * 1024;
const CHANGES = 250;
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const text = (data: Buffer) => decoder.decode(data);
const modeOK = (mode: string) => mode === "100644" || mode === "100755";
type Identity = { run: number; task: string; version: number };
type Blob = { mode: string; sha256: string; bytes: number; text: string };
type Ref = { mode: string; oid: string };
type Working = Ref & { content: Buffer };
type Phase = "committed" | "staged" | "working" | "overall";
type Delta = "unchanged" | "added" | "modified" | "deleted";
export type SourceChange = {
  path: string;
  status: Record<Phase, Delta>;
  base: Blob | null;
  head: Blob | null;
  index: Blob | null;
  working: Blob | null;
};
export type SourceEvidence = Identity & {
  branch: string;
  base: string;
  head: string;
  changes: SourceChange[];
  renames: { phase: Phase; from: string; to: string; kind: "exact-content" }[];
  sha256: string;
};

const fail = (reason: string): never => {
  throw new Error("Source evidence blocked: " + reason);
};
const git = (cwd: string, ...args: string[]) => gitInput(cwd, args);
function gitInput(cwd: string, args: string[], input?: string) {
  return execFileSync(
    "git",
    [
      "--no-optional-locks",
      "--no-replace-objects",
      "-C",
      cwd,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    {
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      input,
      timeout: 15_000,
      maxBuffer: LIST,
      windowsHide: true,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !gitLocationVariable(k))),
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
}
const records = (body: Buffer) => {
  const value = text(body);
  if (!value) return [];
  if (!value.endsWith("\0")) fail("incomplete Git record list");
  return value.slice(0, -1).split("\0");
};
function checkPath(path: string) {
  if (
    !path ||
    path.length > 512 ||
    /[\\:\x00-\x1f\x7f]/.test(path) ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part.toLowerCase() === ".git" ||
          (process.platform === "win32" &&
            (/[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))),
      )
  )
    fail("unsafe Git source path");
  return path;
}
function refs(cwd: string, kind: "tree" | "index", tree?: string) {
  const result = new Map<string, Ref>();
  const output =
    kind === "tree" ? git(cwd, "ls-tree", "-r", "--full-tree", "-z", tree!) : git(cwd, "ls-files", "--stage", "-z");
  for (const record of records(output)) {
    const tab = record.indexOf("\t");
    if (tab < 0) fail("malformed Git entry");
    const [mode, a, b] = record.slice(0, tab).split(" ");
    const path = checkPath(record.slice(tab + 1));
    const oid = kind === "tree" ? b : a;
    if (!modeOK(mode) || (kind === "tree" ? a !== "blob" : b !== "0"))
      fail("symbolic link, submodule or conflicted index entry: " + path);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) || result.has(path)) fail("ambiguous Git entry");
    result.set(path, { mode, oid });
    if (result.size > PATHS) fail("source path limit exceeded");
  }
  return result;
}
const equal = (a?: Ref, b?: Ref) => a?.oid === b?.oid && a?.mode === b?.mode;
const delta = (a?: Ref, b?: Ref): Delta => (equal(a, b) ? "unchanged" : !a ? "added" : !b ? "deleted" : "modified");
const regular = (st: ReturnType<typeof lstatSync>) => !!st?.isFile() && !st.isSymbolicLink() && st.nlink === 1;
function sameStat(a: ReturnType<typeof lstatSync>, b: ReturnType<typeof lstatSync>) {
  return (
    !!a &&
    !!b &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.nlink === b.nlink
  );
}

// Traverse only Git-declared paths under this verified checkout (including every nonignored untracked path),
// never recursively follow a model-provided path, link, reparse point, or device.
function safeFile(cwd: string, path: string) {
  let at = cwd;
  const parts = path.split("/");
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const s = lstatSync(at, { throwIfNoEntry: false });
    if (!s) return;
    if (s.isSymbolicLink()) fail("symbolic link in " + path);
    if (i === parts.length - 1) {
      if (!regular(s)) fail("nonregular or hard-linked source " + path);
      const actual = relative(cwd, realpathSync(at));
      const wanted = parts.join(sep);
      if (process.platform === "win32" ? actual.toLowerCase() !== wanted.toLowerCase() : actual !== wanted)
        fail("escaped source path " + path);
      return { at, stat: s };
    }
    if (!s.isDirectory()) fail("non-directory source ancestor: " + path);
  }
}

function readWorking(cwd: string, path: string, limit: number) {
  const located = safeFile(cwd, path);
  if (!located) return;
  const { at, stat } = located;
  if (stat.size > limit) fail("source scan byte limit exceeded: " + path);
  const fd = openSync(at, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!regular(opened) || !sameStat(stat, opened) || !sameStat(stat, safeFile(cwd, path)?.stat as typeof stat))
      fail("source changed before reading: " + path);
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const got = readSync(fd, data, offset, data.length - offset, null);
      if (!got) fail("source changed while reading: " + path);
      offset += got;
    }
    if (
      readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0 ||
      !sameStat(stat, fstatSync(fd)) ||
      !sameStat(stat, safeFile(cwd, path)?.stat as typeof stat)
    )
      fail("source changed while reading: " + path);
    return { data, mode: stat.mode & 0o111 ? "100755" : "100644" };
  } finally {
    closeSync(fd);
  }
}
function sourceText(content: Buffer, path: string) {
  if (content.length > FILE) fail("changed source file byte limit exceeded: " + path);
  try {
    const body = text(content);
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body)) return body;
  } catch {}
  return fail("binary or non-UTF-8 changed source: " + path);
}

function snapshot(root: string, workspace: ProjectWorkspace, attempt: Identity): SourceEvidence {
  const deadline = Date.now() + 60_000;
  const withinTime = () => {
    if (Date.now() > deadline) fail("source capture time limit exceeded");
  };
  const runDir = join(root, "runs", attempt.run + "-1");
  const cwd = registeredWorktree(workspace.repository, runDir, workspace.base);
  const { branch } = worktreeLocation(runDir);
  const head = text(git(cwd, "rev-parse", "HEAD")).trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) fail("invalid HEAD");
  const basis = refs(cwd, "tree", workspace.base);
  const committed = refs(cwd, "tree", head);
  const index = refs(cwd, "index");
  if (records(git(cwd, "ls-files", "-t", "-z")).some((v) => v.startsWith("S ")))
    fail("sparse checkout cannot be reviewed");
  const untracked = records(git(cwd, "ls-files", "--others", "--exclude-standard", "-z")).map(checkPath);
  const working = new Map<string, Working>();
  const workPaths = [...new Set([...index.keys(), ...untracked])];
  const paths = [...new Set([...basis.keys(), ...committed.keys(), ...workPaths])].sort();
  if (paths.length > PATHS) fail("source path limit exceeded");
  if (process.platform === "win32" && new Set(workPaths.map((v) => v.toLowerCase())).size !== workPaths.length)
    fail("ambiguous case-insensitive source paths");
  let scanned = 0;
  for (const path of workPaths) {
    withinTime();
    const file = readWorking(cwd, path, SCAN - scanned);
    if (!file) continue;
    scanned += file.data.length;
    const oid = createHash(head.length === 40 ? "sha1" : "sha256")
      .update("blob " + file.data.length + "\0")
      .update(file.data)
      .digest("hex");
    const mode = process.platform === "win32" ? (index.get(path)?.mode ?? "100644") : file.mode;
    working.set(path, { oid, mode, content: file.data });
  }
  const modified = paths.filter((path) => {
    const b = basis.get(path),
      h = committed.get(path),
      i = index.get(path),
      w = working.get(path);
    return !equal(b, h) || !equal(h, i) || !equal(i, w);
  });
  if (modified.length > CHANGES) fail("changed source path limit exceeded");
  const objects = [
    ...new Set(
      modified.flatMap((p) => [basis.get(p), committed.get(p), index.get(p)].flatMap((r) => (r ? [r.oid] : []))),
    ),
  ];
  const cached = new Map<string, Buffer>();
  if (objects.length) {
    // Batch object metadata and exact content separately; refuse oversized objects before requesting their bytes.
    const request = objects.join("\n") + "\n";
    const checked = text(gitInput(cwd, ["cat-file", "--batch-check"], request))
      .trim()
      .split("\n");
    if (checked.length !== objects.length) fail("incomplete Git blob metadata");
    let expected = 0;
    const sizes = checked.map((line, i) => {
      const [oid, kind, sizeText] = line.trim().split(" ");
      const size = Number(sizeText);
      if (oid !== objects[i] || kind !== "blob" || !Number.isSafeInteger(size) || size < 0 || size > FILE)
        fail("changed blob byte limit or type mismatch");
      expected += size;
      if (expected > EVIDENCE || scanned + expected > SCAN) fail("review evidence byte limit exceeded");
      return size;
    });
    withinTime();
    const batch = gitInput(cwd, ["cat-file", "--batch"], request);
    let offset = 0;
    for (const [i, oid] of objects.entries()) {
      const end = batch.indexOf(10, offset);
      if (end < 0 || text(batch.subarray(offset, end)).trim() !== oid + " blob " + sizes[i])
        fail("malformed Git blob stream");
      const body = batch.subarray(end + 1, end + 1 + sizes[i]);
      offset = end + 2 + sizes[i];
      if (
        body.length !== sizes[i] ||
        batch[offset - 1] !== 10 ||
        createHash(oid.length === 40 ? "sha1" : "sha256")
          .update("blob " + body.length + "\0")
          .update(body)
          .digest("hex") !== oid
      )
        fail("Git object hash mismatch");
      cached.set(oid, body);
    }
    if (offset !== batch.length) fail("unexpected Git blob stream data");
  }
  const blob = (path: string, ref?: Ref, bytes?: Buffer): Blob | null => {
    if (!ref) return null;
    const body = bytes ?? cached.get(ref.oid) ?? fail("missing changed blob");
    return { mode: ref.mode, sha256: sha(body), bytes: body.length, text: sourceText(body, path) };
  };
  const changes: SourceChange[] = [];
  let evidenceBytes = 0;
  for (const path of modified) {
    withinTime();
    const b = basis.get(path),
      h = committed.get(path),
      i = index.get(path),
      w = working.get(path);
    const status = { committed: delta(b, h), staged: delta(h, i), working: delta(i, w), overall: delta(b, w) };
    if (Object.values(status).every((d) => d === "unchanged")) continue;
    const change = {
      path,
      status,
      base: blob(path, b),
      head: blob(path, h),
      index: blob(path, i),
      working: blob(path, w, w?.content),
    };
    evidenceBytes += Buffer.byteLength(JSON.stringify(change));
    if (evidenceBytes > EVIDENCE) fail("review evidence byte limit exceeded");
    changes.push(change);
  }
  // Git rename identity is not stored. Pair only unambiguous exact-content delete/add candidates;
  // a modified/ambiguous rename remains a complete delete and addition, never hidden by a heuristic.
  const renames: SourceEvidence["renames"] = [];
  for (const phase of ["committed", "staged", "working", "overall"] as const) {
    const before = phase === "committed" || phase === "overall" ? "base" : phase === "staged" ? "head" : "index";
    const after = phase === "committed" ? "head" : phase === "staged" ? "index" : "working";
    const groups = new Map<string, { from: string[]; to: string[] }>();
    for (const c of changes) {
      const direction = c.status[phase] === "deleted" ? "from" : c.status[phase] === "added" ? "to" : undefined;
      if (!direction) continue;
      const hash = (direction === "from" ? c[before] : c[after])!.sha256;
      const group = groups.get(hash) ?? { from: [], to: [] };
      group[direction].push(c.path);
      groups.set(hash, group);
    }
    for (const g of groups.values())
      if (g.from.length === 1 && g.to.length === 1)
        renames.push({ phase, from: g.from[0], to: g.to[0], kind: "exact-content" });
  }
  const value = {
    run: attempt.run,
    task: attempt.task,
    version: attempt.version,
    branch,
    base: workspace.base,
    head,
    changes,
    renames,
  };
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > EVIDENCE) fail("review evidence byte limit exceeded");
  return { ...value, sha256: sha(body) };
}

export function captureSourceEvidence(root: string, workspace: ProjectWorkspace, attempt: Identity): SourceEvidence {
  if (
    !Number.isSafeInteger(attempt.run) ||
    attempt.run < 1 ||
    !Number.isSafeInteger(attempt.version) ||
    attempt.version < 1 ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(attempt.task) ||
    !workspace.tasks.includes(attempt.task)
  )
    fail("attempt is not an authorized coding task");
  // Two independent captures detect changes to HEAD, the index, worktree bytes and file membership during review.
  // Like Git itself this is not an atomic filesystem snapshot or a sandbox for adversarial processes.
  const first = snapshot(root, workspace, attempt);
  if (snapshot(root, workspace, attempt).sha256 !== first.sha256) fail("source changed during capture");
  return first;
}

export function verifySourceEvidence(
  root: string,
  workspace: ProjectWorkspace,
  attempt: Identity,
  expectedSha256: string,
) {
  try {
    return captureSourceEvidence(root, workspace, attempt).sha256 === expectedSha256;
  } catch {
    return false;
  }
}

// Logical evidence keys only (never paths to write). Contents preserve literal newlines and tabs for exact reviewer quotes.
export function sourceReviewFiles(evidence: SourceEvidence): Record<string, string> {
  const prefix = "@source/run-" + evidence.run;
  const summary = [
    "Source evidence for " + evidence.task + " v" + evidence.version,
    "Base: " + evidence.base,
    "HEAD: " + evidence.head,
    "Branch: " + evidence.branch,
    "SHA256: " + evidence.sha256,
    evidence.changes.length
      ? "Changes: " + evidence.changes.length
      : "No source changes relative to the pinned base, HEAD or index.",
    "Nonignored untracked files included. Ignored files excluded. Modified/ambiguous renames remain complete delete/add entries.",
    "Working content is raw disk UTF-8; line-ending-only differences are reported, not normalized.",
    ...evidence.renames.map((r) => r.phase + " exact-content rename: " + r.from + " -> " + r.to),
  ].join("\n");
  const sections = evidence.changes.map(
    (c, n) =>
      [
        prefix + "/change-" + (n + 1),
        [
          c.path,
          JSON.stringify(c.status),
          ...(["base", "head", "index", "working"] as const).flatMap((label) => {
            const v = c[label];
            return v
              ? [label + " (" + v.mode + ", " + v.bytes + " bytes, SHA256 " + v.sha256 + ")", v.text]
              : [label + ": absent"];
          }),
        ].join("\n"),
      ] as const,
  );
  return Object.fromEntries([[prefix, summary], ...sections]);
}
