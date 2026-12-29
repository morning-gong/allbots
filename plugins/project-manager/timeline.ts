import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Project } from "./project.ts";
import { isIdeaApproval, nextProjectActions, pendingIdeaGate, projectIdeaProgress } from "./attention.ts";

type Snapshot = Pick<ReturnType<Project["state"]>, "status" | "attempts" | "approvals"> &
  Partial<Pick<ReturnType<Project["state"]>, "config" | "tasks" | "codeValidation" | "ideas">>;

// The @ask key includes an entry/source identifier, which may be a private message identifier.
// The run and approval IDs remain unambiguous handles for the local operator.
const taskName = (task: string) => (task.startsWith("@ask:") ? "@ask" : task);

// This is a projection of the persisted snapshot, not an event log or proof of live execution.
export function projectTimeline(state: Snapshot) {
  const ideas = projectIdeaProgress(state);
  const ideaGate = pendingIdeaGate(ideas);
  return {
    view: "persisted-attempts",
    status: state.status,
    nextActions: nextProjectActions(state),
    ideas,
    ...(ideaGate && { ideaGate }),
    ...(state.config?.modelRouting && {
      routing: state.tasks
        ?.filter((t) => t.routing || t.pendingRoute)
        .map((t) => ({
          task: t.id,
          version: t.version,
          currentRoute: t.route,
          decision: t.routing,
          pending: t.pendingRoute && {
            version: t.pendingRoute.version,
            route: t.pendingRoute.route,
            kind: t.pendingRoute.kind,
          },
        })),
    }),
    attempts: [...state.attempts]
      .sort((a, b) => a.run - b.run)
      .map((a) => ({
        run: a.run,
        task: taskName(a.task),
        version: a.version,
        route: a.route.id,
        ...(a.routing && {
          registeredModel: a.route.model,
          registeredEffort: a.route.effort,
          routing: a.routing,
          tokenReservation: a.tokenReservation,
          offlineFixture: a.routingFixture === true,
          ...(a.routingBasis && { routingBasis: a.routingBasis }),
        }),
        dependencyVersions: a.dependencyVersions,
        status: a.status,
        reservedAt: a.at,
        finishedAt: a.finished,
        launch: a.launch,
        outcome: a.status === "done" ? (a.result?.outcome ?? "unrecorded") : undefined,
        nextAction:
          a.status === "unknown"
            ? "Inspect the original process/session and saved terminal evidence; do not replay without confirmation. If still unresolved, use the authorized project input reconcile command with evidence."
            : a.status === "reserved"
              ? "Reservation recorded; inspect project progress and the original session if stalled. The reservation alone is not proof that the model is running."
              : undefined,
      })),
    approvals: state.approvals
      .filter((a) => !a.decision && !isIdeaApproval(a))
      .map((a) => ({
        id: a.id,
        task: taskName(a.task),
        kind: a.kind,
        ...(a.routingBudget && {
          routingBudget: {
            route: a.routingBudget.routeId,
            version: a.routingBudget.taskVersion,
            tokenReservation: a.routingBudget.tokenReservation,
            basisSha256: a.routingBudget.basisSha256,
          },
        }),
        options: a.options.map((o) => ({
          id: o.id,
          calls: o.calls,
          ...(o.tokens !== undefined && { tokens: o.tokens }),
        })),
        recommendation: a.recommendation,
      })),
  };
}

export function readTimeline(root: string) {
  // Unlike Project's writable constructor, this must not initialize a missing project,
  // change database settings, settle receipts or alter project state.
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(root, "project.db"), { readOnly: true });
    const row = db.prepare("SELECT state FROM project WHERE id=1").get();
    if (!row) throw new Error("missing state");
    return projectTimeline(JSON.parse(String(row.state)) as Snapshot);
  } catch {
    throw new Error("无法读取已保存的项目时间线");
  } finally {
    db?.close();
  }
}
