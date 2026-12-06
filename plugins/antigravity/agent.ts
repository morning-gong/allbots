import { execFileSync } from "node:child_process";
import path from "node:path";
import { commandLine } from "../../host/command.ts";
import { findProgram, tail, type Adapter, type Reading } from "../../worker/agents.ts";

export function agy(program?: string) {
  return (
    program ??
    findProgram("agy", () =>
      process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")] : [],
    )
  );
}

export function modelIds(output: string) {
  return output.split(/\r?\n/).flatMap((line) => /^([a-z0-9][a-z0-9.-]*)\t/.exec(line)?.[1] ?? []);
}

export function models(program?: string) {
  return modelIds(execFileSync(...commandLine([agy(program), "models"]), { encoding: "utf8", timeout: 20000 }));
}
export default {
  command: (turn) => [
    agy(turn.program),
    "-p",
    turn.prompt,
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--mode",
    turn.access === "read" ? "plan" : "accept-edits",
    ...(turn.model ? ["--model", turn.model] : []),
    ...(turn.effort ? ["--effort", turn.effort] : []),
    ...(turn.resume ? ["--conversation", turn.resume] : []),
  ],
  read(stdout, code, stderr) {
    const seen: Reading = {};
    for (const line of stdout.split("\n")) {
      try {
        const message = JSON.parse(line);
        if (!message || typeof message !== "object") continue;
        const session = message.result?.conversation_id ?? message.conversation_id ?? message.start?.conversation_id;
        if (typeof session === "string" && session) seen.session = session;
        seen.started = true;
        if (message.event !== "result" || !message.result) continue;
        const { status, response, error, usage } = message.result;
        seen.finished = true;
        if (status === "SUCCESS" && typeof response === "string" && response.trim()) seen.text = response;
        else seen.error = typeof error === "string" ? error : "Antigravity 没有返回结果";
        if (usage) {
          seen.usage = Object.fromEntries(
            [
              ["input", usage.input_tokens],
              ["output", usage.output_tokens],
              ["cached", usage.cache_read_tokens],
            ].filter(([, n]) => typeof n === "number" && n >= 0),
          );
        }
      } catch {}
    }
    if (!seen.finished && code !== null) seen.error = tail(stderr) || "Antigravity 没有留下完成记录";
    return seen;
  },
  check(program) {
    try {
      return models(program).length ? null : "Antigravity 没有返回可用模型，请用 agy 登录后运行 agy models";
    } catch {
      return "Antigravity CLI 不可用，请检查 agy 安装和登录";
    }
  },
} satisfies Adapter;
