import type { Config } from "./project.ts";

const IDEA_KEY = /^@idea:[1-9]\d{0,15}$/;
const TASK = /^[a-z][a-z0-9-]{0,47}$/;
const SHA = /^[a-f0-9]{64}$/;
const OPTION = /^[a-z0-9][a-z0-9-]{0,79}$/;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const statuses = ["queued", "reviewing", "awaiting-decision", "applied", "dismissed", "noted", "stale", "failed"];
const localCodingCommand = "agent-autoloop project idea-code-adopt <项目> <owner-request.json>";
type CodingOwnerRequest = { id: string; key: string; sha256: string; acknowledgePinnedWorkspace: true };
type IdeaProgressOption =
  | { id: string; command: string }
  | { id: "adopt-code"; channel: "local"; command: string; request: CodingOwnerRequest };

// A model cannot assign or increase the owner's priority through its advice.
function priorityOf(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10 ? value : 0;
}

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
    request: { mode: string; targetTask?: string; baseVersion?: number; priority?: number };
    status: string;
    targetRun?: number;
    attempt?: unknown;
    receivedAt?: string;
    proposal?: { sha256: string; affected: readonly string[]; advice: { action: string; coding?: boolean } };
    decision?: unknown;
    automatic?: unknown;
    related?: readonly string[];
  }[];
};

export function isIdeaApproval(approval: { kind: string }) {
  return approval.kind === "idea";
}

export function isCodingIdea(idea: { proposal?: { advice: { action: string; coding?: boolean } } }) {
  return idea.proposal?.advice.action === "add" && idea.proposal.advice.coding === true;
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
      const coding = isCodingIdea(idea);
      const matches =
        idea.status === "awaiting-decision" && proposalSha256
          ? state.approvals?.filter(
              (a) =>
                isIdeaApproval(a) &&
                a.task === idea.key &&
                !a.decision &&
                object(a.evidence) &&
                a.evidence.idea === idea.key &&
                a.evidence.sha256 === proposalSha256,
            )
          : undefined;
      // Ambiguous or stale approval metadata never yields a copyable authorization.
      const approval = matches?.length === 1 ? matches[0] : undefined;
      const options: IdeaProgressOption[] = [];
      for (const o of approval?.options ?? []) {
        if (!OPTION.test(o.id) || approval?.options.filter((other) => other.id === o.id).length !== 1) continue;
        if (o.id === "adopt-code") {
          if (coding && proposalSha256)
            options.push({
              id: "adopt-code",
              channel: "local",
              command: localCodingCommand,
              request: {
                id: `idea-code-adopt-${idea.key.slice(6)}-${proposalSha256}`,
                key: idea.key,
                sha256: proposalSha256,
                acknowledgePinnedWorkspace: true,
              },
            });
          continue;
        }
        // A coding grant cannot be issued through even an apparently valid generic or remote option.
        if (coding && o.id !== "dismiss") continue;
        options.push({ id: o.id, command: `idea-decision ${idea.key} ${proposalSha256} ${o.id}` });
      }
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
        priority: priorityOf(idea.request.priority),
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
        ...(coding && { coding: true as const }),
        affected,
        holds: approval ? affected.filter((id) => state.tasks?.some((t) => t.id === id && !t.cancelled)) : [],
        approvalId: approval?.id,
        options,
        decision: typeof idea.decision === "string" && OPTION.test(idea.decision) ? idea.decision : undefined,
        automatic:
          !coding &&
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
    kind: "owner-code-validation" | "owner-idea-decision" | "owner-idea-code-adoption";
    title: string;
    detail: string;
    command: string;
    request?: CodingOwnerRequest;
    dismissCommand?: string;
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
  for (const idea of ideas
    .filter((item) => item.options.length)
    .sort((a, b) => b.priority - a.priority)
    .slice(0, 6)) {
    const local = idea.options.find((option) => "channel" in option && option.channel === "local");
    const dismiss = idea.options.find((option) => option.id === "dismiss");
    const command = idea.options.map((option) => option.command).join("\n");
    // Keep an entire choice group together. Progress mail is bounded; never present a chopped SHA as a command.
    const size = command.length + (local && "request" in local ? JSON.stringify(local.request).length : 0);
    if (decisionCharacters + size > 4500) break;
    decisionCharacters += size;
    if (idea.coding && local && "request" in local) {
      actions.push({
        kind: "owner-idea-code-adoption",
        title: `待你在本机确认编码新增 ${idea.key}`,
        detail: `优先级 ${idea.priority}。新增编码任务需要负责人在原已固定仓库工作区内单独授权，不能通过 Gmail、普通意图决定或自动新增采纳。请先在本机查看并审核完整提案、路线、预算与权限；确认后仅在本机运行以下命令，使用相应 JSON。若不采纳，可回复完整 dismiss 口令。`,
        command: local.command,
        request: local.request,
        dismissCommand: dismiss?.command,
      });
      continue;
    }
    const kind = idea.action === "add" ? "新增任务" : idea.action === "revise" ? "修订任务" : "冲突备选方案";
    actions.push({
      kind: "owner-idea-decision",
      title: `待你决定 ${idea.key}`,
      detail: idea.coding
        ? `优先级 ${idea.priority}。此编码方案没有可用的当前本机采纳口令；只能关闭，或在本机核对完整状态。请勿通过邮件或普通意图决定授予编码权限。`
        : `待确认：${kind}，优先级 ${idea.priority}，仅涉及 ${idea.affected.join("、") || "独立新增"}。邮件只显示安全摘要；采纳前请在本机查看完整方案。adopt 为采纳，dismiss 为关闭；冲突选项按完整方案编号选择。仅复制一个口令回复，旧哈希不得复用。`,
      command,
    });
  }
  return actions;
}
