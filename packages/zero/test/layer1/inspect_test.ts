import { describe, expect, test } from "bun:test";
import {
  createHost,
  defineDynamicPlugin,
  defineService,
  defineStaticPlugin,
  type HostSnapshot,
} from "../../src/index.ts";
import { createDeferred } from "./test_helpers.ts";

function assertDeeplyFrozenAndJsonSafe(snapshot: HostSnapshot): void {
  expect(Object.isFrozen(snapshot)).toBe(true);
  expect(Object.isFrozen(snapshot.staticPlugins)).toBe(true);
  expect(Object.isFrozen(snapshot.bootUnits)).toBe(true);
  expect(Object.isFrozen(snapshot.services)).toBe(true);
  expect(Object.isFrozen(snapshot.dynamicPlugins)).toBe(true);
  if (snapshot.activeOperation !== undefined) {
    expect(Object.isFrozen(snapshot.activeOperation)).toBe(true);
  }
  for (const unit of snapshot.bootUnits) {
    expect(Object.isFrozen(unit)).toBe(true);
    expect(Object.isFrozen(unit.deps)).toBe(true);
    expect(Object.isFrozen(unit.optDeps)).toBe(true);
    for (const dep of unit.deps) {
      expect(Object.isFrozen(dep)).toBe(true);
    }
    for (const opt of unit.optDeps) {
      expect(Object.isFrozen(opt)).toBe(true);
    }
  }
  for (const svc of snapshot.services) {
    expect(Object.isFrozen(svc)).toBe(true);
  }
  for (const dyn of snapshot.dynamicPlugins) {
    expect(Object.isFrozen(dyn)).toBe(true);
  }
  // Must serialize cleanly with zero functions, symbols, or circular references.
  const serialized = JSON.stringify(snapshot);
  expect(typeof serialized).toBe("string");
  expect(JSON.parse(serialized)).toEqual(snapshot);
}

