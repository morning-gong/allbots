import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { privateDirectory } from "../../host/files.ts";
import { Project, type Config } from "./project.ts";

const questions = [
  {
    id: "goal",
    question: "要交付什么、给谁用？有哪些输入和范围？",
    recommendation: "列出实际交付物、已有资料和明确的范围边界。",
  },
  {
    id: "acceptance",
    question: "怎么判定每项交付过关？哪些需要你亲自判断？",
    recommendation: "给出可验证的条件和失败示例，主观判断单独确认。",
  },
  {
    id: "manager",
    question: "哪个 App 和模型任经理，允许使用哪些 App？",
    recommendation: "从核验过的路线选一个。只能确认默认模型时，按 App 默认模型确认。",
  },
  {
    id: "budget",
    question: "每个订阅池最多调用几次？是否预留经理复核？",
    recommendation: "按共享池核对规划、执行、可能返工和复核。额外付费 API 预算为零。",
  },
];
type Answer = { text: string; at: string };
type Change = { field: string; before?: unknown; after?: unknown };
type Draft = {
  entry: string;
  createdAt: string;
  answers?: Record<string, Answer>;
  dirty?: boolean;
  answerVersion?: number;
  proposal?: { revision: string; config: Config; changes: Change[]; answers?: Record<string, string> };
};
const file = (root: string) => join(root, "intake.json");

export function readDraft(root: string): Draft | undefined {
  if (!existsSync(file(root))) return;
  return JSON.parse(readFileSync(file(root), "utf8"));
}

export function startDraft(root: string, entry: string) {
  if (existsSync(join(root, "project.db"))) throw new Error("项目已启动，请查看 status");
  const existing = readDraft(root);
  if (existing) {
    if (entry !== existing.entry) throw new Error("继续草稿时请使用原发起入口");
    return draftStatus(existing);
  }
  if (existsSync(join(root, "goal-intake.json"))) throw new Error("Goal authorization already exists");
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(entry ?? "")) throw new Error("请指定发起入口");
  privateDirectory(root);
  return withIntakeLock(root, () => {
    if (existsSync(join(root, "goal-intake.json"))) throw new Error("Goal authorization already exists");
    if (existsSync(join(root, "project.db"))) throw new Error("项目已启动，请查看 status");
    const concurrent = readDraft(root);
    if (concurrent) {
      if (concurrent.entry !== entry) throw new Error("继续草稿时请使用原发起入口");
      return draftStatus(concurrent);
    }
    const draft = { entry, createdAt: new Date().toISOString() };
    writeFileSync(file(root), JSON.stringify(draft), { mode: 0o600, flag: "wx" });
    return draftStatus(draft);
  });
}

export function draftStatus(draft: Draft) {
  const answers = draft.answers ?? {};
  const pending = questions.filter((item) => !Object.hasOwn(answers, item.id));
  if (draft.proposal && !draft.dirty)
    return {
      status: "awaiting-confirmation",
      entry: draft.entry,
      revision: draft.proposal.revision,
      changes: draft.proposal.changes ?? differences({}, draft.proposal.config),
    };
  return {
    status: pending.length ? "awaiting-answers" : "awaiting-preparation",
    entry: draft.entry,
    answers,
    questions: pending,
  };
}

function save(root: string, draft: Draft) {
  const temp = `${file(root)}.${randomUUID()}`;
  writeFileSync(temp, JSON.stringify(draft), { mode: 0o600, flag: "wx" });
  renameSync(temp, file(root));
  return draftStatus(draft);
}

export function answerDraft(root: string, draft: Draft, id: string, text: string) {
  if (!questions.some((item) => item.id === id) || typeof text !== "string" || !text.trim() || text.length > 8000)
    throw new Error("请填写有效问答项，答案需为 1 至 8000 字符");
  if (draft.answers?.[id]?.text === text) return draftStatus(draft);
  return save(root, {
    ...draft,
    dirty: true,
    answerVersion: (draft.answerVersion ?? 0) + 1,
    answers: { ...draft.answers, [id]: { text, at: new Date().toISOString() } },
  });
}

function differences(before: unknown, after: unknown, field = ""): Change[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (before && after && typeof before === "object" && typeof after === "object") {
    const keyed = (value: object) =>
      Array.isArray(value) ? Object.fromEntries(value.map((item, i) => [item?.id ?? item?.name ?? i, item])) : value;
    const a = keyed(before) as Record<string, unknown>;
    const b = keyed(after) as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
      differences(a[key], b[key], field ? `${field}.${key}` : key),
    );
  }
  return [{ field, before, after }];
}

export function prepare(root: string, draft: Draft, config: Config) {
  if (existsSync(join(root, "goal-intake.json"))) throw new Error("Goal draft must use goal-plan and confirm");
  Project.validate(config);
  if (!config.entries.includes(draft.entry)) throw new Error("方案须包含草稿的发起入口");
  const pending = questions.filter((item) => !draft.answers?.[item.id]);
  if (pending.length) throw new Error(`先逐项保存答案：${pending.map((item) => item.id).join("、")}`);
  const revision = createHash("sha256")
    .update(JSON.stringify([config, draft.answers, draft.answerVersion ?? 0]))
    .digest("hex");
  if (draft.proposal?.revision === revision && !draft.dirty) return draftStatus(draft);
  const answers = Object.fromEntries(Object.entries(draft.answers ?? {}).map(([id, answer]) => [id, answer.text]));
  const changes = [
    ...differences(draft.proposal?.config ?? {}, config),
    ...differences(draft.proposal?.answers ?? {}, answers, "answers"),
  ];
  return save(root, { ...draft, dirty: false, proposal: { revision, config, changes, answers } });
}

/** Hash all four answers and the version; a changed then reverted answer must not revive an old authorization. */
export function questionnaire(draft: Draft) {
  const answers = draft.answers ?? {};
  const pending = questions.filter((q) => !answers[q.id]);
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        draft.entry,
        draft.createdAt,
        draft.answerVersion ?? 0,
        questions.map((q) => [q.id, answers[q.id] ?? null]),
      ]),
    )
    .digest("hex");
  return {
    entry: draft.entry,
    revision,
    pending,
    answers: Object.fromEntries(questions.flatMap((q) => (answers[q.id] ? [[q.id, answers[q.id].text]] : []))),
  };
}

export function draftRevision(draft?: Draft) {
  return draft?.dirty ? undefined : draft?.proposal;
}

export function withIntakeLock<T>(root: string, action: () => T): T {
  const lock = new DatabaseSync(join(root, "intake-lock.db"));
  try {
    lock.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
    return action();
  } finally {
    lock.close();
  }
}
