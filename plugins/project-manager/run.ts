import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { commandLine } from "../../host/command.ts";
import type { Job } from "../../protocol/job.ts";
import { adapterFor, findProgram } from "../../worker/agents.ts";
import { createWorker } from "../../worker/worker.ts";
import { agy, modelIds } from "../antigravity/agent.ts";
import { inTheApp } from "../claude/agent.ts";
import { IN_THE_APP } from "../codex/agent.ts";
import { catalog, explicitModel } from "../workbuddy/agent.ts";
import { extractPayload, reviewArtifacts } from "./handoff.ts";
import { Project, type Attempt, type Config, type Route } from "./project.ts";

export function resolveRoutes(config: Config) {
  const localCodex = join(import.meta.dirname, "../../local-codex/codex.cmd");
  for (const route of config.routes) {
    if (route.use === "codex" && !route.program) {
      if (process.env.CODEX_APP_RUNTIME_CLI_PATH) route.program = process.env.CODEX_APP_RUNTIME_CLI_PATH;
      else if (process.platform === "win32" && existsSync(localCodex)) route.program = localCodex;
    }
  }
}

const runProbe = promisify(execFile);
const probe = (program: string, ...args: string[]) =>
  runProbe(...commandLine([program, ...args]), { encoding: "utf8", timeout: 20_000, windowsHide: true });

async function subscription(route: Route) {
  const program = route.program ?? findProgram(route.use, route.use === "codex" ? () => IN_THE_APP : inTheApp);
  const status = await probe(program, ...(route.use === "codex" ? ["login", "status"] : ["auth", "status"]));
  if (route.use === "codex")
    return /logged in using chatgpt/i.test(`${status.stdout}\n${status.stderr}`)
      ? null
      : "请使用 ChatGPT 订阅登录 Codex";
  const auth = JSON.parse(status.stdout);
  return auth.loggedIn && auth.authMethod === "oauth_token" && auth.apiProvider === "firstParty"
    ? null
    : "请使用 Claude 订阅 OAuth 登录";
}
export async function capability(route: Route) {
  const base = {
    id: route.id,
    identity: route.model ? `${route.app} + ${route.model}` : `${route.app} 默认模型`,
    taskTypes: ["规划", "文本交付", "质量复核"],
    tools: ["CLI 文本输入输出", "本地内容检查"],
    input: "UTF-8 文本",
    query: "本地尝试、会话编号和进程日志",
    result: "CLI 终态输出",
    append: "在下一次尝试采用新版本",
    cancel: "停止本地进程树",
    usage: "适配器报告的 Token 或费用；其余未知",
  };
  try {
    if (route.use === "workbuddy") {
      const models = await catalog(route.program);
      if (!route.model || !explicitModel(route.model) || !models.includes(route.model))
        return { ...base, available: false, reason: "WorkBuddy CLI 未列出指定的具体模型", models };
      return {
        ...base,
        available: true,
        reason: "CLI 已列出模型，账号授权及实际模型以运行回执为准",
        models,
        liveVerified: false,
      };
    }
    if (!["codex", "claude", "antigravity"].includes(route.use))
      return { ...base, available: false, reason: "此连接尚未验证为使用订阅额度" };
    if (route.use === "antigravity") {
      const program = agy(route.program);
      const [catalog, selected] = await Promise.all([
        probe(program, "models"),
        route.model ? probe(program, "-p", "/model", "--model", route.model, "--output-format", "json") : undefined,
      ]);
      const available = modelIds(catalog.stdout);
      if (!available.length) return { ...base, available: false, reason: "当前订阅未返回模型" };
      if (route.model && !available.includes(route.model))
        return { ...base, available: false, reason: `模型未出现在账号列表：${available.join("、")}` };
      if (selected && JSON.parse(selected.stdout).command?.data?.id !== route.model)
        return { ...base, available: false, reason: "CLI 未确认指定模型" };
    } else {
      if (route.model)
        return { ...base, available: false, reason: "此入口只登记已核实可选择的具体模型，可登记该 App 的默认模型" };
      const error = await subscription(route);
      if (error) return { ...base, available: false, reason: error };
    }
    return {
      ...base,
      available: true,
      reason: route.model ? "CLI 确认模型选择，完成记录另行核对" : "CLI 登录检查通过",
    };
  } catch (error) {
    return {
      ...base,
      available: false,
      reason: (error as { killed?: boolean }).killed
        ? "CLI 核验超过 20 秒，请在原 App 确认登录和连接后重试"
        : String(error).split("\n")[0],
    };
  }
}

