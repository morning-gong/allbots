import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { commandLine } from "../../host/command.ts";
import { cli, explicitModel, safeCliEnv } from "./agent.ts";

const [model, resume, program, prompt, promptFile] = process.argv.slice(2);
if (!model || !explicitModel(model) || (!prompt && !promptFile)) throw new Error("需要具体模型编号和任务内容");
const [executable, args] = commandLine([
  ...cli(program || undefined),
  "-p",
  "--output-format",
  "stream-json",
  "--verbose",
  "--tools",
  "",
  "--setting-sources",
  "",
  "--permission-mode",
  "dontAsk",
  "--disallowedTools",
  "Agent",
  "Read",
  "Write",
  "Edit",
  "Bash",
  "Glob",
  "Grep",
  "PowerShell",
  "EnterPlanMode",
  "ExitPlanMode",
  "TaskCreate",
  "TaskGet",
  "TaskUpdate",
  "TaskList",
  "TaskStop",
  "TaskOutput",
  "WebFetch",
  "WebSearch",
  "Skill",
  "AskUserQuestion",
  "StructuredOutput",
  "ToolSearch",
  "DeferExecuteTool",
  "SendMessage",
  "TeamCreate",
  "TeamDelete",
  "ImageGen",
  "ViewImage",
  "LibraryUpload",
  "VideoGen",
  "AudioTranscribe",
  "A2AGetAgentCard",
  "A2ASendMessage",
  "A2AGetTask",
  "A2ACancelTask",
  "ListMcpResources",
  "ReadMcpResource",
  "MessageColleague",
  "SpeakInChannel",
  "ChannelTasks",
  "CreateColleague",
  "CreateChannel",
  "ListColleagues",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
  "--max-turns",
  "1",
  "--model",
  model,
  ...(resume ? ["--resume", resume] : []),
  ...(promptFile ? ["--input-format", "text"] : ["--", prompt]),
]);
console.log(JSON.stringify({ type: "autoloop-workbuddy-model", model }));
const child = spawn(executable, args, {
  env: safeCliEnv(),
  stdio: [promptFile ? "pipe" : "ignore", "inherit", "inherit"],
  windowsHide: true,
});
if (promptFile) {
  child.stdin?.on("error", () => {});
  child.stdin?.end(readFileSync(promptFile));
}
child.on("error", () => {
  process.exitCode = 1;
});
child.on("close", (code) => {
  process.exitCode = code ?? 1;
});
