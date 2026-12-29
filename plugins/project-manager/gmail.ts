import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Project, type Source } from "./project.ts";
import { progressText, summarize } from "./summary.ts";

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
    const quote = text.search(/^(?:\s*>|On .+ wrote:\s*$|.+写道[：:]\s*$|-----Original Message-----)/im);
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

export function applyMessage(project: Project, source: Source, text: string) {
  if (/^(状态|进度|status)[？?]?$/i.test(text)) return { status: true };
  const approval = /^审批\s+(\d+)\s+([a-z0-9-]+)$/i.exec(text);
  if (approval) {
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
          `审批请复制进度邮件中的对应回复。修改任务请从电脑填写，或使用说明里的带版本邮件格式。\n\n${progressText(summarize(view, root))}`,
      );
      save(root, state);
    }
    if (state.owner !== gmail.email.toLowerCase()) throw new Error("当前 Gmail 登录账号与项目绑定的账号不同");
    if (state.thread) {
      const items =
        (await gmail.request<{ messages?: Mail[] }>(`threads/${encodeURIComponent(state.thread)}?format=minimal`))
          .messages ?? [];
      const unseen = items
        .filter((item) => !state.seen.includes(item.id) && item.labelIds?.includes("SENT"))
        .slice(0, 4);
      const details = await Promise.all(
        unseen.map((item) => gmail.request<Mail>(`messages/${encodeURIComponent(item.id)}?format=full`)),
      );
      for (const mail of details) {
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
            enqueue(state, "reply/" + mail.id, `这封消息需要处理：${(e as Error).message.slice(0, 400)}`);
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
