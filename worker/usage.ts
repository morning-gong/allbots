// A session's running total isn't what a launch used; how far the total rose during the launch is. The launch keeps
// where the total stood when it began, because a worker that stops after moving this file on reads that launch again.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HOME } from "../host/home.ts";
import {
  mergeUsage,
  usageMeasured,
  usageReported,
  USAGE_FIELDS,
  type Usage,
  type UsageField,
} from "../protocol/validate.ts";
import type { Reading } from "./agents.ts";

const DIRECTORY = path.join(HOME, "worker", "usage");
export const ZERO_USAGE: Usage = { input: 0, output: 0, cached: 0, cost: 0 };

/** A provider's numeric fields only. Missing, invalid or fractional token counts are never invented as zero. */
export function normalizedUsage(values: Partial<Record<UsageField, unknown>>, partial?: UsageField[]) {
  const result: Usage = {};
  for (const field of USAGE_FIELDS) {
    const count = values[field];
    if (
      typeof count === "number" &&
      Number.isFinite(count) &&
      count >= 0 &&
      (field === "cost" || Number.isSafeInteger(count))
    )
      result[field] = count;
  }
  if (partial) {
    const flags = partial.filter((field) => result[field] !== undefined);
    if (flags.length) result.partial = flags;
  }
  if (result.input !== undefined && result.cached !== undefined && result.cached > result.input) {
    // An inclusive input cannot be smaller than its cached subset. Retain that subset as a proven lower bound.
    result.input = result.cached;
    result.partial = USAGE_FIELDS.filter((field) => field === "input" || result.partial?.includes(field));
  }
  return Object.keys(result).length ? result : undefined;
}

/** A split-input schema reports uncached input, cache reads and cache writes independently. The sum is exact only
 * if all three components are known, or an independently supplied total and output prove the inclusive input. */
export function splitInputUsage(uncached: unknown, read: unknown, write: unknown, output: unknown, total?: unknown) {
  const token = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
  const pieces = [token(uncached), token(read), token(write)];
  const known = pieces.filter((n): n is number => n !== undefined);
  const minimum = known.reduce((n, part) => n + part, 0);
  const out = token(output);
  const sum = token(total);
  const viaTotal = sum !== undefined && out !== undefined && sum >= out + minimum ? sum - out : undefined;
  const exact = known.length === pieces.length;
  const disagreement = exact && sum !== undefined && out !== undefined && sum - out !== minimum;
  const input = exact ? Math.max(minimum, viaTotal ?? minimum) : (viaTotal ?? (known.length ? minimum : undefined));
  return normalizedUsage(
    { input, output: out, cached: pieces[1] },
    !disagreement && (exact || viaTotal !== undefined) ? [] : ["input"],
  );
}

// A session's name comes from the agent program, so it isn't used as a file name.
const file = (adapter: string, session: string) => {
  const name = createHash("sha256")
    .update(JSON.stringify([adapter, session]))
    .digest("hex");
  return path.join(DIRECTORY, `${name}.json`);
};

export function loadUsage(adapter: string, session: string): Usage | undefined {
  try {
    return JSON.parse(readFileSync(file(adapter, session), "utf8"));
  } catch {
    return undefined;
  }
}

export function saveUsage(adapter: string, session: string, usage: Usage) {
  mkdirSync(DIRECTORY, { recursive: true, mode: 0o700 });
  const target = file(adapter, session);
  writeFileSync(`${target}.tmp`, JSON.stringify(usage), { mode: 0o600 });
  renameSync(`${target}.tmp`, target);
}

/** With no idea where a total began, or one that fell, what the launch used is unknown: neither nothing nor everything. */
export function usageDelta(total: Usage, baseline: Usage | undefined): Usage | undefined {
  if (!baseline) return undefined;
  const rise: Usage = {};
  for (const field of USAGE_FIELDS) {
    const now = usageReported(total, field);
    const before = usageReported(baseline, field);
    if (now === undefined || before === undefined || !usageMeasured(baseline, field)) continue;
    if (now < before) return undefined;
    rise[field] = now - before;
    if (!usageMeasured(total, field)) (rise.partial ??= []).push(field);
  }
  return normalizedUsage(rise, rise.partial);
}

/** Managed projects launch a new session for each attempt. Restart recovery may use this same zero-baseline rule. */
export function freshReadingUsage(seen: Pick<Reading, "usage" | "sessionUsage">): Usage | undefined {
  return mergeUsage(seen.usage, seen.sessionUsage && usageDelta(seen.sessionUsage, ZERO_USAGE));
}
