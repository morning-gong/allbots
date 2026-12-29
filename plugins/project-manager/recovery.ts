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

function isReceipt(task: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  if (task === "@plan") return Array.isArray(body.tasks);
  if (task === "@review") return typeof body.pass === "boolean";
  if (task.startsWith("@triage:")) return typeof body.retry === "boolean";
  if (task.startsWith("@ask:")) return typeof body.report === "string";
  return !!body.artifact && typeof body.artifact === "object" && !Array.isArray(body.artifact);
}

export async function recoverAttempt(
  dir: string,
  attempt: Pick<Attempt, "task" | "route">,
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
  if ((seen.finished || code === 0) && seen.text && !seen.error) {
    const payload = decode(seen.text);
    if (isReceipt(attempt.task, payload)) return { result: { outcome: "done", ...details }, payload };
  }
  if ((seen.finished && seen.error) || (code !== null && code !== 0))
    return { result: { outcome: "failed", ...details, error: seen.error ?? "CLI exited with code " + code } };
  // Exit zero says that the process stopped, not which task result it produced. Preserve the reservation.
}
