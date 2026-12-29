import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Project, type Source } from "./project.ts";
import { progressText, summarize } from "./summary.ts";
import { isCodingIdea, isIdeaApproval } from "./attention.ts";

type Header = { name: string; value: string };
type Part = { mimeType?: string; filename?: string; body?: { data?: string }; parts?: Part[]; headers?: Header[] };
export type Mail = { id: string; threadId: string; labelIds?: string[]; internalDate?: string; payload?: Part };
export type Gmail = { email: string; request<T>(path: string, body?: unknown): Promise<T> };
type Outbox = { key: string; text: string; status: "queued" | "sending" | "sent"; checkAt?: number };
type Binding = {
  owner: string;
  subject: string;
  nonce: string;
  thread?: string;
  parent?: string;
  seen: string[];
  outbox: Outbox[];
  progress?: string;
  progressSequence?: number;
};
const file = (root: string) => join(root, "gmail-channel.json");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function save(root: string, state: Binding) {
  const temp = file(root) + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
  renameSync(temp, file(root));
}

function header(mail: Mail, name: string) {
  return mail.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
}

function address(value: string) {
  const addr = /<([^<>]+)>\s*$/.exec(value)?.[1] ?? value;
  return addr.trim().toLowerCase();
}

function plain(part?: Part): string {
  if (!part || part.filename) return "";
  if (part.mimeType === "text/plain" && part.body?.data) {
    const text = Buffer.from(part.body.data, "base64url").toString("utf8").replace(/\r\n/g, "\n");
    const quote = text.search(
      /^(?:\s*>|On .+ wrote:\s*$|.+写道[：:]\s*$|-----Original Message-----|-{2,}\s*Forwarded message\s*-{2,}|Begin forwarded message:\s*$)/im,
    );
    return (quote < 0 ? text : text.slice(0, quote)).trim();
  }
  if (!part.mimeType?.startsWith("multipart/")) return "";
  return (part.parts ?? []).map(plain).find(Boolean) ?? "";
}

export function incoming(mail: Mail, binding: Pick<Binding, "owner" | "subject" | "thread">): string | undefined {
  if (
    !binding.thread ||
    mail.threadId !== binding.thread ||
    !mail.labelIds?.includes("SENT") ||
    address(header(mail, "from")) !== binding.owner ||
    address(header(mail, "to")) !== binding.owner ||
    header(mail, "x-agent-autoloop") ||
    header(mail, "message-id").endsWith("@agent-autoloop.local>") ||
    header(mail, "subject").replace(/^(?:re:\s*)+/i, "") !== binding.subject
  )
    return;
  return plain(mail.payload) || undefined;
}

const ideaCommand = /^(?:idea-decision|idea|suggest)(?:\s|[:：]|$)/i;
const localCodingCommand =
  /^(?:(?:agent-autoloop|allbots|node[ \t]+bin[\\/]agent-autoloop\.ts)[ \t]+project[ \t]+|project[ \t]+)?idea-code-adopt(?:\s|[:：]|$)/i;
const codingDecisionHint =
  "编码新增必须由原项目负责人在本机核对完整方案后执行 project idea-code-adopt；Gmail 不能授权编码任务。可回复「状态」查看本机操作方式或完整的 dismiss 关闭口令。";
class LocalCodingDecisionRequired extends Error {
  constructor() {
    super(codingDecisionHint);
  }
}
function ideaSource(source: Source): Source {
  // The authenticated Gmail message ID is the durable idempotency key, not text supplied inside a reply.
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(source.id)
    ? source
    : { ...source, id: "gmail-" + digest(source.id) };
}

