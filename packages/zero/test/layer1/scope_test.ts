import { collectPlugins } from "../../src/layer1/collector.ts";
import { validatePlugin } from "../../src/layer1/validate.ts";
import type { Registrar } from "../../src/layer0/index.ts";
import { describe, expect, test } from "bun:test";
import { defineService } from "../../src/layer0/service.ts";
import { ZeroError } from "../../src/layer1/errors.ts";
import { createServiceRegistry } from "../../src/layer1/registry.ts";
import {
  createBootUnitScope,
  createMountScope,
  runAsyncDisposeHooks,
  runAsyncStopHooks,
  runSyncDisposeHooks,
} from "../../src/layer1/scope.ts";
import { createDeferred, expectZeroError } from "./test_helpers.ts";

describe("layer1 scope primitives", () => {
  test("collector checks service and task conflicts, preserves order and revokes each registrar", () => {
    const svcA = defineService<string>("core:a");
    const svcAForged = defineService<string>("core:a");
    const svcB = defineService<number>("core:b");

    let first!: Registrar;
    const a = validatePlugin({
      id: "p1",
      register(r: Registrar) {
        first = r;
        expect(Object.isFrozen(r)).toBe(true);
        expect(r.id).toBe("p1");

        r.service(svcA, { create: () => "a" });
        r.task("init-a", { deps: { a: svcA }, execute: () => {} });
        r.task("watch-b", { optDeps: { b: svcB }, execute: () => {} });

        // Immediate duplicate ref and duplicate id checks leave prior unit intact.
        const dupRef = expectZeroError(
          () => r.service(svcA, { create: () => "a2" }),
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
          () => r.service(svcAForged, { create: () => "a3" }),
          "DUPLICATE_SERVICE",
        );
        expect(dupId.message).toContain(
          "different ServiceDefinition reference",
        );
        expect(dupId.message).toContain('plugin "p1"');
        expect(dupId.details).toEqual({
          serviceId: "core:a",
          pluginId: "p1",
          existingPluginId: "p1",
          sameReference: false,
        });

        // Duplicate task name within the same plugin fails immediately with DUPLICATE_TASK.
        const dupTask = expectZeroError(
          () => r.task("init-a", { execute: () => {} }),
          "DUPLICATE_TASK",
        );
        expect(dupTask.details).toEqual({ taskName: "init-a", pluginId: "p1" });

        // Invalid service/task arguments (including missing/whitespace task name) do not corrupt collected units.
        expectZeroError(
          () => r.service(null as never, { create: () => 1 }),
          "INVALID_ARGUMENT",
        );
        expectZeroError(
          () => r.task("", { execute: () => {} }),
          "INVALID_ARGUMENT",
        );
        expectZeroError(
          () => r.task(" padded ", { execute: () => {} }),
          "INVALID_ARGUMENT",
        );
        expectZeroError(() => r.task("valid", {} as never), "INVALID_ARGUMENT");
      },
    });
    const b = validatePlugin({
      id: "p2",
      register(second: Registrar) {
        // The previous registrar has already been revoked.
        const r = first;
        const revokedService = expectZeroError(
          () => r.service(svcB, { create: () => 1 }),
          "CONTEXT_REVOKED",
        );
        expect(revokedService.details).toEqual({
          contextKind: "registrar",
          pluginId: "p1",
        });
        expectZeroError(
          () => r.task("after-revoke", { execute: () => {} }),
          "CONTEXT_REVOKED",
        );

        second.service(svcB, { create: () => 42 });
        second.task("init-a", { execute: () => {} });

        // Cross-scope duplicate check still catches svcA from p1.
        expectZeroError(
          () => second.service(svcA, { create: () => "cross" }),
          "DUPLICATE_SERVICE",
        );
      },
    });
    const units = collectPlugins([a, b], "boot").flatMap((p) => p.units);
    expect(units.map((u) => [u.kind, u.label])).toEqual([
      ["service", 'service "core:a" (plugin "p1")'],
      ["task", 'r.task "init-a" (plugin "p1")'],
      ["task", 'r.task "watch-b" (plugin "p1")'],
      ["service", 'service "core:b" (plugin "p2")'],
      ["task", 'r.task "init-a" (plugin "p2")'],
    ]);

    expectZeroError(() => first.ext(() => {}), "CONTEXT_REVOKED");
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
    expect(missingErr.message).toContain('Extension "feature" ctx.use()');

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
        stage: "unmount",
        pluginId: "dyn",
        hookIndex: 4,
        error: boom,
      });
      expect(failures[1]!.stage).toBe("unmount");
      expect(failures[1]!.pluginId).toBe("dyn");
      expect(failures[1]!.hookIndex).toBe(3);
      expect(failures[1]!.error).toBeInstanceOf(ZeroError);
      expect((failures[1]!.error as ZeroError).code).toBe(
        "ASYNC_NOT_SUPPORTED",
      );
      expect((failures[1]!.error as ZeroError).details).toEqual({
        context: 'Extension "dyn" onDispose()',
        pluginId: "dyn",
        hookIndex: 3,
      });
      expect(failures[2]!.hookIndex).toBe(2);
      expect(failures[2]!.error).toBeInstanceOf(ZeroError);
      expect((failures[2]!.error as ZeroError).code).toBe(
        "ASYNC_NOT_SUPPORTED",
      );
      expect(failures[3]).toEqual({
        stage: "unmount",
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
      kind: "task" as const,
      pluginId: "core",
      taskName: "worker",
      label: 'r.task "worker" (plugin "core")',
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
        unitKind: "task",
        taskName: "worker",
        unitLabel: 'r.task "worker" (plugin "core")',
        hookIndex: 2,
        error: asyncErr,
      },
      {
        stage: "stop",
        pluginId: "core",
        unitKind: "task",
        taskName: "worker",
        unitLabel: 'r.task "worker" (plugin "core")',
        hookIndex: 1,
        error: syncErr,
      },
    ]);
  });

  test("runAsyncDisposeHooks runs hooks sequentially in LIFO order and collects attributed failures", async () => {
    const unit = {
      kind: "service" as const,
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
        stage: "dispose",
        pluginId: "core",
        unitKind: "service",
        serviceId: "core:db",
        unitLabel: 'service "core:db" (plugin "core")',
        hookIndex: 2,
        error: asyncErr,
      },
      {
        stage: "dispose",
        pluginId: "core",
        unitKind: "service",
        serviceId: "core:db",
        unitLabel: 'service "core:db" (plugin "core")',
        hookIndex: 1,
        error: syncErr,
      },
    ]);
  });
});
