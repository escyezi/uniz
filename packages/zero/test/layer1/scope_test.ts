import { describe, expect, test } from "bun:test";
import { defineService } from "../../src/layer0/service.ts";
import { ZeroError } from "../../src/layer1/errors.ts";
import { createServiceRegistry } from "../../src/layer1/registry.ts";
import {
  createBootCollector,
  createBootUnitScope,
  createMountScope,
  runAsyncDisposeHooks,
  runAsyncStopHooks,
  runSyncDisposeHooks,
} from "../../src/layer1/scope.ts";
import { createDeferred, expectZeroError } from "./test_helpers.ts";

describe("layer1 scope primitives", () => {
  test("createBootCollector collects provide/run units, enforces service and per-plugin run name uniqueness, revocation, and sealing", () => {
    const collector = createBootCollector();
    expect(collector.phase()).toBe("collecting");

    const svcA = defineService<string>("core:a");
    const svcAForged = defineService<string>("core:a");
    const svcB = defineService<number>("core:b");

    const scope1 = collector.createScope("p1");
    expect(Object.isFrozen(scope1.ctx)).toBe(true);
    expect(scope1.ctx.id).toBe("p1");

    scope1.ctx.provide(svcA, { create: () => "a" });
    scope1.ctx.run("init-a", { deps: { a: svcA }, execute: () => {} });
    scope1.ctx.run("watch-b", { optDeps: { b: svcB }, execute: () => {} });

    // Immediate duplicate ref and duplicate id checks leave prior unit intact.
    const dupRef = expectZeroError(
      () => scope1.ctx.provide(svcA, { create: () => "a2" }),
      "DUPLICATE_SERVICE",
    );
    expect(dupRef.message).toContain('plugin "p1"');
    expect(dupRef.details).toEqual({
      serviceId: "core:a",
      pluginId: "p1",
      existingPluginId: "p1",
      sameReference: true,
    });

    const dupId = expectZeroError(
      () => scope1.ctx.provide(svcAForged, { create: () => "a3" }),
      "DUPLICATE_SERVICE",
    );
    expect(dupId.message).toContain("different ServiceDefinition reference");
    expect(dupId.message).toContain('plugin "p1"');
    expect(dupId.details).toEqual({
      serviceId: "core:a",
      pluginId: "p1",
      existingPluginId: "p1",
      sameReference: false,
    });

    // Duplicate run name within the same plugin fails immediately with DUPLICATE_RUN.
    const dupRun = expectZeroError(
      () => scope1.ctx.run("init-a", { execute: () => {} }),
      "DUPLICATE_RUN",
    );
    expect(dupRun.details).toEqual({ runName: "init-a", pluginId: "p1" });

    // Invalid provide/run arguments (including missing/whitespace run name) do not corrupt collected units.
    expectZeroError(
      () => scope1.ctx.provide(null as never, { create: () => 1 }),
      "INVALID_ARGUMENT",
    );
    expectZeroError(
      () => scope1.ctx.run("", { execute: () => {} }),
      "INVALID_ARGUMENT",
    );
    expectZeroError(
      () => scope1.ctx.run(" padded ", { execute: () => {} }),
      "INVALID_ARGUMENT",
    );
    expectZeroError(
      () => scope1.ctx.run("valid", {} as never),
      "INVALID_ARGUMENT",
    );

    // Revoking scope1 blocks further provide/run with CONTEXT_REVOKED and structured details.
    scope1.revoke();
    const revokedProvide = expectZeroError(
      () => scope1.ctx.provide(svcB, { create: () => 1 }),
      "CONTEXT_REVOKED",
    );
    expect(revokedProvide.details).toEqual({
      contextKind: "boot_register",
      pluginId: "p1",
    });
    expectZeroError(
      () => scope1.ctx.run("after-revoke", { execute: () => {} }),
      "CONTEXT_REVOKED",
    );

    // Second scope may reuse run name "init-a" (scoped per plugin) and stays unrevoked when finish() runs.
    const scope2 = collector.createScope("p2");
    scope2.ctx.provide(svcB, { create: () => 42 });
    scope2.ctx.run("init-a", { execute: () => {} });

    // Cross-scope duplicate check still catches svcA from p1.
    expectZeroError(
      () => scope2.ctx.provide(svcA, { create: () => "cross" }),
      "DUPLICATE_SERVICE",
    );

    const units = collector.finish();
    expect(collector.phase()).toBe("sealed");
    expect(Object.isFrozen(units)).toBe(true);
    expect(units.map((u) => [u.kind, u.label])).toEqual([
      ["provide", 'service "core:a" (plugin "p1")'],
      ["run", 'boot.run "init-a" (plugin "p1")'],
      ["run", 'boot.run "watch-b" (plugin "p1")'],
      ["provide", 'service "core:b" (plugin "p2")'],
      ["run", 'boot.run "init-a" (plugin "p2")'],
    ]);

    // After sealing: createScope, finish, and unrevoked scope calls all throw INVALID_PHASE.
    expectZeroError(() => collector.createScope("p3"), "INVALID_PHASE");
    expectZeroError(() => collector.finish(), "INVALID_PHASE");
    expectZeroError(
      () => scope2.ctx.provide(defineService("core:c"), { create: () => 3 }),
      "INVALID_PHASE",
    );
    expectZeroError(
      () => scope2.ctx.run("late", { execute: () => {} }),
      "INVALID_PHASE",
    );

    // Revoked scope still reports CONTEXT_REVOKED first even after collector sealing.
    expectZeroError(
      () => scope1.ctx.run("still-revoked", { execute: () => {} }),
      "CONTEXT_REVOKED",
    );
  });

  test("createBootUnitScope exposes frozen deps/optDeps, records duplicate hooks, validates hooks, and revokes", () => {
    const deps = Object.freeze({ a: "alpha" });
    const optDeps = Object.freeze({ b: undefined });
    const scope = createBootUnitScope(
      { pluginId: "core", label: 'service "core:db" (plugin "core")' },
      deps,
      optDeps,
    );

    expect(Object.isFrozen(scope.ctx)).toBe(true);
    expect(scope.ctx.id).toBe("core");
    expect(scope.ctx.deps).toBe(deps);
    expect(scope.ctx.optDeps).toBe(optDeps);

    const shared = () => {};
    scope.ctx.onStart(shared);
    scope.ctx.onStart(shared);
    scope.ctx.onStop(shared);
    scope.ctx.onStop(shared);
    scope.ctx.onDispose(shared);
    scope.ctx.onDispose(shared);
    expect(scope.startHooks).toEqual([shared, shared]);
    expect(scope.stopHooks).toEqual([shared, shared]);
    expect(scope.hooks).toEqual([shared, shared]);

    expectZeroError(
      () => scope.ctx.onStart("not-a-fn" as never),
      "INVALID_ARGUMENT",
    );
    expectZeroError(
      () => scope.ctx.onStop("not-a-fn" as never),
      "INVALID_ARGUMENT",
    );
    expectZeroError(
      () => scope.ctx.onDispose("not-a-fn" as never),
      "INVALID_ARGUMENT",
    );
    expect(scope.startHooks.length).toBe(2);
    expect(scope.stopHooks.length).toBe(2);
    expect(scope.hooks.length).toBe(2);

    scope.revoke();
    expectZeroError(
      () => scope.ctx.onStart("not-a-fn" as never),
      "CONTEXT_REVOKED",
    );
    expectZeroError(
      () => scope.ctx.onStop("not-a-fn" as never),
      "CONTEXT_REVOKED",
    );
    const revoked = expectZeroError(
      () => scope.ctx.onDispose("not-a-fn" as never),
      "CONTEXT_REVOKED",
    );
    expect(revoked.details).toEqual({
      contextKind: "boot_unit",
      pluginId: "core",
      unitLabel: 'service "core:db" (plugin "core")',
    });
  });

  test("createMountScope proxies frozen registry reads, tracks hooks, and revokes all methods", () => {
    const svc = defineService<string>("core:db");
    const missing = defineService<string>("core:missing");
    const registry = createServiceRegistry();
    registry.bind({
      service: svc,
      serviceId: svc.id,
      pluginId: "core",
      value: "db-conn",
    });
    registry.freeze();

    const scope = createMountScope("feature", registry);
    expect(Object.isFrozen(scope.ctx)).toBe(true);
    expect(scope.ctx.id).toBe("feature");

    expect(scope.ctx.use(svc)).toBe("db-conn");
    expect(scope.ctx.tryUse(svc)).toBe("db-conn");
    expect(scope.ctx.tryUse(missing)).toBeUndefined();

    const missingErr = expectZeroError(
      () => scope.ctx.use(missing),
      "SERVICE_NOT_FOUND",
    );
    expect(missingErr.message).toContain('Dynamic plugin "feature" ctx.use()');

    const hook = () => {};
    scope.ctx.onDispose(hook);
    scope.ctx.onDispose(hook);
    expect(scope.hooks).toEqual([hook, hook]);

    expectZeroError(
      () => scope.ctx.onDispose(null as never),
      "INVALID_ARGUMENT",
    );

    scope.revoke();
    const revoked = expectZeroError(
      () => scope.ctx.use(svc),
      "CONTEXT_REVOKED",
    );
    expect(revoked.details).toEqual({
      contextKind: "mount",
      pluginId: "feature",
    });
    expectZeroError(() => scope.ctx.tryUse(svc), "CONTEXT_REVOKED");
    expectZeroError(() => scope.ctx.onDispose(() => {}), "CONTEXT_REVOKED");
  });

  test("runSyncDisposeHooks executes hooks in LIFO order best-effort and attributes failures with hookIndex", async () => {
    expect(runSyncDisposeHooks([], "empty")).toEqual([]);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const order: string[] = [];
      const boom = new Error("sync boom");
      let customThenCalled = false;
      // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing rejection of custom thenable hook return
      const customThenable = Object.defineProperty({}, "then", {
        value() {
          customThenCalled = true;
        },
      });
      const shared = () => {
        order.push("shared");
      };

      const failures = runSyncDisposeHooks(
        [
          shared, // 0
          () => {
            order.push("first-throws-undefined");
            throw undefined;
          }, // 1
          (() => customThenable) as unknown as () => void, // 2
          (() =>
            Promise.reject(
              new Error("rejected-promise"),
            )) as unknown as () => void, // 3
          () => {
            order.push("throws-error");
            throw boom;
          }, // 4
          shared, // 5
        ],
        "dyn",
      );

      expect(order).toEqual([
        "shared",
        "throws-error",
        "first-throws-undefined",
        "shared",
      ]);
      expect(customThenCalled).toBe(false);
      expect(failures.length).toBe(4);
      expect(failures[0]).toEqual({
        stage: "dynamic",
        pluginId: "dyn",
        hookIndex: 4,
        error: boom,
      });
      expect(failures[1]!.stage).toBe("dynamic");
      expect(failures[1]!.pluginId).toBe("dyn");
      expect(failures[1]!.hookIndex).toBe(3);
      expect(failures[1]!.error).toBeInstanceOf(ZeroError);
      expect((failures[1]!.error as ZeroError).code).toBe(
        "ASYNC_NOT_SUPPORTED",
      );
      expect((failures[1]!.error as ZeroError).details).toEqual({
        context: 'Dynamic plugin "dyn" onDispose()',
        pluginId: "dyn",
        hookIndex: 3,
      });
      expect(failures[2]!.hookIndex).toBe(2);
      expect(failures[2]!.error).toBeInstanceOf(ZeroError);
      expect((failures[2]!.error as ZeroError).code).toBe(
        "ASYNC_NOT_SUPPORTED",
      );
      expect(failures[3]).toEqual({
        stage: "dynamic",
        pluginId: "dyn",
        hookIndex: 1,
        error: undefined,
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("runAsyncStopHooks runs hooks sequentially in LIFO order with AbortSignal and collects stage='stop' failures", async () => {
    const unit = {
      kind: "run" as const,
      pluginId: "core",
      runName: "worker",
      label: 'boot.run "worker" (plugin "core")',
    };
    const ac = new AbortController();
    expect(await runAsyncStopHooks([], unit, ac.signal)).toEqual([]);

    const events: string[] = [];
    const receivedSignals: AbortSignal[] = [];
    const gate = createDeferred();
    const syncErr = new Error("stop sync fail");
    const asyncErr = new Error("stop async fail");

    const runPromise = runAsyncStopHooks(
      [
        (sig) => {
          receivedSignals.push(sig);
          events.push("hook-0");
        },
        (sig) => {
          receivedSignals.push(sig);
          events.push("hook-1-throw");
          throw syncErr;
        },
        async (sig) => {
          receivedSignals.push(sig);
          events.push("hook-2-start");
          await gate.promise;
          events.push("hook-2-throw");
          throw asyncErr;
        },
      ],
      unit,
      ac.signal,
    );

    await Promise.resolve();
    expect(events).toEqual(["hook-2-start"]);

    gate.resolve();
    const failures = await runPromise;

    expect(events).toEqual([
      "hook-2-start",
      "hook-2-throw",
      "hook-1-throw",
      "hook-0",
    ]);
    expect(receivedSignals).toEqual([ac.signal, ac.signal, ac.signal]);
    expect(failures).toEqual([
      {
        stage: "stop",
        pluginId: "core",
        unitKind: "run",
        runName: "worker",
        unitLabel: 'boot.run "worker" (plugin "core")',
        hookIndex: 2,
        error: asyncErr,
      },
      {
        stage: "stop",
        pluginId: "core",
        unitKind: "run",
        runName: "worker",
        unitLabel: 'boot.run "worker" (plugin "core")',
        hookIndex: 1,
        error: syncErr,
      },
    ]);
  });

  test("runAsyncDisposeHooks runs hooks sequentially in LIFO order and collects attributed failures", async () => {
    const unit = {
      kind: "provide" as const,
      pluginId: "core",
      serviceId: "core:db",
      label: 'service "core:db" (plugin "core")',
    };
    expect(await runAsyncDisposeHooks([], unit)).toEqual([]);

    const events: string[] = [];
    const gate = createDeferred();
    const syncErr = new Error("sync fail");
    const asyncErr = new Error("async fail");
    const shared = () => {
      events.push("shared");
    };

    const runPromise = runAsyncDisposeHooks(
      [
        shared, // 0
        () => {
          events.push("sync-throw");
          throw syncErr;
        }, // 1
        async () => {
          events.push("async-start");
          await gate.promise;
          events.push("async-reject");
          throw asyncErr;
        }, // 2
        shared, // 3
      ],
      unit,
    );

    // Flush microtasks: the top-most hook and async-start have executed, but sync-throw must wait.
    await Promise.resolve();
    expect(events).toEqual(["shared", "async-start"]);

    gate.resolve();
    const failures = await runPromise;

    expect(events).toEqual([
      "shared",
      "async-start",
      "async-reject",
      "sync-throw",
      "shared",
    ]);
    expect(failures).toEqual([
      {
        stage: "static",
        pluginId: "core",
        unitKind: "provide",
        serviceId: "core:db",
        unitLabel: 'service "core:db" (plugin "core")',
        hookIndex: 2,
        error: asyncErr,
      },
      {
        stage: "static",
        pluginId: "core",
        unitKind: "provide",
        serviceId: "core:db",
        unitLabel: 'service "core:db" (plugin "core")',
        hookIndex: 1,
        error: syncErr,
      },
    ]);
  });
});