export function applyMessage(project: Project, source: Source, text: string) {
  if (/^(状态|进度|status)[？?]?$/i.test(text)) return { status: true };
  if (localCodingCommand.test(text)) throw new LocalCodingDecisionRequired();
  const decision = /^idea-decision[ \t]+(@idea:[1-9]\d{0,15})[ \t]+([a-f0-9]{64})[ \t]+([a-z0-9][a-z0-9-]{0,79})$/.exec(
    text,
  );
  if (decision) {
    const coding = project.state().ideas?.some((i) => i.key === decision[1] && isCodingIdea(i));
    if (decision[3] === "adopt-code" || (coding && decision[3] !== "dismiss")) throw new LocalCodingDecisionRequired();
    const item = project.ideaDecision(ideaSource(source), decision[1], decision[2], decision[3]);
    return { text: `意图 ${item.key} 的决定已登记。回复「状态」查看当前结果。`, key: item.key };
  }
  const suggestion = /^suggest[ \t]+([a-z][a-z0-9-]{0,47})[ \t]+([1-9]\d{0,15})[ \t]+([\s\S]+)$/.exec(text);
  const managerIdea = /^idea[ \t]+([\s\S]+)$/.exec(text);
  if (suggestion || managerIdea) {
    const auth = ideaSource(source);
    const ideaText = (suggestion ? suggestion[3] : managerIdea![1]).trim();
    if (!ideaText) throw new Error("意图或建议内容不能为空");
    const item = project.idea(
      auth,
      suggestion
        ? {
            id: auth.id,
            mode: "suggestion",
            targetTask: suggestion[1],
            baseVersion: Number(suggestion[2]),
            text: ideaText,
          }
        : { id: auth.id, mode: "manager", text: ideaText },
    );
    return {
      text: suggestion
        ? `建议 ${item.key} 已记录。读取取决于原版本的安全检查点，不保证原模型即时读取或接受；不会直接改变任务要求。`
        : `意图 ${item.key} 已登记，经理将按项目预算分析。新的修订或冲突方案须用对应哈希确认。`,
      key: item.key,
    };
  }
  if (ideaCommand.test(text))
    throw new Error("请使用 idea <内容>、suggest <任务> <版本> <内容> 或状态中的完整 idea-decision 口令");
  const approval = /^审批\s+(\d+)\s+([a-z0-9-]+)$/i.exec(text);
  if (approval) {
    const state = project.state();
    const idea = state.approvals.find((a) => a.id === Number(approval[1]) && isIdeaApproval(a));
    if (
      idea &&
      (approval[2] === "adopt-code" ||
        approval[2] === "adopt-coding" ||
        state.ideas?.some((i) => i.key === idea.task && isCodingIdea(i)))
    )
      throw new LocalCodingDecisionRequired();
    if (idea) throw new Error("这项意图需要状态中的完整 idea-decision 哈希口令，不接受通用审批");
    project.decide(source, Number(approval[1]), approval[2]);
    return { text: `审批 #${approval[1]} 已登记：${approval[2]}。` };
  }
  const revision = /^修改\s+([a-z][a-z0-9-]*)\s+(\d+)\s*\n([\s\S]+)$/.exec(text);
  if (revision) {
    project.update(source, revision[1], Number(revision[2]), JSON.parse(revision[3]));
    return { text: `任务 ${revision[1]} 的修订已登记。若版本冲突，会在进度中列出待审批项。` };
  }
  if (/^(审批|修改)(?:\s|$)/.test(text)) throw new Error("请按回信中的审批或修改格式发送");
  const key = project.ask(source, text.replace(/^问[：:\s]+/, ""));
  return { text: "已把问题交给项目经理。回复按该项目预算执行。", key };
}

function sanitizeMailText(text: string) {
  return text
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .slice(0, 10_000);
}

function enqueue(state: Binding, key: string, text: string) {
  if (!state.outbox.some((item) => item.key === key))
    state.outbox.push({ key, text: sanitizeMailText(text), status: "queued" });
}

function messageId(state: Binding, item: Outbox) {
  return `<${digest(state.nonce + item.key).slice(0, 40)}@agent-autoloop.local>`;
}

