import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function stageContext(root: string, input: unknown) {
  const dir = resolve(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files: {
    key: string;
    path: string;
    sha256: string;
    bytes: number;
    lines: number;
    sections: { heading: string; line: number }[];
  }[] = [];
  const visit = (value: unknown, key: string): unknown => {
    if (typeof value === "string" && value.length > 8000) {
      const sha256 = createHash("sha256").update(value).digest("hex");
      const path = join(dir, sha256 + ".txt");
      if (!existsSync(path)) writeFileSync(path, value, { encoding: "utf8", mode: 0o600, flag: "wx" });
      if (createHash("sha256").update(readFileSync(path)).digest("hex") !== sha256)
        throw new Error("Context file hash mismatch");
      const lines = value.split(/\r?\n/);
      const sections = lines
        .flatMap((line, i) => {
          const heading = /^#{1,6}\s+(.{1,160})$/.exec(line)?.[1];
          return heading ? [{ heading, line: i + 1 }] : [];
        })
        .slice(0, 40);
      files.push({ key, path, sha256, bytes: Buffer.byteLength(value), lines: lines.length, sections });
      return { ref: sha256, excerpt: value.slice(0, 512), complete: false };
    }
    if (Array.isArray(value)) return value.map((item, i) => visit(item, key + "/" + i));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, visit(v, key + "/" + k.replaceAll("~", "~0").replaceAll("/", "~1"))]),
      );
    return value;
  };
  return { data: visit(input, ""), files };
}