describe("layer1 host.inspect()", () => {
  test("reflects exact state, activeOperation, live hook counts, and private service isolation across all 5 phases", async () => {
    const configSvc = defineService<{ readonly secret: string }>("core:config");
    const privatePoolSvc = defineService<{ readonly secretPool: true }>(
      "core:_pool",
    );
    const forgedPoolSvc = defineService<{ readonly secretPool: true }>(
      "core:_pool",
    );
    const dbSvc = defineService<{ readonly query: () => string }>("core:db");
    const absentOptSvc = defineService<string>("core:absent");

    const poolGate = createDeferred();
    const disposeGate = createDeferred();
    const host = createHost();

    // 1. created phase
    const createdSnap1 = host.inspect();
    const createdSnap2 = host.inspect();
    expect(createdSnap1).not.toBe(createdSnap2);
    expect(createdSnap1).toEqual({
      phase: "created",
      staticPlugins: [],
      bootUnits: [],
      services: [],
      dynamicPlugins: [],
    });
    assertDeeplyFrozenAndJsonSafe(createdSnap1);

    let collectSnap: HostSnapshot | undefined;
    let midPoolSnap: HostSnapshot | undefined;
    let midMountSnap: HostSnapshot | undefined;
    let midUnmountSnap: HostSnapshot | undefined;
    let midDynamicShutdownSnap: HostSnapshot | undefined;
    let midStaticShutdownSnap: HostSnapshot | undefined;

    const bootPromise = host.boot([
      defineStaticPlugin("core", (boot) => {
        collectSnap = host.inspect();
        boot.provide(privatePoolSvc, {
          deps: { config: configSvc },
          create: async (ctx) => {
            ctx.onDispose(async () => {
              midStaticShutdownSnap = host.inspect();
              await disposeGate.promise;
            });
            midPoolSnap = host.inspect();
            await poolGate.promise;
            return { secretPool: true as const };
          },
        });
        boot.provide(dbSvc, {
          deps: { pool: privatePoolSvc },
          optDeps: { absent: absentOptSvc },
          create: () => ({ query: () => "ok" }),
        });
        boot.run("seed-data", {
          deps: { db: dbSvc },
          optDeps: { forgedPool: forgedPoolSvc },
          execute: () => {},
        });
      }),
      defineStaticPlugin("cfg", (boot) => {
        boot.provide(configSvc, {
          create: () => ({ secret: "top-secret-value" }),
        });
      }),
    ]);

    // 2. booting (during register collection)
    expect(collectSnap?.phase).toBe("booting");
    expect(collectSnap?.activeOperation).toEqual({
      kind: "boot_collect",
      pluginId: "core",
    });
    assertDeeplyFrozenAndJsonSafe(collectSnap!);

    // 3. booting (paused mid-unit inside core:_pool)
    expect(midPoolSnap).toBeDefined();
    expect(midPoolSnap?.phase).toBe("booting");
    expect(midPoolSnap?.staticPlugins).toEqual(["core", "cfg"]);
    expect(midPoolSnap?.activeOperation).toEqual({
      kind: "boot_unit",
      pluginId: "core",
      unitLabel: 'service "core:_pool" (plugin "core")',
    });
    expect(
      midPoolSnap?.bootUnits.map((u) => [
        u.label,
        u.status,
        u.disposeHookCount,
      ]),
    ).toEqual([
      ['service "core:config" (plugin "cfg")', "ready", 0],
      ['service "core:_pool" (plugin "core")', "running", 1],
      ['service "core:db" (plugin "core")', "pending", 0],
      ['boot.run "seed-data" (plugin "core")', "pending", 0],
    ]);
    expect(midPoolSnap?.services).toEqual([
      { serviceId: "core:config", pluginId: "cfg", bound: true },
      { serviceId: "core:_pool", pluginId: "core", bound: false },
      { serviceId: "core:db", pluginId: "core", bound: false },
    ]);
    assertDeeplyFrozenAndJsonSafe(midPoolSnap!);

    poolGate.resolve();
    await bootPromise;

    // 4. running (idle) — verify topology, optDeps.resolved, and zero secret/instance leakage
    const runningSnap = host.inspect();
    expect(runningSnap.phase).toBe("running");
    expect(runningSnap.activeOperation).toBeUndefined();
    expect(runningSnap.staticPlugins).toEqual(["core", "cfg"]);
    expect(runningSnap.services).toEqual([
      { serviceId: "core:config", pluginId: "cfg", bound: true },
      { serviceId: "core:_pool", pluginId: "core", bound: true },
      { serviceId: "core:db", pluginId: "core", bound: true },
    ]);
    expect(runningSnap.bootUnits[3]).toEqual({
      kind: "run",
      pluginId: "core",
      runName: "seed-data",
      label: 'boot.run "seed-data" (plugin "core")',
      deps: [{ key: "db", serviceId: "core:db" }],
      // Forged token with same id as private service MUST report resolved: false.
      optDeps: [
        { key: "forgedPool", serviceId: "core:_pool", resolved: false },
      ],
      status: "ready",
      disposeHookCount: 0,
    });
    // Snapshot never leaks service values or ServiceDefinition references.
    expect(JSON.stringify(runningSnap)).not.toContain("top-secret-value");
    expect(JSON.stringify(runningSnap)).not.toContain("secretPool");
    assertDeeplyFrozenAndJsonSafe(runningSnap);

    // 5. running (during sync mount and unmount callbacks)
    const d1 = defineDynamicPlugin("d1", (ctx) => {
      midMountSnap = host.inspect();
      ctx.onDispose(() => {
        midUnmountSnap = host.inspect();
      });
    });
    const d2 = defineDynamicPlugin("d2", (ctx) => {
      ctx.onDispose(() => {
        midDynamicShutdownSnap = host.inspect();
      });
      ctx.onDispose(() => {});
    });

    host.mount(d1);
    expect(midMountSnap?.activeOperation).toEqual({
      kind: "dynamic_mount",
      pluginId: "d1",
      batch: false,
    });
    host.mount(d2);
    expect(host.inspect().dynamicPlugins).toEqual([
      { pluginId: "d1", disposeHookCount: 1 },
      { pluginId: "d2", disposeHookCount: 2 },
    ]);

    host.unmount(d1);
    expect(midUnmountSnap?.activeOperation).toEqual({
      kind: "dynamic_unmount",
      pluginId: "d1",
      reason: "unmount",
    });
    expect(midUnmountSnap?.dynamicPlugins).toEqual([
      { pluginId: "d2", disposeHookCount: 2 },
    ]);

    // 6. shutting_down (phase 1 dynamic + phase 2 static)
    const shutdownPromise = host.shutdown();
    expect(midDynamicShutdownSnap?.phase).toBe("shutting_down");
    expect(midDynamicShutdownSnap?.activeOperation).toEqual({
      kind: "dynamic_unmount",
      pluginId: "d2",
      reason: "shutdown",
    });
    expect(midDynamicShutdownSnap?.dynamicPlugins).toEqual([]);

    // Flush microtasks so async static dispose reaches disposeGate.
    await Promise.resolve();
    expect(midStaticShutdownSnap?.phase).toBe("shutting_down");
    expect(midStaticShutdownSnap?.activeOperation).toEqual({
      kind: "static_dispose",
      pluginId: "core",
      unitLabel: 'service "core:_pool" (plugin "core")',
    });
    expect(midStaticShutdownSnap?.bootUnits[1]?.status).toBe("disposing");
    assertDeeplyFrozenAndJsonSafe(midStaticShutdownSnap!);

    disposeGate.resolve();
    await shutdownPromise;

    // 7. stopped phase — all lists cleared for GC
    const stoppedSnap = host.inspect();
    expect(stoppedSnap).toEqual({
      phase: "stopped",
      staticPlugins: [],
      bootUnits: [],
      services: [],
      dynamicPlugins: [],
    });
    assertDeeplyFrozenAndJsonSafe(stoppedSnap);
  });

  test("exposes failed unit and boot_rollback activeOperation during failed boot rollback and clears on stopped", async () => {
    const svcA = defineService<string>("core:a");
    const rbGate = createDeferred();
    let rollbackSnap: HostSnapshot | undefined;
    const host = createHost();

    const bootPromise = host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(svcA, {
          create: (ctx) => {
            ctx.onDispose(async () => {
              rollbackSnap = host.inspect();
              await rbGate.promise;
            });
            return "a";
          },
        });
        boot.run("fail-step", {
          deps: { a: svcA },
          execute: () => {
            throw new Error("boom");
          },
        });
      }),
    ]);

    await Promise.resolve();
    expect(rollbackSnap?.phase).toBe("booting");
    expect(rollbackSnap?.activeOperation).toEqual({
      kind: "boot_rollback",
      pluginId: "core",
      unitLabel: 'service "core:a" (plugin "core")',
    });
    expect(rollbackSnap?.bootUnits.map((u) => [u.label, u.status])).toEqual([
      ['service "core:a" (plugin "core")', "disposing"],
      ['boot.run "fail-step" (plugin "core")', "failed"],
    ]);
    assertDeeplyFrozenAndJsonSafe(rollbackSnap!);

    rbGate.resolve();
    await expect(bootPromise).rejects.toThrow("boom");

    expect(host.inspect()).toEqual({
      phase: "stopped",
      staticPlugins: [],
      bootUnits: [],
      services: [],
      dynamicPlugins: [],
    });
  });
});
