# Independent project review

Existing projects keep the original manager review. For a separate reviewer, set `finalReview: true` and
`reviewRoute: "qa"` in the owner-approved project configuration. Register `qa` as a normal supported route,
with its own optional call/token pool. It cannot be the manager or the route that produces a task's files.
This role separation guarantees separate route IDs and separate attempts, not different vendors, accounts,
or underlying models.

A passing reviewer reply must reference each currently accepted output exactly once:

```json
{
  "pass": true,
  "report": "The joined result matches the two checked inputs.",
  "evidence": [{"file": "joined.txt", "quote": "Joined both verified measurements."}]
}
```

Quotes match the actual stored version, not its excerpt. Use 16–240 characters, or the entire trimmed output
when it is shorter. Omitted, extra, duplicate, or invented evidence blocks delivery; an approval can then
address the issue. Verified evidence stays in the review attempt and is visible in `project status`.
Checking quotes verifies provenance, **not** semantic correctness or that every word was read. Keep deterministic
output checks and, for consequential decisions, `humanAcceptance`. Missing provider usage is unknown, not free.
Custom command reviewers receive full inline evidence for small projects only. For a request above 8,000 UTF-8
bytes that cannot use the indexed-file or stdin transport, the project blocks before launch rather than asking a
reviewer to accept a clipped artifact.

Offline reproducibility: `node --disable-warning=ExperimentalWarning --test tests/project-independent-review.test.ts`.
The fixture runs the actual `project run` / `project status` CLI and workers with deterministic local model replacements.
It does not exercise a live vendor login or spend a subscription.
