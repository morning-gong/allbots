// Structured packets keep upstream results, decisions and failures small enough to pass across model turns.

export const HANDOFF_LIMIT = 8000;
export const EXCERPT_LIMIT = 1200;
export const NOTE_LIMIT = 500;

export type IncidentKind =
  | "adapter-error"
  | "timeout"
  | "invalid-output"
  | "acceptance-failed"
  | "blocked"
  | "dependency"
  | "permission"
  | "environment"
  | "budget"
  | "unknown";

export type FileDigest = {
  name: string;
  bytes: number;
  excerpt: string;
  truncated: boolean;
  check: "passed" | "failed" | "missing";
};

const words = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function clip(value: unknown, max = NOTE_LIMIT) {
  const raw = typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
  const text = raw.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function digestFile(
  name: string,
  text: unknown,
  check: FileDigest["check"],
  excerptLimit = EXCERPT_LIMIT,
): FileDigest {
  const body = typeof text === "string" ? text : "";
  return {
    name,
    bytes: Buffer.byteLength(body, "utf8"),
    excerpt: body.length > excerptLimit ? `${body.slice(0, excerptLimit - 1)}…` : body,
    truncated: body.length > excerptLimit,
    check: body ? check : "missing",
  };
}

export function compactPacket(value: unknown, limit = HANDOFF_LIMIT) {
  const shrink = (excerptLimit: number, dropExcerpts: boolean) => {
    const walk = (item: unknown): unknown => {
      if (Array.isArray(item)) return item.map(walk);
      if (!object(item)) return item;
      const next: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(item)) {
        if (key === "excerpt" && typeof entry === "string") {
          next[key] = dropExcerpts ? "" : clip(entry, excerptLimit);
          if (dropExcerpts) next.truncated = true;
        } else next[key] = walk(entry);
      }
      return next;
    };
    return walk(value);
  };
  const clipStrings = (item: unknown, max: number): unknown => {
    if (typeof item === "string") return item.length > max ? `${item.slice(0, max - 1)}…` : item;
    if (Array.isArray(item)) return item.map((entry) => clipStrings(entry, max));
    if (!object(item)) return item;
    return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, clipStrings(entry, max)]));
  };
  let packet = value;
  let encoded = JSON.stringify(packet);
  if (encoded.length <= limit) return packet;
  packet = shrink(240, false);
  encoded = JSON.stringify(packet);
  if (encoded.length <= limit) return packet;
  packet = shrink(0, true);
  encoded = JSON.stringify(packet);
  if (encoded.length <= limit) return packet;
  packet = clipStrings(packet, 160);
  encoded = JSON.stringify(packet);
  if (encoded.length <= limit) return packet;
  return { truncated: true, summary: clip(encoded, limit - 40) };
}

export function extractPayload(text?: string): unknown {
  if (!text) return;
  const trimmed = text.trim().replace(/^\uFEFF/, "");
  const candidates = [trimmed];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/i.exec(trimmed);
  if (fenced) candidates.push(fenced[1].trim());
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate.replace(/^```(?:json)?\s*\n|\n```$/g, ""));
    } catch {}
  }
}

