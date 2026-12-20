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
  expect(Object.isFrozen(snapshot.services)).toBe(true);
  expect(Object.isFrozen(snapshot.dynamicPlugins)).toBe(true);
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
  test("publishes synchronous boot results only when the host enters booted", async () => {
    const service = defineService<number>("value");
    let atCommit: HostSnapshot | undefined;
    const host = createHost({
      onEvent(event) {
        if (event.type === "phase:change" && event.to === "booted") {
          atCommit = host.inspect();
        }
      },
    });
    const pending = host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(service, { create: () => 1 });
      }),
    ]);
    const beforeCommit = host.inspect();
    await pending;
    expect(beforeCommit).toEqual({
      phase: "booting",
      staticPlugins: [],
      services: [],
      dynamicPlugins: [],
    });
    assertDeeplyFrozenAndJsonSafe(beforeCommit);
    expect(atCommit).toEqual({
      phase: "booted",
      staticPlugins: ["core"],
      services: [{ serviceId: "value", pluginId: "core" }],
      dynamicPlugins: [],
    });
    expect(atCommit).toEqual(host.inspect());
    await host.shutdown();
  });

  test("projects atomic committed runtime state across all 7 phases without leaking references or values", async () => {
    const configSvc = defineService<{ readonly secret: string }>("core:config");
    const privatePoolSvc = defineService<{ readonly secretPool: true }>(
      "core:_pool",
    );
    const dbSvc = defineService<{ readonly query: () => string }>("core:db");

    const poolGate = createDeferred();
    const startGate = createDeferred();
    const stopGate = createDeferred();
    const staticDisposeEntered = createDeferred();
    const disposeGate = createDeferred();
    const host = createHost();

    // 1. created phase
    const createdSnap1 = host.inspect();
    const createdSnap2 = host.inspect();
    expect(createdSnap1).not.toBe(createdSnap2);
    expect(createdSnap1).toEqual({
      phase: "created",
      staticPlugins: [],
      services: [],
      dynamicPlugins: [],
    });
    assertDeeplyFrozenAndJsonSafe(createdSnap1);

    let collectSnap: HostSnapshot | undefined;
    let midPoolSnap: HostSnapshot | undefined;
    let midMountSnap: HostSnapshot | undefined;
    let midUnmountSnap: HostSnapshot | undefined;
    let midStartSnap: HostSnapshot | undefined;
    let midStopSnap: HostSnapshot | undefined;
    const midDynamicShutdownSnaps: HostSnapshot[] = [];
    let midStaticShutdownSnap: HostSnapshot | undefined;

    const bootPromise = host.boot([
      defineStaticPlugin("core", (boot) => {
        collectSnap = host.inspect();
        boot.provide(privatePoolSvc, {
          deps: { config: configSvc },
          create: async (ctx) => {
            ctx.onStart(async () => {
              midStartSnap = host.inspect();
              await startGate.promise;
            });
            ctx.onStop(async () => {
              midStopSnap = host.inspect();
              await stopGate.promise;
            });
            ctx.onDispose(async () => {
              midStaticShutdownSnap = host.inspect();
              staticDisposeEntered.resolve();
              await disposeGate.promise;
            });
            midPoolSnap = host.inspect();
            await poolGate.promise;
            return { secretPool: true as const };
          },
        });
        boot.provide(dbSvc, {
          deps: { pool: privatePoolSvc },
          create: () => ({ query: () => "ok" }),
        });
        boot.run("seed-data", {
          deps: { db: dbSvc },
          execute: () => {},
        });
      }),
      defineStaticPlugin("cfg", (boot) => {
        boot.provide(configSvc, {
          create: () => ({ secret: "top-secret-value" }),
        });
      }),
    ]);

    // 2. booting (during register collection) — atomic: nothing committed yet
    expect(collectSnap).toEqual({
      phase: "booting",
      staticPlugins: [],
      services: [],
      dynamicPlugins: [],
    });
    assertDeeplyFrozenAndJsonSafe(collectSnap!);

    // 3. booting (mid-unit after core:config bound, before boot freezes) — still atomic empty lists
    expect(midPoolSnap).toEqual({
      phase: "booting",
      staticPlugins: [],
      services: [],
      dynamicPlugins: [],
    });
    assertDeeplyFrozenAndJsonSafe(midPoolSnap!);

    poolGate.resolve();
    await bootPromise;

    // 4. booted (idle) — committed static plugins (registration order) & frozen services (bind order)
    const bootedSnap = host.inspect();
    expect(bootedSnap).toEqual({
      phase: "booted",
      staticPlugins: ["core", "cfg"],
      services: [
        { serviceId: "core:config", pluginId: "cfg" },
        { serviceId: "core:_pool", pluginId: "core" },
        { serviceId: "core:db", pluginId: "core" },
      ],
      dynamicPlugins: [],
    });
    expect(JSON.stringify(bootedSnap)).not.toContain("top-secret-value");
    expect(JSON.stringify(bootedSnap)).not.toContain("secretPool");
    assertDeeplyFrozenAndJsonSafe(bootedSnap);

    // Mount and hot-swap in booted phase before start().
    const d1 = defineDynamicPlugin("d1", (ctx) => {
      midMountSnap = host.inspect();
      ctx.onDispose(() => {
        midUnmountSnap = host.inspect();
      });
    });
    const d2 = defineDynamicPlugin("d2", (ctx) => {
      ctx.onDispose(() => {
        midDynamicShutdownSnaps.push(host.inspect());
      });
      ctx.onDispose(() => {});
    });
    const d3 = defineDynamicPlugin("d3", (ctx) => {
      ctx.onDispose(() => {
        midDynamicShutdownSnaps.push(host.inspect());
      });
    });

    host.mount(d1);
    expect(midMountSnap?.dynamicPlugins).toEqual([]);
    host.mount(d2);
    expect(host.inspect().dynamicPlugins).toEqual([
      { pluginId: "d1", disposeHookCount: 1 },
      { pluginId: "d2", disposeHookCount: 2 },
    ]);
    host.unmount(d1);
    expect(midUnmountSnap?.dynamicPlugins).toEqual([
      { pluginId: "d2", disposeHookCount: 2 },
    ]);

    // 5. starting phase — static plugins, services, and mounted dynamic plugins remain intact
    const startPromise = host.start();
    expect(midStartSnap).toEqual({
      phase: "starting",
      staticPlugins: ["core", "cfg"],
      services: [
        { serviceId: "core:config", pluginId: "cfg" },
        { serviceId: "core:_pool", pluginId: "core" },
        { serviceId: "core:db", pluginId: "core" },
      ],
      dynamicPlugins: [{ pluginId: "d2", disposeHookCount: 2 }],
    });
    assertDeeplyFrozenAndJsonSafe(midStartSnap!);

    startGate.resolve();
    await startPromise;

    // 6. running phase — dynamic hot-swapping continues to work
    host.mount(d3);
    const runningSnap = host.inspect();
    expect(runningSnap).toEqual({
      phase: "running",
      staticPlugins: ["core", "cfg"],
      services: [
        { serviceId: "core:config", pluginId: "cfg" },
        { serviceId: "core:_pool", pluginId: "core" },
        { serviceId: "core:db", pluginId: "core" },
      ],
      dynamicPlugins: [
        { pluginId: "d2", disposeHookCount: 2 },
        { pluginId: "d3", disposeHookCount: 1 },
      ],
    });
    assertDeeplyFrozenAndJsonSafe(runningSnap);

    // 7. shutting_down — Stage 1 (onStop) keeps ALL dynamic plugins mounted!
    const shutdownPromise = host.shutdown();
    expect(midStopSnap).toEqual({
      phase: "shutting_down",
      staticPlugins: ["core", "cfg"],
      services: [
        { serviceId: "core:config", pluginId: "cfg" },
        { serviceId: "core:_pool", pluginId: "core" },
        { serviceId: "core:db", pluginId: "core" },
      ],
      dynamicPlugins: [
        { pluginId: "d2", disposeHookCount: 2 },
        { pluginId: "d3", disposeHookCount: 1 },
      ],
    });
    assertDeeplyFrozenAndJsonSafe(midStopSnap!);

    stopGate.resolve();
    await staticDisposeEntered.promise;

    // Stage 2 dynamic plugins shrink one-by-one; Stage 3 static sees empty dynamicPlugins.
    expect(midDynamicShutdownSnaps).toEqual([
      {
        phase: "shutting_down",
        staticPlugins: ["core", "cfg"],
        services: [
          { serviceId: "core:config", pluginId: "cfg" },
          { serviceId: "core:_pool", pluginId: "core" },
          { serviceId: "core:db", pluginId: "core" },
        ],
        dynamicPlugins: [{ pluginId: "d2", disposeHookCount: 2 }],
      },
      {
        phase: "shutting_down",
        staticPlugins: ["core", "cfg"],
        services: [
          { serviceId: "core:config", pluginId: "cfg" },
          { serviceId: "core:_pool", pluginId: "core" },
          { serviceId: "core:db", pluginId: "core" },
        ],
        dynamicPlugins: [],
      },
    ]);
    for (const snap of midDynamicShutdownSnaps) {
      assertDeeplyFrozenAndJsonSafe(snap);
    }

    expect(midStaticShutdownSnap).toEqual({
      phase: "shutting_down",
      staticPlugins: ["core", "cfg"],
      services: [
        { serviceId: "core:config", pluginId: "cfg" },
        { serviceId: "core:_pool", pluginId: "core" },
        { serviceId: "core:db", pluginId: "core" },
      ],
      dynamicPlugins: [],
    });
    assertDeeplyFrozenAndJsonSafe(midStaticShutdownSnap!);

    disposeGate.resolve();
    await shutdownPromise;

    // 8. stopped phase — all lists cleared for GC
    const stoppedSnap = host.inspect();
    expect(stoppedSnap).toEqual({
      phase: "stopped",
      staticPlugins: [],
      services: [],
      dynamicPlugins: [],
    });
    assertDeeplyFrozenAndJsonSafe(stoppedSnap);
  });

  test("keeps committed lists empty during failed boot rollback and after entering stopped", async () => {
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
    expect(rollbackSnap).toEqual({
      phase: "booting",
      staticPlugins: [],
      services: [],
      dynamicPlugins: [],
    });
    assertDeeplyFrozenAndJsonSafe(rollbackSnap!);

    rbGate.resolve();
    await expect(bootPromise).rejects.toThrow("boom");

    expect(host.inspect()).toEqual({
      phase: "stopped",
      staticPlugins: [],
      services: [],
      dynamicPlugins: [],
    });
  });
});
