// Run the same assertion-backed offline fixtures used by regression and acceptance.
// This orchestration demo never probes a real provider or points the test runner at an existing user project.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

const quickStages = [
  {
    title: "Model routing and failure recovery",
    description:
      "Two real local fixture workers start on fast/low. Only a failed task's next attempt can use strong/high.",
    file: "tests/project-routing-live-e2e.test.ts",
    expectedTests: 2,
  },
  {
    title: "Two authenticated entries and scoped live suggestions",
    description:
      "The owner starts a project; a separate registered entry sends a targeted suggestion and a manager idea while both original workers run.",
    file: "tests/project-dynamic-live-e2e.test.ts",
    expectedTests: 1,
  },
  {
    title: "Budget gates and bounded additions",
    description:
      "Exercise the actual Project state machine: a manager budget gate cannot starve independent work, and automatic additions must fit existing commitments.",
    file: "tests/project-dynamic-integration.test.ts",
    expectedTests: 2,
    names:
      "exhausted manager call budget gates only the idea|even an authorized automatic addition requires budget for existing commitments and new work",
  },
  {
    title: "Live provisional checkpoint sharing",
    description:
      "Three real local workers use separate read/publish tokens over loopback HTTP; the producer continues, a permitted peer reads, and a third is denied.",
    file: "tests/project-checkpoint-live-e2e.test.ts",
    expectedTests: 1,
  },
] as const;
const fullStage = {
  title: "Real Git worktrees and renewed combined acceptance",
  description:
    "A local owner adopts one exact coding idea. The new task edits its own pinned worktree; the old accepted task stays unchanged. A fresh combined Node test and independent review precede human acceptance.",
  file: "tests/project-coding-live-e2e.test.ts",
  expectedTests: 1,
  timeoutMs: 600000,
} as const;

function isolatedEnvironment(root: string): NodeJS.ProcessEnv {
  const home = join(root, "home");
  const temp = join(root, "fixtures");
  mkdirSync(home);
  mkdirSync(temp);
  const gitTemplate = join(root, "git-template");
  mkdirSync(gitTemplate);
  const gitConfig = join(home, "gitconfig");
  writeFileSync(gitConfig, "", { flag: "wx" });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(?:AGENT_AUTOLOOP_|OPENAI_|ANTHROPIC_|GOOGLE_|GEMINI_|AGY_|ANTIGRAVITY_|CODEX_|CLAUDE_|WORKBUDDY_|CODEBUDDY_|TENCENT_|GIT_)/i.test(
          key,
        ) &&
        !/^(?:NODE_OPTIONS|NODE_PATH|NODE_USE_ENV_PROXY|TEMP|TMP|TMPDIR|PATH|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(
          key,
        ),
    ),
  );
  const oldPath = Object.entries(process.env).find(([key]) => key.toUpperCase() === "PATH")?.[1];
  return {
    ...env,
    PATH: [dirname(process.execPath), oldPath].filter(Boolean).join(delimiter),
    AGENT_AUTOLOOP_HOME: home,
    AGENT_AUTOLOOP_RULES: join(home, "rules.json"),
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    NO_PROXY: "127.0.0.1,localhost,::1",
    // Fixture Git commands must not inherit caller repository selection, global hooks or remotes.
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TEMPLATE_DIR: gitTemplate,
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function main() {
  const options = process.argv.slice(2);
  if (options.length === 1 && options[0] === "--help") {
    console.log("Usage: npm run demo [-- --full]");
    return 0;
  }
  if (options.length > 1 || (options.length === 1 && options[0] !== "--full"))
    throw new Error("Usage: npm run demo [-- --full]");
  const full = options[0] === "--full";
  const stages = full ? [...quickStages, fullStage] : quickStages;
  if (Number(process.versions.node.split(".")[0]) < 24)
    throw new Error("The offline demo requires Node.js 24 or newer.");
  const repo = resolve(import.meta.dirname, "..");
  const root = mkdtempSync(join(tmpdir(), "allbots-offline-demo-"));
  let passed = 0;
  try {
    const env = isolatedEnvironment(root);
    if (
      full &&
      spawnSync("git", ["--version"], { env, stdio: "ignore", windowsHide: true, timeout: 5000 }).status !== 0
    )
      throw new Error("The --full demo requires a local Git executable.");
    console.log("allbots offline project demo");
    console.log(
      "Actual local CLI fixtures, scheduler and SQLite / HTTP operations. No live model calls or provider credentials.",
    );
    console.log(
      "Each numbered stage uses a separate temporary fixture project; this is not a single continuous project.",
    );
    for (const [index, stage] of stages.entries()) {
      const label = `[${index + 1}/${stages.length}] ${stage.title}`;
      console.log("\n" + label + "\n" + stage.description);
      const report = join(root, "stage-" + (index + 1) + ".tap");
      const timeoutMs = "timeoutMs" in stage ? stage.timeoutMs : 180000;
      const args = [
        "--disable-warning=ExperimentalWarning",
        "--test",
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        "--test-reporter=tap",
        "--test-reporter-destination=" + report,
        "--test-concurrency=1",
        "--test-timeout=" + timeoutMs,
        ...("names" in stage ? ["--test-name-pattern=" + stage.names] : []),
        stage.file,
      ];
      console.log("Running " + stage.file + ("names" in stage ? " (2 focused budget cases)" : ""));
      const result = spawnSync(process.execPath, args, {
        cwd: repo,
        env,
        stdio: "inherit",
        windowsHide: true,
        timeout: timeoutMs + 30000,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        console.error(`Failed: ${label} (exit ${result.status ?? result.signal ?? "unknown"}).`);
        return 1;
      }
      // Node's test runner can return 0 when a name filter matches no cases. Refuse that false green,
      // and refuse skipped/todo cases too. Keep the human-facing spec report as genuine output.
      const tap = readFileSync(report, "utf8");
      const count = (name: string) => {
        const matches = [...tap.matchAll(new RegExp("^# " + name + " (\\d+)\\r?$", "gm"))];
        return matches.length ? Number(matches.at(-1)![1]) : undefined;
      };
      if (
        count("tests") !== stage.expectedTests ||
        count("pass") !== stage.expectedTests ||
        ["fail", "cancelled", "skipped", "todo"].some((key) => count(key) !== 0)
      ) {
        console.error("Failed: " + label + " did not execute every expected case.");
        return 1;
      }
      passed++;
      console.log("Verified: " + label);
    }
    console.log(`\nCompleted ${passed}/${stages.length} stages successfully. No real vendor was contacted.`);
    return 0;
  } finally {
    // The root was uniquely created by this invocation; never clean the source checkout or user home.
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    console.log("Temporary demo data cleaned.");
  }
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
