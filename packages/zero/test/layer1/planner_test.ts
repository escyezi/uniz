import { describe, expect, test } from "bun:test";
import { defineService } from "../../src/layer0/service.ts";
import {
  type BootUnit,
  planStaticBoot,
  type ProvideUnit,
  type RunUnit,
} from "../../src/layer1/planner.ts";
import type { DepSnapshot } from "../../src/layer1/validate.ts";
import { expectZeroError } from "./test_helpers.ts";

function depsOf(
  entries: Record<string, ReturnType<typeof defineService<unknown>>>,
): DepSnapshot {
  return Object.entries(entries).map(
    ([key, ref]) => [key, { ref, id: ref.id }] as const,
  );
}

function provideUnit(
  pluginId: string,
  service: ReturnType<typeof defineService<unknown>>,
  options?: {
    deps?: Record<string, ReturnType<typeof defineService<unknown>>>;
    optDeps?: Record<string, ReturnType<typeof defineService<unknown>>>;
  },
): ProvideUnit {
  return {
    kind: "provide",
    pluginId,
    service,
    serviceId: service.id,
    label: `service "${service.id}" (plugin "${pluginId}")`,
    deps: options?.deps ? depsOf(options.deps) : [],
    optDeps: options?.optDeps ? depsOf(options.optDeps) : [],
    create: () => ({}),
  };
}

function runUnit(
  pluginId: string,
  runName: string,
  options?: {
    deps?: Record<string, ReturnType<typeof defineService<unknown>>>;
    optDeps?: Record<string, ReturnType<typeof defineService<unknown>>>;
  },
): RunUnit {
  return {
    kind: "run",
    pluginId,
    runName,
    label: `boot.run "${runName}" (plugin "${pluginId}")`,
    deps: options?.deps ? depsOf(options.deps) : [],
    optDeps: options?.optDeps ? depsOf(options.optDeps) : [],
    execute: () => {},
  };
}

