import { describe, expect, test } from "bun:test";
import {
  createHost,
  defineDynamicPlugin,
  defineStaticPlugin,
  type HostEvent,
} from "../../src/index.ts";
import {
  createDeferred,
  expectRejectCode,
  withUnhandledRejectionGuard,
} from "./test_helpers.ts";

describe("layer1 host start external options.signal abort", () => {
  test("rolls back dynamic and static units on pre-aborted signal with 0 lifecycle units", async () => {
    await withUnhandledRejectionGuard(async () => {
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
    });
  });

  test("enters 0 units and skips onStop on pre-aborted signal with passive and active units", async () => {
    await withUnhandledRejectionGuard(async () => {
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
    });
  });

  test("skips remaining hooks on mid-hook abort and passes fresh non-aborted signal to rollback onStop", async () => {
    await withUnhandledRejectionGuard(async () => {
      const ac = new AbortController();
      const gate = createDeferred();
      const events: HostEvent[] = [];
      let rollbackStopSignalAborted: boolean | undefined;
      const host = createHost({ onEvent: (e) => events.push(e) });
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("multi", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await gate.promise;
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
      const startP = host.start({ signal: ac.signal });
      const abortReason = new Error("start timeout");
      ac.abort(abortReason);
      gate.resolve();
      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(err.details).toEqual({ reason: "signal" });
      expect(err.cause).toBe(abortReason);
      expect(rollbackStopSignalAborted).toBe(false);
      const unitEnd = events.find((e) => e.type === "static:start:end");
      expect(unitEnd).toEqual({
        type: "static:start:end",
        unit: {
          kind: "run",
          pluginId: "core",
          runName: "multi",
          label: 'boot.run "multi" (plugin "core")',
        },
        ok: false,
        error: err,
      });
    });
  });

  test("emits static:start:end ok=true then rolls back when abort occurs during last hook that resolves", async () => {
    await withUnhandledRejectionGuard(async () => {
      const ac = new AbortController();
      const gate = createDeferred();
      const events: HostEvent[] = [];
      const host = createHost({ onEvent: (e) => events.push(e) });
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("last", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await gate.promise;
              });
            },
          });
        }),
      ]);
      const startP = host.start({ signal: ac.signal });
      ac.abort("last-timeout");
      gate.resolve();
      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(err.details).toEqual({ reason: "signal" });
      expect(err.cause).toBe("last-timeout");
      const unitEnd = events.find((e) => e.type === "static:start:end");
      expect(unitEnd?.type === "static:start:end" && unitEnd.ok).toBe(true);
    });
  });

  test("attributes signal.throwIfAborted() to userSignal.reason without double wrapping", async () => {
    await withUnhandledRejectionGuard(async () => {
      const ac = new AbortController();
      const host = createHost();
      const reason = new Error("abort-3");
      await host.boot([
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
      const startP = host.start({ signal: ac.signal });
      ac.abort(reason);
      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(err.details).toEqual({ reason: "signal" });
      expect(err.cause).toBe(reason);
    });
  });

  test("attributes distinct hook error as cause when hook throws during signal abort", async () => {
    await withUnhandledRejectionGuard(async () => {
      const ac = new AbortController();
      const host = createHost();
      const distinctHookErr = new Error("distinct hook error");
      await host.boot([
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
      const startP = host.start({ signal: ac.signal });
      ac.abort("abort-reason-3b");
      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(err.details).toEqual({ reason: "signal" });
      expect(err.cause).toBe(distinctHookErr);
    });
  });

  test("does not reclassify real startup error when options.signal aborts late during rollback", async () => {
    await withUnhandledRejectionGuard(async () => {
      const ac = new AbortController();
      const rbEntered = createDeferred();
      const rbGate = createDeferred();
      const dbErr = new Error("real db connection refused");
      const host = createHost();
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("db", {
            execute: (ctx) => {
              ctx.onStart(() => {
                throw dbErr;
              });
              ctx.onStop(async () => {
                rbEntered.resolve();
                await rbGate.promise;
              });
            },
          });
        }),
      ]);
      const startP = host.start({ signal: ac.signal });
      await rbEntered.promise;
      expect(host.phase()).toBe("shutting_down");
      // Abort start signal AFTER rollback already began!
      ac.abort(new Error("late start timeout"));
      rbGate.resolve();
      await expect(startP).rejects.toBe(dbErr);
      expect(host.phase()).toBe("stopped");
    });
  });

  test("rolls back passive stop-only start when options.signal aborts synchronously before microtask resolves", async () => {
    await withUnhandledRejectionGuard(async () => {
      const ac = new AbortController();
      const events: HostEvent[] = [];
      const log: string[] = [];
      const lateAbortReason = new Error("microtask-gap signal abort");
      const host = createHost({ onEvent: (e) => events.push(e) });
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("passive-drain", {
            execute: (ctx) => {
              ctx.onStop((sig) => {
                expect(sig.aborted).toBe(false);
                log.push("stop");
              });
            },
          });
        }),
      ]);
      const startP = host.start({ signal: ac.signal });
      expect(host.phase()).toBe("starting");
      ac.abort(lateAbortReason);
      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(err.details).toEqual({ reason: "signal" });
      expect(err.cause).toBe(lateAbortReason);
      expect(log).toEqual(["stop"]);
      expect(host.phase()).toBe("stopped");
      expect(events.some((e) => e.type === "start:rollback:start")).toBe(true);
      const startEnd = events.find((e) => e.type === "start:end");
      expect(startEnd).toEqual({ type: "start:end", ok: false, error: err });
      if (startEnd && startEnd.type === "start:end" && !startEnd.ok) {
        expect(startEnd.error).toBe(err);
      }
    });
  });

  test("rolls back empty boot when options.signal aborts in microtask before entering running", async () => {
    await withUnhandledRejectionGuard(async () => {
      const acEmpty = new AbortController();
      const reasonEmpty = new Error("cancel empty start before running");
      const eventsEmpty: HostEvent[] = [];
      let phaseAtAbortEmpty: string | undefined;
      const hostEmpty = createHost({
        onEvent(event) {
          eventsEmpty.push(event);
          // Queue microtask from start:start so it runs after staticRuntime.start() resolves
          // and immediately before host.start() commits "running".
          if (event.type === "start:start") {
            queueMicrotask(() => {
              phaseAtAbortEmpty = hostEmpty.phase();
              acEmpty.abort(reasonEmpty);
            });
          }
        },
      });
      await hostEmpty.boot([]);

      const emptyStartP = hostEmpty.start({ signal: acEmpty.signal });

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
    });
  });

  test("rolls back entered units when options.signal aborts in final microtask before entering running", async () => {
    await withUnhandledRejectionGuard(async () => {
      const acUnits = new AbortController();
      const reasonUnits = new Error("cancel active start before running");
      const eventsUnits: HostEvent[] = [];
      const logUnits: string[] = [];
      let phaseAtAbortUnits: string | undefined;
      const hostUnits = createHost({
        onEvent(event) {
          eventsUnits.push(event);
          // Queue microtask right after the final unit succeeds so it lands between
          // staticRuntime.start() resolution and phase transition to "running".
          if (event.type === "static:start:end" && event.ok) {
            queueMicrotask(() => {
              phaseAtAbortUnits = hostUnits.phase();
              acUnits.abort(reasonUnits);
            });
          }
        },
      });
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

      const unitsStartP = hostUnits.start({ signal: acUnits.signal });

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
    });
  });

  test("rolls back async onStart when caller queues abort right after final hook resolves without observers", async () => {
    await withUnhandledRejectionGuard(async () => {
      const ac = new AbortController();
      const reason = new Error("caller cancel in final microtask");
      const hookGate = createDeferred();
      const log: string[] = [];
      const host = createHost();
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("passive", {
            execute: (ctx) => {
              ctx.onStop((sig) => {
                expect(sig.aborted).toBe(false);
                log.push("stop:passive");
              });
              ctx.onDispose(() => {
                log.push("dispose:passive");
              });
            },
          });
          boot.run("async-unit", {
            execute: (ctx) => {
              ctx.onStart(() => {
                log.push("start:begin");
                // Return the deferred Promise directly so hookGate.resolve() resumes
                // staticRuntime.start() on microtask 1 without an extra async-wrapper hop.
                return hookGate.promise;
              });
              ctx.onStop((sig) => {
                expect(sig.aborted).toBe(false);
                log.push("stop:async-unit");
              });
              ctx.onDispose(() => {
                log.push("dispose:async-unit");
              });
            },
          });
        }),
      ]);
      host.mount(
        defineDynamicPlugin("dyn", (ctx) => {
          ctx.onDispose(() => {
            log.push("unmount:dyn");
          });
        }),
      );

      const startP = host.start({ signal: ac.signal });
      let phaseAtAbort: string | undefined;
      // Microtask 1 finishes staticRuntime.start() with { ok: true }; caller's microtask 2
      // then aborts before host.start() commits "running" on microtask 3, hitting finalizeBeforeCommit(true).
      hookGate.resolve();
      queueMicrotask(() => {
        phaseAtAbort = host.phase();
        ac.abort(reason);
      });

      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(phaseAtAbort).toBe("starting");
      expect(err.details).toEqual({ reason: "signal" });
      expect(err.cause).toBe(reason);
      expect(host.phase()).toBe("stopped");
      expect(log).toEqual([
        "start:begin",
        "stop:async-unit",
        "stop:passive",
        "unmount:dyn",
        "dispose:async-unit",
        "dispose:passive",
      ]);
    });
  });

  test("commits empty start before caller-queued microtask abort or shutdown (Plan 2 Option A)", async () => {
    await withUnhandledRejectionGuard(async () => {
      // 1. Empty start + caller-queued abort after start() returns -> commits running first.
      const hostAbort = createHost();
      await hostAbort.boot([]);
      const ac = new AbortController();
      const startP = hostAbort.start({ signal: ac.signal });
      let phaseAtAbort: string | undefined;
      queueMicrotask(() => {
        phaseAtAbort = hostAbort.phase();
        ac.abort("too-late");
      });
      await startP;
      expect(phaseAtAbort).toBe("running");
      expect(hostAbort.phase()).toBe("running");
      await hostAbort.shutdown();

      // 2. Empty start + caller-queued shutdown after start() returns -> commits running then shuts down normally.
      const events: HostEvent[] = [];
      const hostShutdown = createHost({ onEvent: (e) => events.push(e) });
      await hostShutdown.boot([]);
      const startP2 = hostShutdown.start();
      let queuedShutdownP: Promise<void> | undefined;
      let phaseAtShutdown: string | undefined;
      queueMicrotask(() => {
        phaseAtShutdown = hostShutdown.phase();
        queuedShutdownP = hostShutdown.shutdown();
      });
      await startP2;
      await queuedShutdownP!;
      expect(phaseAtShutdown).toBe("running");
      expect(hostShutdown.phase()).toBe("stopped");
      expect(events.some((e) => e.type === "start:end" && e.ok)).toBe(true);
      expect(
        events.some(
          (e) => e.type === "shutdown:start" && e.fromPhase === "running",
        ),
      ).toBe(true);
    });
  });

  test("does not affect committed running phase when options.signal aborts inside phase:change observer", async () => {
    await withUnhandledRejectionGuard(async () => {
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

  test("wakes in-flight hook on real abort even when existing listener calls stopImmediatePropagation()", async () => {
    await withUnhandledRejectionGuard(async () => {
      const acStopProp = new AbortController();
      acStopProp.signal.addEventListener("abort", (event) => {
        event.stopImmediatePropagation();
      });
      const stopPropReason = new Error(
        "real abort despite stopImmediatePropagation",
      );
      let hookSignal: AbortSignal | undefined;
      const host = createHost();
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("ingress", {
            execute: (ctx) => {
              ctx.onStart((signal) => {
                hookSignal = signal;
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

      const startP = host.start({ signal: acStopProp.signal });
      acStopProp.abort(stopPropReason);
      expect(acStopProp.signal.aborted).toBe(true);
      expect(hookSignal?.aborted).toBe(true);
      expect(hookSignal?.reason).toBe(stopPropReason);
      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(err.details).toEqual({ reason: "signal" });
      expect(err.cause).toBe(stopPropReason);
      expect(host.phase()).toBe("stopped");
    });
  });

  test("ignores synthetic abort events dispatched while signal.aborted is false", async () => {
    await withUnhandledRejectionGuard(async () => {
      const acSyntheticOk = new AbortController();
      const gate = createDeferred();
      let hookSignal: AbortSignal | undefined;
      const host = createHost();
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("ingress", {
            execute: (ctx) => {
              ctx.onStart(async (signal) => {
                hookSignal = signal;
                await gate.promise;
              });
            },
          });
        }),
      ]);

      const startP = host.start({ signal: acSyntheticOk.signal });
      acSyntheticOk.signal.dispatchEvent(new Event("abort"));
      expect(acSyntheticOk.signal.aborted).toBe(false);
      expect(hookSignal?.aborted).toBe(false);
      gate.resolve();
      await startP;
      expect(host.phase()).toBe("running");
      await host.shutdown();
    });
  });

  test("still wakes hook on real abort after an earlier synthetic abort event", async () => {
    await withUnhandledRejectionGuard(async () => {
      const acSyntheticThenReal = new AbortController();
      const realReason = new Error("real abort after synthetic event");
      let hookSignal: AbortSignal | undefined;
      let hookWoken = false;
      const host = createHost();
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("ingress", {
            execute: (ctx) => {
              ctx.onStart((signal) => {
                hookSignal = signal;
                const done = createDeferred();
                const onAbort = (): void => {
                  hookWoken = true;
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

      const startP = host.start({ signal: acSyntheticThenReal.signal });
      acSyntheticThenReal.signal.dispatchEvent(new Event("abort"));
      expect(acSyntheticThenReal.signal.aborted).toBe(false);
      expect(hookSignal?.aborted).toBe(false);
      expect(hookWoken).toBe(false);

      acSyntheticThenReal.abort(realReason);
      expect(hookSignal?.aborted).toBe(true);
      expect(hookWoken).toBe(true);
      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(err.details).toEqual({ reason: "signal" });
      expect(err.cause).toBe(realReason);
      expect(host.phase()).toBe("stopped");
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
});
