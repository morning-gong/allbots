import type { Config } from "./project.ts";

const IDEA_KEY = /^@idea:[1-9]\d{0,15}$/;
const TASK = /^[a-z][a-z0-9-]{0,47}$/;
const SHA = /^[a-f0-9]{64}$/;
const OPTION = /^[a-z0-9][a-z0-9-]{0,79}$/;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const statuses = ["queued", "reviewing", "awaiting-decision", "applied", "dismissed", "noted", "stale", "failed"];

// A narrow structural projection for current and older project snapshots. Raw owner idea text, role chat,
// proposal reports, credentials, runtime memory tokens and unverified model advice are never included.
type IdeaState = {
  config?: Pick<Config, "memorySharing">;
  tasks?: readonly {
    id?: string;
    version?: number;
    route?: string;
    accepted?: unknown;
    cancelled?: boolean;
    paused?: boolean;
  }[];
  attempts?: readonly {
    run: number;
    task: string;
    version: number;
    status: string;
    route: { id: string; use: string };
  }[];
  approvals?: readonly {
    id: number;
    task: string;
    kind: string;
    decision?: string;
    evidence?: unknown;
    options: readonly { id: string }[];
  }[];
  ideas?: readonly {
    key: string;
    request: { mode: string; targetTask?: string; baseVersion?: number };
    status: string;
    targetRun?: number;
    attempt?: unknown;
    receivedAt?: string;
    proposal?: { sha256: string; affected: readonly string[]; advice: { action: string } };
    decision?: unknown;
    automatic?: unknown;
    related?: readonly string[];
  }[];
};

export function isIdeaApproval(approval: { kind: string }) {
  return approval.kind === "idea";
}

/** Only a matching current owner-decision gate produces a copyable hash-bound command. This is a persisted
 * checkpoint, not a claim that a model is presently reachable or has read a suggestion. */
export function projectIdeaProgress(state: IdeaState) {
  return (state.ideas ?? [])
    .filter((idea) => IDEA_KEY.test(idea.key) && statuses.includes(idea.status))
    .map((idea) => {
      const target = idea.request.targetTask;
      const targetTask = typeof target === "string" && TASK.test(target) ? target : undefined;
      const baseVersion = positive(idea.request.baseVersion) ? idea.request.baseVersion : undefined;
      const targetRun = positive(idea.targetRun) ? idea.targetRun : undefined;
      const affected = [...new Set((idea.proposal?.affected ?? []).filter((id) => TASK.test(id)))].sort();
      const proposalSha256 = idea.proposal && SHA.test(idea.proposal.sha256) ? idea.proposal.sha256 : undefined;
      const action =
        idea.proposal && ["add", "revise", "conflict", "none"].includes(idea.proposal.advice.action)
          ? idea.proposal.advice.action
          : undefined;
      const approval =
        idea.status === "awaiting-decision" && proposalSha256
          ? state.approvals?.find(
              (a) =>
                isIdeaApproval(a) &&
                a.task === idea.key &&
                !a.decision &&
                object(a.evidence) &&
                a.evidence.idea === idea.key &&
                a.evidence.sha256 === proposalSha256,
            )
          : undefined;
      const options = (approval?.options ?? [])
        .filter((o) => OPTION.test(o.id))
        .map((o) => ({ id: o.id, command: `idea-decision ${idea.key} ${proposalSha256} ${o.id}` }));
      const current = state.tasks?.find((t) => t.id === targetTask);
      const active = state.attempts?.find(
        (a) =>
          (targetRun === undefined || a.run === targetRun) &&
          a.task === targetTask &&
          a.version === baseVersion &&
          a.status === "reserved" &&
          a.route.id === current?.route,
      );
      const availability =
        idea.request.mode !== "suggestion"
          ? "manager-review"
          : idea.status === "applied" || idea.status === "dismissed"
            ? "closed-checkpoint"
            : idea.status === "stale" || (current && (current.version !== baseVersion || current.cancelled))
              ? "stale-checkpoint"
              : active &&
                  current &&
                  !current.cancelled &&
                  !current.paused &&
                  current.version === baseVersion &&
                  state.config?.memorySharing?.enabled &&
                  ["codex", "claude", "antigravity"].includes(active.route.use)
                ? "eligible-active-read"
                : "safe-checkpoint";
      return {
        key: idea.key,
        status: idea.status,
        mode: idea.request.mode === "suggestion" ? "suggestion" : "manager",
        targetTask,
        baseVersion,
        targetRun,
        attempt: positive(idea.attempt) ? idea.attempt : undefined,
        receivedAt:
          typeof idea.receivedAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(idea.receivedAt)
            ? idea.receivedAt
            : undefined,
        proposalSha256,
        action,
        affected,
        holds: approval ? affected.filter((id) => state.tasks?.some((t) => t.id === id && !t.cancelled)) : [],
        approvalId: approval?.id,
        options,
        decision: typeof idea.decision === "string" && OPTION.test(idea.decision) ? idea.decision : undefined,
        automatic:
          object(idea.automatic) &&
          typeof idea.automatic.task === "string" &&
          TASK.test(idea.automatic.task) &&
          positive(idea.automatic.calls)
            ? { task: idea.automatic.task, calls: idea.automatic.calls }
            : undefined,
        related: (idea.related ?? []).filter((key) => IDEA_KEY.test(key)),
        availability,
        eligibleRun: availability === "eligible-active-read" ? active?.run : undefined,
      };
    });
}

