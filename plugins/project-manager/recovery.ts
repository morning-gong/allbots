import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { adapterFor, type Reading } from "../../worker/agents.ts";
import type { Result } from "../../protocol/validate.ts";
import type { Attempt } from "./project.ts";

// A truncated log is not a receipt: adapters may require the provider/model or session at the beginning and the
// terminal event at the end. Bound both the allocation and the read even if a surviving supervisor is still writing.
function boundedText(path: string, limit: number) {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return;
    const buf = Buffer.alloc(stat.size);
    let pos = 0;
    while (pos < buf.length) {
      const n = readSync(fd, buf, pos, buf.length - pos, pos);
      if (!n) return;
      pos += n;
    }
    if (fstatSync(fd).size === stat.size) return buf.toString("utf8");
  } catch {
    // Missing, unreadable, or changing evidence must not be mistaken for a completed response.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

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
type RecoveryAttempt = Pick<Attempt, "task" | "route" | "input">;

function decisionPacket(input: string) {
  try {
    const value = JSON.parse(input);
    return object(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isReceipt(attempt: RecoveryAttempt, value: unknown): "done" | "blocked" | undefined {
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
  return object(body.artifact) ? "done" : undefined;
}

export async function recoverAttempt(
  dir: string,
  attempt: RecoveryAttempt,
  decode: (text: string) => unknown,
): Promise<{ result: Result; payload?: unknown } | undefined> {
  const marker = boundedText(join(dir, "exit-1"), 32)?.trim() ?? "";
  const code = /^-?\d+$/.test(marker) && Number.isSafeInteger(Number(marker)) ? Number(marker) : null;
  const stdout = boundedText(join(dir, "stdout-1.log"), 2 * 1024 * 1024);
  let seen: Reading = {};
  if (stdout !== undefined) {
    try {
      seen = (await adapterFor(attempt.route.use)).read(stdout, code, "");
    } catch {
      // A recorded nonzero process exit is independent of the availability of the adapter.
    }
  }
  const usage = seen.usage || seen.sessionUsage ? { ...seen.sessionUsage, ...seen.usage } : undefined;
  const details = { session: seen.session, usage };
  if (code !== null && code !== 0)
    return { result: { outcome: "failed", ...details, error: seen.error ?? "CLI exited with code " + code } };
  if ((seen.finished || code === 0) && seen.text && !seen.error) {
    let payload: unknown;
    try {
      payload = decode(seen.text);
    } catch {
      return;
    }
    const kind = isReceipt(attempt, payload);
    if (kind === "done") return { result: { outcome: "done", ...details }, payload };
    if (kind === "blocked" && object(payload) && words(payload.report))
      return { result: { outcome: "failed", ...details, error: payload.report.slice(0, 500) }, payload };
  }
  if (seen.finished && seen.error) return { result: { outcome: "failed", ...details, error: seen.error } };
  // Exit zero says that the process stopped, not which task result it produced. Preserve the reservation.
}
