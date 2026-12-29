// The common behavior suite plus native process/service checks. POSIX shell fixtures and macOS install paths run on Unix;
// windows.test.ts and install-smoke-windows.ts exercise their native launch, stop, recovery and installation counterparts.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";

const unix = new Set([
  "adapters",
  "browser-handoff",
  "business-recipes",
  "channels",
  "ci-scope",
  "claude-app",
  "desktop",
  "delivery-run",
  "dsh",
  "example-plugins",
  "examples",
  "install",
  "loop",
  "plugin-node-path",
  "recipes",
  "releases",
  "service-plist",
  "service-running",
  "try",
  "uninstall",
  "up-lock",
  "windows-service-update",
  "worker",
  "worker-login-shell",
  "worker-lookup",
  "worker-path",
  "worker-tidy",
]);
const files = readdirSync("tests")
  .filter((file) => file.endsWith(".test.ts") && file !== "simulation.test.ts" && !unix.has(file.slice(0, -8)))
  .map((file) => `tests/${file}`);
// Each file may itself launch multiple PowerShell/Node/agent processes. Bound *test-file* parallelism; the
// eight-actor concurrency test still runs all eight actors. Tests, assertions and timeouts stay unchanged.
const jobs = process.env.ALLBOTS_WINDOWS_TEST_JOBS ?? String(Math.min(2, availableParallelism()));
if (!/^[1-8]$/.test(jobs)) throw new Error("ALLBOTS_WINDOWS_TEST_JOBS must be an integer from 1 to 8");
const result = spawnSync(
  process.execPath,
  ["--disable-warning=ExperimentalWarning", "--test", "--test-concurrency=" + jobs, ...files],
  {
    stdio: "inherit",
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