export function pendingIdeaGate(ideas: ReturnType<typeof projectIdeaProgress>) {
  const pending = ideas.filter((idea) => ["queued", "reviewing", "awaiting-decision"].includes(idea.status));
  if (!pending.length) return;
  return {
    status: "waiting-before-final-review-or-acceptance" as const,
    pending: pending.map((idea) => idea.key),
    heldTasks: [...new Set(pending.flatMap((idea) => idea.holds))].sort(),
  };
}

/** Owner-visible project-wide gate, separate from executable task/approval state. No paths or raw payloads. */
export function nextProjectActions(
  state: IdeaState & {
    status: string;
    config?: Pick<Config, "sourceReview" | "memorySharing">;
    codeValidation?: unknown;
  },
) {
  const ideas = projectIdeaProgress(state);
  const actions: {
    kind: "owner-code-validation" | "owner-idea-decision";
    title: string;
    detail: string;
    command: string;
  }[] = [];
  if (
    state.config?.sourceReview &&
    !pendingIdeaGate(ideas) &&
    state.status !== "accepted" &&
    state.tasks?.length &&
    state.tasks.every((t) => !!t.accepted && !t.cancelled) &&
    !state.codeValidation
  ) {
    actions.push({
      kind: "owner-code-validation" as const,
      title: "等待你完成联合验证",
      detail:
        "编码任务已完成，独立复核尚未启动。请在本机检查并组合独立 Git 候选，运行经你明确授权的联合 Node 测试。等待期间可以向经理提问（仍按预算记账）。",
      command: "agent-autoloop project code-validate <项目> <owner-test-request.json>",
    });
  }
  let decisionCharacters = 0;
  for (const idea of ideas.filter((item) => item.options.length).slice(0, 6)) {
    const command = idea.options.map((option) => option.command).join("\n");
    // Keep an entire choice group together. Progress mail is bounded; never present a chopped SHA as a command.
    if (decisionCharacters + command.length > 4500) break;
    decisionCharacters += command.length;
    const kind = idea.action === "add" ? "新增任务" : idea.action === "revise" ? "修订任务" : "冲突备选方案";
    actions.push({
      kind: "owner-idea-decision",
      title: `待你决定 ${idea.key}`,
      detail: `待确认：${kind}，仅涉及 ${idea.affected.join("、") || "独立新增"}。邮件只显示安全摘要；采纳前请在本机查看完整方案。adopt 为采纳，dismiss 为关闭；冲突选项按完整方案编号选择。仅复制一个口令回复，旧哈希不得复用。`,
      command,
    });
  }
  return actions;
}
