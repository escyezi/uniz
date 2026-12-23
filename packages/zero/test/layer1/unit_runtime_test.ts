import { describe, expect, test } from "bun:test";
import { testPlugin } from "../fixtures.ts";
import type { PluginDefinition } from "../../src/index.ts";
import { collectPlugins } from "../../src/layer1/collector.ts";
import { planBoot } from "../../src/layer1/planner.ts";
import { validatePlugin } from "../../src/layer1/validate.ts";
import { defineService } from "../../src/layer0/service.ts";
import { ZeroError } from "../../src/layer1/errors.ts";
import { createServiceRegistry } from "../../src/layer1/registry.ts";
import { createUnitRuntime } from "../../src/layer1/unit_runtime.ts";
import {
  createDeferred,
  expectRejectCode,
  expectRejectZeroErrorNoSyncThrow,
} from "./test_helpers.ts";

function plan(plugins: readonly PluginDefinition[]) {
  return planBoot(
    collectPlugins(plugins.map(validatePlugin), "boot").flatMap((p) => p.units),
  );
}
describe("layer1 unit runtime", () => {
  test("rejects overlapping execution and disposal without controlling the binding table", async () => {
    // Runtime phase guards across booting, active, disposing, and disposed.
    const registry = createServiceRegistry();
    const runtime = createUnitRuntime(registry);
    const svc = defineService<string>("core:s");
    const bootGate = createDeferred();
    const disposeGate = createDeferred();

    const bootPromise = runtime.execute(
      plan([
        testPlugin("core", (boot) => {
          boot.service(svc, {
            create: async (ctx) => {
              await expectRejectZeroErrorNoSyncThrow(
                () => runtime.execute([]),
                "INVALID_PHASE",
              );
              await expectRejectZeroErrorNoSyncThrow(
                () => runtime.dispose(),
                "INVALID_PHASE",
              );

              ctx.onDispose(async () => {
                await expectRejectZeroErrorNoSyncThrow(
                  () => runtime.execute([]),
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
      ]),
    );

    bootGate.resolve();
    await bootPromise;

    expect(registry.phase()).toBe("writable");
    registry.freeze();
    expect(registry.getRequired<string>(svc, "test")).toBe("ready");

    // execute() in booted rejects without disturbing booted state.
    await expectRejectZeroErrorNoSyncThrow(
      () => runtime.execute([]),
      "INVALID_PHASE",
    );

    expect(registry.getRequired<string>(svc, "test")).toBe("ready");

    // stop() in booted rejects with INVALID_PHASE (must enter start() first).
    await expectRejectZeroErrorNoSyncThrow(
      () => runtime.stop(new AbortController().signal, "shutdown"),
      "INVALID_PHASE",
    );

    const disposePromise = runtime.dispose();

    disposeGate.resolve();
    expect(await disposePromise).toEqual([]);

    // execute() in disposed rejects; dispose() in disposed resolves [] idempotently.
    await expectRejectZeroErrorNoSyncThrow(
      () => runtime.execute([]),
      "INVALID_PHASE",
    );
    expect(await runtime.dispose()).toEqual([]);
  });

  test("executes units topologically, revokes sync scopes before microtasks, and awaits single-read custom thenables", async () => {
    const registry = createServiceRegistry();
    const runtime = createUnitRuntime(registry);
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

    await runtime.execute(
      plan([
        testPlugin("consumer", (boot) => {
          boot.task("consume-services", {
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
        testPlugin("providers", (boot) => {
          boot.service(thenableSvc, {
            deps: { zero: syncSvc },
            create: () => {
              events.push("thenable:create");
              return oneShotThenable as unknown as string;
            },
          });
          boot.service(syncSvc, {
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
      ]),
    );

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

    registry.freeze();
    expect(registry.getRequired<number>(syncSvc, "test")).toBe(0);
    expect(registry.getRequired<string>(thenableSvc, "test")).toBe(
      "resolved-once",
    );

    expect(await runtime.dispose()).toEqual([]);
  });

  test("a failed unit retains its stack for Host rollback, even when registry.bind rejects", async () => {
    for (const failBind of [false, true]) {
      const registry = createServiceRegistry();
      const rt = createUnitRuntime(registry);
      const primary = Error("factory");
      const cleanup = Error("cleanup");
      const events: string[] = [];
      const task = rt.execute(
        plan([
          testPlugin("app", (r) => {
            r.task("first", {
              execute(ctx) {
                ctx.onDispose(() => {
                  events.push("first");
                });
              },
            });
            r.service(defineService<undefined>("bad"), {
              create(ctx) {
                ctx.onDispose(() => {
                  events.push("bad");
                  throw cleanup;
                });
                if (!failBind) throw primary;
                return undefined;
              },
            });
          }),
        ]),
      );
      if (failBind) await expectRejectCode(task, "INVALID_SERVICE_VALUE");
      else await expect(task).rejects.toBe(primary);
      expect(events).toEqual([]);
      expect(rt.disposableUnitCount()).toBe(2);
      const failures = await rt.dispose("rollback");
      expect(failures).toHaveLength(1);
      expect(failures[0]!.error).toBe(cleanup);
      expect(events).toEqual(["bad", "first"]);
      expect(await rt.dispose()).toEqual([]);
    }
  });
  test("dispose() clears synchronously from idle and returns raw best-effort errors in reverse topological + LIFO order from active", async () => {
    // From idle: transitions and clears registry synchronously before awaiting.
    const idleReg = createServiceRegistry();
    const idleRt = createUnitRuntime(idleReg);
    const idleDispose = idleRt.dispose();

    expect(await idleDispose).toEqual([]);
    expect(await idleRt.dispose()).toEqual([]);

    // From active: best-effort reverse topological + unit LIFO, returns raw errors array without throwing.
    const reg = createServiceRegistry();
    const rt = createUnitRuntime(reg);
    const svcA = defineService<string>("core:a");
    const svcB = defineService<string>("core:b");
    const errB = new Error("b dispose boom");
    const errA = new Error("a dispose boom");
    const order: string[] = [];

    await rt.execute(
      plan([
        testPlugin("p", (boot) => {
          boot.service(svcB, {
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
          boot.service(svcA, {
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
      ]),
    );

    const failures = await rt.dispose();
    expect(failures).toEqual([
      {
        stage: "dispose",
        pluginId: "p",
        unitKind: "service",
        serviceId: "core:b",
        unitLabel: 'service "core:b" (plugin "p")',
        hookIndex: 1,
        error: errB,
      },
      {
        stage: "dispose",
        pluginId: "p",
        unitKind: "service",
        serviceId: "core:a",
        unitLabel: 'service "core:a" (plugin "p")',
        hookIndex: 0,
        error: errA,
      },
    ]);
    expect(order).toEqual(["b:2", "b:1", "a:2", "a:1"]);

    expect(await rt.dispose()).toEqual([]);
  });

  test("start() and stop() enforce sub-state machine, passive drain units, and partial-start recovery", async () => {
    const reg = createServiceRegistry();
    const rt = createUnitRuntime(reg);
    const svcA = defineService<string>("core:a");
    const svcPassive = defineService<string>("core:passive");
    const svcB = defineService<string>("core:b");
    const order: string[] = [];

    // start() before execute() rejects INVALID_PHASE.
    await expectRejectZeroErrorNoSyncThrow(
      () =>
        rt.start({
          signal: new AbortController().signal,
          isAborted: () => false,
          resolveError: (_t, e) => e,
        }),
      "INVALID_PHASE",
    );

    await rt.execute(
      plan([
        testPlugin("p", (boot) => {
          boot.service(svcA, {
            create: (ctx) => {
              ctx.onStart(() => {
                order.push("start:a:0");
              });
              ctx.onStart(() => {
                order.push("start:a:1");
              });
              ctx.onStop(() => {
                order.push("stop:a:0");
              });
              return "a";
            },
          });
          boot.service(svcPassive, {
            deps: { a: svcA },
            create: (ctx) => {
              ctx.onStop(() => {
                order.push("stop:passive:0");
              });
              return "passive";
            },
          });
          boot.service(svcB, {
            deps: { passive: svcPassive },
            create: (ctx) => {
              ctx.onStart(() => {
                order.push("start:b:0");
              });
              ctx.onStop(() => {
                order.push("stop:b:0");
              });
              return "b";
            },
          });
        }),
      ]),
    );

    expect(rt.stoppableUnitCount()).toBe(0);

    const startOutcome = await rt.start({
      signal: new AbortController().signal,
      isAborted: () => false,
      resolveError: (_t, e) => e,
    });
    expect(startOutcome).toEqual({ ok: true });

    expect(rt.stoppableUnitCount()).toBe(3);

    // Second start() in running rejects INVALID_PHASE.
    await expectRejectZeroErrorNoSyncThrow(
      () =>
        rt.start({
          signal: new AbortController().signal,
          isAborted: () => false,
          resolveError: (_t, e) => e,
        }),
      "INVALID_PHASE",
    );

    const stopFailures = await rt.stop(
      new AbortController().signal,
      "shutdown",
    );
    expect(stopFailures).toEqual([]);

    expect(rt.stoppableUnitCount()).toBe(0);
    expect(order).toEqual([
      "start:a:0",
      "start:a:1",
      "start:b:0",
      "stop:b:0",
      "stop:passive:0",
      "stop:a:0",
    ]);

    // stop() in stopped is idempotent []; dispose() finishes cleanly.
    expect(await rt.stop(new AbortController().signal, "shutdown")).toEqual([]);
    expect(await rt.dispose("shutdown")).toEqual([]);

    expect(await rt.stop(new AbortController().signal, "shutdown")).toEqual([]);

    // Failure in start() transitions to "running" with enteredStopEntries scoped to entered units,
    // rejecting second start() while allowing stop() -> dispose().
    const reg2 = createServiceRegistry();
    const rt2 = createUnitRuntime(reg2);
    const boom = new Error("start fail");
    const stopOrder: string[] = [];
    await rt2.execute(
      plan([
        testPlugin("p2", (boot) => {
          boot.task("first", {
            execute: (ctx) => {
              ctx.onStart(() => {
                throw boom;
              });
              ctx.onStop(() => {
                stopOrder.push("stop:first");
              });
            },
          });
          boot.task("second", {
            execute: (ctx) => {
              ctx.onStop(() => {
                stopOrder.push("stop:second");
              });
            },
          });
        }),
      ]),
    );

    const failedOutcome = await rt2.start({
      signal: new AbortController().signal,
      isAborted: () => false,
      resolveError: (_t, e) => e,
    });
    expect(failedOutcome).toEqual({
      ok: false,
      error: boom,
    });

    expect(rt2.stoppableUnitCount()).toBe(1);
    await expectRejectZeroErrorNoSyncThrow(
      () =>
        rt2.start({
          signal: new AbortController().signal,
          isAborted: () => false,
          resolveError: (_t, e) => e,
        }),
      "INVALID_PHASE",
    );
    expect(await rt2.stop(new AbortController().signal, "rollback")).toEqual(
      [],
    );
    expect(stopOrder).toEqual(["stop:first"]);
    expect(await rt2.dispose("rollback")).toEqual([]);
  });
});
