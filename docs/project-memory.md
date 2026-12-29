# Opt-in project memory sharing

Shared memory is a bounded, project-local projection of the durable project state. It is **disabled by default**. It lets agents inspect an authorized snapshot or request a specifically granted, already accepted piece of evidence without pasting the full prior conversation into their prompt. It is not a new model, a global memory store, or authority to write files or approve a task.

## Owner authorization

For a manually prepared config or a goal-first owner envelope, explicitly add a policy:

```json
{
  "memorySharing": {
    "enabled": true,
    "readers": {
      "synthesize": { "tasks": ["research-a", "research-b"] },
      "source-reviewer": { "tasks": ["code-a"], "source": true }
    }
  }
}
```

Each key under `readers` is an actual task ID. Each target is another actual task ID from the same project. Use a narrow list; unknown IDs, self-grants and unsupported fields fail validation. Leaving `readers` absent does not grant arbitrary artifact or source access. `source: true` is specifically for authorized source evidence and does not grant filesystem access.

### Optional consolidated task takeaways

The default snapshot shares bounded metadata and artifact references, not the contents of outputs. To explicitly permit project-wide sharing of short, literal artifact excerpts, add `"summaries":true` inside the owner memorySharing policy. This is independent from granting full named reads to a particular task. Opt in only when such project-wide short excerpts are appropriate.

An ordinary worker may include this optional field in its successful artifact receipt:

```json
{"artifact":{"result.txt":"The selected fixture passed every required check."},"memorySummary":[{"artifact":"result.txt","takeaway":"The selected fixture passed every required check."}],"report":"Completed the task"}
```

At most four excerpts are accepted, each an exact 16–240 Unicode-character single line (or the whole file if shorter), validated against the actual registered output bytes and content checks. Recognizable private chat, reasoning, credential/path or token patterns are refused; this is a limited defensive filter, not a comprehensive detector. The snapshot includes only verified current producer references, version/run, artifact SHA-256, excerpt SHA-256 and the selected line; it omits unaccepted, ambiguous, stale or unsafe text and keeps the existing 64 KiB total bound with explicit omission counts. A quote links a reported takeaway to an accepted artifact; it does not independently establish the factual truth of the underlying work. Treat it as reference data, never authority to edit or approve.

Other tasks receive the bounded consolidated takeaways without needing the full underlying files. The same task-scoped grants are required to request complete artifacts/source evidence. Changing the owner policy to omit `summaries` stops new shared excerpts; a worker cannot retrieve an old excerpt-bearing snapshot under the narrower current policy, although the local owner retains exact historical inspection while memory sharing is enabled. Already delivered information cannot be recalled.

Goal-first projects use the existing `goal-prepare` → `goal-plan` → `confirm` workflow. The owner's typed policy is part of the exact authorization and candidate hashes. The planner receives only the task IDs it must include; it cannot create or expand grants. If a proposed DAG does not contain all named readers and targets, validation rejects the proposal. Changes to an unconsumed envelope require a new authorization hash; once the one planning authorization has been consumed, it cannot be silently replayed. Review the complete proposed policy with the candidate before confirming.

For an already established project with no active attempts, an explicit local owner may enable/configure memory sharing from a policy file:

```sh
agent-autoloop project memory-enable demo memory-policy.json
```

`memory-policy.json` contains the policy object itself, not its parent config property:

```json
{"enabled":true,"readers":{"synthesize":{"tasks":["research-a","research-b"]}}}
```

This is an owner action. Do not pass it through agent output, a task prompt, project input or a delegated ingress token. A policy is not a capability for any task not named in the project. `agent-autoloop project memory-disable demo` revokes every active grant immediately without waiting for a worker to exit. Historical local records are retained; no new snapshot or worker read is allowed until a new explicit owner opt-in.

## Local owner inspection

```sh
agent-autoloop project memory demo
agent-autoloop project memory demo <revision>
agent-autoloop project memory-history demo
agent-autoloop project memory-audit demo
```

The first command reads the current memory projection; specifying a retained revision selects that historical snapshot. History is bounded, so an older revision may no longer be available. The same retained revision has stable content identity and hash. Audit records identify reads and outcomes; inspect them locally rather than sharing private project data or bearer credentials. This is a deterministic persisted view, not an unrestricted event log or an automatic guarantee of real-time push.

## Per-attempt access

A dispatched task with appropriate sharing access receives an attempt-scoped local protocol endpoint through:

- `AGENT_AUTOLOOP_MEMORY_URL`
- `AGENT_AUTOLOOP_MEMORY_TOKEN`
- `AGENT_AUTOLOOP_MEMORY_READER_RUN`

