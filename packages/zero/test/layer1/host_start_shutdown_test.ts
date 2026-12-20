import { describe, expect, test } from "bun:test";
import {
  createHost,
  defineService,
  defineStaticPlugin,
  type HostEvent,
  ZeroError,
} from "../../src/index.ts";
import {
  createDeferred,
  expectFailedEventError,
  expectRejectCode,
  expectZeroError,
  withUnhandledRejectionGuard,
} from "./test_helpers.ts";

describe("layer1 host start concurrent shutdown preemption and rollback joining", () => {
  test("preempts starting cleanly on signal.throwIfAborted() without self-cause and isolates teardown failure to shutdown()", async () => {
    await withUnhandledRejectionGuard(async () => {
      const events: HostEvent[] = [];
      const host = createHost({ onEvent: (e) => events.push(e) });
      const stopSignal = new AbortController();
      let receivedStopSig: AbortSignal | undefined;
      const stopFail = new Error("stop fail");

      await host.boot([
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
                throw stopFail;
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

      const startP = host.start();
      expect(host.phase()).toBe("starting");
      const shutdownP = host.shutdown({ signal: stopSignal.signal });
      expect(host.phase()).toBe("shutting_down");

      let startSettledPhase: string | undefined;
      let shutdownSettledPhase: string | undefined;
      const startCaught = startP.catch((e: unknown) => {
        startSettledPhase = host.phase();
        return e;
      });
      const shutdownCaught = shutdownP.catch((e: unknown) => {
        shutdownSettledPhase = host.phase();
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
      expect(dErr.cause).toBe(stopFail);
      expect(receivedStopSig).toBe(stopSignal.signal);
      expect(startSettledPhase).toBe("stopped");
      expect(shutdownSettledPhase).toBe("stopped");

      const unitEnd = events.find((e) => e.type === "static:start:end");
      expect(unitEnd).toEqual({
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
      if (unitEnd?.type === "static:start:end" && !unitEnd.ok) {
        expect(unitEnd.error).toBe(sErr);
      }

      const tail = events.slice(-3);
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
              error: stopFail,
            },
          ],
        },
      ]);
    });
  });

  test("attaches independent hook throw (including throw undefined) as cause on shutdown() preemption", async () => {
    await withUnhandledRejectionGuard(async () => {
      const events: HostEvent[] = [];
      const host = createHost({ onEvent: (e) => events.push(e) });
      const gate = createDeferred();
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await gate.promise;
                throw undefined;
              });
            },
          });
        }),
      ]);
      const startP = host.start();
      const shutdownP = host.shutdown();
      gate.resolve();
      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(err.details).toEqual({ reason: "shutdown" });
      expect("cause" in err).toBe(true);
      expect(err.cause).toBeUndefined();
      await shutdownP;
      expectFailedEventError(events, "static:start:end", err);
      expectFailedEventError(events, "start:end", err);
    });
  });

  test("converges as shutdown() preemption when onStart synchronously calls host.shutdown() then throws", async () => {
    await withUnhandledRejectionGuard(async () => {
      const events: HostEvent[] = [];
      const host = createHost({ onEvent: (e) => events.push(e) });
      const selfBoom = new Error("self shutdown throw");
      let innerShutdownP: Promise<void> | undefined;
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("self", {
            execute: (ctx) => {
              ctx.onStart(() => {
                innerShutdownP = host.shutdown();
                throw selfBoom;
              });
              ctx.onStop(() => {});
            },
          });
        }),
      ]);
      const err = await expectRejectCode(host.start(), "START_ABORTED");
      expect(err.details).toEqual({ reason: "shutdown" });
      expect(err.cause).toBe(selfBoom);
      await innerShutdownP!;
      expectFailedEventError(events, "static:start:end", err);
      expectFailedEventError(events, "start:end", err);
      expect(events.some((e) => e.type === "start:rollback:start")).toBe(false);
      expect(events.some((e) => e.type === "shutdown:start")).toBe(true);
      expect(host.phase()).toBe("stopped");
    });
  });

  test("preempts starting during microtask gap right after sync onStart completes", async () => {
    await withUnhandledRejectionGuard(async () => {
      const events: HostEvent[] = [];
      const host = createHost({ onEvent: (e) => events.push(e) });
      const log: string[] = [];
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("sync-unit", {
            execute: (ctx) => {
              ctx.onStart(() => {
                log.push("start");
              });
              ctx.onStop(() => {
                log.push("stop");
              });
            },
          });
        }),
      ]);
      const startP = host.start();
      // Synchronously before microtask resolves: still in "starting"!
      expect(host.phase()).toBe("starting");
      const shutdownP = host.shutdown();
      expect(host.phase()).toBe("shutting_down");
      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(err.details).toEqual({ reason: "shutdown" });
      await shutdownP;
      expect(log).toEqual(["start", "stop"]);
      expect(host.phase()).toBe("stopped");
      expect(events.at(-2)?.type).toBe("start:end");
      expect(events.at(-1)?.type).toBe("shutdown:end");
    });
  });

  test("lets shutdown() preemption win for start() during microtask gap after sync onStart throws", async () => {
    await withUnhandledRejectionGuard(async () => {
      const events: HostEvent[] = [];
      const host = createHost({ onEvent: (e) => events.push(e) });
      const bizErr = new Error("sync business failure");
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("sync-throw", {
            execute: (ctx) => {
              ctx.onStart(() => {
                throw bizErr;
              });
              ctx.onStop(() => {});
            },
          });
        }),
      ]);
      const startP = host.start();
      expect(host.phase()).toBe("starting");
      const shutdownP = host.shutdown();
      const err = await expectRejectCode(startP, "START_ABORTED");
      expect(err.details).toEqual({ reason: "shutdown" });
      expect(err.cause).toBe(bizErr);
      await shutdownP;
      expectFailedEventError(events, "static:start:end", bizErr);
      expectFailedEventError(events, "start:end", err);
      expect(events.some((e) => e.type === "shutdown:start")).toBe(true);
      expect(host.phase()).toBe("stopped");
    });
  });

  test("enters rollback before caller-queued next-microtask shutdown after sync onStart throws (Plan 2 Option A)", async () => {
    await withUnhandledRejectionGuard(async () => {
      const events: HostEvent[] = [];
      const host = createHost({ onEvent: (e) => events.push(e) });
      const bizErr = new Error("sync business error");
      const log: string[] = [];
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("sync-throw", {
            execute: (ctx) => {
              ctx.onStart(() => {
                throw bizErr;
              });
              ctx.onStop(async () => {
                await Promise.resolve();
                log.push("stop");
              });
            },
          });
        }),
      ]);

      const startP = host.start();
      let phaseAtShutdown: string | undefined;
      let queuedShutdownP: Promise<void> | undefined;
      queueMicrotask(() => {
        phaseAtShutdown = host.phase();
        queuedShutdownP = host.shutdown();
      });

      await expect(startP).rejects.toBe(bizErr);
      await queuedShutdownP!;
      expect(phaseAtShutdown).toBe("shutting_down");
      expect(log).toEqual(["stop"]);
      expect(host.phase()).toBe("stopped");
      expect(events.some((e) => e.type === "start:rollback:start")).toBe(true);
      expect(events.some((e) => e.type === "shutdown:start")).toBe(false);
    });
  });

  test("shares lazily created inFlightShutdown when concurrent shutdown() joins clean rollback", async () => {
    await withUnhandledRejectionGuard(async () => {
      const rbEntered = createDeferred();
      const rbGate = createDeferred();
      const events: HostEvent[] = [];
      const host = createHost({ onEvent: (e) => events.push(e) });
      const primary = new Error("primary-1");
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await Promise.resolve();
                throw primary;
              });
              ctx.onStop(async () => {
                rbEntered.resolve();
                await rbGate.promise;
              });
            },
          });
        }),
      ]);
      const startP = host.start();
      await rbEntered.promise;
      expect(host.phase()).toBe("shutting_down");

      const joinA = host.shutdown();
      const joinB = host.shutdown();
      expect(joinA).toBe(joinB);

      rbGate.resolve();
      await expect(startP).rejects.toBe(primary);
      await Promise.all([joinA, joinB]);
      expect(events.some((e) => e.type === "shutdown:start")).toBe(false);
      expect(events.some((e) => e.type === "shutdown:end")).toBe(false);
    });
  });

  test("shares lazily created inFlightShutdown and rejects DISPOSE_FAILED when concurrent shutdown() joins dirty rollback", async () => {
    await withUnhandledRejectionGuard(async () => {
      const rbEntered = createDeferred();
      const rbGate = createDeferred();
      const host = createHost();
      const primary = new Error("primary-2");
      const stopFail = new Error("stop-fail-2");
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await Promise.resolve();
                throw primary;
              });
              ctx.onStop(async () => {
                rbEntered.resolve();
                await rbGate.promise;
                throw stopFail;
              });
            },
          });
        }),
      ]);
      const startP = host.start();
      await rbEntered.promise;
      const joinA = host.shutdown();
      const joinB = host.shutdown();
      expect(joinA).toBe(joinB);

      const settled = Promise.all([
        expectRejectCode(startP, "ROLLBACK_FAILED"),
        expectRejectCode(joinA, "DISPOSE_FAILED"),
        expectRejectCode(joinB, "DISPOSE_FAILED"),
      ]);
      rbGate.resolve();
      const [startErr, shutErrA, shutErrB] = await settled;
      expect(shutErrB).toBe(shutErrA);
      expect(startErr.details?.operation).toBe("start()");
      expect(startErr.cause).toBe(primary);
      expect(shutErrA.details?.operation).toBe("shutdown()");
      expect(shutErrA.cause).toBe(stopFail);
    });
  });

  test("preserves first shutdown({ signal }) when concurrent callers supply different signals during starting or running", async () => {
    await withUnhandledRejectionGuard(async () => {
      // 1. Preempting starting with sig1 followed by concurrent shutdown({ signal: sig2 }).
      const sig1Start = new AbortController().signal;
      const sig2Start = new AbortController().signal;
      const startGate = createDeferred();
      let receivedStartStopSig: AbortSignal | undefined;
      const host1 = createHost();
      await host1.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await startGate.promise;
              });
              ctx.onStop((sig) => {
                receivedStartStopSig = sig;
              });
            },
          });
        }),
      ]);
      const startP1 = host1.start();
      const shut1a = host1.shutdown({ signal: sig1Start });
      const shut1b = host1.shutdown({ signal: sig2Start });
      expect(shut1b).toBe(shut1a);
      startGate.resolve();
      await expectRejectCode(startP1, "START_ABORTED");
      await Promise.all([shut1a, shut1b]);
      expect(receivedStartStopSig).toBe(sig1Start);

      // 2. Shutting down from running with sig1 followed by concurrent shutdown({ signal: sig2 }).
      const sig1Run = new AbortController().signal;
      const sig2Run = new AbortController().signal;
      const stopGate = createDeferred();
      let receivedRunStopSig: AbortSignal | undefined;
      const host2 = createHost();
      await host2.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStop(async (sig) => {
                receivedRunStopSig = sig;
                await stopGate.promise;
              });
            },
          });
        }),
      ]);
      await host2.start();
      const shut2a = host2.shutdown({ signal: sig1Run });
      const shut2b = host2.shutdown({ signal: sig2Run });
      expect(shut2b).toBe(shut2a);
      stopGate.resolve();
      await Promise.all([shut2a, shut2b]);
      expect(receivedRunStopSig).toBe(sig1Run);
    });
  });

  test("fires shutdown preemption abort listeners outside the observer guard and shares the in-flight shutdown Promise", async () => {
    await withUnhandledRejectionGuard(async () => {
      const svc = defineService<string>("core:svc");
      const hookDone = createDeferred();
      let nestedShutdownP: Promise<void> | undefined;
      let useErrorCode: string | undefined;
      let phaseInAbortListener: string | undefined;

      const host = createHost();
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.provide(svc, {
            create: (ctx) => {
              ctx.onStart((signal) => {
                const onAbort = (): void => {
                  phaseInAbortListener = host.phase();
                  // Outside observer guard: shutdown() returns the exact shared Promise,
                  // and use() fails with INVALID_PHASE (not REENTRANT_OPERATION).
                  nestedShutdownP = host.shutdown();
                  const err = expectZeroError(
                    () => host.use(svc),
                    "INVALID_PHASE",
                  );
                  useErrorCode = err.code;
                  hookDone.resolve();
                };
                signal.addEventListener("abort", onAbort, { once: true });
                return hookDone.promise.finally(() => {
                  signal.removeEventListener("abort", onAbort);
                });
              });
              return "val";
            },
          });
        }),
      ]);

      const startP = host.start();
      const shutP = host.shutdown();
      expect(phaseInAbortListener).toBe("shutting_down");
      expect(nestedShutdownP).toBe(shutP);
      expect(useErrorCode).toBe("INVALID_PHASE");
      await expectRejectCode(startP, "START_ABORTED");
      await shutP;
      expect(host.phase()).toBe("stopped");
    });
  });
});
