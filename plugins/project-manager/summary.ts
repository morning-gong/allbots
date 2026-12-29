import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Project } from "./project.ts";
import { worktreeHandoffs } from "./project-workspace.ts";
import { isIdeaApproval, nextProjectActions, pendingIdeaGate, projectIdeaProgress } from "./attention.ts";

type State = ReturnType<Project["state"]>;
export function summarize(state: State, root: string) {
  const ideas = projectIdeaProgress(state);
  const ideaGate = pendingIdeaGate(ideas);
  const approvals = state.approvals.filter((item) => !item.decision && !isIdeaApproval(item));
  const stages = [
    ...state.tasks.map((task) => ({ task: task.id, version: task.version, detail: task })),
    ...state.attempts
      .filter((a) => a.task.startsWith("@") && !a.task.startsWith("@ask:") && !a.task.startsWith("@idea:"))
      .filter((a, i, all) => all.findLastIndex((item) => item.task === a.task) === i)
      .map((a) => ({ task: a.task, version: a.version, detail: undefined })),
  ];
  const waits = stages.map(({ task, version, detail }) => {
    const latest = state.attempts.findLast((a) => a.task === task);
    const same = latest?.version === version;
    const open = approvals.filter((item) => item.task === task);
    const ideaHolds = ideas.filter((item) => item.holds.includes(task)).map((item) => item.key);
    const dependencies = detail?.dependencies.filter((id) => !state.tasks.find((d) => d.id === id)?.accepted);
    const failedDependencies = dependencies?.filter((id) => state.tasks.find((d) => d.id === id)?.problem);
    const incident = state.incidents?.find(
      (item) => item.task === task && (item.status === "open" || item.status === "triaging"),
    );
    let receipt: { result?: unknown; receiptError?: string; receiptRetryAt?: number; launchedAt?: number } = {};
    if (latest?.status === "reserved") {
      try {
        receipt = JSON.parse(readFileSync(join(root, "runs", `${latest.run}-1`, "entry.json"), "utf8"));
      } catch {}
    }
    const why = latest?.result?.error;
    const reason = detail?.cancelled
      ? "cancelled"
      : latest?.status === "unknown"
        ? "unconfirmed"
        : receipt.result
          ? "receipt"
          : latest?.status === "reserved"
            ? receipt.launchedAt
              ? "model"
              : "starting"
            : ideaHolds.length
              ? "idea-decision"
              : open.some((a) => a.kind === "budget")
                ? "budget"
                : why?.includes("分钟") && why.includes("超过") && same
                  ? "timeout"
                  : open.length
                    ? "approval"
                    : detail?.paused
                      ? "paused"
                      : incident
                        ? "triage"
                        : dependencies?.length
                          ? "dependency"
                          : !detail?.accepted && detail?.routing?.status === "blocked"
                            ? "routing"
                            : detail?.accepted || (!detail && latest?.result?.outcome === "done" && !open.length)
                              ? "passed"
                              : detail?.problem
                                ? "failed"
                                : !detail?.route
                                  ? "planning"
                                  : "queued";
    return {
      task,
      version,
      reason,
      approvalIds: open.map((a) => a.id),
      ideaHolds,
      ...(detail?.routing && {
        routing: {
          status: detail.routing.status,
          selectedRoute: detail.routing.selectedRouteId,
          reasons: detail.routing.reasons,
          candidates: detail.routing.candidates.map((c) => ({
            route: c.routeId,
            eligible: c.eligible,
            reasons: c.reasons,
          })),
        },
      }),
      ...(detail?.pendingRoute && {
        pendingRoute: {
          route: detail.pendingRoute.route,
          version: detail.pendingRoute.version,
          kind: detail.pendingRoute.kind,
          note: "Queued for next authorized attempt; current execution is unchanged.",
        },
      }),
      dependencies,
      attempt: latest?.run,
      session: latest?.result?.session,
      lastProgressAt: latest?.finished ?? latest?.at,
      detail:
        (reason === "routing"
          ? "No currently qualified route. Inspect project model-route for exact quality, capability and budget reasons; refresh or change the owner policy only if appropriate."
          : undefined) ??
        (reason === "idea-decision" ? `等待意图方案确认：${ideaHolds.join("、")}` : undefined) ??
        receipt.receiptError ??
        (same || latest?.status !== "done" ? why : undefined) ??
        detail?.problem ??
        incident?.error ??
        (failedDependencies?.length
          ? `等待上游失败任务：${failedDependencies.join("、")}`
          : dependencies?.length
            ? `等待依赖：${dependencies.join("、")}`
            : undefined),
      nextCheckAt: receipt.receiptRetryAt ? new Date(receipt.receiptRetryAt).toISOString() : undefined,
      deadlineAt:
        receipt.launchedAt && latest
          ? new Date(receipt.launchedAt + (latest.route.timeout ?? 5) * 60_000).toISOString()
          : undefined,
    };
  });
  return {
    status: state.status,
    manager: state.config.manager,
    waits,
    approvals,
    budget: state.budget,
    nextActions: nextProjectActions(state),
    ideas,
    ...(ideaGate && { ideaGate }),
    ...(state.codeReviewGate && { codeReviewGate: state.codeReviewGate }),
    dispatch: state.dispatch,
    incidents: state.incidents?.filter((item) => item.status !== "resolved") ?? [],
    ...worktreeHandoffs(state.config, state.attempts, root),
  };
}