function rawMessage(state: Binding, item: Outbox) {
  const body =
    Buffer.from(item.text, "utf8")
      .toString("base64")
      .match(/.{1,76}/g)
      ?.join("\r\n") ?? "";
  const headers = [
    `From: ${state.owner}`,
    `To: ${state.owner}`,
    `Subject: ${state.subject}`,
    `Message-ID: ${messageId(state, item)}`,
    "X-Agent-Autoloop: project",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  if (state.parent && /^<[\x21-\x7e]+>$/.test(state.parent))
    headers.push(`In-Reply-To: ${state.parent}`, `References: ${state.parent}`);
  return Buffer.from([...headers, "", body].join("\r\n")).toString("base64url");
}

function settleSend(state: Binding, item: Outbox, receipt: { id: string; threadId: string }) {
  if (!receipt.id || !receipt.threadId) throw new Error("Gmail 返回的发送状态待核实");
  if (state.thread && state.thread !== receipt.threadId) throw new Error("Gmail 将消息放入了新会话，需核对原线程");
  item.status = "sent";
  state.thread = receipt.threadId;
  state.parent ??= messageId(state, item);
}

async function sendOne(gmail: Gmail, root: string, state: Binding) {
  const now = Date.now();
  const uncertain = state.outbox.find((item) => item.status === "sending" && (item.checkAt ?? 0) <= now);
  if (uncertain) {
    uncertain.checkAt = now + 60_000;
    save(root, state);
    const q = new URLSearchParams({
      q: "in:sent rfc822msgid:" + messageId(state, uncertain).slice(1, -1),
      maxResults: "2",
    });
    const receipt = (await gmail.request<{ messages?: Mail[] }>("messages?" + q)).messages?.[0];
    if (receipt) {
      settleSend(state, uncertain, receipt);
      save(root, state);
    }
  }
  const next = state.outbox.find((item) => item.status === "queued");
  if (!next || (!state.thread && next.key !== "welcome")) return;
  next.status = "sending";
  next.checkAt = now + 30_000;
  save(root, state);
  try {
    const receipt = await gmail.request<{ id: string; threadId: string }>("messages/send", {
      raw: rawMessage(state, next),
      ...(state.thread && { threadId: state.thread }),
    });
    settleSend(state, next, receipt);
    save(root, state);
  } catch (error) {
    if (/^Error: Gmail API HTTP (?:400|401|403|404|429)$/.test(String(error))) {
      next.status = "queued";
      save(root, state);
    }
    throw error;
  }
}

export function fingerprintOf(summary: ReturnType<typeof summarize>) {
  return digest(
    JSON.stringify([
      summary.status,
      summary.waits.map((w) => [
        w.task,
        w.version,
        ["passed", "failed", "timeout", "unconfirmed", "cancelled"].includes(w.reason) ? w.reason : "waiting",
      ]),
      summary.approvals.map((a) => [a.id, a.recommendation, a.options.map((o) => [o.id, o.calls, o.tokens])]),
      summary.nextActions.map((a) => a.kind),
      summary.ideas.map((idea) => [
        idea.key,
        idea.status,
        idea.targetTask,
        idea.baseVersion,
        idea.targetRun,
        idea.attempt,
        idea.proposalSha256,
        idea.action,
        idea.priority,
        idea.coding,
        idea.affected,
        idea.holds,
        idea.related,
        idea.decision,
        idea.automatic,
        idea.availability,
        idea.eligibleRun,
        idea.options.map((option) => [option.id, "channel" in option ? option.channel : "entry"]),
      ]),
    ]),
  );
}

export async function syncGmail(root: string, id: string, project: Project, gmail: Gmail, open = false) {
  const lock = new DatabaseSync(join(root, "gmail-sync.db"));
  try {
    try {
      lock.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if ((e as { errcode?: number }).errcode === 5) return { busy: true };
      throw e;
    }
    let state: Binding;
    if (existsSync(file(root))) state = JSON.parse(readFileSync(file(root), "utf8"));
    else {
      if (!open) throw new Error("请先明确运行 project gmail open <项目>，绑定并发送欢迎邮件给自己的 Gmail");
      if (!/^[^\s@<>]+@[^\s@<>]+$/.test(gmail.email)) throw new Error("邮箱身份无效");
      state = {
        owner: gmail.email.toLowerCase(),
        subject: `[agent-autoloop:${id}]`,
        nonce: randomUUID(),
        seen: [],
        outbox: [],
      };
      const view = project.state();
      state.progress = fingerprintOf(summarize(view, root));
      project.enableGmail({ entry: view.config.entries[0], actor: state.owner, id: `gmail-binding-${state.nonce}` });
      enqueue(
        state,
        "welcome",
        `这是项目经理的 Gmail 会话。\n回复「状态」查看进度，回复「问 你的问题」让经理答复。\n` +
          `idea <内容> 提交经理分析，suggest <任务> <版本> <内容> 记录版本化建议。普通意图决定只复制进度中的完整 idea-decision 口令；编码新增只能在本机另行授权，不能邮件采纳。\n` +
          `其他审批请复制进度邮件中的对应回复。修改任务请从电脑填写，或使用说明里的带版本邮件格式。\n\n${progressText(summarize(view, root))}`,
      );
      save(root, state);
    }
    if (state.owner !== gmail.email.toLowerCase()) throw new Error("当前 Gmail 登录账号与项目绑定的账号不同");
    if (state.thread) {
      const items =
        (await gmail.request<{ messages?: Mail[] }>(`threads/${encodeURIComponent(state.thread)}?format=minimal`))
          .messages ?? [];
      const unseen = items
        .filter(
          (item) =>
            typeof item.id === "string" &&
            item.id.length > 0 &&
            !state.seen.includes(item.id) &&
            item.labelIds?.includes("SENT"),
        )
        .slice(0, 4);
      const details = await Promise.all(
        unseen.map((item) => gmail.request<Mail>(`messages/${encodeURIComponent(item.id)}?format=full`)),
      );
      for (const [i, mail] of details.entries()) {
        // A replayed or mismatched full message cannot borrow an authenticated thread listing's ID.
        if (mail.id !== unseen[i].id) continue;
        const text = incoming(mail, state);
        if (text) {
          try {
            const response = applyMessage(project, { entry: "gmail", actor: state.owner, id: mail.id }, text);
            enqueue(
              state,
              "reply/" + mail.id,
              response.status ? progressText(summarize(project.state(), root)) : response.text!,
            );
          } catch (e) {
            enqueue(
              state,
              "reply/" + mail.id,
              e instanceof LocalCodingDecisionRequired
                ? codingDecisionHint
                : ideaCommand.test(text) || localCodingCommand.test(text)
                  ? "这封意图消息未生效。请回复「状态」，核对任务当前版本、方案完整哈希和可选口令，再重新提交。"
                  : `这封消息需要处理：${(e as Error).message.slice(0, 400)}`,
            );
          }
        }
        state.seen.push(mail.id);
        save(root, state);
      }
      const view = project.state();
      for (const a of view.attempts.filter((item) => item.task.startsWith("@ask:gmail:") && item.status !== "reserved"))
        enqueue(
          state,
          `answer/${a.run}/${a.status}`,
          a.status === "unknown"
            ? "经理答复的原尝试状态待核实。"
            : (a.report ?? a.result?.error ?? "经理没有返回有效答复。"),
        );
      const summary = summarize(view, root);
      const fingerprint = fingerprintOf(summary);
      if (state.progress && state.progress !== fingerprint) {
        state.progressSequence = (state.progressSequence ?? 0) + 1;
        enqueue(state, `progress/${state.progressSequence}/${fingerprint}`, progressText(summary));
      }
      state.progress = fingerprint;
    }
    save(root, state);
    await sendOne(gmail, root, state);
    return {
      thread: state.thread,
      owner: state.owner,
      pending: state.outbox.filter((item) => item.status !== "sent").map(({ key, status }) => ({ key, status })),
    };
  } finally {
    lock.close();
  }
}