describe("layer1 static planner", () => {
  test("handles empty unit list and preserves registration order for independent units", () => {
    expect(planStaticBoot([])).toEqual([]);

    const svcA = defineService<unknown>("core:a");
    const svcB = defineService<unknown>("core:b");
    const u1 = provideUnit("p1", svcA);
    const u2 = runUnit("p1", "init");
    const u3 = provideUnit("p2", svcB);
    const u4 = runUnit("p2", "init"); // same run name in a different plugin is allowed

    const planned = planStaticBoot([u1, u2, u3, u4]);
    expect(planned.map((p) => p.unit)).toEqual([u1, u2, u3, u4]);
    expect(planned[1]!.descriptor).toEqual({
      kind: "run",
      pluginId: "p1",
      runName: "init",
      label: 'boot.run "init" (plugin "p1")',
      deps: [],
      optDeps: [],
    });
    expect(Object.isFrozen(planned[1]!.descriptor)).toBe(true);
  });

  test("topologically orders provide and run units and records optDeps resolution metadata", () => {
    const config = defineService<unknown>("core:config");
    const pool = defineService<unknown>("core:_pool");
    const db = defineService<unknown>("core:db");
    const metrics = defineService<unknown>("core:metrics");
    const absent = defineService<unknown>("core:absent");

    const initRun = runUnit("app", "init", {
      deps: { db },
      optDeps: { metrics, absent },
    });
    const dbUnit = provideUnit("core", db, { deps: { pool } });
    const poolUnit = provideUnit("core", pool, {
      deps: { config },
      optDeps: { metrics },
    });
    const metricsUnit = provideUnit("obs", metrics);
    const configUnit = provideUnit("cfg", config);

    const planned = planStaticBoot([
      initRun,
      dbUnit,
      poolUnit,
      metricsUnit,
      configUnit,
    ]);
    const order = planned.map((p) => p.unit);

    const idx = (u: BootUnit) => order.indexOf(u);
    expect(idx(configUnit)).toBeLessThan(idx(poolUnit));
    expect(idx(metricsUnit)).toBeLessThan(idx(poolUnit));
    expect(idx(poolUnit)).toBeLessThan(idx(dbUnit));
    expect(idx(dbUnit)).toBeLessThan(idx(initRun));
    expect(idx(metricsUnit)).toBeLessThan(idx(initRun));

    const initPlanned = planned.find((p) => p.unit === initRun)!;
    expect(initPlanned.descriptor.deps).toEqual([
      { key: "db", serviceId: "core:db" },
    ]);
    expect(initPlanned.descriptor.optDeps).toEqual([
      { key: "metrics", serviceId: "core:metrics", resolved: true },
      { key: "absent", serviceId: "core:absent", resolved: false },
    ]);
  });

  test("deduplicates repeated upstream edges across deps and optDeps", () => {
    const db = defineService<unknown>("core:db");
    const consumer = defineService<unknown>("app:consumer");

    const consumerUnit = provideUnit("app", consumer, {
      deps: { primary: db, alias: db },
      optDeps: { opt: db },
    });
    const dbUnit = provideUnit("core", db);

    const planned = planStaticBoot([consumerUnit, dbUnit]);
    expect(planned.map((p) => p.unit)).toEqual([dbUnit, consumerUnit]);
  });

  test("ignores unregistered optDeps including same-id different-ref tokens and marks resolved=false", () => {
    const privatePool = defineService<unknown>("core:_pool");
    const forgedPool = defineService<unknown>("core:_pool");
    const consumer = defineService<unknown>("app:consumer");

    // Consumer declared before privatePool: if forgedPool accidentally matched by id,
    // privatePool would be ordered before consumer. Strict ref isolation keeps registration order.
    const consumerUnit = provideUnit("app", consumer, {
      optDeps: { pool: forgedPool },
    });
    const poolUnit = provideUnit("core", privatePool);

    const planned = planStaticBoot([consumerUnit, poolUnit]);
    expect(planned.map((p) => p.unit)).toEqual([consumerUnit, poolUnit]);
    expect(planned[0]!.descriptor.optDeps).toEqual([
      { key: "pool", serviceId: "core:_pool", resolved: false },
    ]);
  });

  test("rejects missing required deps with structured details and hints when a different reference shares the same id", () => {
    const dbReal = defineService<unknown>("core:db");
    const dbForged = defineService<unknown>("core:db");
    const consumer = defineService<unknown>("app:consumer");

    const plainMissing = expectZeroError(
      () =>
        planStaticBoot([
          provideUnit("app", consumer, { deps: { db: dbReal } }),
        ]),
      "MISSING_DEPENDENCY",
    );
    expect(plainMissing.message).toContain("core:db");
    expect(plainMissing.message).toContain("no static provider");
    expect(plainMissing.details).toEqual({
      unitLabel: 'service "app:consumer" (plugin "app")',
      pluginId: "app",
      depKey: "db",
      serviceId: "core:db",
    });

    const refMismatch = expectZeroError(
      () =>
        planStaticBoot([
          provideUnit("core", dbReal),
          provideUnit("app", consumer, { deps: { db: dbForged } }),
        ]),
      "MISSING_DEPENDENCY",
    );
    expect(refMismatch.message).toContain(
      "another ServiceDefinition with the same id",
    );
    expect(refMismatch.message).toContain('plugin "core"');
    expect(refMismatch.details).toEqual({
      unitLabel: 'service "app:consumer" (plugin "app")',
      pluginId: "app",
      depKey: "db",
      serviceId: "core:db",
      sameIdProviderPluginId: "core",
    });
  });

  test("detects self-cycles and multi-node cycles across deps and registered optDeps with details.cycle", () => {
    const a = defineService<unknown>("core:a");
    const b = defineService<unknown>("core:b");
    const c = defineService<unknown>("core:c");

    const selfDep = expectZeroError(
      () => planStaticBoot([provideUnit("p", a, { deps: { self: a } })]),
      "DEPENDENCY_CYCLE",
    );
    expect(selfDep.message).toContain("core:a -> core:a");
    expect(selfDep.details).toEqual({ cycle: ["core:a", "core:a"] });

    const selfOpt = expectZeroError(
      () => planStaticBoot([provideUnit("p", a, { optDeps: { self: a } })]),
      "DEPENDENCY_CYCLE",
    );
    expect(selfOpt.message).toContain("core:a -> core:a");
    expect(selfOpt.details).toEqual({ cycle: ["core:a", "core:a"] });

    const multi = expectZeroError(
      () =>
        planStaticBoot([
          provideUnit("p1", a, { deps: { b } }),
          provideUnit("p2", b, { optDeps: { c } }),
          provideUnit("p3", c, { deps: { a } }),
        ]),
      "DEPENDENCY_CYCLE",
    );
    expect(multi.message).toContain("core:a -> core:b -> core:c -> core:a");
    expect(multi.details).toEqual({
      cycle: ["core:a", "core:b", "core:c", "core:a"],
    });

    // Cycle entered from a RunUnit reports only the closed cycle without the leading RunUnit.
    const fromRun = expectZeroError(
      () =>
        planStaticBoot([
          runUnit("entry", "bootstrap", { deps: { a } }),
          provideUnit("p1", a, { deps: { b } }),
          provideUnit("p2", b, { deps: { a } }),
        ]),
      "DEPENDENCY_CYCLE",
    );
    expect(fromRun.message).toBe(
      "Static dependency cycle detected: core:a -> core:b -> core:a.",
    );
    expect(fromRun.details).toEqual({ cycle: ["core:a", "core:b", "core:a"] });
  });

  test("rejects duplicate service providers and duplicate run names within a plugin", () => {
    const db = defineService<unknown>("core:db");
    const dbForged = defineService<unknown>("core:db");

    const sameRefErr = expectZeroError(
      () => planStaticBoot([provideUnit("p1", db), provideUnit("p2", db)]),
      "DUPLICATE_SERVICE",
    );
    expect(sameRefErr.message).toContain("core:db");
    expect(sameRefErr.message).toContain('plugin "p1"');
    expect(sameRefErr.details).toEqual({
      serviceId: "core:db",
      pluginId: "p2",
      existingPluginId: "p1",
      sameReference: true,
    });

    const sameIdErr = expectZeroError(
      () =>
        planStaticBoot([provideUnit("p1", db), provideUnit("p2", dbForged)]),
      "DUPLICATE_SERVICE",
    );
    expect(sameIdErr.message).toContain(
      "different ServiceDefinition reference",
    );
    expect(sameIdErr.message).toContain('plugin "p1"');
    expect(sameIdErr.details).toEqual({
      serviceId: "core:db",
      pluginId: "p2",
      existingPluginId: "p1",
      sameReference: false,
    });

    const dupRunErr = expectZeroError(
      () => planStaticBoot([runUnit("app", "seed"), runUnit("app", "seed")]),
      "DUPLICATE_RUN",
    );
    expect(dupRunErr.details).toEqual({ runName: "seed", pluginId: "app" });
  });

  test("reports named RunUnit label when a run unit is missing a required dependency", () => {
    const missing = defineService<unknown>("core:missing");
    const err = expectZeroError(
      () =>
        planStaticBoot([
          runUnit("app", "register-routes", { deps: { missing } }),
        ]),
      "MISSING_DEPENDENCY",
    );
    expect(err.message).toContain('boot.run "register-routes" (plugin "app")');
    expect(err.message).toContain("core:missing");
    expect(err.details).toEqual({
      unitLabel: 'boot.run "register-routes" (plugin "app")',
      pluginId: "app",
      depKey: "missing",
      serviceId: "core:missing",
    });
  });
});
