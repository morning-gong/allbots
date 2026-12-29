import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { localActor } from "./local-actor.ts";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { privateDirectory } from "../../host/files.ts";
import { HOME } from "../../host/home.ts";
import { answerDraft, draftRevision, draftStatus, prepare, readDraft, startDraft, withIntakeLock } from "./intake.ts";
import { summarize } from "./summary.ts";
import { Project, type Config } from "./project.ts";
import {
  goalStatus,
  goalStarted,
  hasGoalDraft,
  goalProposal,
  prepareGoal,
  planGoal,
  readApprovedPlanning,
} from "./goal-proposal.ts";
import {
  capability,
  resolveRoutes,
  scheduler,
  probeRoutingCapabilities,
  routingCapabilitiesFromChecks,
} from "./run.ts";
import { catalog } from "../workbuddy/agent.ts";
import { listProjectMemoryRevisions, readProjectMemory, type MemorySharing } from "./memory-view.ts";
import { readMemoryAudit } from "./memory-access.ts";

const help = `agent-autoloop project capabilities <配置.json>
agent-autoloop project workbuddy-models [官方 CLI 路径]
agent-autoloop project draft <项目> <发起入口>
agent-autoloop project goal-prepare <项目> <owner-envelope.json>
agent-autoloop project goal-plan <项目> <授权哈希>
agent-autoloop project code-validate <项目> <owner-test-request.json>
agent-autoloop project answer <项目> <goal|acceptance|manager|budget> <答案.txt>
agent-autoloop project prepare <项目> <配置.json>
agent-autoloop project confirm <项目> <确认编号>
agent-autoloop project start <项目> <已确认配置.json> <发起入口>
agent-autoloop project status <项目>
agent-autoloop project progress <项目>
agent-autoloop project timeline <项目>
agent-autoloop project memory <project> [revision]
agent-autoloop project memory-history <project>
agent-autoloop project memory-enable <project> <owner-policy.json>
agent-autoloop project memory-disable <project>
agent-autoloop project memory-audit <project>
agent-autoloop project checkpoint-list <project>
agent-autoloop project model-refresh <project>
agent-autoloop project model-route <project> <task>
agent-autoloop project model-policy <project> <owner-policy.json>
agent-autoloop project idea-code-adopt <project> <owner-request.json>
agent-autoloop project gmail <login|check|open|sync|watch> [参数]
agent-autoloop project run <项目> [--watch|--tick]
agent-autoloop project grant <项目> <入口>
agent-autoloop project input <项目> <入口> <指令.json>
agent-autoloop project export <项目> <新目录>
agent-autoloop project install-skill <App 的 skills 目录>`;

function rootFor(id: string) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(id ?? "")) throw new Error("请指定有效的项目编号");
  return join(HOME, "projects", id);
}

