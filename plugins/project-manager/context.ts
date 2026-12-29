import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const FORMAT = "allbots-context-v1";
const INLINE = 12_000;
const PAGE_BYTES = 8_000;
const FANOUT = 16;
type FileRef = { path: string; sha256: string; bytes: number };
type TextRef = FileRef & { lines: number; sections: { heading: string; line: number }[] };
type Row =
  | { key: string; kind: "array" | "object" }
  | { key: string; kind: "value"; value: unknown }
  | { key: string; kind: "text"; file: TextRef; excerpt: string };
type PageRef = FileRef & { firstKey: string; lastKey: string };

export function stageContext(root: string, input: unknown) {
  const dir = resolve(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  // Keep paths inside a stored manifest relative: copying a run must not change the identity of its evidence.
  function save(text: string, ext: "txt" | "json"): FileRef {
    const bytes = Buffer.from(text, "utf8");
    const sha256 = hash(bytes);
    const path = sha256 + "." + ext;
    const target = join(dir, path);
    try {
      writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (hash(readFileSync(target)) !== sha256) throw new Error("Context file hash mismatch");
    return { path, sha256, bytes: bytes.length };
  }
  const files: (TextRef & { key: string })[] = [];
  const rows: Row[] = [];
  const visit = (value: unknown, key: string): unknown => {
    if (typeof value === "string" && value.length > 8000) {
      const lines = value.split(/\r?\n/);
      const sections: TextRef["sections"] = [];
      for (let i = 0; i < lines.length && sections.length < 40; i++) {
        const heading = /^#{1,6}\s+(.{1,160})$/.exec(lines[i])?.[1];
        if (heading) sections.push({ heading, line: i + 1 });
      }
      const file = { ...save(value, "txt"), lines: lines.length, sections };
      const excerpt = value.slice(0, 512);
      files.push({ ...file, key, path: join(dir, file.path) });
      rows.push({ key, kind: "text", file, excerpt });
      return { ref: file.sha256, excerpt, complete: false };
    }
    if (Array.isArray(value)) {
      rows.push({ key, kind: "array" });
      return value.map((item, i) => visit(item, key + "/" + i));
    }
    if (value && typeof value === "object") {
      rows.push({ key, kind: "object" });
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, visit(v, key + "/" + k.replaceAll("~", "~0").replaceAll("/", "~1"))]),
      );
    }
    rows.push({ key, kind: "value", value });
    return value;
  };
  const inline = { data: visit(input, ""), files };
  if (JSON.stringify(inline).length <= INLINE) return inline;

  // Every JSON Pointer has a row, even an empty container. Directories advertise sorted pointer ranges, so a
  // reader can find one named artifact without loading unrelated leaves or treating an excerpt as its original.
  rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const blocks: PageRef[] = [];
  let batch: Row[] = [];
  let bytes = 0;
  function flush() {
    const body = JSON.stringify({ format: FORMAT, entries: batch }, null, 2);
    blocks.push({ ...save(body, "json"), firstKey: batch[0].key, lastKey: batch.at(-1)!.key });
    batch = [];
    bytes = 0;
  }
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row));
    if (batch.length && (bytes + size > PAGE_BYTES || batch.length === FANOUT)) flush();
    batch.push(row);
    bytes += size;
  }
  flush();
  let pages = blocks;
  while (pages.length > 1) {
    const next: PageRef[] = [];
    for (let i = 0; i < pages.length; i += FANOUT) {
      const group = pages.slice(i, i + FANOUT);
      const body = JSON.stringify({ format: FORMAT, pages: group }, null, 2);
      next.push({ ...save(body, "json"), firstKey: group[0].firstKey, lastKey: group.at(-1)!.lastKey });
    }
    pages = next;
  }
  const top = pages[0];
  const path = join(dir, top.path);
  return {
    data: { format: FORMAT, manifest: top.sha256, entries: rows.length, complete: false },
    files: [
      {
        key: "",
        path,
        sha256: top.sha256,
        bytes: top.bytes,
        lines: readFileSync(path, "utf8").split("\n").length,
        sections: [],
      },
    ],
  };
}