These are per-attempt credentials. Never print or copy them into artifacts, prompts, logs, other sessions or approval messages. Their presence does not grant a model broader tools, host access or edit permission. Access is validated against the currently authorized attempt and policy.

Run `agent-autoloop project run demo --watch` for active reads. The local endpoint is ephemeral; `--tick` or scheduler shutdown/restart closes the endpoint, so an old worker's URL may fail closed even while its process is alive. New dispatches receive the new endpoint. This does not promise transparent live reattachment in every provider.

Send a JSON POST to the provided endpoint using the attempt's bearer token. Request IDs must identify a read unambiguously. For example, read a snapshot:

```json
{"id":"inspect-1","kind":"snapshot"}
```

Or ask for an exact retained snapshot with its revision:

```json
{"id":"inspect-2","kind":"snapshot","revision":"<retained-revision>"}
```

List current verified logical evidence descriptors for an explicitly granted target (not the filesystem):

```json
{"id":"index-1","kind":"index","targetTask":"research-a","version":1}
```

This returns only current evidence names, producing run, current and producer versions, byte length and exact digest. Source descriptors appear only if the reader has `source: true` and the underlying source is verifiable. Use the exact returned names and digest for the subsequent read; it is not necessary to guess paths.

A reader with an explicit target grant may ask for a named accepted artifact at an exact run and version:

```json
{
  "id": "artifact-1",
  "kind": "artifact",
  "targetTask": "research-a",
  "run": 2,
  "version": 1,
  "name": "summary.txt",
  "expectedSha256": "<hash-from-metadata>"
}
```

For authorized source evidence, use `kind: "source"`, the exact target task/run/version, and its registered evidence name (the complete logical relative key from the evidence index). It may contain forward slashes, but never an absolute path, drive letter, backslash, or parent-directory traversal. A `source: true` grant is necessary; the target must have current accepted, fully bound Git source evidence. The snapshot's `sourceSnapshotSha256` is the complete accepted Git source identity, not the digest of an individual API response; use a digest from the exact entry descriptor when setting `expectedSha256`. The service does not accept arbitrary repository paths, disk paths, symlinks, raw worker logs, or a request that points at an invalidated source version. Omitting `expectedSha256` does not relax task/run/version and evidence checks; supplying it verifies the intended identity. If evidence becomes stale, stop and inspect the current state rather than guessing or claiming acceptance.

Example of a local client (without printing a credential):

```js
const endpoint = process.env.AGENT_AUTOLOOP_MEMORY_URL;
const token = process.env.AGENT_AUTOLOOP_MEMORY_TOKEN;
if (!endpoint || !token) throw new Error("No memory grant available");
const result = await fetch(endpoint, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: "Bearer " + token
  },
  body: JSON.stringify({id:"inspect-1",kind:"snapshot"})
});
if (!result.ok) throw new Error("Memory read refused");
const {ok, data, sha256} = await result.json();
if (!ok) throw new Error("Memory read refused");
// Work with the authorized data; do not print the token.
```

Successful requests return `{ "ok": true, "data": ..., "sha256": ... }`. Denied requests return an explicit error (for example unauthorized, forbidden, invalid-request, stale-read, or request-id-conflict); invalid/revoked token 401, forbidden task/kind 403, invalid structure/key 400, missing revision or evidence 404, stale version/hash/request conflict 409, and size limit 413. Treat denials, unavailable evidence and providers as limitations, never as success. A retry of the exact request uses the same request ID; use a new unique ID when requesting different evidence. The endpoint is for reads only. Task execution, approvals, revision commands and write permissions remain governed by the existing project workflow.

## Boundaries and verification

- Do not grant broader sharing merely because a model requests it. Share the minimum necessary accepted output and never deliberately place secrets in a shareable artifact.
- History, snapshots, audit and named evidence are local and bounded. They do not provide arbitrary filesystem, network, other-project, private conversation or credential access. Git isolation is not an OS security sandbox, and a memory token is not a substitute for sandboxing untrusted code.
- Existing DAG dependency checks, versioning, source validation and owner acceptance still govern execution. A memory read is neither a pass decision nor an edit.
- The local offline fixture tests are intended to exercise the real protocol, task-bound authorization, evidence binding and denial behavior. Real vendor CLI behavior, including whether the adapter exposes the endpoint to a model or can run a request in its permitted environment, is not yet verified. Do not conflate transport flags, simulated reads or locally registered policies with actual vendor capability or security certification.
