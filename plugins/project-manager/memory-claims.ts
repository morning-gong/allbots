// Optional, literal selections from an ordinary accepted output, never model reasoning or a free-form summary.
// A digest establishes provenance and integrity, not the truth of a statement within an artifact.
import { createHash } from "node:crypto";

export type MemoryClaim = { artifact: string; takeaway: string; artifactSha256: string; quoteHash: string };
export const MAX_MEMORY_CLAIMS = 4;
export const MAX_MEMORY_TAKEAWAY = 240;
const MIN_TAKEAWAY = 16;
const MAX_ARTIFACT_BYTES = 128 * 1024; // The authorized evidence index has the same complete-file limit.
const filename = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const privateName =
  /(?:^|[._ -])(?:secrets?|credentials?|passwords?|passwd|private[-_ ]?keys?|api[-_ ]?keys?|access[-_ ]?tokens?|refresh[-_ ]?tokens?|chat[-_ ]?history|chat[-_ ]?logs?|raw[-_ ]?chats?|chats?|messages?|conversations?|transcripts?|sessions?|prompts?|private[-_ ]?reasoning|chain[-_ ]?of[-_ ]?thought)(?:$|[._ -])|\.(?:pem|key|pfx|p12|sqlite|db)(?:\.|$)/i;
// Deliberately conservative recognizable patterns, not a general PII detector. In particular a safe-looking
// sentence from a recognizable private transcript, credential file or hidden reasoning record is not eligible.
const privateText =
  /(?:-----BEGIN|\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|glpat-|AKIA|ASIA|AIza)[A-Za-z0-9_-]{8,}|\beyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}|(?:api[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|auth(?:orization)?[\s_-]*(?:key|token)|bearer|password|passwd|credentials?|private[\s_-]*key|system[\s_-]*prompt|private[\s_-]*reasoning|chain[\s_-]*of[\s_-]*thought|chat[\s_-]*(?:history|transcript)|密钥|口令|密码|私钥|凭据|令牌|私有推理|系统提示词|聊天记录)|\b(?:secret|token|key|pwd|pass|authorization)\b\s*["']?\s*[:=]|\b(?:user|assistant|system|developer|analysis|reasoning)\s*:|["']role["']\s*:\s*["'](?:user|assistant|system|developer)["']|["'](?:analysis|reasoning|chain_of_thought)["']\s*:)/iu;
const quotePrivate =
  /(?:[\\/@\u2044\u2215\u29f8]|https?:|www\.|[A-Za-z0-9_+=-]{24,}|\bsecret\b|<\/?(?:analysis|think|reasoning|system|user|assistant)>)/iu;
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const exactKeys = (v: unknown, keys: readonly string[]): v is Record<string, unknown> =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) &&
  Reflect.ownKeys(v).length === keys.length &&
  keys.every((key) => Object.hasOwn(v, key));

function claim(artifact: unknown, takeaway: unknown, text: unknown): MemoryClaim | undefined {
  if (
    typeof artifact !== "string" ||
    !filename.test(artifact) ||
    privateName.test(artifact) ||
    typeof takeaway !== "string" ||
    takeaway.length > MAX_MEMORY_TAKEAWAY * 2 ||
    !takeaway.trim() ||
    takeaway !== takeaway.trim() ||
    typeof text !== "string" ||
    text.length > MAX_ARTIFACT_BYTES ||
    !text.isWellFormed() ||
    Buffer.byteLength(text, "utf8") > MAX_ARTIFACT_BYTES ||
    !takeaway.isWellFormed() ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(takeaway) ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\p{Cf}/u.test(text) ||
    !text.includes(takeaway)
  )
    return;
  const normalizedFile = text.normalize("NFKC");
  if (
    privateText.test(normalizedFile) ||
    /<\/?(?:analysis|think|reasoning|system|user|assistant)>/iu.test(normalizedFile)
  )
    return;
  const length = Array.from(takeaway).length;
  // Do not claim a tiny fragment is useful evidence. Very short files may only be shared in full.
  const short = text.length < MIN_TAKEAWAY * 2 && Array.from(text).length < MIN_TAKEAWAY;
  if (length > MAX_MEMORY_TAKEAWAY || (short ? text !== takeaway : length < MIN_TAKEAWAY)) return;
  const normalized = takeaway.normalize("NFKC");
  if (privateText.test(normalized) || quotePrivate.test(normalized) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(normalized))
    return;
  return { artifact, takeaway, artifactSha256: digest(text), quoteHash: digest(takeaway) };
}

/** Malformed optional payloads fail closed as an empty list; the underlying terminal receipt stays valid. */
export function validateMemoryClaims(value: unknown, artifacts: Record<string, string>): MemoryClaim[] {
  try {
    if (!Array.isArray(value) || value.length > MAX_MEMORY_CLAIMS) return [];
    const result: MemoryClaim[] = [],
      seen = new Set<string>();
    for (const item of value) {
      if (
        !exactKeys(item, ["artifact", "takeaway"]) ||
        typeof item.artifact !== "string" ||
        !Object.hasOwn(artifacts, item.artifact)
      )
        return [];
      const checked = claim(item.artifact, item.takeaway, artifacts[item.artifact]);
      if (!checked) return [];
      const id = checked.artifact + "\0" + checked.quoteHash;
      if (seen.has(id)) return [];
      seen.add(id);
      result.push(checked);
    }
    return result;
  } catch {
    return [];
  }
}

/** Revalidate persisted claims against the exact currently accepted bytes, including both stored digests. */
export function verifyMemoryClaim(value: unknown, artifact: string, text: string): MemoryClaim | undefined {
  try {
    if (!exactKeys(value, ["artifact", "takeaway", "artifactSha256", "quoteHash"]) || value.artifact !== artifact)
      return;
    const checked = claim(artifact, value.takeaway, text);
    if (checked && value.artifactSha256 === checked.artifactSha256 && value.quoteHash === checked.quoteHash)
      return checked;
  } catch {
    // A corrupt optional historical claim must not block a project mutation or disclose its content.
  }
}
