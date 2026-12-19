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
  test("projects atomic committed runtime state across all 5 phases without leaking references or values", async () => {
    const configSvc = defineService<{ readonly secret: string }>("core:config");
    const privatePoolSvc = defineService<{ readonly secretPool: true }>(
      "core:_pool",
    );
    const dbSvc = defineService<{ readonly query: () => string }>("core:db");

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
      services: [],
      dynamicPlugins: [],
    });
    assertDeeplyFrozenAndJsonSafe(createdSnap1);

    let collectSnap: HostSnapshot | undefined;
    let midPoolSnap: HostSnapshot | undefined;
    let midMountSnap: HostSnapshot | undefined;
    let midUnmountSnap: HostSnapshot | undefined;
    const midDynamicShutdownSnaps: HostSnapshot[] = [];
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

    // 4. running (idle) — committed static plugins (registration order) & frozen services (bind order)
    const runningSnap = host.inspect();
    expect(runningSnap).toEqual({
      phase: "running",
      staticPlugins: ["core", "cfg"],
      services: [
        { serviceId: "core:config", pluginId: "cfg" },
        { serviceId: "core:_pool", pluginId: "core" },
        { serviceId: "core:db", pluginId: "core" },
      ],
      dynamicPlugins: [],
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
    // d1 is not yet committed while its mount() callback runs.
    expect(midMountSnap?.dynamicPlugins).toEqual([]);

    host.mount(d2);
    expect(host.inspect().dynamicPlugins).toEqual([
      { pluginId: "d1", disposeHookCount: 1 },
      { pluginId: "d2", disposeHookCount: 2 },
    ]);

    host.unmount(d1);
    // d1 is removed from mounted state before its dispose hooks execute.
    expect(midUnmountSnap?.dynamicPlugins).toEqual([
      { pluginId: "d2", disposeHookCount: 2 },
    ]);

    host.mount(d3);
    expect(host.inspect().dynamicPlugins).toEqual([
      { pluginId: "d2", disposeHookCount: 2 },
      { pluginId: "d3", disposeHookCount: 1 },
    ]);

    // 6. shutting_down (stage 1 dynamic shrinks one-by-one + stage 2 static)
    const shutdownPromise = host.shutdown();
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

    // Flush microtasks so async static dispose reaches disposeGate.
    await Promise.resolve();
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

    // 7. stopped phase — all lists cleared for GC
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
