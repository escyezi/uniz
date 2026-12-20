import { describe, expect, test } from "bun:test";
import {
  defineDynamicPlugin,
  type DynamicPluginDefinition,
} from "../../src/layer0/plugin.ts";
import {
  type AnyServiceDefinition,
  defineService,
} from "../../src/layer0/service.ts";
import { createDynamicRuntime } from "../../src/layer1/dynamic_runtime.ts";
import { ZeroError } from "../../src/layer1/errors.ts";
import type { HostEvent } from "../../src/layer1/observer.ts";
import { createServiceRegistry } from "../../src/layer1/registry.ts";
import { expectZeroError } from "./test_helpers.ts";

function createFrozenRegistry(
  entries: ReadonlyArray<readonly [AnyServiceDefinition, string, unknown]> = [],
) {
  const registry = createServiceRegistry();
  for (const [service, pluginId, value] of entries) {
    registry.bind({
      service,
      serviceId: service.id,
      pluginId,
      value,
    });
  }
  registry.freeze();
  return registry;
}

describe("layer1 dynamic runtime", () => {
  test("works standalone with optional isReservedPluginId and enforces mount/unmount contracts", () => {
    const greetingSvc = defineService<string>("core:greeting");
    const registry = createFrozenRegistry([[greetingSvc, "core", "hello"]]);

    // Without isReservedPluginId, any valid id mounts cleanly.
    const standalone = createDynamicRuntime(registry);
    expect(standalone.phase()).toBe("active");
    const initialSnap = standalone.mountedPlugins();
    expect(initialSnap).toEqual([]);
    expect(Object.isFrozen(initialSnap)).toBe(true);

    const coreIdPlugin = defineDynamicPlugin("core", (ctx) => {
      expect(ctx.use(greetingSvc)).toBe("hello");
    });
    standalone.mount(coreIdPlugin);
    expect(standalone.mountedPlugins()).toEqual([coreIdPlugin]);
    expect(standalone.unmount(coreIdPlugin)).toBe(true);
    expect(standalone.dispose()).toEqual([]);

    // With isReservedPluginId, colliding ids are rejected in both mount() and mountAll() with zero side effects.
    const reservedIds = new Set(["core"]);
    const runtime = createDynamicRuntime(registry, (id) => reservedIds.has(id));
    expectZeroError(() => runtime.mount(coreIdPlugin), "DUPLICATE_PLUGIN");

    let firstMounted = false;
    const okPlugin = defineDynamicPlugin("ok", () => {
      firstMounted = true;
    });
    expectZeroError(
      () => runtime.mountAll([okPlugin, coreIdPlugin]),
      "DUPLICATE_PLUGIN",
    );
    expect(firstMounted).toBe(false);
    expect(runtime.mountedPlugins()).toEqual([]);

    // mount() rejects invalid plugin, thenable mount(), duplicate ref/id, and rolls back cleanly or with ROLLBACK_FAILED.
    expectZeroError(
      () => runtime.mount(null as unknown as DynamicPluginDefinition),
      "INVALID_ARGUMENT",
    );

    const asyncLog: string[] = [];
    const asyncPlugin = defineDynamicPlugin("async-p", ((ctx) => {
      ctx.onDispose(() => asyncLog.push("rolled-back"));
      return Promise.resolve();
    }) as DynamicPluginDefinition["mount"]);
    expectZeroError(() => runtime.mount(asyncPlugin), "ASYNC_NOT_SUPPORTED");
    expect(asyncLog).toEqual(["rolled-back"]);
    expect(runtime.mountedPlugins()).toEqual([]);

    const primary = new Error("mount fail");
    const disposeFail = new Error("dispose fail");
    const dirtyRollback = defineDynamicPlugin("dirty", (ctx) => {
      ctx.onDispose(() => {
        throw disposeFail;
      });
      throw primary;
    });
    const rbErr = expectZeroError(
      () => runtime.mount(dirtyRollback),
      "ROLLBACK_FAILED",
    );
    expect(rbErr.cause).toBe(primary);
    expect(rbErr.details?.failures).toEqual([
      { stage: "dynamic", pluginId: "dirty", hookIndex: 0, error: disposeFail },
    ]);

    // Unmount validates unknown plugins, ignores same-id different ref, and skips re-validation for mounted mutated plugins.
    expectZeroError(
      () => runtime.unmount(null as unknown as DynamicPluginDefinition),
      "INVALID_ARGUMENT",
    );
    const sameIdOther = defineDynamicPlugin("mut", () => {});
    const mutablePlugin: {
      id: string;
      kind: "dynamic";
      mount: DynamicPluginDefinition["mount"];
    } = {
      id: "mut",
      kind: "dynamic",
      mount(ctx) {
        ctx.onDispose(() => {
          expect(runtime.mountedPlugins()).toEqual([]);
        });
      },
    };
    runtime.mount(mutablePlugin);
    expect(runtime.unmount(sameIdOther)).toBe(false);
    expectZeroError(() => runtime.mount(mutablePlugin), "DUPLICATE_PLUGIN");
    expectZeroError(() => runtime.mount(sameIdOther), "DUPLICATE_PLUGIN");

    // Mutate unfrozen descriptor after mount: unmount still succeeds by object ref without re-validating.
    mutablePlugin.id = "";
    mutablePlugin.mount = null as unknown as DynamicPluginDefinition["mount"];
    expect(runtime.unmount(mutablePlugin)).toBe(true);
    expect(runtime.mountedPlugins()).toEqual([]);

    // Snapshotted id "mut" was released so sameIdOther can now mount.
    runtime.mount(sameIdOther);
    expect(runtime.mountedPlugins()).toEqual([sameIdOther]);

    // Unmount with failing hook still removes plugin, releases id, and throws DISPOSE_FAILED.
    const badCleanupErr = new Error("unmount boom");
    const dirtyUnmount = defineDynamicPlugin("dirty-unmount", (ctx) => {
      ctx.onDispose(() => {
        throw badCleanupErr;
      });
    });
    runtime.mount(dirtyUnmount);
    const unmountErr = expectZeroError(
      () => runtime.unmount(dirtyUnmount),
      "DISPOSE_FAILED",
    );
    expect(unmountErr.cause).toBe(badCleanupErr);
    expect(unmountErr.details?.failures).toEqual([
      {
        stage: "dynamic",
        pluginId: "dirty-unmount",
        hookIndex: 0,
        error: badCleanupErr,
      },
    ]);
    expect(runtime.mountedPlugins()).toEqual([sameIdOther]);
    runtime.mount(defineDynamicPlugin("dirty-unmount", () => {}));

    expect(runtime.dispose()).toEqual([]);
  });

  test("mountAll pre-validates duplicates without side effects and rolls back atomically with shrinking snapshots", () => {
    const runtime = createDynamicRuntime(createFrozenRegistry());

    expectZeroError(
      () =>
        runtime.mountAll(
          "not-array" as unknown as readonly DynamicPluginDefinition[],
        ),
      "INVALID_ARGUMENT",
    );
    runtime.mountAll([]);
    expect(runtime.mountedPlugins()).toEqual([]);

    // Duplicate ref inside batch [p, p] and against already-mounted plugin.
    let ran = 0;
    const p = defineDynamicPlugin("p", () => {
      ran += 1;
    });
    expectZeroError(() => runtime.mountAll([p, p]), "DUPLICATE_PLUGIN");
    expect(ran).toBe(0);

    runtime.mount(p);
    const q = defineDynamicPlugin("q", () => {
      ran += 1;
    });
    expectZeroError(() => runtime.mountAll([q, p]), "DUPLICATE_PLUGIN");
    expect(ran).toBe(1);
    expect(runtime.unmount(p)).toBe(true);

    // Mid-batch failure: c rolls back while seeing [a, b], then b sees [a], then a sees [].
    const observedSnapshots: (readonly string[])[] = [];
    const primary = new Error("c boom");
    const a = defineDynamicPlugin("a", (ctx) => {
      ctx.onDispose(() => {
        observedSnapshots.push(runtime.mountedPlugins().map((x) => x.id));
      });
    });
    const b = defineDynamicPlugin("b", (ctx) => {
      ctx.onDispose(() => {
        observedSnapshots.push(runtime.mountedPlugins().map((x) => x.id));
      });
    });
    const c = defineDynamicPlugin("c", (ctx) => {
      ctx.onDispose(() => {
        observedSnapshots.push(runtime.mountedPlugins().map((x) => x.id));
      });
      throw primary;
    });

    expect(() => runtime.mountAll([a, b, c])).toThrow(primary);
    expect(observedSnapshots).toEqual([["a", "b"], ["a"], []]);
    expect(runtime.mountedPlugins()).toEqual([]);

    // Rollback errors across failing and earlier plugins are aggregated in order.
    const errC = new Error("c dispose");
    const errA = new Error("a dispose");
    const aDirty = defineDynamicPlugin("a", (ctx) => {
      ctx.onDispose(() => {
        throw errA;
      });
    });
    const cDirty = defineDynamicPlugin("c", (ctx) => {
      ctx.onDispose(() => {
        throw errC;
      });
      throw primary;
    });
    const agg = expectZeroError(
      () => runtime.mountAll([aDirty, cDirty]),
      "ROLLBACK_FAILED",
    );
    expect(agg.cause).toBe(primary);
    expect(agg.details?.failures).toEqual([
      { stage: "dynamic", pluginId: "c", hookIndex: 0, error: errC },
      { stage: "dynamic", pluginId: "a", hookIndex: 0, error: errA },
    ]);
    expect(runtime.mountedPlugins()).toEqual([]);
  });

  test("enforces its own internal non-reentrancy guard during mount, mount rollback, and unmount callbacks", () => {
    const runtime = createDynamicRuntime(createFrozenRegistry());
    const probe = defineDynamicPlugin("probe", () => {});

    // Re-entrancy inside mount() callback.
    const inMount = defineDynamicPlugin("in-mount", () => {
      expectZeroError(() => runtime.mount(probe), "REENTRANT_OPERATION");
      expectZeroError(() => runtime.mountAll([]), "REENTRANT_OPERATION");
      expectZeroError(() => runtime.unmount(probe), "REENTRANT_OPERATION");
      expectZeroError(() => runtime.dispose(), "REENTRANT_OPERATION");
    });
    runtime.mount(inMount);

    // Re-entrancy inside mount() failure rollback hook, followed by busy reset.
    const primary = new Error("boom");
    let rollbackChecked = false;
    const inRollback = defineDynamicPlugin("in-rollback", (ctx) => {
      ctx.onDispose(() => {
        rollbackChecked = true;
        expectZeroError(() => runtime.mount(probe), "REENTRANT_OPERATION");
        expectZeroError(() => runtime.mountAll([]), "REENTRANT_OPERATION");
        expectZeroError(() => runtime.unmount(inMount), "REENTRANT_OPERATION");
        expectZeroError(() => runtime.dispose(), "REENTRANT_OPERATION");
      });
      throw primary;
    });
    expect(() => runtime.mount(inRollback)).toThrow(primary);
    expect(rollbackChecked).toBe(true);

    // Busy flag reset cleanly after rollback: mounting and unmounting work normally.
    let unmountChecked = false;
    const inUnmount = defineDynamicPlugin("in-unmount", (ctx) => {
      ctx.onDispose(() => {
        unmountChecked = true;
        expectZeroError(() => runtime.mount(probe), "REENTRANT_OPERATION");
        expectZeroError(() => runtime.mountAll([]), "REENTRANT_OPERATION");
        expectZeroError(() => runtime.unmount(inMount), "REENTRANT_OPERATION");
        expectZeroError(() => runtime.dispose(), "REENTRANT_OPERATION");
      });
    });
    runtime.mount(inUnmount);
    expect(runtime.unmount(inUnmount)).toBe(true);
    expect(unmountChecked).toBe(true);

    expect(runtime.mountedPlugins()).toEqual([inMount]);
    expect(runtime.dispose()).toEqual([]);
  });

  test("dispose() transitions active -> disposing -> disposed, enforces INVALID_PHASE guards, and is idempotent", () => {
    const runtime = createDynamicRuntime(createFrozenRegistry());
    const probe = defineDynamicPlugin("probe", () => {});
    const events: string[] = [];
    const err2 = new Error("d2 fail");

    const d1 = defineDynamicPlugin("d1", (ctx) => {
      ctx.onDispose(() => {
        events.push(
          `d1:1:${runtime.phase()}:${runtime.mountedPlugins().length}`,
        );
      });
      ctx.onDispose((() => Promise.resolve()) as unknown as () => void);
    });
    const d2 = defineDynamicPlugin("d2", (ctx) => {
      ctx.onDispose(() => {
        events.push(
          `d2:1:${runtime.phase()}:${runtime.mountedPlugins().length}`,
        );
        // During "disposing", phase check takes precedence over busy check -> INVALID_PHASE.
        expectZeroError(() => runtime.mount(probe), "INVALID_PHASE");
        expectZeroError(() => runtime.mountAll([]), "INVALID_PHASE");
        expectZeroError(() => runtime.unmount(d1), "INVALID_PHASE");
        expectZeroError(() => runtime.dispose(), "INVALID_PHASE");
        throw err2;
      });
    });

    runtime.mountAll([d1, d2]);
    const failures = runtime.dispose();

    expect(events).toEqual(["d2:1:disposing:1", "d1:1:disposing:0"]);
    expect(failures.length).toBe(2);
    expect(failures[0]).toEqual({
      stage: "dynamic",
      pluginId: "d2",
      hookIndex: 0,
      error: err2,
    });
    expect(failures[1]!.stage).toBe("dynamic");
    expect(failures[1]!.pluginId).toBe("d1");
    expect(failures[1]!.hookIndex).toBe(1);
    expect(failures[1]!.error).toBeInstanceOf(ZeroError);
    expect((failures[1]!.error as ZeroError).code).toBe("ASYNC_NOT_SUPPORTED");
    expect(runtime.phase()).toBe("disposed");
    expect(runtime.mountedPlugins()).toEqual([]);

    // Post-disposed: mutating operations throw INVALID_PHASE, dispose() returns [] idempotently.
    expectZeroError(() => runtime.mount(probe), "INVALID_PHASE");
    expectZeroError(() => runtime.mountAll([]), "INVALID_PHASE");
    expectZeroError(() => runtime.unmount(probe), "INVALID_PHASE");
    expect(runtime.dispose()).toEqual([]);
    expect(runtime.phase()).toBe("disposed");

    // dispose("rollback") propagates reason="rollback" to unmount events.
    const rbEvents: HostEvent[] = [];
    const rbRuntime = createDynamicRuntime(
      createFrozenRegistry(),
      undefined,
      (event) => rbEvents.push(event),
    );
    rbRuntime.mount(defineDynamicPlugin("rb-dyn", () => {}));
    rbEvents.length = 0;
    expect(rbRuntime.dispose("rollback")).toEqual([]);
    expect(rbEvents).toEqual([
      {
        type: "dynamic:unmount:start",
        pluginId: "rb-dyn",
        reason: "rollback",
        hookCount: 0,
      },
      {
        type: "dynamic:unmount:end",
        pluginId: "rb-dyn",
        reason: "rollback",
        failures: [],
      },
    ]);
  });
});
