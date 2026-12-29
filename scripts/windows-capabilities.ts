// Non-invasive local test prerequisite report. No account, platform service, or permission setting is changed.
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "allbots-link-probe-"));
try {
  const target = join(home, "target.txt");
  const directory = join(home, "target-directory");
  writeFileSync(target, "allbots local test fixture");
  mkdirSync(directory);
  function probe(name: string, type: "file" | "dir" | "junction", destination: string) {
    const path = join(home, name);
    try {
      symlinkSync(destination, path, type);
      return { name, type, created: lstatSync(path).isSymbolicLink() };
    } catch (error) {
      const failure = error as NodeJS.ErrnoException;
      return { name, type, created: false, code: failure.code ?? "UNKNOWN" };
    }
  }
  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        node: process.version,
        probes: [
          probe("file-link", "file", target),
          probe("directory-link", "dir", directory),
          ...(process.platform === "win32" ? [probe("directory-junction", "junction", directory)] : []),
        ],
        note: "Diagnostic only; this does not pass or skip any test, change privileges, or test a service/vendor.",
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(home, { recursive: true, force: true });
}
