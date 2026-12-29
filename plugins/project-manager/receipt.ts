import type { Result } from "../../protocol/validate.ts";
import type { Attempt } from "./project.ts";

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const words = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const blockedKinds = new Set([
  "adapter-error",
  "timeout",
  "invalid-output",
  "acceptance-failed",
  "blocked",
  "dependency",
  "permission",
  "environment",
]);
export type ReceiptAttempt = Pick<Attempt, "task" | "input">;

function decisionPacket(input: string) {
  try {
    const value = JSON.parse(input);
    return object(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function receiptKind(attempt: ReceiptAttempt, value: unknown): "done" | "blocked" | undefined {
  if (!object(value)) return;
  const body = value;
  const task = attempt.task;
  // Mixing a successful artifact with a control turn or declared block is not a coherent terminal receipt.
  if (task.startsWith("@") && ("artifact" in body || "blocked" in body)) return;
  if (task === "@plan") return Array.isArray(body.tasks) ? "done" : undefined;
  if (task === "@review") return typeof body.pass === "boolean" && words(body.report) ? "done" : undefined;
  if (task === "@triage") {
    if (
      !words(body.task) ||
      !words(body.report) ||
      !words(body.action) ||
      !["retry", "reroute", "human"].includes(body.action)
    )
      return;
    const context = decisionPacket(attempt.input);
    if (
      !context ||
      !Array.isArray(context.incidents) ||
      !Array.isArray(context.tasks) ||
      !Array.isArray(context.routes)
    )
      return;
    const target = context.tasks.find((item) => object(item) && item.id === body.task);
    if (
      !object(target) ||
      target.accepted !== false ||
      !words(target.problem) ||
      !context.incidents.some(
        (item) =>
          object(item) && item.task === body.task && item.version === target.version && item.status === "triaging",
      ) ||
      !Array.isArray(target.allowedRoutes)
    )
      return;
    const selected = body.route === undefined ? target.route : body.route;
    const permitted =
      words(selected) &&
      target.allowedRoutes.includes(selected) &&
      context.routes.some((item) => object(item) && item.id === selected);
    if (body.action === "human") return body.route === undefined || permitted ? "done" : undefined;
    if (
      !words(body.change) ||
      !permitted ||
      (body.action === "reroute" && (!words(body.route) || selected === target.route))
    )
      return;
    return "done";
  }
  if (task.startsWith("@triage:")) {
    const target = task.slice("@triage:".length);
    const context = decisionPacket(attempt.input);
    if (
      !target ||
      context?.task !== target ||
      !words(context.problem) ||
      (body.task !== undefined && body.task !== target) ||
      !words(body.report)
    )
      return;
    return body.retry === false || (body.retry === true && words(body.change)) ? "done" : undefined;
  }
  if (task.startsWith("@ask:")) return words(body.report) ? "done" : undefined;
  if (task.startsWith("@idea:"))
    return words(body.report) &&
      typeof body.action === "string" &&
      ["none", "add", "revise", "conflict"].includes(body.action)
      ? "done"
      : undefined;
  if (task.startsWith("@")) return;
  if (body.blocked === true) {
    if (
      "artifact" in body ||
      !words(body.kind) ||
      !blockedKinds.has(body.kind) ||
      !words(body.report) ||
      !words(body.tried) ||
      !words(body.suggest)
    )
      return;
    return "blocked";
  }
  return !("blocked" in body) && object(body.artifact) ? "done" : undefined;
}

export type NormalizedReceipt = { result: Result; payload?: unknown };
export function classifyReceipt(attempt: ReceiptAttempt, value: unknown): "done" | "blocked" | "invalid" {
  return receiptKind(attempt, value) ?? "invalid";
}

// Failure notes may accompany a failed turn, but must never carry a successful artifact or decision.
function failureNotes(value: unknown): Record<string, string> | undefined {
  if (!object(value) || "artifact" in value) return;
  const notes: Record<string, string> = {};
  for (const key of ["report", "kind", "tried", "suggest"]) {
    const text = value[key];
    if (words(text)) notes[key] = text;
  }
  return Object.keys(notes).length ? notes : undefined;
}

// This judges the response, not whether there was sufficient evidence that a launch actually terminated.
// Callers must keep the reservation when a putative success does not carry a coherent task receipt.
export function normalizeReceipt(
  attempt: ReceiptAttempt,
  result: Result,
  value: unknown,
): NormalizedReceipt | undefined {
  const kind = classifyReceipt(attempt, value);
  if (result.outcome !== "done") {
    if (kind === "blocked" && object(value) && words(value.report))
      return {
        result: result.outcome === "failed" ? { ...result, error: result.error ?? value.report.slice(0, 500) } : result,
        payload: value,
      };
    return { result, payload: failureNotes(value) };
  }
  if (kind === "done") return { result, payload: value };
  if (kind === "blocked" && object(value) && words(value.report))
    return { result: { ...result, outcome: "failed", error: value.report.slice(0, 500) }, payload: value };
}
