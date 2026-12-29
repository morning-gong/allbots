# Evidence-based task routing

The optional model router helps the project manager pick the **next authorized attempt**. It does not introduce a new provider API, discover paid models on its own, or change the model currently executing a session. Register permitted App/model/effort combinations as distinct existing `routes`; the owner must explicitly enable the policy before any automatic routing.

```json
{
  "modelRouting": {
    "enabled": true,
    "allowedRoutes": ["fast", "strong"],
    "quality": {"minAcceptedRate": 0.8, "minSamples": 3, "allowOwnerPrior": true},
    "weights": {"delayPerSecond": 1, "tokensPer1000": 0.4, "calls": 2},
    "priors": {
      "fast": {"acceptedRate": 0.84, "latencyMs": 30000, "tokens": 2000},
      "strong": {"acceptedRate": 0.94, "latencyMs": 60000, "tokens": 4000}
    },
    "capabilityMaxAgeMs": 600000
  }
}
```

The numbers are an example of **owner-provided estimates**, not measured performance of any real model. Omitting `allowOwnerPrior` and the priors requires enough actual compatible and accepted project evidence. `lockedRoute` and `lockedModel` are optional hard owner constraints; a route may never exceed its task's own allowed list. Manager planning and independent reviewer routes remain distinct from ordinary executor selection. Use the actual configured identifiers, not the example names.

## Selection, budget and recovery

1. Filter registered routes by explicit owner/task permission, current task and dependency versions, editing capability, exact model/effort identity if configured, fresh actual capability evidence and verified subscription authentication. Unknown and unavailable evidence does not qualify.
2. Estimate quality conservatively from complete accepted task evidence versus known failure/unknown outcomes for the same route and task category. An authorized prior is distinctly labeled and cannot override a lower measured quality floor. Latency and Tokens distinguish measurements, reservations, owner estimates and unknowns.
3. Under the hard quality and authorization gates, compare estimated retry-adjusted completion delay, Token use and calls; the owner chooses the weights. Show candidate reasons and the finite remaining-call completion chance. This is not a guarantee of future quality or monetary price.
4. Before dispatch, re-evaluate current state atomically and preserve call and Token limits, including the final-review reservation. A higher expected Token reservation belongs to that exact attempt until authoritative settlement. Unknown or partial actual usage cannot be silently charged as zero. An inconclusive/unknown previous execution is not grounds for starting a duplicate.
   If an otherwise qualified route is blocked solely by the project's call or Token allowance, the owner sees a route/version-specific approval with its predicted reservation. An increase is rechecked against that exact current authorization and cannot exceed the original hard cap. If the candidate, requirements, proof or budget changes, the old approval becomes stale; no model starts from an obsolete approval. Unknown capability/quality is not disguised as a budget shortage.
5. A definitive technical failure may justify a different authorized route for the next attempt; acceptance, source/worktree evidence and old attempted costs are not overwritten. Permission, environment and other blocked/uncertain cases retain the existing manager/owner handling. A new route is a distinct attempt, not a claim that the vendor hot-swapped a running model.

## Local operator commands

```sh
agent-autoloop project model-refresh demo
agent-autoloop project model-route demo task-a
agent-autoloop project model-policy demo owner-routing-policy.json
agent-autoloop project run demo --watch
```

`model-refresh` checks the registered local CLI capability and account/auth status through the existing integration. `model-route` reads the current candidate decision and reasons without dispatching. With owner-enabled routing, `run` refreshes stale registered capability observations with a bounded interval; it cannot replace a missing measurement with an invented one.

`model-policy` is a separate local owner operation: only after all earlier attempts are authoritatively settled may the owner recalibrate priors, weights or locks within the registered routes. Use `{"enabled":false}` to explicitly disable automatic routing; it does not rewrite accepted work or pretend an unresolved attempt ended. A changed policy clears old capability recommendations, requiring fresh checks.

To request a particular allowed route for the next safe attempt, submit an authenticated existing project entry input:

```json
{"kind":"route-next","id":"owner-route-1","task":"task-a","version":2,"route":"strong","reason":"Use the more reliable authorized route at the next safe attempt."}
```

The request does not restart a live/unknown attempt. If the old attempt successfully completes its current task contract there is no additional execution solely to change model. A route request cannot bypass the quality floor, existing budget caps, registered model/tool restrictions or an owner lock. For a failed/blocked or stale route, examine the actual project status and evidence before authorizing anything else.

## Verification boundary

- Actual local capability checks are not proof of a real model task completing. A catalog name alone is not a vendor billing statement, an authenticated model selection, or proof of reasoning effort. An unconfirmed model or effort is refused. Codex/Claude account OAuth checks distinguish subscription authentication from API credentials; supplier plans/remaining account quotas may still differ.
- The checks read what the trusted, owner-registered local CLI actually reports; they are not cryptographic attestation of an executable or a provider identity. Register the official CLI, not an unknown wrapper. An explicit test fixture is separate from normal production routing.
- Antigravity's model selector can expose a registered model ID, but if the cash/subscription path cannot be verified, automatic routing must refuse it. WorkBuddy catalog availability alone is also insufficient. The existing manually registered workflow remains unchanged when the owner does not opt in to the router.
- Offline fixture capability observations are marked as such and enabled solely by the explicit test harness. They are not accepted by normal CLI dispatch and are never evidence of a real provider, advertised quality, price or live switching.
- The scheduler cannot guarantee a real provider exposes live model/effort changes or its actual internal reasoning strength; it switches at a safe, authoritative attempt boundary instead. Separate paid-provider and live capability validation is required before claiming more.
