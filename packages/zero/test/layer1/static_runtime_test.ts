import { describe, expect, test } from "bun:test";
import {
  defineStaticPlugin,
  type StaticPluginDefinition,
} from "../../src/layer0/plugin.ts";
import { defineService } from "../../src/layer0/service.ts";
import { ZeroError } from "../../src/layer1/errors.ts";
import { createServiceRegistry } from "../../src/layer1/registry.ts";
import { createStaticRuntime } from "../../src/layer1/static_runtime.ts";
import {
  createDeferred,
  expectRejectCode,
  expectRejectZeroErrorNoSyncThrow,
} from "./test_helpers.ts";

describe("layer1 static runtime", () => {
  test("guards boot() against non-writable registry and non-idle runtime phases", async () => {
    // Frozen registry rejects boot() and leaves runtime idle.
    const frozenRegistry = createServiceRegistry();
    frozenRegistry.freeze();
    const rtFrozen = createStaticRuntime(frozenRegistry);
    expect(rtFrozen.phase()).toBe("idle");
    expect(rtFrozen.hasPluginId("core")).toBe(false);
    expect(rtFrozen.pluginIds()).toEqual([]);

    await expectRejectZeroErrorNoSyncThrow(
      () => rtFrozen.boot([]),
      "INVALID_PHASE",
    );
    expect(rtFrozen.phase()).toBe("idle");

    // Cleared registry rejects boot() and leaves runtime idle.
    const clearedRegistry = createServiceRegistry();
    clearedRegistry.clear();
    const rtCleared = createStaticRuntime(clearedRegistry);
    await expectRejectZeroErrorNoSyncThrow(
      () => rtCleared.boot([]),
      "INVALID_PHASE",
    );
    expect(rtCleared.phase()).toBe("idle");

    // Runtime phase guards across booting, active, disposing, and disposed.
    const registry = createServiceRegistry();
    const runtime = createStaticRuntime(registry);
    const svc = defineService<string>("core:s");
    const bootGate = createDeferred();
    const disposeGate = createDeferred();

    const bootPromise = runtime.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(svc, {
          create: async (ctx) => {
            expect(runtime.phase()).toBe("booting");
            expect(runtime.hasPluginId("core")).toBe(false);
            expect(runtime.pluginIds()).toEqual([]);
            expect(registry.phase()).toBe("writable");

            await expectRejectZeroErrorNoSyncThrow(
              () => runtime.boot([]),
              "INVALID_PHASE",
            );
            await expectRejectZeroErrorNoSyncThrow(
              () => runtime.dispose(),
              "INVALID_PHASE",
            );

            ctx.onDispose(async () => {
              expect(runtime.phase()).toBe("disposing");
              expect(runtime.hasPluginId("core")).toBe(true);
              expect(runtime.pluginIds()).toEqual(["core"]);
              await expectRejectZeroErrorNoSyncThrow(
                () => runtime.boot([]),
                "INVALID_PHASE",
              );
              await expectRejectZeroErrorNoSyncThrow(
                () => runtime.dispose(),
                "INVALID_PHASE",
              );
              await disposeGate.promise;
            });

            await bootGate.promise;
            return "ready";
          },
        });
      }),
    ]);

    expect(runtime.phase()).toBe("booting");
    bootGate.resolve();
    await bootPromise;

    expect(runtime.phase()).toBe("active");
    expect(runtime.hasPluginId("core")).toBe(true);
    expect(runtime.pluginIds()).toEqual(["core"]);
    expect(Object.isFrozen(runtime.pluginIds())).toBe(true);
    expect(registry.phase()).toBe("frozen");
    expect(registry.getRequired<string>(svc, "test")).toBe("ready");

    // boot() in active rejects without disturbing active state.
    await expectRejectZeroErrorNoSyncThrow(
      () => runtime.boot([]),
      "INVALID_PHASE",
    );
    expect(runtime.phase()).toBe("active");
    expect(runtime.hasPluginId("core")).toBe(true);
    expect(registry.getRequired<string>(svc, "test")).toBe("ready");

    const disposePromise = runtime.dispose();
    expect(runtime.phase()).toBe("disposing");
    disposeGate.resolve();
    expect(await disposePromise).toEqual([]);

    expect(runtime.phase()).toBe("disposed");
    expect(runtime.hasPluginId("core")).toBe(false);
    expect(runtime.pluginIds()).toEqual([]);
    expect(registry.phase()).toBe("cleared");

    // boot() in disposed rejects; dispose() in disposed resolves [] idempotently.
    await expectRejectZeroErrorNoSyncThrow(
      () => runtime.boot([]),
      "INVALID_PHASE",
    );
    expect(await runtime.dispose()).toEqual([]);
  });

  test("executes units topologically, revokes sync scopes before microtasks, and awaits single-read custom thenables", async () => {
    const registry = createServiceRegistry();
    const runtime = createStaticRuntime(registry);
    const syncSvc = defineService<number>("core:zero");
    const thenableSvc = defineService<string>("core:thenable");

    const events: string[] = [];
    const microtaskErrors: unknown[] = [];
    let thenGetterReads = 0;

    // One-shot .then getter: only read 1 returns the callable then method.
    // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing single-read custom thenable await
    const oneShotThenable = Object.defineProperty({}, "then", {
      get() {
        thenGetterReads += 1;
        if (thenGetterReads > 1) {
          return undefined;
        }
        return (resolve: (value: string) => void) => {
          queueMicrotask(() => resolve("resolved-once"));
        };
      },
    });

    await runtime.boot([
      defineStaticPlugin("empty", () => {}),
      defineStaticPlugin("consumer", (boot) => {
        boot.run("consume-services", {
          deps: { zero: syncSvc, thenable: thenableSvc },
          execute: (ctx) => {
            events.push(`run:${ctx.deps.zero}:${ctx.deps.thenable}`);
            queueMicrotask(() => {
              try {
                ctx.onDispose(() => {});
              } catch (error) {
                microtaskErrors.push(error);
              }
            });
          },
        });
      }),
      defineStaticPlugin("providers", (boot) => {
        boot.provide(thenableSvc, {
          deps: { zero: syncSvc },
          create: () => {
            events.push("thenable:create");
            return oneShotThenable as unknown as string;
          },
        });
        boot.provide(syncSvc, {
          create: (ctx) => {
            events.push("sync:create");
            queueMicrotask(() => {
              try {
                ctx.onDispose(() => {});
              } catch (error) {
                microtaskErrors.push(error);
              }
            });
            return 0;
          },
        });
      }),
    ]);

    await Promise.resolve();
    expect(events).toEqual([
      "sync:create",
      "thenable:create",
      "run:0:resolved-once",
    ]);
    expect(thenGetterReads).toBe(1);
    expect(microtaskErrors.length).toBe(2);
    expect((microtaskErrors[0] as ZeroError).code).toBe("CONTEXT_REVOKED");
    expect((microtaskErrors[1] as ZeroError).code).toBe("CONTEXT_REVOKED");

    expect(runtime.hasPluginId("empty")).toBe(true);
    expect(runtime.hasPluginId("consumer")).toBe(true);
    expect(runtime.hasPluginId("providers")).toBe(true);
    expect(registry.getRequired<number>(syncSvc, "test")).toBe(0);
    expect(registry.getRequired<string>(thenableSvc, "test")).toBe(
      "resolved-once",
    );

    expect(await runtime.dispose()).toEqual([]);
  });

  test("validates plugin inputs and handles undefined service values, clean rollback, and dirty rollback", async () => {
    // Non-array, duplicate ref, duplicate id, and async register() all clear registry and enter disposed.
    const dup = defineStaticPlugin("dup", () => {});
    const preflightCases: ReadonlyArray<{
      readonly plugins: readonly StaticPluginDefinition[];
      readonly code: ZeroError["code"];
    }> = [
      {
        plugins: null as unknown as readonly StaticPluginDefinition[],
        code: "INVALID_ARGUMENT",
      },
      { plugins: [dup, dup], code: "DUPLICATE_PLUGIN" },
      {
        plugins: [
          defineStaticPlugin("same", () => {}),
          defineStaticPlugin("same", () => {}),
        ],
        code: "DUPLICATE_PLUGIN",
      },
      {
        plugins: [
          defineStaticPlugin("async-reg", (() =>
            Promise.resolve()) as unknown as () => void),
        ],
        code: "ASYNC_NOT_SUPPORTED",
      },
    ];

    for (const item of preflightCases) {
      const reg = createServiceRegistry();
      const rt = createStaticRuntime(reg);
      await expectRejectCode(rt.boot(item.plugins), item.code);
      expect(rt.phase()).toBe("disposed");
      expect(reg.phase()).toBe("cleared");
    }

    // create() resolving to undefined fails with INVALID_SERVICE_VALUE and rolls back.
    const regUndef = createServiceRegistry();
    const rtUndef = createStaticRuntime(regUndef);
    const svcA = defineService<string>("core:a");
    const svcBad = defineService<string>("core:bad");
    const undefOrder: string[] = [];

    await expectRejectCode(
      rtUndef.boot([
        defineStaticPlugin("p", (boot) => {
          boot.provide(svcA, {
            create: (ctx) => {
              ctx.onDispose(() => {
                undefOrder.push("a:dispose");
              });
              return "a";
            },
          });
          boot.provide(svcBad, {
            deps: { a: svcA },
            create: async (ctx) => {
              ctx.onDispose(() => {
                undefOrder.push("bad:dispose");
              });
              return undefined as unknown as string;
            },
          });
        }),
      ]),
      "INVALID_SERVICE_VALUE",
    );
    expect(undefOrder).toEqual(["bad:dispose", "a:dispose"]);
    expect(rtUndef.phase()).toBe("disposed");
    expect(regUndef.phase()).toBe("cleared");

    // Clean rollback preserves primary throw verbatim (including undefined).
    const regClean = createServiceRegistry();
    const rtClean = createStaticRuntime(regClean);
    let caughtClean: unknown = "sentinel";
    try {
      await rtClean.boot([
        defineStaticPlugin("clean", (boot) => {
          boot.run("clean-throw", {
            execute: (ctx) => {
              ctx.onDispose(() => {});
              throw undefined;
            },
          });
        }),
      ]);
    } catch (error) {
      caughtClean = error;
    }
    expect(caughtClean).toBeUndefined();
    expect(rtClean.phase()).toBe("disposed");
    expect(regClean.phase()).toBe("cleared");

    // Dirty rollback wraps primary and ordered rollback errors into ROLLBACK_FAILED.
    const regDirty = createServiceRegistry();
    const rtDirty = createStaticRuntime(regDirty);
    const primary = new Error("unit fail");
    const rb1 = new Error("rb1");
    const rb2 = new Error("rb2");
    const dirtyErr = await expectRejectCode(
      rtDirty.boot([
        defineStaticPlugin("dirty", (boot) => {
          boot.provide(svcA, {
            create: (ctx) => {
              ctx.onDispose(() => {
                throw rb2;
              });
              return "a";
            },
          });
          boot.run("fail-run", {
            deps: { a: svcA },
            execute: (ctx) => {
              ctx.onDispose(async () => {
                throw rb1;
              });
              throw primary;
            },
          });
        }),
      ]),
      "ROLLBACK_FAILED",
    );
    expect(dirtyErr.cause).toBe(primary);
    expect(dirtyErr.details?.failures).toEqual([
      {
        stage: "static",
        pluginId: "dirty",
        unitKind: "run",
        runName: "fail-run",
        unitLabel: 'boot.run "fail-run" (plugin "dirty")',
        hookIndex: 0,
        error: rb1,
      },
      {
        stage: "static",
        pluginId: "dirty",
        unitKind: "provide",
        serviceId: "core:a",
        unitLabel: 'service "core:a" (plugin "dirty")',
        hookIndex: 0,
        error: rb2,
      },
    ]);
    expect(rtDirty.phase()).toBe("disposed");
    expect(rtDirty.hasPluginId("dirty")).toBe(false);
    expect(regDirty.phase()).toBe("cleared");
  });

  test("dispose() clears synchronously from idle and returns raw best-effort errors in reverse topological + LIFO order from active", async () => {
    // From idle: transitions and clears registry synchronously before awaiting.
    const idleReg = createServiceRegistry();
    const idleRt = createStaticRuntime(idleReg);
    const idleDispose = idleRt.dispose();
    expect(idleRt.phase()).toBe("disposed");
    expect(idleReg.phase()).toBe("cleared");
    expect(await idleDispose).toEqual([]);
    expect(await idleRt.dispose()).toEqual([]);

    // From active: best-effort reverse topological + unit LIFO, returns raw errors array without throwing.
    const reg = createServiceRegistry();
    const rt = createStaticRuntime(reg);
    const svcA = defineService<string>("core:a");
    const svcB = defineService<string>("core:b");
    const errB = new Error("b dispose boom");
    const errA = new Error("a dispose boom");
    const order: string[] = [];

    await rt.boot([
      defineStaticPlugin("p", (boot) => {
        boot.provide(svcB, {
          deps: { a: svcA },
          create: (ctx) => {
            ctx.onDispose(() => {
              order.push("b:1");
            });
            ctx.onDispose(async () => {
              order.push("b:2");
              throw errB;
            });
            return "b";
          },
        });
        boot.provide(svcA, {
          create: (ctx) => {
            ctx.onDispose(() => {
              order.push("a:1");
              throw errA;
            });
            ctx.onDispose(() => {
              order.push("a:2");
            });
            return "a";
          },
        });
      }),
    ]);

    const failures = await rt.dispose();
    expect(failures).toEqual([
      {
        stage: "static",
        pluginId: "p",
        unitKind: "provide",
        serviceId: "core:b",
        unitLabel: 'service "core:b" (plugin "p")',
        hookIndex: 1,
        error: errB,
      },
      {
        stage: "static",
        pluginId: "p",
        unitKind: "provide",
        serviceId: "core:a",
        unitLabel: 'service "core:a" (plugin "p")',
        hookIndex: 0,
        error: errA,
      },
    ]);
    expect(order).toEqual(["b:2", "b:1", "a:2", "a:1"]);
    expect(rt.phase()).toBe("disposed");
    expect(rt.hasPluginId("p")).toBe(false);
    expect(reg.phase()).toBe("cleared");
    expect(await rt.dispose()).toEqual([]);
  });
});