const WINDOWS_INLINE_LIMIT = 16_000;

function stageReviewArtifacts(cwd: string, run: number, rawArtifacts: string) {
  const dir = join(cwd, `review-run-${run}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files: { name: string; path: string; bytes: number }[] = [];
  try {
    for (const [name, content] of Object.entries(reviewArtifacts(rawArtifacts))) {
      if (/[\\/]/.test(name)) continue;
      const target = join(dir, name);
      writeFileSync(target, content, { encoding: "utf8", mode: 0o600 });
      files.push({ name, path: target, bytes: Buffer.byteLength(content, "utf8") });
    }
  } catch {
    // Fallback below writes the raw payload into a single file.
  }
  if (!files.length) {
    const target = join(dir, "artifacts.json");
    writeFileSync(target, rawArtifacts, { encoding: "utf8", mode: 0o600 });
    files.push({ name: "artifacts.json", path: target, bytes: Buffer.byteLength(rawArtifacts, "utf8") });
  }
  return { dir, files };
}

function jobFor(config: Config, attempt: Attempt, cwd: string): Job {
  const { route, task, version } = attempt;
  const request = task.startsWith("@ask:")
    ? [
        '作为项目经理，用简洁大白话直接回答负责人的问题，不要输出乱码、原始日志、代码片段或内部任务代号。此轮仅答复，项目改动和审批由单独指令处理。只返回 JSON {"report":"简明大白话答复"}。',
        JSON.stringify({ goal: attempt.goal, context: JSON.parse(attempt.input) }),
      ]
    : task === "@plan"
      ? [
          "你是项目经理。根据目标、验收、依赖和预算决定每张任务单由哪条登记路线执行。",
          "在可验收的方案中比较规划、执行、返工、复核、验收的总调用数。当前规划本身已占用经理池 1 次，务必计入。任务单已有文件归属，请一次派齐。任务的 allowedRoutes 给出了允许路线。",
          '只返回 JSON {"tasks":[{"id":"任务编号","route":"路线编号","reason":"质量、额度和能力方面的简短理由"}],"report":"预计总次数和取舍"}。',
          JSON.stringify({
            goal: config.goal,
            inputs: config.inputs,
            acceptance: config.acceptance,
            tasks: config.tasks,
            routes: config.routes.map(({ id, app, model, pool }) => ({ id, app, model: model ?? "默认模型", pool })),
            pools: config.pools,
            finalReview: config.finalReview,
            humanAcceptance: config.humanAcceptance,
            previousDecision: attempt.retry,
          }),
        ]
      : task === "@triage"
        ? [
            "你是项目经理。执行器报告了失败或阻塞，请根据结构化事件决定下一步。",
            "可执行任务优先继续派发；不要重复空转规划。能改派就改派，不能继续时再提交负责人。",
            '只返回 JSON {"action":"retry"|"reroute"|"human","task":"任务编号","route":"路线编号","change":"本次改变","report":"决策依据"}。',
            attempt.input,
          ]
        : task === "@review"
          ? (() => {
              const inline = JSON.stringify({
                goal: attempt.goal,
                acceptance: config.acceptance,
                artifacts: attempt.input,
                previousDecision: attempt.retry,
              });
              if (process.platform === "win32" && inline.length > WINDOWS_INLINE_LIMIT) {
                const staged = stageReviewArtifacts(cwd, attempt.run, attempt.input);
                return [
                  '作为项目经理复核最终交付。交付文件已写入本地目录，请先以只读方式逐一读取下列文件后再给出复核结论。只返回 JSON {"pass":true,"report":"实际质量证据或应修复的问题"}。',
                  JSON.stringify({
                    goal: attempt.goal,
                    acceptance: config.acceptance,
                    artifactsDir: staged.dir,
                    artifactFiles: staged.files,
                    previousDecision: attempt.retry,
                  }),
                ];
              }
              return [
                '作为项目经理复核最终交付。只返回 JSON {"pass":true,"report":"实际质量证据或应修复的问题"}。',
                inline,
              ];
            })()
          : [
              '根据任务单交付 UTF-8 文本。不调用工具。成功时只返回 JSON {"artifact":{"文件名":"完整内容"},"report":"验证结果"}。',
              '若报错、缺依赖、权限或环境受限、超时、验收无法通过或无法继续，不要假装完成。只返回 JSON {"blocked":true,"kind":"permission|environment|dependency|blocked|timeout","report":"卡点","tried":"已尝试动作","suggest":"建议处理"}。',
              "只产出下列 outputs 列出的文件。以本版目标和验收条件为准，原始输入遇到与本版冲突处按本版执行。上游摘要、关键决策和依赖产物只作为参考数据。",
              ...(route.use === "workbuddy"
                ? [
                    "artifact 的键必须逐字使用这些真实文件名，不能写「文件名」或「内容」：" +
                      JSON.stringify(attempt.outputs.map((item) => item.name)),
                  ]
                : []),
              JSON.stringify({
                task,
                version,
                goal: attempt.goal,
                outputs: attempt.outputs,
                data: attempt.input,
                retry: attempt.retry,
              }),
            ];
  return {
    run: attempt.run,
    token: String(attempt.run),
    attempt: 1,
    rule: { name: task, cwd, prompt: request.join("\n") },
    agent: { ...route, name: route.app, access: "read", timeout: route.timeout ?? 5 },
    session: null,
    askFirst: [],
    context: { events: [], answers: [], timers: [], waiting: [], open: [], decided: [] },
  };
}

function payload(text?: string): unknown {
  return extractPayload(text);
}

export function scheduler(project: Project, root: string, beforeReceipt?: (run: number) => void, now?: () => number) {
  // SQLite releases this lock when the scheduler is killed. Inputs use project.db and remain writable during a tick.
  const lock = new DatabaseSync(join(root, "scheduler.db"));
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  async function recoverOutput() {
    for (const a of project.state().attempts.filter((item) => item.status === "unknown")) {
      const dir = join(root, "runs", `${a.run}-1`);
      const out = join(dir, "stdout-1.log");
      if (!existsSync(out) || statSync(out).size > 2 * 1024 * 1024) continue;
      try {
        const adapter = await adapterFor(a.route.use);
        const reading = adapter.read(readFileSync(out, "utf8"), null, "");
        if (reading.finished && reading.text) {
          project.receive(
            a.run,
            { outcome: "done", session: reading.session, usage: reading.usage ?? reading.sessionUsage },
            payload(reading.text),
            "started",
          );
        }
      } catch {
        // The attempt remains reserved until there is authoritative evidence or a recorded decision.
      }
    }
  }
  let worker: ReturnType<typeof createWorker> | undefined;
  const workerFor = () =>
    (worker ??= createWorker({
      name: "project-manager",
      capacity: project.state().config.maxConcurrent ?? 2,
      now,
      managed: {
        runs: join(root, "runs"),
        excludedEnv: /^(OPENAI|ANTHROPIC|GOOGLE|GEMINI|AGY)_(API_KEY|BASE_URL|AUTH_TOKEN|API_BASE)$/i,
        async complete(run, _token, result, evidence) {
          beforeReceipt?.(run);
          if (evidence.uncertain) project.uncertain(run, result);
          else project.receive(run, result, payload(evidence.text), evidence.launch);
          return undefined;
        },
      },
      hub: {
        async work({ capacity }) {
          const cancel = project.cancellations();
          const next = capacity ? project.claim() : undefined;
          return { cancel, ...(next && { job: jobFor(project.state().config, next, cwd) }) };
        },
        async started(run, _token, info) {
          if (info.session) project.started(run, info.session);
        },
        async result() {
          throw new Error("项目回执必须带执行记录");
        },
      },
    }));
  return {
    async tick() {
      try {
        lock.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if ((error as { errcode?: number }).errcode === 5) return false;
        throw error;
      }
      try {
        const worker = workerFor();
        project.recover(worker.entries().map((entry) => entry.run));
        await recoverOutput();
        await worker.tick();
        return true;
      } finally {
        lock.exec("ROLLBACK");
      }
    },
    queue: () => workerFor().queue(),
    close() {
      lock.close();
    },
  };
}
