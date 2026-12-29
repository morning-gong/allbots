# Dynamic ideas from the authenticated Gmail entry

The existing bound, self-sent Gmail thread is an owner entry, not a different manager or a general email inbox. Only a message sent by the bound owner in that thread is eligible. The original Gmail message ID is the idempotency identity (hashed when necessary to fit the input ID format); a duplicated message does not make another idea. Quoted/forwarded history and project-generated messages do not authorize a decision.

Use one of the following in the new, unquoted portion of your reply:

- `idea <your idea>` asks the project manager to analyze a new idea. The analysis is charged against the registered project budget. Only an explicitly owner-authorized, bounded automatic-addition policy may add an eligible independent task without a fresh decision. A model cannot grant that policy.
- `suggest <task-id> <current-version> <your suggestion>` records a version-bound suggestion. The project will preserve it at a safe checkpoint. A still-valid attempt on a supported local CLI with memory opt-in may have a scoped read entry, but that does **not** prove it reads or accepts the suggestion, and it is not interrupted.
- `idea-decision <@idea:n> <exact proposal sha256> <decision>` records one of the currently displayed owner decision options. Copy exactly one command from a current progress reply. `adopt` adopts the exact current proposal; `dismiss` retains existing requirements. A conflict may offer named alternatives. A stale hash or a generic `审批 <id> adopt` does not approve an idea.

Ordinary `问 <question>` remains a separate manager question, not an idea or approval. Malformed idea commands are rejected instead of silently launching a question.

Reply `状态` to review safe progress metadata: idea status, affected task IDs, requirement versions, pending decision hashes, safe checkpoint/read eligibility and available choices. While a relevant proposal awaits an exact decision, only affected tasks are held; unrelated work continues. Pending ideas postpone final review/acceptance. The progress email is **not** the complete manager proposal: inspect the full current proposal locally with `agent-autoloop project status <project>` before adopting it. The shared progress/timeline projection deliberately omits raw idea text, private context, raw model reports, session details and memory credentials. Large lists display a bounded number of complete decision groups; the local status retains the authoritative record.

These paths are verified with a local fake authenticated Gmail transport; that does not claim that any real mailbox or vendor account was contacted.
