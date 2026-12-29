import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { adapterFor, type Reading } from "../../worker/agents.ts";
import { mergeUsage, type Result } from "../../protocol/validate.ts";
import { freshReadingUsage } from "../../worker/usage.ts";
import type { Attempt } from "./project.ts";
import { normalizeReceipt, type NormalizedReceipt, type ReceiptAttempt } from "./receipt.ts";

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

type RecoveryAttempt = ReceiptAttempt & Pick<Attempt, "route">;
export type LiveReceipt = {
  result: Result;
  launch: "started" | "not-started" | "unconfirmed";
  uncertain: boolean;
};
export type TerminalReceipt = NormalizedReceipt & { launch: "started" | "not-started" };
export type AttemptObservation = {
  result: Result;
  launch: "started" | "unconfirmed";
};
export type AttemptInspection =
  { receipt: TerminalReceipt; observation?: never } | { receipt?: never; observation?: AttemptObservation };

export async function inspectAttempt(
  dir: string,
  attempt: RecoveryAttempt,
  decode: (text: string) => unknown,
  live?: LiveReceipt,
): Promise<AttemptInspection> {
  const exitPath = join(dir, "exit-1");
  const stdoutPath = join(dir, "stdout-1.log");
  const marker = boundedText(exitPath, 32)?.trim() ?? "";
  const code = /^-?\d+$/.test(marker) && Number.isSafeInteger(Number(marker)) ? Number(marker) : null;
  const stdout = boundedText(stdoutPath, 2 * 1024 * 1024);
  let seen: Reading = {};
  if (stdout !== undefined) {
    try {
      seen = (await adapterFor(attempt.route.use)).read(
        stdout,
        code,
        code === null ? "" : (boundedText(join(dir, "stderr-1.log"), 2 * 1024 * 1024) ?? ""),
      );
    } catch {
      // A recorded nonzero process exit is independent of the availability of the adapter.
    }
  }
  let payload: unknown;
  if (seen.text) {
    try {
      payload = decode(seen.text);
    } catch {}
  }
  // The registered worker already measured this particular launch. Never sum its accounting with replayed logs.
  const usage = mergeUsage(live?.result.usage, freshReadingUsage(seen));
  const details = { session: seen.session ?? live?.result.session, usage };
  const known = live && !live.uncertain ? live : undefined;
  // Process existence or exit alone does not establish provider execution. But explicit adapter/live start
  // evidence is authoritative even when the payload or session ID is missing.
  const confirmed = seen.started || seen.finished || live?.launch === "started";
  const observed = !!(
    live ||
    confirmed ||
    details.session ||
    usage ||
    existsSync(exitPath) ||
    existsSync(stdoutPath) ||
    existsSync(join(dir, "command-1.json")) ||
    existsSync(join(dir, "command-1.sh"))
  );
  const nonterminal: AttemptInspection = observed
    ? {
        observation: {
          launch: confirmed ? "started" : "unconfirmed",
          result: { outcome: "failed", error: live?.result.error ?? "CLI receipt remains unconfirmed", ...details },
        },
      }
    : {};
  function terminal(result: Result, value?: unknown, launch: TerminalReceipt["launch"] = "started"): AttemptInspection {
    const receipt = normalizeReceipt(attempt, { ...result, ...details }, value);
    return receipt ? { receipt: { ...receipt, launch } } : nonterminal;
  }
  if (known?.result.outcome === "cancelled")
    return terminal(known.result, undefined, known.launch === "not-started" ? "not-started" : "started");
  if (code !== null && code !== 0) {
    const failure = seen.error ?? (known?.result.outcome === "failed" ? known.result.error : undefined);
    return terminal({
      outcome: "failed",
      error: ("CLI exited with code " + code + (failure ? ": " + failure : "")).slice(0, 500),
    });
  }
  if (seen.finished && seen.error) return terminal({ outcome: "failed", error: seen.error.slice(0, 500) }, payload);
  if ((seen.finished || code === 0) && seen.text && !seen.error) {
    // A confirmed failed turn (for example timeout) cannot be converted back into success by a trailing reply.
    if (known?.result.outcome === "failed") return terminal(known.result, payload);
    return terminal({ outcome: "done" }, payload);
  }
  if (known?.launch === "not-started" && !existsSync(exitPath) && !seen.started && !seen.finished)
    return terminal(
      known.result.outcome === "done" ? { outcome: "failed", error: "Agent launch did not start" } : known.result,
      undefined,
      "not-started",
    );
  if (known?.result.outcome === "failed" && !existsSync(exitPath)) return terminal(known.result, payload); // confirmed local stop without an exit marker
  // Exit zero says that the process stopped, not which task result it produced. A worker may also have
  // assembled a misleading response from truncated stdout. Preserve the original reservation in both cases.
  return nonterminal;
}

export async function recoverAttempt(
  dir: string,
  attempt: RecoveryAttempt,
  decode: (text: string) => unknown,
  live?: LiveReceipt,
): Promise<TerminalReceipt | undefined> {
  return (await inspectAttempt(dir, attempt, decode, live)).receipt;
}
