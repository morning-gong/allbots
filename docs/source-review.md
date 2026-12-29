# Review actual code, not only task receipts

Set `sourceReview: true` in the owner-approved configuration for an opt-in coding project. It requires an explicit pinned `workspace` with named editing tasks, `finalReview: true`, a separate file-capable `reviewRoute` (Codex, Claude or Antigravity), and `humanAcceptance: true`. Existing projects keep their previous behavior unless opted in. Worktrees isolate relative writes, not operating-system permissions; use trusted local code and routes.

After the coding tasks pass their text checks, the scheduler waits for the owner to prepare and manually inspect a separate **clean registered Git integration worktree** in the same repository and a candidate commit descended from the pinned base. It never merges or pushes on its own. Include the intended combination and the tracked Node test file(s). Resolve conflicts yourself; a successful test alone does not prove that every contribution was correctly integrated.

Review the exact checkout and test code before running a local-owner request file such as:

```json
{
  "checkout": "/absolute/path/to/separate-integration-worktree",
  "expectedHead": "0123456789012345678901234567890123456789",
  "argv": ["--test", "tests/combined.test.mjs"],
  "acknowledgeLocalCode": true
}
```

`agent-autoloop project code-validate <project> <owner-test-request.json>` runs the specified tracked Node test code locally with the owner's permissions. It uses no shell or model calls, accepts no arbitrary executable, and cannot be called by a model receipt or the external project entry API. **This is not a sandbox:** only run trusted code. It records actual combined stdout/stderr, exit status, source and diff hashes, and the exact candidate commit. Failed, oversized, changed, missing or unverifiable evidence is not accepted. It cannot use the original checkout or a task's managed worktree as integration candidate. The validation and source evidence are bounded and fail closed for unsupported or oversized source differences; ignored files and external build dependencies are not reviewed automatically.

`project progress` shows the current code gate. The independent reviewer receives actual saved source evidence of each current editing attempt plus the actual integration diff and validation logs through the established indexed handoff. Every named text or source/log evidence file needs a valid original quote. Quotes establish provenance; they do not replace semantic review, test design, or an independent vendor. Compare the combined candidate against task diffs and acceptance requirements, including losses or conflicting changes. Any loss or modification to candidate, task sources or validation evidence before human acceptance invalidates the gate and requires fresh validation and review; no old approval can accept the changed snapshot.

Every coding task using managed `workspace`, including projects not opted into `sourceReview`, must deliver all declared outputs from one actual current-version attempt. Its accepted run records the actual worktree source hash and coding dependency identities. Old versions or fragments from separate attempts cannot inherit acceptance; a retry starts from the configured pinned base. The same bounded source-evidence checks reject unreadable, unsupported binary/link/submodule or oversize changes rather than approving them. Source changes after capture require a new version and fresh validation/review. Other non-coding text tasks retain their existing per-file reuse mechanism. There is no automatic source merge or implicit dependency checkout inheritance.

The final human gate covers an identified snapshot, not permission to merge or push. Project export still delivers only the ordinary text outputs. Keep the approved Git commit separately; manually publish only after reviewing it. Real provider adherence to local tool restrictions and vendor billing are separate verification gates.