const labels: Record<string, string> = {
  routing: "等待模型准入核验",
  cancelled: "已取消",
  unconfirmed: "执行状态待核实",
  receipt: "等待回执入账",
  model: "模型执行中",
  starting: "正在启动",
  budget: "等待预算审批",
  timeout: "模型超时",
  approval: "等待审批",
  paused: "已暂停",
  dependency: "等待依赖",
  passed: "已通过",
  failed: "未通过",
  planning: "等待经理规划",
  queued: "待派单",
  triage: "等待经理处理故障",
  "idea-decision": "等待相关意图方案确认",
};
const projectLabels: Record<string, string> = {
  planning: "规划中",
  working: "执行中",
  "awaiting-acceptance": "待验收",
  accepted: "交付已通过",
  blocked: "待处理",
};
function cleanText(value: unknown, maxLength = 160) {
  const raw = typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
  const cleaned = raw
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

function taskDisplayName(task: string) {
  if (task === "@plan") return "经理规划";
  if (task === "@review") return "经理最终复核";
  if (task === "@triage") return "经理故障决策";
  if (task === "@accept") return "最终人工验收";
  if (task.startsWith("@idea:")) return task;
  if (task.startsWith("@ask:gmail:")) return "邮件提问回复";
  if (task.startsWith("@ask:")) return "经理答复";
  return task;
}

function approvalDetail(a: ReturnType<typeof summarize>["approvals"][number]) {
  const name = taskDisplayName(a.task);
  if (a.kind === "budget") {
    const ev = (a.evidence ?? {}) as {
      pool?: string;
      used?: number;
      spent?: number;
      limit?: number;
      deficit?: number;
      reserved?: number;
      dimension?: "tokens" | "calls";
      hardCeiling?: boolean;
      authorizedCeiling?: number;
      unknownAttempts?: number;
      unconfirmedAttempts?: number;
      routeId?: string;
      taskVersion?: number;
      tokenReservation?: number;
    };
    const unit = ev.dimension === "tokens" ? "Token" : "次调用";
    const title = `${name}${ev.hardCeiling ? "已达原授权硬上限" : "预算不足"}（${unit}）`;
    const used = ev.used ?? ev.spent;
    const amount =
      ev.pool && typeof used === "number" && typeof ev.limit === "number"
        ? `${ev.pool} 已计入 ${used}/${ev.limit} ${unit}，在途预留 ${ev.reserved ?? 0} ${unit}，还缺 ${ev.deficit ?? 1} ${unit}。`
        : `当前${unit}预算不足。`;
    const uncertainty =
      (ev.unknownAttempts ?? 0) > 0 || (ev.unconfirmedAttempts ?? 0) > 0
        ? ` 有未完整报告用量/执行状态的记录；保守估算和未决预留仍保留，不能按零释放。`
        : "";
    const authority = ev.hardCeiling
      ? ` 原授权上限 ${ev.authorizedCeiling ?? "已达到"} ${unit}；不能通过本审批增加。需要新的明确授权，当前可暂停。`
      : " 可在此项目的现有授权范围内增加，或暂停。";
    const routed =
      ev.routeId && ev.taskVersion
        ? ` 路由 ${ev.routeId} / v${ev.taskVersion}。${ev.tokenReservation !== undefined ? `下一次预计预留 ${ev.tokenReservation} Token。` : ""} 此审批只针对当前路由及版本，不会直接启动模型。`
        : "";
    const note = amount + uncertainty + authority + routed;
    return { title, note };
  }
  if (a.kind === "acceptance") {
    return {
      title: "全部任务与复核已完成，请你最终验收拍板",
      note: cleanText(a.evidence, 180) || "请确认是否接受当前交付结果，或退回修改。",
    };
  }
  if (a.kind === "conflict") {
    return {
      title: `${name}出现修改版本冲突`,
      note: "有新的修订与当前版本不一致，请决定以哪一版为准或暂停处理。",
    };
  }
  return {
    title: `${name}未通过，需要你决定下一步`,
    note: cleanText(a.evidence, 180) || "当前环节执行未通过，请决定重试调整或先暂停保留现场。",
  };
}

export function progressText(view: ReturnType<typeof summarize>) {
  const workTasks = view.waits.filter((w) => !w.task.startsWith("@"));
  const passedCount = workTasks.filter((w) => w.reason === "passed").length;
  const activeCount = workTasks.filter((w) => ["model", "starting", "queued", "receipt"].includes(w.reason)).length;
  const statusLabel = projectLabels[view.status] ?? view.status;

  const summaryParts = [
    workTasks.length ? `交付任务已完成 ${passedCount}/${workTasks.length} 项` : "项目已建立",
    `当前状态为「${statusLabel}」`,
    view.nextActions.length
      ? view.nextActions.map((a) => a.title).join("；") +
        (view.approvals.length ? `，另有 ${view.approvals.length} 项待审核` : "")
      : view.approvals.length
        ? `有 ${view.approvals.length} 项需要你审核拍板`
        : activeCount
          ? `另有 ${activeCount} 项正在推进，暂无需你操作`
          : "暂无需你操作",
  ];

  const lines: string[] = [`【进度概括】${summaryParts.join("，")}。（项目经理：${view.manager}）`];
  for (const action of view.nextActions) {
    lines.push("", `【${action.title}】`, action.detail, action.command);
    if (action.kind === "owner-idea-code-adoption" && action.request) {
      lines.push(
        "仅在本机将以下 JSON 保存为 owner-request.json（不要作为邮件决定发送）：",
        JSON.stringify(action.request),
      );
      if (action.dismissCommand) lines.push("仅关闭此方案时可回复：", action.dismissCommand);
    }
  }
  if (view.ideaGate) {
    lines.push(
      "",
      `【动态意图】${view.ideaGate.pending.length} 项尚未结束；最终复核或人工验收暂不开放，未受影响的任务继续推进。`,
      view.ideaGate.heldTasks.length
        ? `等待相关方案确认的任务：${view.ideaGate.heldTasks.join("、")}。`
        : "当前没有因待确认方案暂停的新任务。",
    );
  }
  if (view.ideas.length) {
    const ideaLabels: Record<string, string> = {
      queued: "已登记，等待经理",
      reviewing: "经理分析尚未完成",
      "awaiting-decision": "等待你确认方案",
      applied: "已采纳",
      dismissed: "已关闭，保留原任务要求",
      noted: "已记录，原任务要求不变",
      stale: "已过期",
      failed: "分析未完成",
    };
    const active = new Set(["queued", "reviewing", "awaiting-decision"]);
    const ordered = [...view.ideas]
      .reverse()
      .sort((a, b) => Number(active.has(b.status)) - Number(active.has(a.status)) || b.priority - a.priority);
    const visible = ordered.slice(0, 12);
    lines.push("", "【意图与建议检查点】");
    for (const idea of visible) {
      const location = idea.targetTask ? `，目标 ${idea.targetTask} v${idea.baseVersion ?? "?"}` : "";
      const attempt = idea.targetRun ? `（原轮 #${idea.targetRun}）` : "";
      const checkpoint =
        idea.availability === "eligible-active-read"
          ? `当前轮 #${idea.eligibleRun} 具备受限主动读取资格；不保证模型已读取或接受，不会抢占原轮。`
          : idea.availability === "safe-checkpoint"
            ? "按安全检查点记录，不保证即时送达。"
            : idea.availability === "stale-checkpoint"
              ? "旧检查点不可继续使用。"
              : idea.availability === "closed-checkpoint"
                ? "该建议已结束，不再提供主动读取。"
                : "";
      const automatic = idea.automatic
        ? ` 已按 owner 预授权新增 ${idea.automatic.task}（${idea.automatic.calls} 次调用上限）。`
        : "";
      lines.push(
        `- ${idea.key}：${ideaLabels[idea.status] ?? idea.status}，优先级 ${idea.priority}${idea.coding ? "，编码新增（须本机授权）" : ""}${location}${attempt}。${checkpoint}${automatic}`,
      );
    }
    const decisionCount = view.ideas.filter((item) => item.options.length).length;
    const shownDecisions = view.nextActions.filter(
      (action) => action.kind === "owner-idea-decision" || action.kind === "owner-idea-code-adoption",
    ).length;
    if (decisionCount > shownDecisions)
      lines.push(`另有 ${decisionCount - shownDecisions} 项待决定口令未显示，请在本机查看完整项目状态。`);
    if (view.ideas.length > visible.length) lines.push(`另有 ${view.ideas.length - visible.length} 条记录未显示。`);
  }

  if (view.approvals.length >= 3) {
    lines.push(
      "【提醒】当前堆积的待审核项较多；如果看起来有异常，建议先选暂停口令，或在电脑端保存进度并暂停项目排查。",
    );
  }

  lines.push(
    "",
    "【各环节当前进度】",
    ...view.waits.map((w) => {
      const detail = w.detail ? `（说明：${cleanText(w.detail, 120)}）` : "";
      return `- ${taskDisplayName(w.task)}（v${w.version}）：${labels[w.reason] ?? w.reason}${detail}`;
    }),
  );

  if (view.approvals.length) {
    lines.push("", "【需要你审核拍板】", "请直接复制下方「可复制口令」单独回复本邮件（写在引用历史上方）：");
    for (const a of view.approvals) {
      const { title, note } = approvalDetail(a);
      lines.push("", `审核 #${a.id}：${title}`, `情况说明：${note}`);
      for (const o of a.options) {
        const mark = o.id === a.recommendation ? "（推荐）" : "";
        const amount =
          o.tokens !== undefined
            ? `预算增加 ${o.tokens} Token`
            : a.kind === "budget" && o.id === "increase"
              ? `预算增加 ${o.calls} 次调用`
              : `预计消耗 ${o.calls} 次调用`;
        lines.push(`- ${o.quality}（${amount}）${mark}`, `  可复制口令：审批 ${a.id} ${o.id}`);
      }
      lines.push(`建议直接回复：审批 ${a.id} ${a.recommendation}`);
    }
  }

  return lines.join("\n");
}
