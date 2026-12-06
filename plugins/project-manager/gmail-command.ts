import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { HOME } from "../../host/home.ts";
import { syncGmail } from "./gmail.ts";
import { gmailClient, loginGmail } from "./gmail-oauth.ts";
import { Project } from "./project.ts";
import { scheduler } from "./run.ts";

const show = (value: unknown) => console.log(JSON.stringify(value, null, 2));

export async function gmailCommand(mode: string, value?: string) {
  if (mode === "login") {
    if (!value) throw new Error("用法：project gmail login <桌面应用客户端.json>");
    return show({ email: await loginGmail(HOME, value) });
  }
  if (mode === "check") {
    const gmail = gmailClient(HOME);
    const profile = await gmail.request<{ emailAddress: string }>("profile");
    if (profile.emailAddress.toLowerCase() !== gmail.email) throw new Error("Gmail 登录账号与保存的身份不同");
    return show({ email: gmail.email, connected: true });
  }
  if (!value || !/^[a-z][a-z0-9-]{0,47}$/.test(value) || !["open", "sync", "watch"].includes(mode))
    throw new Error("用法：project gmail <open|sync|watch> <项目>");
  const root = join(HOME, "projects", value);
  if (!existsSync(join(root, "project.db"))) throw new Error("请先在电脑上确认项目方案");
  const gmail = gmailClient(HOME);
  const project = new Project(root);
  try {
    if (mode !== "watch") return show(await syncGmail(root, value, project, gmail, mode === "open"));
    if (!existsSync(join(root, "gmail-channel.json"))) throw new Error("请先运行 project gmail open <项目>");
    const runner = scheduler(project, root);
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    async function loop(step: () => Promise<unknown>, every: number) {
      let delay = 0;
      while (!abort.signal.aborted) {
        try {
          await setTimeout(delay, undefined, { signal: abort.signal });
          await step();
          delay = every;
        } catch (error) {
          if (abort.signal.aborted) return;
          console.error((error as Error).message);
          delay = Math.min(120_000, Math.max(every, delay * 2));
        }
      }
    }
    try {
      await Promise.all([loop(() => runner.tick(), 500), loop(() => syncGmail(root, value, project, gmail), 15_000)]);
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      runner.close();
    }
  } finally {
    project.close();
  }
}
