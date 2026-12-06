import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { privateDirectory } from "../../host/files.ts";

type Client = { client_id: string; client_secret: string };
type Credentials = Client & { refresh_token: string; email: string };
type Tokens = { access_token: string; expires_in: number; refresh_token?: string };
const scope = ["gmail.readonly", "gmail.send"].map((s) => "https://www.googleapis.com/auth/" + s).join(" ");
const tokenFile = (home: string) => join(home, "gmail", "credentials.json");

async function token(client: Client, data: Record<string, string>): Promise<Tokens> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: client.client_id, client_secret: client.client_secret, ...data }),
    signal: AbortSignal.timeout(12_000),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`Gmail OAuth HTTP ${res.status}，请检查连接或重新运行 gmail login`);
  const value = (await res.json()) as Tokens;
  if (!value.access_token || !Number.isFinite(value.expires_in)) throw new Error("Google 没有返回有效访问凭据");
  return value;
}

async function request<T>(access: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/" + path, {
    headers: { Authorization: "Bearer " + access, ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(12_000),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`Gmail API HTTP ${res.status}`);
  return (await res.json()) as T;
}

export async function loginGmail(home: string, file: string) {
  const { installed } = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!installed || typeof installed.client_id !== "string" || typeof installed.client_secret !== "string")
    throw new Error("需要 Google OAuth 的桌面应用客户端 JSON 文件");
  const client: Client = { client_id: installed.client_id, client_secret: installed.client_secret };
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(64).toString("base64url");
  let redirect = "";
  let accept!: (code: string) => void;
  let reject!: (error: Error) => void;
  const code = new Promise<string>((resolve, fail) => {
    accept = resolve;
    reject = fail;
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1/");
    const valid = req.method === "GET" && url.pathname === "/gmail-oauth" && url.searchParams.get("state") === state;
    const received = valid && url.searchParams.get("code");
    res.writeHead(received ? 200 : 400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(received ? "已收到授权。请回到 agent-autoloop 终端。" : "此请求未完成授权。");
    if (received) accept(received);
    else if (valid && url.searchParams.has("error")) reject(new Error("Gmail 授权未获同意"));
  });
  await new Promise<void>((resolve, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", resolve);
  });
  const timer = setTimeout(() => reject(new Error("等待 Gmail 授权超时，请重新运行 gmail login")), 180_000);
  try {
    const port = (server.address() as { port: number }).port;
    redirect = `http://127.0.0.1:${port}/gmail-oauth`;
    const query = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirect,
      response_type: "code",
      scope,
      access_type: "offline",
      prompt: "consent",
      state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    console.log(
      "请在本机浏览器打开 Google 授权链接，选你要使用的 Gmail。\nhttps://accounts.google.com/o/oauth2/v2/auth?" + query,
    );
    const grant = await token(client, {
      code: await code,
      redirect_uri: redirect,
      grant_type: "authorization_code",
      code_verifier: verifier,
    });
    if (!grant.refresh_token) throw new Error("Google 未返回离线授权，请重新同意 Gmail 权限");
    const profile = await request<{ emailAddress: string }>(grant.access_token, "profile");
    if (!/^[^\s@<>]+@[^\s@<>]+$/.test(profile.emailAddress)) throw new Error("未能核实 Gmail 邮箱身份");
    privateDirectory(join(home, "gmail"));
    const target = tokenFile(home);
    const temp = target + "." + randomUUID();
    writeFileSync(
      temp,
      JSON.stringify({ ...client, email: profile.emailAddress.toLowerCase(), refresh_token: grant.refresh_token }),
      { mode: 0o600, flag: "wx" },
    );
    renameSync(temp, target);
    return profile.emailAddress;
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close();
  }
}

export function gmailClient(home: string) {
  let credentials: Credentials;
  try {
    credentials = JSON.parse(readFileSync(tokenFile(home), "utf8"));
  } catch {
    throw new Error("本机后台尚未取得 Gmail 授权，请先运行 project gmail login <桌面应用客户端.json>");
  }
  let access = "";
  let expires = 0;
  return {
    email: credentials.email,
    async request<T>(path: string, body?: unknown) {
      if (!access || Date.now() + 30_000 >= expires) {
        const grant = await token(credentials, {
          grant_type: "refresh_token",
          refresh_token: credentials.refresh_token,
        });
        access = grant.access_token;
        expires = Date.now() + grant.expires_in * 1000;
      }
      return await request<T>(access, path, body);
    },
  };
}
