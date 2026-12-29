import { execFile } from "node:child_process";
import { join, dirname } from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { commandLine } from "../../host/command.ts";
import type { Adapter, Reading } from "../../worker/agents.ts";

const aliases = new Set(["auto", "default-model", "fast-model", "balanced-model", "primary-model", "deep-model"]);
export const explicitModel = (value: string) =>
  /^[a-z0-9][a-z0-9_.:-]{0,99}$/i.test(value) && !aliases.has(value.toLowerCase());

export function parseCatalog(help: string) {
  const option = help.split(/\n\s+--/).find((part) => /^model <model>\s/.test(part));
  const ids = /Currently supported:\s*\(([^)]*)\)/i.exec(option ?? "")?.[1] ?? "";
  return [
    ...new Set(
      ids
        .split(",")
        .map((id) => id.trim())
        .filter(explicitModel),
    ),
  ];
}

export function cli(program?: string) {
  const selected = program || process.env.WORKBUDDY_CLI_ENTRY;
  if (!selected) throw new Error("请先指定 WorkBuddy 官方 CLI 路径，不自动使用其他 CodeBuddy 安装");
  if (process.platform === "win32" && /[\\/](?:codebuddy|codebuddy-code|cbc)\.cmd$/i.test(selected)) {
    const entry = join(dirname(selected), "node_modules", "@tencent-ai", "codebuddy-code", "bin", "codebuddy");
    if (existsSync(entry)) return [process.execPath, entry];
  }
  return /\.[cm]?js$/i.test(selected) ? [process.execPath, selected] : [selected];
}

export function safeCliEnv() {
  const deny = /(?:API[_-]?KEY|AUTH[_-]?TOKEN|BASE[_-]?URL|API[_-]?BASE|CUSTOM[_-]?HEADER|IS_SANDBOX)/i;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !deny.test(key))),
    DISABLE_AUTOUPDATER: "1",
  };
}

export async function catalog(program?: string) {
  const result = await promisify(execFile)(...commandLine([...cli(program), "--help"]), {
    encoding: "utf8",
    env: safeCliEnv(),
    timeout: 20_000,
    windowsHide: true,
  });
  const models = parseCatalog(result.stdout);
  if (!models.length) throw new Error("官方 CLI 没有返回可识别的模型目录");
  return models;
}

// The domestic CLI exposes both its catalog ID and a provider model name for these routes.
const observedModelNames = { hy4std: "hy4", "hy4flash-free": "hy4-flash-free", hy4flash: "hy4-flash" } as const;

export function inspect(stdout: string, code: number | null): Reading {
  const seen: Reading = {};
  const models = new Set<string>();
  let expected: string | undefined;
  let provider: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const e = JSON.parse(line);
      if (!e || typeof e !== "object") continue;
      if (e.type === "autoloop-workbuddy-model" && expected === undefined) expected = e.model;
      if (e.type === "system" && e.subtype === "init") provider = e.apiKeySource;
      if (e.type === "system" || e.type === "assistant" || e.type === "result") {
        if (typeof e.session_id === "string" && e.session_id) seen.session = e.session_id;
        if (seen.session) seen.started = true;
      }
      if (e.type === "assistant" && typeof e.message?.model === "string" && e.message.model !== "<synthetic>")
        models.add(e.message.model);
      if (e.type !== "result") continue;
      seen.finished = true;
      const billed = Object.keys(e.modelUsage ?? {});
      const canonical =
        provider === "copilot.tencent.com" && billed.length === 1 && billed[0] === expected
          ? observedModelNames[expected as keyof typeof observedModelNames]
          : undefined;
      if (canonical && expected && models.delete(canonical)) models.add(expected);
      for (const key of billed) models.add(key);
      const usage = e.usage;
      if (usage) {
        seen.usage = Object.fromEntries(
          [
            ["input", usage.input_tokens],
            ["output", usage.output_tokens],
            ["cached", usage.cache_read_input_tokens],
          ].filter(([, count]) => Number.isSafeInteger(count) && count >= 0),
        );
      }
      if (typeof e.total_cost_usd === "number" && Number.isFinite(e.total_cost_usd) && e.total_cost_usd >= 0)
        seen.usage = { ...seen.usage, cost: e.total_cost_usd };
      if (e.subtype !== "success" || e.is_error === true)
        seen.error = "WorkBuddy 本轮未成功，请检查官方 CLI 的登录、模型授权和额度";
      else if (
        (provider !== "www.workbuddy.cn" && provider !== "copilot.tencent.com") ||
        (typeof e.total_cost_usd === "number" && e.total_cost_usd > 0)
      )
        seen.error = "未核实为 WorkBuddy 国内站零额外费用的回执";
      else if (!expected || !models.size || [...models].some((model) => model !== expected))
        seen.error = "WorkBuddy 未证实实际模型与指定模型一致";
      else if (typeof e.result === "string" && e.result.trim()) seen.text = e.result;
      else seen.error = "WorkBuddy 没有返回可交付的文本";
    } catch {}
  }
  if (!seen.finished && code !== null) seen.error = "WorkBuddy CLI 没有返回完成回执";
  return seen;
}

export default {
  command(turn) {
    if (!turn.model || !explicitModel(turn.model)) throw new Error("WorkBuddy 必须指定具体模型，不能用 Auto");
    return [
      process.execPath,
      join(import.meta.dirname, "launch.ts"),
      turn.model,
      turn.resume ?? "",
      turn.program ?? process.env.WORKBUDDY_CLI_ENTRY ?? "",
      ...(turn.prompt.length > 12000 || Buffer.byteLength(turn.prompt) > 24000
        ? (() => {
            const file = join(turn.folder, "workbuddy-prompt.txt");
            writeFileSync(file, turn.prompt, { encoding: "utf8", mode: 0o600 });
            return ["", file];
          })()
        : [turn.prompt]),
    ];
  },
  read: (stdout, code) => inspect(stdout, code),
} satisfies Adapter;