function json(file: string) {
  return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function keyFor(root: string, entry: string) {
  return createHmac("sha256", readFileSync(join(root, "entry.key")))
    .update(entry)
    .digest("hex");
}

const show = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function refreshRouting(project: Project) {
  const state = project.state();
  const reports = await probeRoutingCapabilities(state.config);
  if (JSON.stringify(project.state().config.modelRouting) !== JSON.stringify(state.config.modelRouting))
    throw new Error("Owner routing policy changed during capability checks; refresh the current policy");
  project.registerRoutingCapabilities(
    { entry: state.config.entries[0], actor: localActor(), id: randomUUID() },
    reports,
  );
  return reports.map(({ route, ...report }) => ({ route: route.id, ...report }));
}

function combinedValidationAction(id: string, state: ReturnType<Project["state"]>) {
  if (state.codeReviewGate?.status !== "awaiting-owner-combined-validation") return undefined;
  return {
    required: "owner-only",
    instruction:
      "Inspect and combine the isolated worktree changes in your own clean integration checkout. Explicitly approve the local Node test command before running it.",
    command: "agent-autoloop project code-validate " + id + " <owner-test-request.json>",
    request: {
      checkout: "path to owner-controlled integration checkout",
      expectedHead: "exact integrated Git commit SHA",
      argv: ["--test", "path/to/owner-approved.test.mjs"],
      acknowledgeLocalCode: true,
    },
    note: "This is an example request, not an authorization or a command executed by the scheduler.",
  };
}

export default async function projectCommand([action, id, extra, last]: string[]) {
  if (!action || action === "--help") return console.log(help);
  if (action === "workbuddy-models") {
    const program = id || process.env.WORKBUDDY_CLI_ENTRY;
    const models = await catalog(program);
    const routes = models.map((model, i) => ({
      id: "wb-" + (i + 1),
      app: "WorkBuddy",
      use: "workbuddy",
      model,
      pool: "tencent",
      ...(program ? { program } : {}),
    }));
    return show({ models, routes, liveVerified: false });
  }
  if (action === "gmail") return (await import("./gmail-command.ts")).gmailCommand(id, extra);
  if (action === "capabilities") {
    const config = json(id) as Config;
    Project.validate(config);
    resolveRoutes(config);
    return show(await Promise.all(config.routes.map(capability)));
  }
  if (action === "install-skill") {
    if (!id) throw new Error(help);
    const target = resolve(id, "project-manager");
    const source = resolve(import.meta.dirname, "../../skills/project-manager");
    if (existsSync(target)) throw new Error("目标已有 project-manager Skill");
    mkdirSync(id, { recursive: true });
    const staging = `${target}.${randomUUID()}`;
    mkdirSync(staging);
    for (const file of ["SKILL.md", "usage.md", "example.json"]) copyFileSync(join(source, file), join(staging, file));
    renameSync(staging, target);
    return show({ installed: target });
  }
  const root = rootFor(id);
  if (action === "timeline") {
    if (extra !== undefined || last !== undefined) throw new Error(help);
    return show((await import("./timeline.ts")).readTimeline(root));
  }
  if (action === "goal-prepare") return show(prepareGoal(root, json(extra)));
  if (action === "goal-plan") return show(await planGoal(root, extra));
  const goal = hasGoalDraft(root);
  if (goal && ["prepare", "start"].includes(action)) throw new Error("Goal draft must use goal-plan and confirm");
  if (action === "draft") {
    if (goal) {
      const status = goalStatus(root)!;
      if (goalStarted(root) || status.entry !== extra) throw new Error("Use the original entry and project status");
      return show(status);
    }
    return show(startDraft(root, extra));
  }
  const draft = readDraft(root);
  const started = goal ? goalStarted(root) : existsSync(join(root, "project.db"));
  if (goal && !started && action === "status") return show(goalStatus(root));
  if (action === "answer") {
    if (started || !draft) throw new Error("请先建立未启动的 draft");
    return show(
      withIntakeLock(root, () => {
        if (existsSync(join(root, "project.db"))) throw new Error("项目已启动");
        const answered = answerDraft(
          root,
          readDraft(root)!,
          extra,
          readFileSync(last, "utf8")
            .replace(/^\uFEFF/, "")
            .trim(),
        );
        return hasGoalDraft(root) ? goalStatus(root) : answered;
      }),
    );
  }
  if (action === "prepare") {
    if (started || !draft) throw new Error("请先建立未启动的 draft");
    const config = json(extra) as Config;
    return show(
      withIntakeLock(root, () => {
        if (existsSync(join(root, "project.db"))) throw new Error("项目已启动");
        return prepare(root, readDraft(root)!, config);
      }),
    );
  }
  if (action === "start" || action === "confirm") {
    if (started) throw new Error("项目已启动，请查看 status");
    if (draft && action === "start") throw new Error("草稿须先 prepare，再用 confirm 确认方案");
    const goalPlan = goal ? goalProposal(root, extra) : undefined;
    if (goal && !goalPlan) throw new Error("Current goal proposal requires its exact authorization and confirmation");
    const proposal = goalPlan ?? draftRevision(draft);
    if (action === "confirm" && (!proposal || proposal.revision !== extra))
      throw new Error("确认编号不匹配，请查看 status 中的当前方案");
    const config = proposal?.config ?? (json(extra) as Config);
    const entry = goalPlan?.entry ?? draft?.entry ?? last;
    Project.validate(config);
    if (!goalPlan) resolveRoutes(config);
    if (!config.entries.includes(entry)) throw new Error("发起入口未登记");
    const capabilities = await Promise.all(config.routes.map(capability));
    show(capabilities);
    // An explicitly routed project may register alternative producers that are temporarily unavailable. The
    // manager and independent final reviewer are still required, and ordinary dispatch must later prove a
    // currently eligible route. The legacy all-routes validation remains unchanged without the owner opt-in.
    const requiredRoutes = config.modelRouting?.enabled
      ? new Set([config.manager, ...(config.finalReview ? [config.reviewRoute ?? config.manager] : [])])
      : undefined;
    const unavailable = capabilities.filter(
      (item) => !item.available && (!requiredRoutes || requiredRoutes.has(item.id)),
    );
    if (unavailable.length)
      throw new Error(
        `请确认登记路线。可选替代：${
          capabilities
            .filter((c) => c.available)
            .map((c) => c.identity)
            .join("、") || "无"
        }`,
      );
    privateDirectory(root);
    withIntakeLock(root, () => {
      const latest = readDraft(root);
      if (goalStarted(root) || (!goalPlan && hasGoalDraft(root)))
        throw new Error("Project or goal authorization already exists");
      const approval = goalPlan ? readApprovedPlanning(root, extra) : undefined;
      if (!goalPlan && proposal && draftRevision(latest)?.revision !== proposal.revision)
        throw new Error("核验期间方案已修改，请确认当前编号");
      if (!proposal && latest) throw new Error("草稿须先 prepare，再用 confirm 确认方案");
      const key = join(root, "entry.key");
      if (existsSync(key) && (!goalPlan || readFileSync(key).length !== 32)) throw new Error("项目编号已存在");
      const project = new Project(root);
      try {
        if (!existsSync(key)) writeFileSync(key, randomBytes(32), { mode: 0o600, flag: "wx" });
        const source = { entry, actor: localActor(), id: proposal?.revision ?? randomUUID() };
        project.create(config, source, approval);
        if (config.modelRouting?.enabled)
          project.registerRoutingCapabilities(
            { entry, actor: source.actor, id: randomUUID() },
            routingCapabilitiesFromChecks(config, capabilities),
          );
      } finally {
        project.close();
      }
    });
    return show({ id, manager: config.manager, root });
  }
  if (goal && !started) throw new Error("Goal draft requires explicit planning authorization and confirmation");
  if (draft && !started) {
    if (action === "status") return show(draftStatus(draft));
    throw new Error("草稿等待回答或确认。请先 prepare 并用 confirm 确认当前方案");
  }
  if (!existsSync(join(root, "project.db"))) throw new Error("项目尚未创建");
  if (["memory", "memory-history", "memory-audit"].includes(action)) {
    if (last !== undefined || (action !== "memory" && extra !== undefined)) throw new Error(help);
    const db = new DatabaseSync(join(root, "project.db"), { readOnly: true });
    try {
      const stored = db.prepare("SELECT state FROM project WHERE id=1").get();
      if (!stored) throw new Error("Project memory is unavailable");
      const saved = JSON.parse(String(stored.state)) as ReturnType<Project["state"]>;
      if (action === "memory-audit") {
        if (!saved.config?.memorySharing?.enabled) {
          // Revoking sharing immediately blocks every worker, but the original local owner must still
          // be able to investigate the metadata-only access history. No content or grant is returned.
          const start = saved.inputs?.filter((input) => input.kind === "start");
          if (start?.length !== 1 || start[0].actor !== localActor())
            throw new Error("Project memory sharing is not enabled by the owner");
        }
        return show(readMemoryAudit(root));
      }
      if (!saved.config?.memorySharing?.enabled) throw new Error("Project memory sharing is not enabled by the owner");
      if (action === "memory-history") return show(listProjectMemoryRevisions(db));
      const snapshot = readProjectMemory(db, extra);
      if (!snapshot) throw new Error("Requested project memory snapshot is not available");
      return show(snapshot);
    } finally {
      db.close();
    }
  }
  const project = new Project(root);
  try {
    const state = project.state();
    if (action === "model-refresh") {
      if (extra !== undefined || last !== undefined) throw new Error(help);
      return show(await refreshRouting(project));
    }
    if (action === "model-route") {
      if (!extra || last !== undefined) throw new Error(help);
      return show(project.routing(extra));
    }
    if (action === "checkpoint-list") {
      if (extra !== undefined || last !== undefined) throw new Error(help);
      const start = state.inputs.filter((input) => input.kind === "start");
      if (start.length !== 1 || start[0].actor !== localActor())
        throw new Error("Only the original local project creator may inspect checkpoint history");
      // Metadata only, including historical/revoked snapshots. Worker reads remain scoped and current-only.
      return show(project.checkpointHistory());
    }
    if (action === "model-policy") {
      if (!extra || last !== undefined) throw new Error(help);
      const policy = json(extra);
      if (!policy || typeof policy !== "object" || Array.isArray(policy))
        throw new Error("Use an explicit owner model-routing policy object");
      const disabled = policy.enabled === false && Object.keys(policy).length === 1;
      return show(
        project.setModelRouting(
          { entry: state.config.entries[0], actor: localActor(), id: randomUUID() },
          disabled ? undefined : policy,
        ),
      );
    }
    if (action === "memory-enable") {
      if (!extra || last !== undefined) throw new Error(help);
      const policy = json(extra) as MemorySharing;
      const checkpoints =
        !!policy &&
        typeof policy === "object" &&
        (Object.hasOwn(policy, "checkpointPublishers") ||
          (!!policy.readers && Object.values(policy.readers).some((rule) => rule?.checkpoints === true)));
      let entry = state.config.entries[0];
      const actor = localActor();
      if (checkpoints) {
        const start = state.inputs.filter((input) => input.kind === "start");
        if (start.length !== 1 || start[0].actor !== actor)
          throw new Error("Only the original local project creator may grant provisional checkpoint sharing");
        entry = start[0].entry;
      }
      project.enableMemory({ entry, actor, id: randomUUID() }, policy);
      return show(project.memory());
    }
    if (action === "memory-disable") {
      if (extra !== undefined || last !== undefined) throw new Error(help);
      project.disableMemory({ entry: state.config.entries[0], actor: localActor(), id: randomUUID() });
      return show({ enabled: false });
    }
    if (action === "code-validate")
      return await (await import("./source-review-command.ts")).codeValidationCommand(project, root, extra, last, show);
    if (action === "idea-code-adopt") {
      if (!extra || last !== undefined) throw new Error(help);
      const request = json(extra);
      if (
        !request ||
        typeof request !== "object" ||
        Array.isArray(request) ||
        Object.keys(request).some((k) => !["id", "key", "sha256", "acknowledgePinnedWorkspace"].includes(k)) ||
        typeof request.id !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(request.id) ||
        typeof request.key !== "string" ||
        !/^@idea:[1-9][0-9]*$/.test(request.key) ||
        typeof request.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(request.sha256) ||
        request.acknowledgePinnedWorkspace !== true
      )
        throw new Error(
          "Supply an owner-authored request with a stable id, exact idea key and proposal SHA-256, and acknowledgePinnedWorkspace:true. This grants one new editing task in the existing pinned Git repository only.",
        );
      // Local private-project command, not an entry token, prompt, Gmail reply or worker tool.
      // Derive its authority from the original start record, never an identity asserted in the JSON.
      const start = state.inputs.filter((input) => input.kind === "start");
      if (start.length !== 1 || start[0].actor !== localActor())
        throw new Error("Only the original local project creator may grant a new coding task");
      return show(
        project.adoptCodingIdea(
          { entry: start[0].entry, actor: localActor(), id: request.id },
          request.key,
          request.sha256,
          true,
        ),
      );
    }
    if (action === "status")
      return show({ ...state, progress: summarize(state, root), ownerAction: combinedValidationAction(id, state) });
    if (action === "progress") return show(summarize(state, root));
    if (action === "grant" || action === "input") {
      if (!state.config.entries.includes(extra)) throw new Error("该入口未授权");
      const key = keyFor(root, extra);
      if (action === "grant") return console.log(key);
      const token = process.env.AGENT_AUTOLOOP_PROJECT_TOKEN ?? "";
      if (token.length !== key.length || !timingSafeEqual(Buffer.from(token), Buffer.from(key)))
        throw new Error("入口密钥不正确");
      const data = json(last);
      const source = { entry: extra, actor: localActor(), id: data.id };
      if (data.kind === "idea") {
        const { kind: _, ...request } = data;
        return show(project.idea(source, request));
      } else if (data.kind === "idea-decision") {
        if (Object.keys(data).some((k) => !["kind", "id", "key", "sha256", "decision"].includes(k)))
          throw new Error("Invalid idea decision fields");
        return show(project.ideaDecision(source, data.key, data.sha256, data.decision));
      } else if (data.kind === "route-next") {
        if (Object.keys(data).some((k) => !["kind", "id", "task", "version", "route", "reason"].includes(k)))
          throw new Error("Invalid next-route request fields");
        return show(project.requestRoute(source, data.task, data.version, data.route, data.reason));
      } else if (data.kind === "update") project.update(source, data.task, data.version, data.patch);
      else if (data.kind === "add-task") project.addTask(source, data.task, data.route);
      else if (data.kind === "decision") project.decide(source, data.approval, data.decision);
      else if (data.kind === "manager") {
        const selected = state.config.routes.find((r) => r.id === data.route);
        if (!selected) throw new Error("经理路线未登记");
        const report = await capability(selected);
        if (!report.available) throw new Error(report.reason);
        project.changeManager(source, data.route, data.change);
      } else if (data.kind === "reconcile") {
        if (!["not-executed", "recover"].includes(data.resolution)) throw new Error("尝试核实结论无效");
        project.receive(
          data.run,
          data.resolution === "recover"
            ? { outcome: "done", session: data.session }
            : { outcome: "failed", error: data.evidence },
          data.payload,
          data.resolution === "recover" ? "started" : "not-started",
          { source, evidence: data.evidence },
        );
      } else if (data.kind === "reference") project.note(source, data.text);
      else project.control(source, data.task, data.kind, data.value);
      return show({ status: project.state().status });
    }
    if (action === "run") {
      if (extra !== undefined && extra !== "--watch" && extra !== "--tick") throw new Error(help);
      let nextRoutingRefresh = 0,
        lastRoutingPolicy = "";
      const runner = scheduler(project, root, undefined, undefined, {
        refreshCapabilities: async () => {
          const current = project.state(),
            policy = current.config.modelRouting;
          const signature = JSON.stringify(policy);
          if (signature !== lastRoutingPolicy) {
            lastRoutingPolicy = signature ?? "";
            nextRoutingRefresh = 0;
          }
          if (
            !policy?.enabled ||
            !current.tasks.some((t) => !t.accepted && !t.cancelled) ||
            Date.now() < nextRoutingRefresh
          )
            return;
          const age = policy.capabilityMaxAgeMs ?? 600000;
          if (!project.routingCapabilitiesFresh(Date.now())) await refreshRouting(project);
          nextRoutingRefresh = Date.now() + Math.max(1000, Math.floor(age / 2));
        },
      });
      let owned = false;
      try {
        do {
          owned = await runner.tick();
          const current = project.state();
          if (
            extra === "--tick" ||
            (current.status === "accepted" && !current.attempts.some((a) => a.status === "reserved"))
          )
            break;
          if (extra !== "--watch") {
            const queue = runner.queue();
            if (
              !owned ||
              !current.attempts.some((a) => a.status === "reserved") ||
              (queue.active === 0 &&
                queue.receipts > 0 &&
                queue.pending.every((item) => (item.retryAt ?? 0) > Date.now()))
            )
              break;
          }
          await setTimeout(350);
        } while (true);
      } finally {
        runner.close();
      }
      const current = project.state();
      return show({
        status: current.status,
        approvals: current.approvals.filter((a) => !a.decision),
        uncertain: current.attempts.filter((a) => a.status === "unknown").map((a) => a.run),
        budget: current.budget,
        dispatch: current.dispatch,
        incidents: current.incidents.filter((item) => item.status !== "resolved"),
        queue: runner.queue(),
        schedulerBusy: !owned,
        codeReviewGate: current.codeReviewGate,
        ownerAction: combinedValidationAction(id, current),
      });
    }
    if (action === "export") {
      if (!state.delivery) throw new Error("项目需要完成最终验收才能导出");
      const target = resolve(extra);
      if (existsSync(target)) throw new Error("导出目标已存在，请指定新目录");
      const stage = `${target}.agent-autoloop-${randomUUID()}`;
      mkdirSync(stage);
      for (const [name, content] of Object.entries(state.delivery))
        writeFileSync(join(stage, name), content, { flag: "wx" });
      // Rename publishes the checked set together. A previous export is kept.
      renameSync(stage, target);
      return show({ output: target, evidence: state.evidence });
    }
    throw new Error(help);
  } finally {
    project.close();
  }
}
