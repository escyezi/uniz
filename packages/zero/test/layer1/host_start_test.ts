import { describe, expect, test } from "bun:test";
import {
  type BootContext,
  createHost,
  defineDynamicPlugin,
  defineEventBus,
  defineKeyedRegistry,
  definePipeline,
  defineService,
  defineStaticPlugin,
  type HostEvent,
  type HostShutdownOptions,
  type HostStartOptions,
  passthrough,
  ZeroError,
} from "../../src/index.ts";
import {
  createDeferred,
  expectRejectCode,
  expectRejectZeroErrorNoSyncThrow,
  expectZeroError,
} from "./test_helpers.ts";

async function withUnhandledRejectionGuard(
  fn: () => Promise<void>,
): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await fn();
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

describe("layer1 host native application lifecycle (onStart / onStop / host.start)", () => {
  test("executes three-layer nested lifecycle in exact topological/FIFO and reverse-topological/LIFO order without deduplicating hooks", async () => {
    const dbSvc = defineService<string>("core:db");
    const platformSvc = defineService<string>("core:platform");
    const passiveReaderSvc = defineService<string>("core:reader");
    const ingressSvc = defineService<string>("core:ingress");

    const log: string[] = [];
    const events: HostEvent[] = [];
    const host = createHost({ onEvent: (e) => events.push(e) });

    let dupStartRuns = 0;
    let dupStopRuns = 0;
    const dupStart = (): void => {
      dupStartRuns += 1;
      log.push(`start:platform:dup:${dupStartRuns}`);
    };
    const dupStop = (): void => {
      dupStopRuns += 1;
      log.push(`stop:platform:dup:${dupStopRuns}`);
    };

    await host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(dbSvc, {
          create: (ctx) => {
            log.push("boot:db");
            ctx.onDispose(() => {
              log.push("dispose:db");
            });
            return "db";
          },
        });
        boot.provide(platformSvc, {
          deps: { db: dbSvc },
          create: (ctx) => {
            log.push("boot:platform");
            ctx.onStart(dupStart);
            ctx.onStart(dupStart);
            ctx.onStop(dupStop);
            ctx.onStop(dupStop);
            ctx.onDispose(() => {
              log.push("dispose:platform");
            });
            return "platform";
          },
        });
        // Passive drain unit: no onStart, only onStop.
        boot.provide(passiveReaderSvc, {
          deps: { platform: platformSvc },
          create: (ctx) => {
            log.push("boot:reader");
            ctx.onStop(async (signal) => {
              expect(signal.aborted).toBe(false);
              await Promise.resolve();
              log.push("stop:reader");
            });
            return "reader";
          },
        });
        boot.provide(ingressSvc, {
          deps: { platform: platformSvc, reader: passiveReaderSvc },
          create: (ctx) => {
            log.push("boot:ingress");
            ctx.onStart(async (signal) => {
              expect(signal.aborted).toBe(false);
              expect(host.phase()).toBe("starting");
              expect(host.use(dbSvc)).toBe("db");
              await Promise.resolve();
              log.push("start:ingress:0");
            });
            ctx.onStart(() => {
              log.push("start:ingress:1");
            });
            ctx.onStop(() => {
              log.push("stop:ingress:0");
            });
            ctx.onStop(() => {
              // Dynamic plugins are still alive during onStop!
              expect(host.mountedPlugins().length).toBe(2);
              log.push("stop:ingress:1");
            });
            ctx.onDispose(() => {
              log.push("dispose:ingress");
            });
            return "ingress";
          },
        });
      }),
    ]);

    expect(host.phase()).toBe("booted");

    // Mount initial dynamic plugin before start().
    const dyn1 = defineDynamicPlugin("dyn-1", (ctx) => {
      log.push("mount:dyn-1");
      ctx.onDispose(() => {
        log.push("unmount:dyn-1");
      });
    });
    host.mount(dyn1);

    await host.start();
    expect(host.phase()).toBe("running");

    // Mount another dynamic plugin while running.
    const dyn2 = defineDynamicPlugin("dyn-2", (ctx) => {
      log.push("mount:dyn-2");
      ctx.onDispose(() => {
        log.push("unmount:dyn-2");
      });
    });
    host.mount(dyn2);

    // Calling start() again in running rejects with INVALID_PHASE without side effects.
    await expectRejectZeroErrorNoSyncThrow(() => host.start(), "INVALID_PHASE");
    expect(host.phase()).toBe("running");

    await host.shutdown();
    expect(host.phase()).toBe("stopped");

    expect(log).toEqual([
      "boot:db",
      "boot:platform",
      "boot:reader",
      "boot:ingress",
      "mount:dyn-1",
      "start:platform:dup:1",
      "start:platform:dup:2",
      "start:ingress:0",
      "start:ingress:1",
      "mount:dyn-2",
      "stop:ingress:1",
      "stop:ingress:0",
      "stop:reader",
      "stop:platform:dup:1",
      "stop:platform:dup:2",
      "unmount:dyn-2",
      "unmount:dyn-1",
      "dispose:ingress",
      "dispose:platform",
      "dispose:db",
    ]);

    // start:start strictly counts units with startHooks > 0 (platform + ingress = 2, excluding passive reader).
    const startStart = events.find((e) => e.type === "start:start");
    expect(startStart).toEqual({ type: "start:start", unitCount: 2 });
    expect(events.filter((e) => e.type === "static:start:start").length).toBe(
      2,
    );

    // shutdown:start counts all entered stopHooks > 0 units (platform + reader + ingress = 3).
    const shutdownStart = events.find((e) => e.type === "shutdown:start");
    expect(shutdownStart).toEqual({
      type: "shutdown:start",
      fromPhase: "running",
      staticStopUnitCount: 3,
      dynamicCount: 2,
      staticDisposeUnitCount: 3,
    });
  });

  test("skips onStop when shutting down from booted or rolling back failed boot()", async () => {
    const log: string[] = [];
    const host1 = createHost();
    await host1.boot([
      defineStaticPlugin("core", (boot) => {
        boot.run("svc", {
          execute: (ctx) => {
            ctx.onStart(() => {
              log.push("start");
            });
            ctx.onStop(() => {
              log.push("stop");
            });
            ctx.onDispose(() => {
              log.push("dispose");
            });
          },
        });
      }),
    ]);
    host1.mount(
      defineDynamicPlugin("dyn", (ctx) => {
        ctx.onDispose(() => {
          log.push("unmount");
        });
      }),
    );
    await host1.shutdown();
    expect(log).toEqual(["unmount", "dispose"]);

    // boot() failure rollback never runs onStop.
    const bootRbLog: string[] = [];
    const host2 = createHost();
    const boom = new Error("boot fail");
    await expect(
      host2.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("first", {
            execute: (ctx) => {
              ctx.onStart(() => {
                bootRbLog.push("start");
              });
              ctx.onStop(() => {
                bootRbLog.push("stop");
              });
              ctx.onDispose(() => {
                bootRbLog.push("dispose");
              });
            },
          });
          boot.run("fail", {
            execute: () => {
              throw boom;
            },
          });
        }),
      ]),
    ).rejects.toBe(boom);
    expect(bootRbLog).toEqual(["dispose"]);
    expect(host2.phase()).toBe("stopped");
  });

  test("rolls back 3 stages with reason='rollback' on start() hook throw (clean, undefined, dirty, and zero unhandledRejection)", async () => {
    await withUnhandledRejectionGuard(async () => {
      // 1. Clean rollback on throw undefined: failing unit's own onStop runs; downstream passive/active do NOT.
      const events: HostEvent[] = [];
      const log: string[] = [];
      const host = createHost({ onEvent: (e) => events.push(e) });
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u1-passive", {
            execute: (ctx) => {
              ctx.onStop((sig) => {
                expect(sig.aborted).toBe(false);
                log.push("stop:u1-passive");
              });
              ctx.onDispose(() => {
                log.push("dispose:u1-passive");
              });
            },
          });
          boot.run("u2-fail", {
            execute: (ctx) => {
              ctx.onStart(() => {
                log.push("start:u2:0");
              });
              ctx.onStart(() => {
                log.push("start:u2:1-throw");
                throw undefined;
              });
              ctx.onStop(() => {
                log.push("stop:u2-half-started");
              });
              ctx.onDispose(() => {
                log.push("dispose:u2");
              });
            },
          });
          boot.run("u3-unentered", {
            execute: (ctx) => {
              ctx.onStart(() => {
                log.push("start:u3");
              });
              ctx.onStop(() => {
                log.push("stop:u3");
              });
              ctx.onDispose(() => {
                log.push("dispose:u3");
              });
            },
          });
        }),
      ]);
      host.mount(
        defineDynamicPlugin("d1", (ctx) => {
          ctx.onDispose(() => {
            log.push("unmount:d1");
          });
        }),
      );

      let caught: unknown = Symbol("sentinel");
      try {
        await host.start();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeUndefined();
      expect(host.phase()).toBe("stopped");
      expect(log).toEqual([
        "start:u2:0",
        "start:u2:1-throw",
        "stop:u2-half-started",
        "stop:u1-passive",
        "unmount:d1",
        "dispose:u3",
        "dispose:u2",
        "dispose:u1-passive",
      ]);

      // All 3 cleanup stages carry reason="rollback".
      const stopEvents = events.filter((e) => e.type === "static:stop:start");
      const unmountEvents = events.filter(
        (e) => e.type === "dynamic:unmount:start",
      );
      const disposeEvents = events.filter(
        (e) => e.type === "static:dispose:start",
      );
      expect(stopEvents.every((e) => e.reason === "rollback")).toBe(true);
      expect(unmountEvents.every((e) => e.reason === "rollback")).toBe(true);
      expect(disposeEvents.every((e) => e.reason === "rollback")).toBe(true);
      expect(events.find((e) => e.type === "start:rollback:start")).toEqual({
        type: "start:rollback:start",
        primaryError: undefined,
        staticStopUnitCount: 2,
        dynamicCount: 1,
        staticDisposeUnitCount: 3,
      });
      expect(events.at(-1)).toEqual({
        type: "start:end",
        ok: false,
        error: undefined,
      });

      // 2. Dirty rollback without any concurrent shutdown() -> ROLLBACK_FAILED and ZERO unhandledRejection.
      const primary = new Error("start boom");
      const stopErr = new Error("stop boom");
      const dynErr = new Error("dyn boom");
      const dispErr = new Error("dispose boom");
      const dirtyEvents: HostEvent[] = [];
      const dirtyHost = createHost({ onEvent: (e) => dirtyEvents.push(e) });
      const rbEntered = createDeferred();
      const rbGate = createDeferred();

      await dirtyHost.boot([
        defineStaticPlugin("dirty", (boot) => {
          boot.run("worker", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await Promise.resolve();
                throw primary;
              });
              ctx.onStop(async () => {
                rbEntered.resolve();
                await rbGate.promise;
                throw stopErr;
              });
              ctx.onDispose(() => {
                throw dispErr;
              });
            },
          });
        }),
      ]);
      dirtyHost.mount(
        defineDynamicPlugin("dyn", (ctx) => {
          ctx.onDispose(() => {
            throw dynErr;
          });
        }),
      );

      const dirtyStartP = dirtyHost.start();
      await rbEntered.promise;
      expect(dirtyHost.phase()).toBe("shutting_down");

      // Invalid shutdown(options) during dirty rollback rejects INVALID_ARGUMENT
      // WITHOUT materializing an orphaned inFlightShutdown Promise!
      await expectRejectZeroErrorNoSyncThrow(
        () =>
          dirtyHost.shutdown("bad-options" as unknown as HostShutdownOptions),
        "INVALID_ARGUMENT",
      );

      rbGate.resolve();
      const rbErr = await expectRejectCode(dirtyStartP, "ROLLBACK_FAILED");
      expect(rbErr.cause).toBe(primary);
      expect(rbErr.details?.operation).toBe("start()");
      expect(rbErr.details?.failures.map((f) => [f.stage, f.error])).toEqual([
        ["stop", stopErr],
        ["dynamic", dynErr],
        ["static", dispErr],
      ]);
      expect(dirtyEvents.at(-1)).toEqual({
        type: "start:end",
        ok: false,
        error: rbErr,
      });
      expect(dirtyHost.phase()).toBe("stopped");
    });
  });

  test("handles external options.signal abort (pre-aborted, mid-hook throwIfAborted, multi-hook skip, last-hook resolve, and late timeout during rollback)", async () => {
    await withUnhandledRejectionGuard(async () => {
      // 1. Pre-aborted signal with 0 lifecycle units still rolls back dynamic + static to stopped.
      const preReason = new Error("already timed out");
      const preHost = createHost();
      const preLog: string[] = [];
      await preHost.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("res", {
            execute: (ctx) => {
              ctx.onDispose(() => {
                preLog.push("dispose");
              });
            },
          });
        }),
      ]);
      preHost.mount(
        defineDynamicPlugin("d", (ctx) => {
          ctx.onDispose(() => {
            preLog.push("unmount");
          });
        }),
      );
      const preErr = await expectRejectCode(
        preHost.start({ signal: AbortSignal.abort(preReason) }),
        "START_ABORTED",
      );
      expect(preErr.details).toEqual({ reason: "signal" });
      expect(preErr.cause).toBe(preReason);
      expect(preLog).toEqual(["unmount", "dispose"]);
      expect(preHost.phase()).toBe("stopped");

      // 2. Pre-aborted signal with passive & active units enters 0 units -> 0 onStop calls.
      const preUnitsHost = createHost();
      const preUnitsLog: string[] = [];
      await preUnitsHost.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u1", {
            execute: (ctx) => {
              ctx.onStop(() => {
                preUnitsLog.push("stop:u1");
              });
            },
          });
          boot.run("u2", {
            execute: (ctx) => {
              ctx.onStart(() => {
                preUnitsLog.push("start:u2");
              });
              ctx.onStop(() => {
                preUnitsLog.push("stop:u2");
              });
            },
          });
        }),
      ]);
      await expectRejectCode(
        preUnitsHost.start({ signal: AbortSignal.abort("cancelled") }),
        "START_ABORTED",
      );
      expect(preUnitsLog).toEqual([]);

      // 3. Mid-hook abort: hook0 resolves cleanly, hook1 is skipped -> static:start:end { ok: false, error === startErr },
      //    and rollback onStop receives a fresh NON-aborted signal!
      const ac1 = new AbortController();
      const gate1 = createDeferred();
      const events1: HostEvent[] = [];
      let rollbackStopSignalAborted: boolean | undefined;
      const host1 = createHost({ onEvent: (e) => events1.push(e) });
      await host1.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("multi", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await gate1.promise;
              });
              ctx.onStart(() => {
                throw new Error("hook1 must be skipped");
              });
              ctx.onStop((sig) => {
                rollbackStopSignalAborted = sig.aborted;
              });
            },
          });
        }),
      ]);
      const p1 = host1.start({ signal: ac1.signal });
      const abortReason1 = new Error("start timeout");
      ac1.abort(abortReason1);
      gate1.resolve();
      const err1 = await expectRejectCode(p1, "START_ABORTED");
      expect(err1.details).toEqual({ reason: "signal" });
      expect(err1.cause).toBe(abortReason1);
      expect(rollbackStopSignalAborted).toBe(false);
      const unitEnd1 = events1.find((e) => e.type === "static:start:end");
      expect(unitEnd1).toEqual({
        type: "static:start:end",
        unit: {
          kind: "run",
          pluginId: "core",
          runName: "multi",
          label: 'boot.run "multi" (plugin "core")',
        },
        ok: false,
        error: err1,
      });

      // 4. Mid-hook abort on LAST hook that resolves cleanly -> static:start:end { ok: true }, then rollback.
      const ac2 = new AbortController();
      const gate2 = createDeferred();
      const events2: HostEvent[] = [];
      const host2 = createHost({ onEvent: (e) => events2.push(e) });
      await host2.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("last", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await gate2.promise;
              });
            },
          });
        }),
      ]);
      const p2 = host2.start({ signal: ac2.signal });
      ac2.abort("last-timeout");
      gate2.resolve();
      const err2 = await expectRejectCode(p2, "START_ABORTED");
      expect(err2.details).toEqual({ reason: "signal" });
      expect(err2.cause).toBe("last-timeout");
      const unitEnd2 = events2.find((e) => e.type === "static:start:end");
      expect(unitEnd2?.type === "static:start:end" && unitEnd2.ok).toBe(true);

      // 5. Hook calls signal.throwIfAborted() -> cause is userSignal.reason; distinct error -> cause is hookError.
      const ac3 = new AbortController();
      const host3 = createHost();
      const reason3 = new Error("abort-3");
      await host3.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("throw-abort", {
            execute: (ctx) => {
              ctx.onStart(async (sig) => {
                await new Promise<void>((resolve) => {
                  sig.addEventListener("abort", () => resolve(), {
                    once: true,
                  });
                });
                sig.throwIfAborted();
              });
            },
          });
        }),
      ]);
      const p3 = host3.start({ signal: ac3.signal });
      ac3.abort(reason3);
      const err3 = await expectRejectCode(p3, "START_ABORTED");
      expect(err3.details).toEqual({ reason: "signal" });
      expect(err3.cause).toBe(reason3);

      // 5b. Hook throws a distinct error while options.signal is aborted -> cause is the hook's distinct error.
      const ac3b = new AbortController();
      const host3b = createHost();
      const distinctHookErr = new Error("distinct hook error");
      await host3b.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("throw-distinct", {
            execute: (ctx) => {
              ctx.onStart(async (sig) => {
                await new Promise<void>((resolve) => {
                  sig.addEventListener("abort", () => resolve(), {
                    once: true,
                  });
                });
                throw distinctHookErr;
              });
            },
          });
        }),
      ]);
      const p3b = host3b.start({ signal: ac3b.signal });
      ac3b.abort("abort-reason-3b");
      const err3b = await expectRejectCode(p3b, "START_ABORTED");
      expect(err3b.details).toEqual({ reason: "signal" });
      expect(err3b.cause).toBe(distinctHookErr);

      // 6. Real business error thrown BEFORE options.signal aborts during rollback MUST NOT be misclassified as START_ABORTED!
      const ac4 = new AbortController();
      const rbEntered4 = createDeferred();
      const rbGate4 = createDeferred();
      const dbErr = new Error("real db connection refused");
      const host4 = createHost();
      await host4.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("db", {
            execute: (ctx) => {
              ctx.onStart(() => {
                throw dbErr;
              });
              ctx.onStop(async () => {
                rbEntered4.resolve();
                await rbGate4.promise;
              });
            },
          });
        }),
      ]);
      const p4 = host4.start({ signal: ac4.signal });
      await rbEntered4.promise;
      expect(host4.phase()).toBe("shutting_down");
      // Abort start signal AFTER rollback already began!
      ac4.abort(new Error("late start timeout"));
      rbGate4.resolve();
      await expect(p4).rejects.toBe(dbErr);
      expect(host4.phase()).toBe("stopped");

      // 7. External options.signal aborts in the microtask gap after staticRuntime.start() resolves
      //    (e.g. passive stop-only unit finishes start synchronously before start() transitions to "running").
      const ac5 = new AbortController();
      const events5: HostEvent[] = [];
      const log5: string[] = [];
      const lateAbortReason = new Error("microtask-gap signal abort");
      const host5 = createHost({ onEvent: (e) => events5.push(e) });
      await host5.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("passive-drain", {
            execute: (ctx) => {
              ctx.onStop((sig) => {
                expect(sig.aborted).toBe(false);
                log5.push("stop");
              });
            },
          });
        }),
      ]);
      const p5 = host5.start({ signal: ac5.signal });
      expect(host5.phase()).toBe("starting");
      ac5.abort(lateAbortReason);
      const err5 = await expectRejectCode(p5, "START_ABORTED");
      expect(err5.details).toEqual({ reason: "signal" });
      expect(err5.cause).toBe(lateAbortReason);
      expect(log5).toEqual(["stop"]);
      expect(host5.phase()).toBe("stopped");
      expect(events5.some((e) => e.type === "start:rollback:start")).toBe(true);
      const startEnd5 = events5.find((e) => e.type === "start:end");
      expect(startEnd5).toEqual({ type: "start:end", ok: false, error: err5 });
      if (startEnd5 && startEnd5.type === "start:end" && !startEnd5.ok) {
        expect(startEnd5.error).toBe(err5);
      }
    });
  });

  test("rolls back when external options.signal aborts in any microtask before entering running", async () => {
    await withUnhandledRejectionGuard(async () => {
      // 1. Empty boot: abort queued in microtask while phase is still "starting" must roll back, not enter "running".
      const acEmpty = new AbortController();
      const reasonEmpty = new Error("cancel empty start before running");
      const eventsEmpty: HostEvent[] = [];
      const hostEmpty = createHost({ onEvent: (e) => eventsEmpty.push(e) });
      await hostEmpty.boot([]);

      let phaseAtAbortEmpty: string | undefined;
      const emptyStartP = hostEmpty.start({ signal: acEmpty.signal });
      queueMicrotask(() => {
        phaseAtAbortEmpty = hostEmpty.phase();
        acEmpty.abort(reasonEmpty);
      });

      const emptyErr = await expectRejectCode(emptyStartP, "START_ABORTED");
      expect(phaseAtAbortEmpty).toBe("starting");
      expect(emptyErr.details).toEqual({ reason: "signal" });
      expect(emptyErr.cause).toBe(reasonEmpty);
      expect(hostEmpty.phase()).toBe("stopped");
      expect(
        eventsEmpty.some(
          (e) => e.type === "phase:change" && e.to === "running",
        ),
      ).toBe(false);
      expect(eventsEmpty.at(-1)).toEqual({
        type: "start:end",
        ok: false,
        error: emptyErr,
      });

      // 2. Entered units (active + passive + dynamic + dispose): abort in microtask right before "running"
      //    must execute full 3-stage rollback with reason="rollback" and fresh non-aborted onStop signal.
      const acUnits = new AbortController();
      const reasonUnits = new Error("cancel active start before running");
      const eventsUnits: HostEvent[] = [];
      const logUnits: string[] = [];
      const hostUnits = createHost({ onEvent: (e) => eventsUnits.push(e) });
      await hostUnits.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("passive", {
            execute: (ctx) => {
              ctx.onStop((sig) => {
                expect(sig.aborted).toBe(false);
                logUnits.push("stop:passive");
              });
              ctx.onDispose(() => {
                logUnits.push("dispose:passive");
              });
            },
          });
          boot.run("active", {
            execute: (ctx) => {
              ctx.onStart(() => {
                logUnits.push("start:active");
              });
              ctx.onStop((sig) => {
                expect(sig.aborted).toBe(false);
                logUnits.push("stop:active");
              });
              ctx.onDispose(() => {
                logUnits.push("dispose:active");
              });
            },
          });
        }),
      ]);
      hostUnits.mount(
        defineDynamicPlugin("dyn", (ctx) => {
          ctx.onDispose(() => {
            logUnits.push("unmount:dyn");
          });
        }),
      );

      let phaseAtAbortUnits: string | undefined;
      const unitsStartP = hostUnits.start({ signal: acUnits.signal });
      queueMicrotask(() => {
        // Queue one more turn to land between staticRuntime.start() resolution and phase transition to "running".
        queueMicrotask(() => {
          phaseAtAbortUnits = hostUnits.phase();
          acUnits.abort(reasonUnits);
        });
      });

      const unitsErr = await expectRejectCode(unitsStartP, "START_ABORTED");
      expect(phaseAtAbortUnits).toBe("starting");
      expect(unitsErr.details).toEqual({ reason: "signal" });
      expect(unitsErr.cause).toBe(reasonUnits);
      expect(hostUnits.phase()).toBe("stopped");
      expect(logUnits).toEqual([
        "start:active",
        "stop:active",
        "stop:passive",
        "unmount:dyn",
        "dispose:active",
        "dispose:passive",
      ]);
      expect(
        eventsUnits.some(
          (e) => e.type === "phase:change" && e.to === "running",
        ),
      ).toBe(false);
      expect(
        eventsUnits
          .filter((e) => e.type === "static:stop:start")
          .every((e) => e.reason === "rollback"),
      ).toBe(true);
      const startEndUnits = eventsUnits.at(-1);
      expect(startEndUnits).toEqual({
        type: "start:end",
        ok: false,
        error: unitsErr,
      });

      // 3. Aborting inside phase:change("starting" -> "running") observer does not affect already-committed "running".
      const acAfterRunning = new AbortController();
      let capturedHookSignal: AbortSignal | undefined;
      const hostAfterRunning = createHost({
        onEvent(event) {
          if (event.type === "phase:change" && event.to === "running") {
            acAfterRunning.abort(new Error("late after running"));
          }
        },
      });
      await hostAfterRunning.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart((sig) => {
                capturedHookSignal = sig;
              });
            },
          });
        }),
      ]);
      await hostAfterRunning.start({ signal: acAfterRunning.signal });
      expect(hostAfterRunning.phase()).toBe("running");
      expect(capturedHookSignal?.aborted).toBe(false);
      await hostAfterRunning.shutdown();
    });
  });

  test("decouples external signal cancellation bridge from event propagation and synthetic abort events", async () => {
    await withUnhandledRejectionGuard(async () => {
      // 1. Existing listener calling stopImmediatePropagation() MUST NOT block real abort from waking in-flight hooks.
      const acStopProp = new AbortController();
      acStopProp.signal.addEventListener("abort", (event) => {
        event.stopImmediatePropagation();
      });
      const stopPropReason = new Error(
        "real abort despite stopImmediatePropagation",
      );
      let hookSignal1: AbortSignal | undefined;
      const host1 = createHost();
      await host1.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("ingress", {
            execute: (ctx) => {
              ctx.onStart((signal) => {
                hookSignal1 = signal;
                const done = createDeferred();
                const onAbort = (): void => {
                  done.resolve();
                };
                signal.addEventListener("abort", onAbort, { once: true });
                return done.promise.finally(() => {
                  signal.removeEventListener("abort", onAbort);
                });
              });
            },
          });
        }),
      ]);

      const startP1 = host1.start({ signal: acStopProp.signal });
      acStopProp.abort(stopPropReason);
      expect(acStopProp.signal.aborted).toBe(true);
      expect(hookSignal1?.aborted).toBe(true);
      expect(hookSignal1?.reason).toBe(stopPropReason);
      const err1 = await expectRejectCode(startP1, "START_ABORTED");
      expect(err1.details).toEqual({ reason: "signal" });
      expect(err1.cause).toBe(stopPropReason);
      expect(host1.phase()).toBe("stopped");

      // 2. Synthetic dispatchEvent(new Event("abort")) while signal.aborted === false MUST NOT abort startup.
      const acSyntheticOk = new AbortController();
      const gate2 = createDeferred();
      let hookSignal2: AbortSignal | undefined;
      const host2 = createHost();
      await host2.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("ingress", {
            execute: (ctx) => {
              ctx.onStart(async (signal) => {
                hookSignal2 = signal;
                await gate2.promise;
              });
            },
          });
        }),
      ]);

      const startP2 = host2.start({ signal: acSyntheticOk.signal });
      acSyntheticOk.signal.dispatchEvent(new Event("abort"));
      expect(acSyntheticOk.signal.aborted).toBe(false);
      expect(hookSignal2?.aborted).toBe(false);
      gate2.resolve();
      await startP2;
      expect(host2.phase()).toBe("running");
      await host2.shutdown();

      // 3. After a synthetic dispatchEvent(new Event("abort")), a subsequent real abort MUST still wake the hook and roll back.
      const acSyntheticThenReal = new AbortController();
      const realReason3 = new Error("real abort after synthetic event");
      let hookSignal3: AbortSignal | undefined;
      let hookWoken3 = false;
      const host3 = createHost();
      await host3.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("ingress", {
            execute: (ctx) => {
              ctx.onStart((signal) => {
                hookSignal3 = signal;
                const done = createDeferred();
                const onAbort = (): void => {
                  hookWoken3 = true;
                  done.resolve();
                };
                signal.addEventListener("abort", onAbort, { once: true });
                return done.promise.finally(() => {
                  signal.removeEventListener("abort", onAbort);
                });
              });
            },
          });
        }),
      ]);

      const startP3 = host3.start({ signal: acSyntheticThenReal.signal });
      acSyntheticThenReal.signal.dispatchEvent(new Event("abort"));
      expect(acSyntheticThenReal.signal.aborted).toBe(false);
      expect(hookSignal3?.aborted).toBe(false);
      expect(hookWoken3).toBe(false);

      acSyntheticThenReal.abort(realReason3);
      expect(hookSignal3?.aborted).toBe(true);
      expect(hookWoken3).toBe(true);
      const err3 = await expectRejectCode(startP3, "START_ABORTED");
      expect(err3.details).toEqual({ reason: "signal" });
      expect(err3.cause).toBe(realReason3);
      expect(host3.phase()).toBe("stopped");
    });
  });

  test("skips first onStart hook and emits matching failed static:start:end when static:start:start observer aborts synchronously", async () => {
    await withUnhandledRejectionGuard(async () => {
      const ac = new AbortController();
      const abortReason = new Error("cancelled in static:start:start observer");
      const events: HostEvent[] = [];
      const log: string[] = [];

      const host = createHost({
        onEvent(event) {
          events.push(event);
          if (event.type === "static:start:start") {
            ac.abort(abortReason);
          }
        },
      });

      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("ingress", {
            execute: (ctx) => {
              ctx.onStart(() => {
                log.push("start:ingress:0");
              });
              ctx.onStart(() => {
                log.push("start:ingress:1");
              });
              ctx.onStop((sig) => {
                expect(sig.aborted).toBe(false);
                log.push("stop:ingress");
              });
              ctx.onDispose(() => {
                log.push("dispose:ingress");
              });
            },
          });
          boot.run("worker", {
            execute: (ctx) => {
              ctx.onStart(() => {
                log.push("start:worker");
              });
              ctx.onStop(() => {
                log.push("stop:worker");
              });
            },
          });
        }),
      ]);

      const err = await expectRejectCode(
        host.start({ signal: ac.signal }),
        "START_ABORTED",
      );
      expect(err.details).toEqual({ reason: "signal" });
      expect(err.cause).toBe(abortReason);
      expect(host.phase()).toBe("stopped");
      expect(log).toEqual(["stop:ingress", "dispose:ingress"]);

      const startUnitStarts = events.filter(
        (e) => e.type === "static:start:start",
      );
      const startUnitEnds = events.filter((e) => e.type === "static:start:end");
      expect(startUnitStarts.length).toBe(1);
      expect(startUnitEnds.length).toBe(1);

      const unitEnd = startUnitEnds[0]!;
      expect(unitEnd).toEqual({
        type: "static:start:end",
        unit: {
          kind: "run",
          pluginId: "core",
          runName: "ingress",
          label: 'boot.run "ingress" (plugin "core")',
        },
        ok: false,
        error: err,
      });
      if (unitEnd.type === "static:start:end" && !unitEnd.ok) {
        expect(unitEnd.error).toBe(err);
      }

      const rbStart = events.find((e) => e.type === "start:rollback:start");
      expect(rbStart?.type).toBe("start:rollback:start");
      if (rbStart?.type === "start:rollback:start") {
        expect(rbStart.primaryError).toBe(err);
      }

      const startEnd = events.at(-1);
      expect(startEnd).toEqual({ type: "start:end", ok: false, error: err });
      if (startEnd?.type === "start:end" && !startEnd.ok) {
        expect(startEnd.error).toBe(err);
      }
    });
  });

  test("handles host.shutdown({ signal }) interrupting starting (throwIfAborted no self-cause, distinct cause, sync onStart calling shutdown, and microtask gap)", async () => {
    const expectFailedEventError = (
      events: readonly HostEvent[],
      type: "static:start:end" | "start:end",
      expected: unknown,
    ): void => {
      const ev = events.find((e) => e.type === type);
      expect(ev?.type).toBe(type);
      expect(ev && "ok" in ev ? ev.ok : undefined).toBe(false);
      expect(ev && "error" in ev ? ev.error : undefined).toBe(expected);
    };

    await withUnhandledRejectionGuard(async () => {
      // 1. Async hook calls signal.throwIfAborted() -> START_ABORTED(reason: "shutdown") with NO self-referential cause;
      //    start:end emits BEFORE shutdown:end; both settle after "stopped"; teardown error goes only to shutdown().
      const events1: HostEvent[] = [];
      const host1 = createHost({ onEvent: (e) => events1.push(e) });
      const stopSignal1 = new AbortController();
      let receivedStopSig: AbortSignal | undefined;
      const stopFail1 = new Error("stop fail");

      await host1.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u1", {
            execute: (ctx) => {
              ctx.onStart(async (sig) => {
                await new Promise<void>((resolve) => {
                  sig.addEventListener("abort", () => resolve(), {
                    once: true,
                  });
                });
                sig.throwIfAborted();
              });
              ctx.onStop((sig) => {
                receivedStopSig = sig;
                throw stopFail1;
              });
            },
          });
          boot.run("u2", {
            execute: (ctx) => {
              ctx.onStart(() => {
                throw new Error("u2 must never start");
              });
            },
          });
        }),
      ]);

      const startP1 = host1.start();
      expect(host1.phase()).toBe("starting");
      const shutdownP1 = host1.shutdown({ signal: stopSignal1.signal });
      expect(host1.phase()).toBe("shutting_down");

      let startSettledPhase: string | undefined;
      let shutdownSettledPhase: string | undefined;
      const startCaught = startP1.catch((e: unknown) => {
        startSettledPhase = host1.phase();
        return e;
      });
      const shutdownCaught = shutdownP1.catch((e: unknown) => {
        shutdownSettledPhase = host1.phase();
        return e;
      });

      const sErr = (await startCaught) as ZeroError<"START_ABORTED">;
      const dErr = (await shutdownCaught) as ZeroError<"DISPOSE_FAILED">;
      expect(sErr).toBeInstanceOf(ZeroError);
      expect(sErr.code).toBe("START_ABORTED");
      expect(sErr.details).toEqual({ reason: "shutdown" });
      expect("cause" in sErr).toBe(false);
      expect(dErr).toBeInstanceOf(ZeroError);
      expect(dErr.code).toBe("DISPOSE_FAILED");
      expect(dErr.cause).toBe(stopFail1);
      expect(receivedStopSig).toBe(stopSignal1.signal);
      expect(startSettledPhase).toBe("stopped");
      expect(shutdownSettledPhase).toBe("stopped");

      const unitEnd1 = events1.find((e) => e.type === "static:start:end");
      expect(unitEnd1).toEqual({
        type: "static:start:end",
        unit: {
          kind: "run",
          pluginId: "core",
          runName: "u1",
          label: 'boot.run "u1" (plugin "core")',
        },
        ok: false,
        error: sErr,
      });
      if (unitEnd1?.type === "static:start:end" && !unitEnd1.ok) {
        expect(unitEnd1.error).toBe(sErr);
      }

      const tail = events1.slice(-3);
      expect(tail).toEqual([
        { type: "phase:change", from: "shutting_down", to: "stopped" },
        { type: "start:end", ok: false, error: sErr },
        {
          type: "shutdown:end",
          failures: [
            {
              stage: "stop",
              pluginId: "core",
              unitKind: "run",
              runName: "u1",
              unitLabel: 'boot.run "u1" (plugin "core")',
              hookIndex: 0,
              error: stopFail1,
            },
          ],
        },
      ]);

      // 2. In-flight hook throws independent error (including throw undefined) after shutdown() preempted -> attached as cause,
      //    and static:start:end.error === start:end.error === rejected start() error.
      const events2: HostEvent[] = [];
      const host2 = createHost({ onEvent: (e) => events2.push(e) });
      const gate2 = createDeferred();
      await host2.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await gate2.promise;
                throw undefined;
              });
            },
          });
        }),
      ]);
      const startP2 = host2.start();
      const shutdownP2 = host2.shutdown();
      gate2.resolve();
      const err2 = await expectRejectCode(startP2, "START_ABORTED");
      expect(err2.details).toEqual({ reason: "shutdown" });
      expect("cause" in err2).toBe(true);
      expect(err2.cause).toBeUndefined();
      await shutdownP2;
      expectFailedEventError(events2, "static:start:end", err2);
      expectFailedEventError(events2, "start:end", err2);

      // 3. onStart synchronously calls host.shutdown() inside hook body and then throws -> converges as shutdown() preemption (no start:rollback:*),
      //    and static:start:end.error === start:end.error === rejected start() error.
      const events3: HostEvent[] = [];
      const host3 = createHost({ onEvent: (e) => events3.push(e) });
      const selfBoom = new Error("self shutdown throw");
      let innerShutdownP: Promise<void> | undefined;
      await host3.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("self", {
            execute: (ctx) => {
              ctx.onStart(() => {
                innerShutdownP = host3.shutdown();
                throw selfBoom;
              });
              ctx.onStop(() => {});
            },
          });
        }),
      ]);
      const err3 = await expectRejectCode(host3.start(), "START_ABORTED");
      expect(err3.details).toEqual({ reason: "shutdown" });
      expect(err3.cause).toBe(selfBoom);
      await innerShutdownP!;
      expectFailedEventError(events3, "static:start:end", err3);
      expectFailedEventError(events3, "start:end", err3);
      expect(events3.some((e) => e.type === "start:rollback:start")).toBe(
        false,
      );
      expect(events3.some((e) => e.type === "shutdown:start")).toBe(true);
      expect(host3.phase()).toBe("stopped");

      // 4. Microtask-gap shutdown right after sync onStart finishes (before entering "running").
      const events4: HostEvent[] = [];
      const host4 = createHost({ onEvent: (e) => events4.push(e) });
      const log4: string[] = [];
      await host4.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("sync-unit", {
            execute: (ctx) => {
              ctx.onStart(() => {
                log4.push("start");
              });
              ctx.onStop(() => {
                log4.push("stop");
              });
            },
          });
        }),
      ]);
      const startP4 = host4.start();
      // Synchronously before microtask resolves: still in "starting"!
      expect(host4.phase()).toBe("starting");
      const shutdownP4 = host4.shutdown();
      expect(host4.phase()).toBe("shutting_down");
      const err4 = await expectRejectCode(startP4, "START_ABORTED");
      expect(err4.details).toEqual({ reason: "shutdown" });
      await shutdownP4;
      expect(log4).toEqual(["start", "stop"]);
      expect(host4.phase()).toBe("stopped");
      expect(events4.at(-2)?.type).toBe("start:end");
      expect(events4.at(-1)?.type).toBe("shutdown:end");

      // 5. Microtask-gap shutdown right after sync onStart throws a business error:
      //    static:start:end already emitted the original error, while shutdown() preemption wins for start().
      const events5: HostEvent[] = [];
      const host5 = createHost({ onEvent: (e) => events5.push(e) });
      const bizErr5 = new Error("sync business failure");
      await host5.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("sync-throw", {
            execute: (ctx) => {
              ctx.onStart(() => {
                throw bizErr5;
              });
              ctx.onStop(() => {});
            },
          });
        }),
      ]);
      const startP5 = host5.start();
      expect(host5.phase()).toBe("starting");
      const shutdownP5 = host5.shutdown();
      const err5 = await expectRejectCode(startP5, "START_ABORTED");
      expect(err5.details).toEqual({ reason: "shutdown" });
      expect(err5.cause).toBe(bizErr5);
      await shutdownP5;
      expectFailedEventError(events5, "static:start:end", bizErr5);
      expectFailedEventError(events5, "start:end", err5);
      expect(events5.some((e) => e.type === "shutdown:start")).toBe(true);
      expect(host5.phase()).toBe("stopped");
    });
  });

  test("shares lazily created inFlightShutdown when concurrent host.shutdown() joins start() failure rollback", async () => {
    await withUnhandledRejectionGuard(async () => {
      // 1. Clean rollback + concurrent shutdown() -> start rejects primary, shutdown resolves.
      const rbEntered1 = createDeferred();
      const rbGate1 = createDeferred();
      const events1: HostEvent[] = [];
      const host1 = createHost({ onEvent: (e) => events1.push(e) });
      const primary1 = new Error("primary-1");
      await host1.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await Promise.resolve();
                throw primary1;
              });
              ctx.onStop(async () => {
                rbEntered1.resolve();
                await rbGate1.promise;
              });
            },
          });
        }),
      ]);
      const startP1 = host1.start();
      await rbEntered1.promise;
      expect(host1.phase()).toBe("shutting_down");

      const join1a = host1.shutdown();
      const join1b = host1.shutdown();
      expect(join1a).toBe(join1b);

      rbGate1.resolve();
      await expect(startP1).rejects.toBe(primary1);
      await Promise.all([join1a, join1b]);
      expect(events1.some((e) => e.type === "shutdown:start")).toBe(false);
      expect(events1.some((e) => e.type === "shutdown:end")).toBe(false);

      // 2. Dirty rollback + concurrent shutdown() -> start rejects ROLLBACK_FAILED("start()"), shutdown rejects DISPOSE_FAILED("shutdown()").
      const rbEntered2 = createDeferred();
      const rbGate2 = createDeferred();
      const host2 = createHost();
      const primary2 = new Error("primary-2");
      const stopFail2 = new Error("stop-fail-2");
      await host2.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await Promise.resolve();
                throw primary2;
              });
              ctx.onStop(async () => {
                rbEntered2.resolve();
                await rbGate2.promise;
                throw stopFail2;
              });
            },
          });
        }),
      ]);
      const startP2 = host2.start();
      await rbEntered2.promise;
      const join2a = host2.shutdown();
      const join2b = host2.shutdown();
      expect(join2a).toBe(join2b);

      const settled2 = Promise.all([
        expectRejectCode(startP2, "ROLLBACK_FAILED"),
        expectRejectCode(join2a, "DISPOSE_FAILED"),
        expectRejectCode(join2b, "DISPOSE_FAILED"),
      ]);
      rbGate2.resolve();
      const [startErr2, shutErr2, shutErr2b] = await settled2;
      expect(shutErr2b).toBe(shutErr2);
      expect(startErr2.details?.operation).toBe("start()");
      expect(startErr2.cause).toBe(primary2);
      expect(shutErr2.details?.operation).toBe("shutdown()");
      expect(shutErr2.cause).toBe(stopFail2);
    });
  });

  test("validates start/shutdown options with zero side effects across all phases including hostile getters, forged signals, and already-aborted shutdown signal", async () => {
    const svc = defineService<string>("core:svc");
    const forgedBare = Object.create(AbortSignal.prototype) as AbortSignal;
    const forgedShadowed = Object.create(AbortSignal.prototype, {
      aborted: { value: false },
    }) as AbortSignal;

    // 1. created phase: invalid options & hostile getters leave phase "created".
    const hCreated = createHost();
    for (const bad of [
      null,
      [],
      "x",
      { signal: 123 },
      { signal: forgedBare },
      { signal: forgedShadowed },
    ]) {
      await expectRejectZeroErrorNoSyncThrow(
        () => hCreated.shutdown(bad as unknown as HostShutdownOptions),
        "INVALID_ARGUMENT",
      );
      expect(hCreated.phase()).toBe("created");
    }

    // Hostile getter in "created" trying to re-enter boot() or shutdown() rejects REENTRANT_OPERATION!
    let reentrantBootCheck!: Promise<unknown>;
    let reentrantShutdownCheck!: Promise<unknown>;
    const getterErr = new Error("created getter boom");
    await expect(
      hCreated.shutdown({
        get signal(): AbortSignal | undefined {
          reentrantBootCheck = expectRejectZeroErrorNoSyncThrow(
            () => hCreated.boot([]),
            "REENTRANT_OPERATION",
          );
          reentrantShutdownCheck = expectRejectZeroErrorNoSyncThrow(
            () => hCreated.shutdown(),
            "REENTRANT_OPERATION",
          );
          throw getterErr;
        },
      }),
    ).rejects.toBe(getterErr);
    await Promise.all([reentrantBootCheck, reentrantShutdownCheck]);
    expect(hCreated.phase()).toBe("created");

    // 2. booted phase: start(invalid) / shutdown(invalid) / hostile getters leave phase "booted".
    const hBooted = createHost();
    await hBooted.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(svc, { create: () => "ok" });
      }),
    ]);
    for (const bad of [
      null,
      [],
      { signal: forgedBare },
      { signal: forgedShadowed },
    ]) {
      await expectRejectZeroErrorNoSyncThrow(
        () => hBooted.start(bad as unknown as HostStartOptions),
        "INVALID_ARGUMENT",
      );
      expect(hBooted.phase()).toBe("booted");
      await expectRejectZeroErrorNoSyncThrow(
        () => hBooted.shutdown(bad as unknown as HostShutdownOptions),
        "INVALID_ARGUMENT",
      );
      expect(hBooted.phase()).toBe("booted");
    }

    // Hostile start() signal getter trying to call start() / shutdown() / mount() gets REENTRANT_OPERATION.
    let startNestedStart!: Promise<unknown>;
    let startNestedShutdown!: Promise<unknown>;
    const startGetterBoom = new Error("start getter boom");
    await expect(
      hBooted.start({
        get signal(): AbortSignal | undefined {
          startNestedStart = expectRejectZeroErrorNoSyncThrow(
            () => hBooted.start(),
            "REENTRANT_OPERATION",
          );
          startNestedShutdown = expectRejectZeroErrorNoSyncThrow(
            () => hBooted.shutdown(),
            "REENTRANT_OPERATION",
          );
          expectZeroError(
            () => hBooted.mount(defineDynamicPlugin("d", () => {})),
            "REENTRANT_OPERATION",
          );
          // Read-only use() remains allowed.
          expect(hBooted.use(svc)).toBe("ok");
          throw startGetterBoom;
        },
      }),
    ).rejects.toBe(startGetterBoom);
    await Promise.all([startNestedStart, startNestedShutdown]);
    expect(hBooted.phase()).toBe("booted");

    // 3. starting phase: hostile service id getter during host.use() cannot re-enter shutdown();
    //    invalid shutdown(options) in starting does not abort startup.
    const hStarting = createHost();
    const startGate = createDeferred();
    await hStarting.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(svc, {
          create: (ctx) => {
            ctx.onStart(async () => {
              await startGate.promise;
            });
            return "val";
          },
        });
      }),
    ]);
    const startingP = hStarting.start();
    expect(hStarting.phase()).toBe("starting");

    await expectRejectZeroErrorNoSyncThrow(
      () =>
        hStarting.shutdown({
          signal: forgedShadowed,
        }),
      "INVALID_ARGUMENT",
    );
    expect(hStarting.phase()).toBe("starting");

    let useReentrantShutdown!: Promise<unknown>;
    const hostileSvc = {
      get id(): string {
        useReentrantShutdown = expectRejectZeroErrorNoSyncThrow(
          () => hStarting.shutdown(),
          "REENTRANT_OPERATION",
        );
        return "core:missing";
      },
    };
    expectZeroError(
      () => hStarting.use(hostileSvc as never),
      "SERVICE_NOT_FOUND",
    );
    await useReentrantShutdown;
    expect(hStarting.phase()).toBe("starting");

    startGate.resolve();
    await startingP;
    expect(hStarting.phase()).toBe("running");

    // 4. running -> shutting_down -> stopped: invalid shutdown options rejected cleanly in every phase,
    //    and already-aborted shutdown({ signal }) NEVER skips onStop, dynamic unmount, or static onDispose!
    const hAbortedStop = createHost();
    const stopGate = createDeferred();
    const abortedStopLog: string[] = [];
    const alreadyAborted = AbortSignal.abort("fast-shutdown");

    await hAbortedStop.boot([
      defineStaticPlugin("core", (boot) => {
        boot.run("svc", {
          execute: (ctx) => {
            ctx.onStop(async (sig) => {
              expect(sig).toBe(alreadyAborted);
              expect(sig.aborted).toBe(true);
              abortedStopLog.push("onStop");
              await stopGate.promise;
            });
            ctx.onDispose(() => {
              abortedStopLog.push("onDispose");
            });
          },
        });
      }),
    ]);
    hAbortedStop.mount(
      defineDynamicPlugin("dyn", (ctx) => {
        ctx.onDispose(() => {
          abortedStopLog.push("unmount");
        });
      }),
    );
    await hAbortedStop.start();

    await expectRejectZeroErrorNoSyncThrow(
      () => hAbortedStop.shutdown({ signal: forgedShadowed }),
      "INVALID_ARGUMENT",
    );
    expect(hAbortedStop.phase()).toBe("running");

    const shutP = hAbortedStop.shutdown({ signal: alreadyAborted });
    expect(hAbortedStop.phase()).toBe("shutting_down");

    // In shutting_down: invalid options rejected without affecting in-flight shutdown;
    // hostile getter re-entering shutdown() gets REENTRANT_OPERATION instead of stack overflow.
    await expectRejectZeroErrorNoSyncThrow(
      () => hAbortedStop.shutdown({ signal: forgedBare }),
      "INVALID_ARGUMENT",
    );
    let sdNestedShutdown!: Promise<unknown>;
    await expect(
      hAbortedStop.shutdown({
        get signal(): AbortSignal | undefined {
          sdNestedShutdown = expectRejectZeroErrorNoSyncThrow(
            () => hAbortedStop.shutdown(),
            "REENTRANT_OPERATION",
          );
          throw new Error("sd getter boom");
        },
      }),
    ).rejects.toThrow("sd getter boom");
    await sdNestedShutdown;

    stopGate.resolve();
    await shutP;
    expect(abortedStopLog).toEqual(["onStop", "unmount", "onDispose"]);
    expect(hAbortedStop.phase()).toBe("stopped");

    // In stopped: invalid options still rejected with INVALID_ARGUMENT, hostile getter guarded.
    await expectRejectZeroErrorNoSyncThrow(
      () => hAbortedStop.shutdown({ signal: forgedShadowed }),
      "INVALID_ARGUMENT",
    );
    let stoppedNestedShutdown!: Promise<unknown>;
    await expect(
      hAbortedStop.shutdown({
        get signal(): AbortSignal | undefined {
          stoppedNestedShutdown = expectRejectZeroErrorNoSyncThrow(
            () => hAbortedStop.shutdown(),
            "REENTRANT_OPERATION",
          );
          throw new Error("stopped getter boom");
        },
      }),
    ).rejects.toThrow("stopped getter boom");
    await stoppedNestedShutdown;

    await hBooted.shutdown();
    await hStarting.shutdown();
  });

  test("validates onStart/onStop hook arguments, revokes after boot unit settles, and aggregates unprintable onStop errors best-effort", async () => {
    let leakedCtx!: BootContext;
    const host1 = createHost();
    await host1.boot([
      defineStaticPlugin("core", (boot) => {
        boot.run("check", {
          execute: (ctx) => {
            leakedCtx = ctx;
            expectZeroError(
              () => ctx.onStart("bad" as never),
              "INVALID_ARGUMENT",
            );
            expectZeroError(() => ctx.onStop(123 as never), "INVALID_ARGUMENT");
          },
        });
      }),
    ]);
    expectZeroError(() => leakedCtx.onStart(() => {}), "CONTEXT_REVOKED");
    expectZeroError(() => leakedCtx.onStop(() => {}), "CONTEXT_REVOKED");
    await host1.shutdown();

    // Unprintable onStop failure does not block subsequent onStop, dynamic unmount, or static onDispose.
    const unprintable = Object.create(null) as unknown;
    const log: string[] = [];
    const host2 = createHost();
    await host2.boot([
      defineStaticPlugin("core", (boot) => {
        boot.run("u1", {
          execute: (ctx) => {
            ctx.onStop(() => {
              log.push("stop:u1");
            });
            ctx.onDispose(() => {
              log.push("dispose:u1");
            });
          },
        });
        boot.run("u2", {
          execute: (ctx) => {
            ctx.onStop(() => {
              log.push("stop:u2:0");
              throw unprintable;
            });
            ctx.onStop(async () => {
              log.push("stop:u2:1");
              await Promise.resolve();
              throw new Error("stop async boom");
            });
          },
        });
      }),
    ]);
    host2.mount(
      defineDynamicPlugin("dyn", (ctx) => {
        ctx.onDispose(() => {
          log.push("unmount:dyn");
        });
      }),
    );
    await host2.start();
    const err = await expectRejectCode(host2.shutdown(), "DISPOSE_FAILED");
    expect(log).toEqual([
      "stop:u2:1",
      "stop:u2:0",
      "stop:u1",
      "unmount:dyn",
      "dispose:u1",
    ]);
    expect(err.message).toContain(
      'boot.run "u2" (plugin "core") onStop[1]: stop async boom',
    );
    expect(err.message).toContain(
      'boot.run "u2" (plugin "core") onStop[0]: [unprintable error]',
    );
    expect(err.details?.failures.length).toBe(2);
    expect(err.details?.failures[0]!.stage).toBe("stop");
    expect(err.details?.failures[1]!.stage).toBe("stop");
    expect(err.details?.failures[1]!.error).toBe(unprintable);
    expect(host2.phase()).toBe("stopped");
  });

  test("integrates end-to-end with Layer 2 ScopedMap, Pipeline, and EventBus: dynamic & static capabilities stay live during onStop draining", async () => {
    const commands = defineKeyedRegistry<string, () => string>("app:commands");
    const replyPipe = definePipeline<string>("app:reply-pipe");
    const bus = defineEventBus<{ readonly drained: string }>("app:bus");
    const ingressSvc = defineService<{
      readonly isOpen: () => boolean;
    }>("app:ingress");

    const audit: string[] = [];
    let open = false;
    const host = createHost();

    await host.boot([
      defineStaticPlugin("core", (boot) => {
        commands.attach(boot);
        replyPipe.attach(boot);
        bus.attach(boot);

        boot.run("static-registrations", {
          deps: {
            cmds: commands.service,
            pipe: replyPipe.service,
            events: bus.service,
          },
          execute: (ctx) => {
            ctx.deps.cmds.register(ctx, "status", () => "ok");
            ctx.deps.pipe.add(ctx, async (text, next) => {
              return `static(${await next(text)})`;
            });
            ctx.deps.events.on(ctx, "drained", (msg) => {
              audit.push(`static-bus:${msg}`);
            });
          },
        });

        boot.provide(ingressSvc, {
          deps: {
            cmds: commands.service,
            pipe: replyPipe.service,
            events: bus.service,
          },
          create: (ctx) => {
            const { cmds, pipe, events } = ctx.deps;
            ctx.onStart(() => {
              open = true;
              audit.push(`started:cmds=${cmds.size}:pipe=${pipe.size}`);
            });
            ctx.onStop(async () => {
              // During onStop, host.use() is already closed ("shutting_down"),
              // while captured static & dynamic capabilities remain 100% live!
              expectZeroError(() => host.use(ingressSvc), "INVALID_PHASE");
              open = false;
              const cmdResult = cmds.get("ping")?.();
              const piped = await pipe.execute(
                cmdResult ?? "missing",
                passthrough,
              );
              await events.emit("drained", piped);
              audit.push(`drained:${piped}`);
            });
            ctx.onDispose(() => {
              // By onDispose, dynamic plugins are already unmounted!
              audit.push(
                `disposed:hasPing=${cmds.has("ping")}:hasStatus=${cmds.has("status")}`,
              );
            });
            return { isOpen: () => open };
          },
        });
      }),
    ]);

    host.mount(
      defineDynamicPlugin("dyn-feature", (ctx) => {
        commands.register(ctx, "ping", () => "pong");
        replyPipe.add(ctx, async (text, next) => `dyn(${await next(text)})`);
        bus.on(ctx, "drained", (msg) => {
          audit.push(`dyn-bus:${msg}`);
        });
      }),
    );

    await host.start();
    expect(host.use(ingressSvc).isOpen()).toBe(true);

    await host.shutdown();
    expect(audit).toEqual([
      "started:cmds=2:pipe=2",
      "static-bus:static(dyn(pong))",
      "dyn-bus:static(dyn(pong))",
      "drained:static(dyn(pong))",
      "disposed:hasPing=false:hasStatus=true",
    ]);
  });
});