export function classifyFailure(input: { error?: string; report?: string; payload?: unknown; outcome?: string }): {
  kind: IncidentKind;
  error: string;
  tried: string;
  suggest: string;
} {
  const payload = object(input.payload) ? input.payload : {};
  const report = words(input.report) ? input.report : words(payload.report) ? payload.report : "";
  const error = clip(input.error || report || "执行未通过", NOTE_LIMIT);
  const declared = words(payload.kind) ? payload.kind : "";
  const haystack = `${input.error ?? ""} ${report} ${declared}`.toLowerCase();
  const declaredKinds = [
    "adapter-error",
    "timeout",
    "invalid-output",
    "acceptance-failed",
    "blocked",
    "dependency",
    "permission",
    "environment",
  ] as const;
  const declaredKind = declaredKinds.includes(declared as (typeof declaredKinds)[number])
    ? (declared as (typeof declaredKinds)[number])
    : undefined;
  let kind: IncidentKind = "acceptance-failed";
  if (declaredKind) kind = declaredKind;
  else if (payload.blocked === true) kind = "blocked";
  else if (/permission|权限|access denied|eacces|forbidden/.test(haystack)) kind = "permission";
  else if (/enoent|not found|找不到|未安装|login|登录|环境/.test(haystack)) kind = "environment";
  else if (/dependency|依赖/.test(haystack)) kind = "dependency";
  else if ((input.error ?? "").includes("超过") && (input.error ?? "").includes("分钟")) kind = "timeout";
  else if (input.outcome && input.outcome !== "done") kind = "adapter-error";
  else if (!input.payload) kind = "invalid-output";
  const tried = clip(words(payload.tried) ? payload.tried : "已启动登记路线并回收终态回执", NOTE_LIMIT);
  const suggest = clip(
    words(payload.suggest)
      ? payload.suggest
      : kind === "timeout"
        ? "核对原会话是否仍在运行，必要时改派或缩小任务"
        : kind === "permission" || kind === "environment"
          ? "先恢复权限、登录或依赖，再决定重试或改派"
          : "根据失败证据重试、改派其他允许路线，或提交负责人",
    NOTE_LIMIT,
  );
  return { kind, error, tried, suggest };
}

export type UpstreamSummary = {
  id: string;
  version: number;
  route?: string;
  reason?: string;
  accepted: boolean;
  report?: string;
  files: FileDigest[];
};

export function executorPacket(input: {
  taskInput: string;
  dependencies: Record<string, Record<string, string> | undefined>;
  reuse?: Record<string, string>;
  previous?: Record<string, string>;
  upstream: UpstreamSummary[];
  plan?: { report?: string; assignments: { id: string; route?: string; reason?: string }[] };
  preserveFull?: boolean;
}) {
  // Real model routes stage large inputs or send the complete packet via stdin.
  // Never truncate primary evidence before that transport gets a chance to preserve it.
  if (input.preserveFull) {
    const { taskInput, preserveFull: _, ...rest } = input;
    return { input: taskInput, ...rest };
  }
  const clipFiles = (files: Record<string, string> | undefined, max: number) =>
    Object.fromEntries(
      Object.entries(files ?? {}).map(([name, text]) => [
        name,
        text.length > max ? `${text.slice(0, max - 1)}…` : text,
      ]),
    );
  const dependencies = Object.fromEntries(
    Object.entries(input.dependencies).map(([id, files]) => [id, clipFiles(files, HANDOFF_LIMIT)]),
  );
  let packet = compactPacket({
    input: input.taskInput,
    dependencies,
    reuse: input.reuse,
    previous: input.previous,
    upstream: input.upstream,
    plan: input.plan,
  });
  if (JSON.stringify(packet).length > HANDOFF_LIMIT || (packet as { truncated?: boolean }).truncated) {
    packet = compactPacket({
      input: input.taskInput,
      dependencies: Object.fromEntries(
        Object.entries(input.dependencies).map(([id, files]) => [id, clipFiles(files, EXCERPT_LIMIT)]),
      ),
      reuse: input.reuse,
      previous: input.previous,
      upstream: input.upstream,
      plan: input.plan,
    });
  }
  return packet;
}

export function reviewPacket(input: {
  artifacts: Record<string, string>;
  tasks: UpstreamSummary[];
  plan?: { report?: string };
  incidents?: unknown[];
  preserveFull?: boolean;
}) {
  if (input.preserveFull) {
    const { preserveFull: _, ...packet } = input;
    return packet;
  }
  return compactPacket({
    artifacts: Object.fromEntries(
      Object.entries(input.artifacts).map(([name, text]) => [
        name,
        text.length > HANDOFF_LIMIT ? `${text.slice(0, HANDOFF_LIMIT - 1)}…` : text,
      ]),
    ),
    tasks: input.tasks,
    plan: input.plan,
    incidents: input.incidents ?? [],
  });
}

export function reviewArtifacts(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!object(parsed)) return {};
    const source = object(parsed.artifacts) ? parsed.artifacts : parsed;
    return Object.fromEntries(
      Object.entries(source).flatMap(([name, content]) => (typeof content === "string" ? [[name, content]] : [])),
    );
  } catch {
    return {};
  }
}
