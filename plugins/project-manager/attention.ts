import type { Config } from "./project.ts";

/** Owner-visible project-wide gate, separate from executable task/approval state. No paths or raw payloads. */
export function nextProjectActions(state: {
  status: string;
  config?: Pick<Config, "sourceReview">;
  tasks?: { accepted?: unknown; cancelled?: boolean }[];
  codeValidation?: unknown;
}) {
  if (
    state.config?.sourceReview &&
    state.status !== "accepted" &&
    state.tasks?.length &&
    state.tasks.every((t) => !!t.accepted && !t.cancelled) &&
    !state.codeValidation
  ) {
    return [
      {
        kind: "owner-code-validation" as const,
        title: "等待你完成联合验证",
        detail:
          "编码任务已完成，独立复核尚未启动。请在本机检查并组合独立 Git 候选，运行经你明确授权的联合 Node 测试。等待期间可以向经理提问（仍按预算记账）。",
        command: "agent-autoloop project code-validate <项目> <owner-test-request.json>",
      },
    ];
  }
  return [];
}
