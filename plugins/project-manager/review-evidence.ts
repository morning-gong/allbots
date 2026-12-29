// Evidence is checked against the accepted revision, not the model's claimed reading or a preview.
export type ReviewEvidence = { file: string; quote: string };

export function checkedReviewEvidence(artifacts: Record<string, string>, raw: unknown): ReviewEvidence[] | undefined {
  const names = Object.keys(artifacts);
  if (names.length === 0 || !Array.isArray(raw) || raw.length !== names.length) return;
  const remaining = new Set(names);
  const result: ReviewEvidence[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return;
    const { file, quote } = entry as Partial<ReviewEvidence>;
    if (typeof file !== "string" || !remaining.delete(file) || typeof quote !== "string") return;
    const text = artifacts[file];
    const snippet = quote.trim();
    // A short deliverable can be quoted in full. Do not accept empty or unbounded evidence.
    if (
      !snippet ||
      snippet.length < Math.min(16, text.trim().length) ||
      snippet.length > 240 ||
      !text.includes(snippet)
    )
      return;
    result.push({ file, quote: snippet });
  }
  return result;
}
