import assert from "node:assert/strict";
import test from "node:test";
import { routingCapabilitiesFromChecks } from "../plugins/project-manager/run.ts";
import type { Config, Route } from "../plugins/project-manager/project.ts";

test("only real probe properties are represented; model catalog, effort flags and billing are not inferred", () => {
  const route = (id: string, use: string, model?: string, effort?: string): Route => ({
    id,
    app: id + " App",
    use,
    pool: "p",
    ...(model && { model }),
    ...(effort && { effort }),
  });
  const routes = [
    route("codex", "codex", undefined, "high"),
    route("claude", "claude"),
    route("agy", "antigravity", "named-model", "max"),
    route("wb", "workbuddy", "named-wb"),
    route("review", "claude"),
    route("unavailable", "codex"),
  ];
  const config: Config = {
    goal: "Fixture",
    inputs: "",
    acceptance: "proof",
    manager: "codex",
    routes,
    pools: { p: 20 },
    entries: ["owner"],
    tasks: [
      { id: "work", goal: "task", input: "", dependencies: [], outputs: [{ name: "work.txt", contains: ["ok"] }] },
    ],
    reviewRoute: "review",
    modelRouting: {
      enabled: true,
      allowedRoutes: routes.filter((r) => r.id !== "review").map((r) => r.id),
      quality: { minAcceptedRate: 0.8, minSamples: 2 },
      weights: { delayPerSecond: 1, tokensPer1000: 1, calls: 1 },
    },
  };
  const observations = routingCapabilitiesFromChecks(
    config,
    routes.map((r) => ({ id: r.id, available: r.id !== "unavailable" })),
    1234,
  );
  assert.equal(observations.length, 5);
  assert.ok(observations.every((c) => c.checkedAt === 1234 && c.provenance === "live"));
  const by = Object.fromEntries(observations.map((c) => [c.route.id, c]));
  assert.equal(by.codex.cash, "subscription");
  assert.equal(by.codex.defaultIdentity, "codex App");
  assert.equal(by.codex.exactEffort, undefined);
  assert.equal(by.claude.cash, "subscription");
  assert.equal(by.agy.exactModel, "named-model");
  assert.equal(by.agy.exactEffort, undefined);
  assert.equal(by.agy.cash, "unknown");
  assert.equal(by.wb.exactModel, undefined);
  assert.equal(by.wb.cash, "unknown");
  assert.equal(by.unavailable.available, false);
  assert.equal(by.unavailable.cash, "unknown");
  assert.equal(by.unavailable.defaultIdentity, undefined);
  assert.equal(by.review, undefined);
  assert.deepEqual(routingCapabilitiesFromChecks({ ...config, modelRouting: undefined }, []), []);
});
