import { describe, expect, test } from "bun:test";
import {
  createHost,
  defineDynamicPlugin,
  defineService,
  defineStaticPlugin,
  type HostEvent,
  ZeroError,
  type ZeroErrorCode,
} from "../../src/index.ts";
import { createDeferred, expectRejectCode } from "./test_helpers.ts";

describe("layer1 host shutdown", () => {
  test("transitions created -> stopped synchronously and stays idempotent in stopped", async () => {
    const host = createHost();
    const p = host.shutdown();
    expect(host.phase()).toBe("stopped");
    await expectRejectCode(host.boot([]), "INVALID_PHASE");
    await p;
    await host.shutdown();
    expect(host.phase()).toBe("stopped");
  });

  test("executes two-phase reverse shutdown: reverse dynamic sync -> reverse topological static async", async () => {
    const aSvc = defineService<string>("core:a");
    const bSvc = defineService<string>("core:b");
    const events: string[] = [];
    const host = createHost();

    await host.boot([
      defineStaticPlugin("static", (boot) => {
        boot.provide(bSvc, {
          deps: { a: aSvc },
          create: (ctx) => {
            ctx.onDispose(async () => {
              events.push("static:b:1");
            });
            ctx.onDispose(async () => {
              events.push("static:b:2");
            });
            return "b";
          },
        });
        boot.provide(aSvc, {
          create: (ctx) => {
            ctx.onDispose(() => {
              events.push("static:a:1");
            });
            return "a";
          },
        });
        boot.run("run-b", {
          deps: { b: bSvc },
          execute: (ctx) => {
            ctx.onDispose(() => {
              events.push("static:run");
            });
          },
        });
      }),
    ]);

    host.mount(
      defineDynamicPlugin("d1", (ctx) => {
        ctx.onDispose(() => events.push("dyn:d1:1"));
        ctx.onDispose(() => events.push("dyn:d1:2"));
      }),
    );
    host.mount(
      defineDynamicPlugin("d2", (ctx) => {
        ctx.onDispose(() => events.push("dyn:d2:1"));
      }),
    );

    const shutdownPromise = host.shutdown();
    // Phase transitions to shutting_down synchronously before awaiting static dispose.
    expect(host.phase()).toBe("shutting_down");
    expect(() => host.use(aSvc)).toThrow(ZeroError);

    await shutdownPromise;
    expect(host.phase()).toBe("stopped");
    expect(host.mountedPlugins()).toEqual([]);
    expect(events).toEqual([
      "dyn:d2:1",
      "dyn:d1:2",
      "dyn:d1:1",
      "static:run",
      "static:b:2",
      "static:b:1",
      "static:a:1",
    ]);
  });

  test("shares in-flight shutdown Promise across concurrent callers and resolves idempotently afterward", async () => {
    const gate = createDeferred();
    const disposeErr = new Error("static close failed");
    let disposeCalls = 0;
    const host = createHost();

    await host.boot([
      defineStaticPlugin("slow", (boot) => {
        boot.run("slow-run", {
          execute: (ctx) => {
            ctx.onDispose(async () => {
              disposeCalls += 1;
              await gate.promise;
              throw disposeErr;
            });
          },
        });
      }),
    ]);

    const p1 = host.shutdown();
    const p2 = host.shutdown();
    expect(p1).toBe(p2);
    expect(host.phase()).toBe("shutting_down");

    gate.resolve();

    const err1 = await expectRejectCode(p1, "DISPOSE_FAILED");
    const err2 = await expectRejectCode(p2, "DISPOSE_FAILED");
    expect(err1).toBe(err2);
    expect(err1.cause).toBe(disposeErr);
    expect(err1.details?.failures).toEqual([
      {
        stage: "static",
        pluginId: "slow",
        unitKind: "run",
        runName: "slow-run",
        unitLabel: 'boot.run "slow-run" (plugin "slow")',
        hookIndex: 0,
        error: disposeErr,
      },
    ]);
    expect(disposeCalls).toBe(1);
    expect(host.phase()).toBe("stopped");

    // Post-stopped shutdown resolves without re-throwing historical error.
    await host.shutdown();
  });

  test("aggregates all dynamic and static dispose errors best-effort and shares in-flight Promise in phase 1", async () => {
    const dynErr = new Error("dyn fail");
    const staticErr1 = new Error("static sync fail");
    const staticErr2 = new Error("static async fail");
    const ran: string[] = [];
    let phase1NestedPromise: Promise<void> | undefined;
    let phase1MountCode: ZeroErrorCode | undefined;
    const host = createHost();

    await host.boot([
      defineStaticPlugin("static", (boot) => {
        boot.run("static-hooks", {
          execute: (ctx) => {
            ctx.onDispose(() => {
              ran.push("static:ok");
            });
            ctx.onDispose(async () => {
              ran.push("static:async-fail");
              throw staticErr2;
            });
            ctx.onDispose(() => {
              ran.push("static:sync-fail");
              throw staticErr1;
            });
          },
        });
      }),
    ]);

    host.mount(
      defineDynamicPlugin("d1", (ctx) => {
        ctx.onDispose(() => {
          ran.push("dyn:d1:ok");
        });
        ctx.onDispose((() => Promise.resolve()) as unknown as () => void);
      }),
    );
    host.mount(
      defineDynamicPlugin("d2", (ctx) => {
        ctx.onDispose(() => {
          ran.push("dyn:d2:fail");
          phase1NestedPromise = host.shutdown();
          try {
            host.mount(defineDynamicPlugin("late", () => {}));
          } catch (error) {
            phase1MountCode = (error as ZeroError).code;
          }
          throw dynErr;
        });
      }),
    );

    const shutdownPromise = host.shutdown();
    expect(phase1NestedPromise).toBe(shutdownPromise);
    expect(phase1MountCode).toBe("INVALID_PHASE");

    const aggregated = await expectRejectCode(
      shutdownPromise,
      "DISPOSE_FAILED",
    );
    expect(host.phase()).toBe("stopped");
    expect(ran).toEqual([
      "dyn:d2:fail",
      "dyn:d1:ok",
      "static:sync-fail",
      "static:async-fail",
      "static:ok",
    ]);
    const failures = aggregated.details?.failures ?? [];
    expect(aggregated.cause).toBe(dynErr);
    expect(failures.length).toBe(4);
    expect(failures[0]).toEqual({
      stage: "dynamic",
      pluginId: "d2",
      hookIndex: 0,
      error: dynErr,
    });
    expect(failures[1]!.stage).toBe("dynamic");
    expect(failures[1]!.pluginId).toBe("d1");
    expect(failures[1]!.hookIndex).toBe(1);
    expect((failures[1]!.error as ZeroError).code).toBe("ASYNC_NOT_SUPPORTED");
    expect(failures[2]).toEqual({
      stage: "static",
      pluginId: "static",
      unitKind: "run",
      runName: "static-hooks",
      unitLabel: 'boot.run "static-hooks" (plugin "static")',
      hookIndex: 2,
      error: staticErr1,
    });
    expect(failures[3]).toEqual({
      stage: "static",
      pluginId: "static",
      unitKind: "run",
      runName: "static-hooks",
      unitLabel: 'boot.run "static-hooks" (plugin "static")',
      hookIndex: 1,
      error: staticErr2,
    });
    expect(Object.isFrozen(aggregated.details?.failures)).toBe(true);
  });

  test("completes cleanly when zero static units exist", async () => {
    const host = createHost();
    await host.boot([]);
    await host.shutdown();
    expect(host.phase()).toBe("stopped");
    await host.shutdown();
  });

  test("returns the same unsettled in-flight Promise when shutdown() is called synchronously inside the first static onDispose hook", async () => {
    const gate = createDeferred();
    const disposeErr = new Error("first hook failed");
    let nestedPromise: Promise<void> | undefined;
    let nestedSettled = false;
    let phaseDuringHook: string | undefined;
    const host = createHost();

    await host.boot([
      defineStaticPlugin("first-hook", (boot) => {
        boot.run("first-hook-run", {
          execute: (ctx) => {
            ctx.onDispose(async () => {
              phaseDuringHook = host.phase();
              nestedPromise = host.shutdown();
              void nestedPromise.then(
                () => {
                  nestedSettled = true;
                },
                () => {
                  nestedSettled = true;
                },
              );
              await gate.promise;
              throw disposeErr;
            });
          },
        });
      }),
    ]);

    const outerPromise = host.shutdown();
    // Flush microtasks while cleanup is still blocked on `gate`.
    await Promise.resolve();
    await Promise.resolve();

    expect(phaseDuringHook).toBe("shutting_down");
    expect(nestedPromise).toBe(outerPromise);
    expect(nestedSettled).toBe(false);
    expect(host.phase()).toBe("shutting_down");

    gate.resolve();

    const outerErr = await expectRejectCode(outerPromise, "DISPOSE_FAILED");
    const nestedErr = await expectRejectCode(nestedPromise!, "DISPOSE_FAILED");
    expect(nestedErr).toBe(outerErr);
    expect(outerErr.cause).toBe(disposeErr);
    expect(outerErr.details?.failures).toEqual([
      {
        stage: "static",
        pluginId: "first-hook",
        unitKind: "run",
        runName: "first-hook-run",
        unitLabel: 'boot.run "first-hook-run" (plugin "first-hook")',
        hookIndex: 0,
        error: disposeErr,
      },
    ]);
    expect(nestedSettled).toBe(true);
    expect(host.phase()).toBe("stopped");
  });

  test("settles with DISPOSE_FAILED without crashing when cleanup hooks throw unprintable values", async () => {
    const nullProtoErr = Object.create(null) as unknown;
    const throwingToStringErr = {
      toString() {
        throw new Error("toString boom");
      },
    };
    const host = createHost();

    await host.boot([
      defineStaticPlugin("unprintable-static", (boot) => {
        boot.run("unprintable-run", {
          execute: (ctx) => {
            ctx.onDispose(() => {
              throw throwingToStringErr;
            });
          },
        });
      }),
    ]);

    host.mount(
      defineDynamicPlugin("unprintable-dyn", (ctx) => {
        ctx.onDispose(() => {
          throw nullProtoErr;
        });
      }),
    );

    const err = await expectRejectCode(host.shutdown(), "DISPOSE_FAILED");
    expect(err.cause).toBe(nullProtoErr);
    expect(err.details?.failures).toEqual([
      {
        stage: "dynamic",
        pluginId: "unprintable-dyn",
        hookIndex: 0,
        error: nullProtoErr,
      },
      {
        stage: "static",
        pluginId: "unprintable-static",
        unitKind: "run",
        runName: "unprintable-run",
        unitLabel: 'boot.run "unprintable-run" (plugin "unprintable-static")',
        hookIndex: 0,
        error: throwingToStringErr,
      },
    ]);
    expect(err.message).toContain("[unprintable error]");
    expect(host.phase()).toBe("stopped");
  });

  test("builds DISPOSE_FAILED summary before end-event observers across normal shutdown, start preemption, and rollback join", async () => {
    // 1. Normal shutdown: mutating error.message inside shutdown:end cannot alter DISPOSE_FAILED.message.
    {
      const original = new Error("original-normal");
      let disposeCalls = 0;
      const timeline: string[] = [];
      const host = createHost({
        onEvent(event: HostEvent) {
          if (event.type === "shutdown:end") {
            timeline.push("event:shutdown:end");
            const first = event.failures[0];
            if (first && first.error instanceof Error) {
              first.error.message = "mutated-normal";
            }
          }
        },
      });
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onDispose(() => {
                disposeCalls += 1;
                throw original;
              });
            },
          });
        }),
      ]);

      const p1 = host.shutdown();
      const p2 = host.shutdown();
      expect(p1).toBe(p2);
      const tracked = p1.then(
        () => {
          timeline.push("promise:resolved");
          return null;
        },
        (error: unknown) => {
          timeline.push("promise:rejected");
          return error;
        },
      );
      const err1 = await tracked;
      const err2 = await expectRejectCode(p2, "DISPOSE_FAILED");
      expect(err1).toBe(err2);
      expect(err2.message).toContain("original-normal");
      expect(err2.message).not.toContain("mutated-normal");
      expect(err2.cause).toBe(original);
      expect(original.message).toBe("mutated-normal");
      expect(disposeCalls).toBe(1);
      expect(timeline).toEqual(["event:shutdown:end", "promise:rejected"]);
    }

    // 2. Start preemption: shutdown:end observer mutation cannot alter DISPOSE_FAILED.message,
    //    and first shutdown signal is preserved with start:end -> shutdown:end -> settlement order.
    {
      const startGate = createDeferred();
      const original = new Error("original-preempt");
      const firstStopAc = new AbortController();
      const secondStopAc = new AbortController();
      let receivedStopSignal: AbortSignal | undefined;
      let disposeCalls = 0;
      const timeline: string[] = [];
      const host = createHost({
        onEvent(event: HostEvent) {
          if (event.type === "start:end") {
            timeline.push("event:start:end");
          } else if (event.type === "shutdown:end") {
            timeline.push("event:shutdown:end");
            const first = event.failures[0];
            if (first && first.error instanceof Error) {
              first.error.message = "mutated-preempt";
            }
          }
        },
      });
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await startGate.promise;
              });
              ctx.onStop((signal) => {
                receivedStopSignal = signal;
              });
              ctx.onDispose(() => {
                disposeCalls += 1;
                throw original;
              });
            },
          });
        }),
      ]);

      const startP = host.start();
      const shutdownP1 = host.shutdown({ signal: firstStopAc.signal });
      const shutdownP2 = host.shutdown({ signal: secondStopAc.signal });
      expect(shutdownP1).toBe(shutdownP2);
      const trackedShutdown = shutdownP1.then(
        () => {
          timeline.push("shutdown:resolved");
          return null;
        },
        (error: unknown) => {
          timeline.push("shutdown:rejected");
          return error;
        },
      );
      startGate.resolve();

      await expectRejectCode(startP, "START_ABORTED");
      const err1 = await trackedShutdown;
      const err2 = await expectRejectCode(shutdownP2, "DISPOSE_FAILED");
      expect(err1).toBe(err2);
      expect(receivedStopSignal).toBe(firstStopAc.signal);
      expect(err2.message).toContain("original-preempt");
      expect(err2.message).not.toContain("mutated-preempt");
      expect(err2.cause).toBe(original);
      expect(disposeCalls).toBe(1);
      expect(timeline).toEqual([
        "event:start:end",
        "event:shutdown:end",
        "shutdown:rejected",
      ]);
    }

    // 3. Rollback join: start:end observer mutating ROLLBACK_FAILED.details.failures[0].error.message
    //    cannot alter the joined shutdown()'s DISPOSE_FAILED summary.
    {
      const disposeEntered = createDeferred();
      const disposeGate = createDeferred();
      const startBoom = new Error("start-boom");
      const original = new Error("original-rollback");
      let disposeCalls = 0;
      const events: HostEvent[] = [];
      const host = createHost({
        onEvent(event: HostEvent) {
          events.push(event);
          if (
            event.type === "start:end" &&
            !event.ok &&
            event.error instanceof ZeroError &&
            event.error.is("ROLLBACK_FAILED")
          ) {
            const first = event.error.details?.failures[0];
            if (first && first.error instanceof Error) {
              first.error.message = "mutated-rollback";
            }
          }
        },
      });
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await Promise.resolve();
                throw startBoom;
              });
              ctx.onDispose(async () => {
                disposeCalls += 1;
                disposeEntered.resolve();
                await disposeGate.promise;
                throw original;
              });
            },
          });
        }),
      ]);

      const startP = host.start();
      await disposeEntered.promise;
      const joined1 = host.shutdown();
      const joined2 = host.shutdown();
      expect(joined1).toBe(joined2);
      disposeGate.resolve();

      const startErr = await expectRejectCode(startP, "ROLLBACK_FAILED");
      const shutdownErr1 = await expectRejectCode(joined1, "DISPOSE_FAILED");
      const shutdownErr2 = await expectRejectCode(joined2, "DISPOSE_FAILED");
      expect(startErr.cause).toBe(startBoom);
      expect(shutdownErr1).toBe(shutdownErr2);
      expect(shutdownErr1.message).toContain("original-rollback");
      expect(shutdownErr1.message).not.toContain("mutated-rollback");
      expect(shutdownErr1.cause).toBe(original);
      expect(disposeCalls).toBe(1);
      expect(events.some((e) => e.type === "shutdown:start")).toBe(false);
      expect(events.some((e) => e.type === "shutdown:end")).toBe(false);
    }
  });

  test("formats DISPOSE_FAILED during shutting_down so re-entrant shutdown() inside error.message getter shares the in-flight Promise", async () => {
    const createReentrantError = (
      label: string,
      host: ReturnType<typeof createHost>,
      record: {
        phases: string[];
        promises: Promise<void>[];
      },
    ): Error => {
      const err = new Error(label);
      Object.defineProperty(err, "message", {
        configurable: true,
        get() {
          record.phases.push(host.phase());
          record.promises.push(host.shutdown());
          return label;
        },
      });
      return err;
    };

    // 1. Normal shutdown
    {
      const host = createHost();
      const record = {
        phases: [] as string[],
        promises: [] as Promise<void>[],
      };
      const reentrantErr = createReentrantError("getter-normal", host, record);
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onDispose(() => {
                throw reentrantErr;
              });
            },
          });
        }),
      ]);

      const shutdownP = host.shutdown();
      const err = await expectRejectCode(shutdownP, "DISPOSE_FAILED");
      expect(err.cause).toBe(reentrantErr);
      expect(record.phases).toEqual(["shutting_down"]);
      expect(record.promises.length).toBe(1);
      expect(record.promises[0]).toBe(shutdownP);
      expect(host.phase()).toBe("stopped");
    }

    // 2. Start preemption
    {
      const host = createHost();
      const gate = createDeferred();
      const record = {
        phases: [] as string[],
        promises: [] as Promise<void>[],
      };
      const reentrantErr = createReentrantError("getter-preempt", host, record);
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await gate.promise;
              });
              ctx.onDispose(() => {
                throw reentrantErr;
              });
            },
          });
        }),
      ]);

      const startP = host.start();
      const shutdownP = host.shutdown();
      gate.resolve();
      await expectRejectCode(startP, "START_ABORTED");
      const err = await expectRejectCode(shutdownP, "DISPOSE_FAILED");
      expect(err.cause).toBe(reentrantErr);
      expect(record.phases).toEqual(["shutting_down"]);
      expect(record.promises.length).toBe(1);
      expect(record.promises[0]).toBe(shutdownP);
      expect(host.phase()).toBe("stopped");
    }

    // 3. Rollback join
    {
      const host = createHost();
      const disposeEntered = createDeferred();
      const disposeGate = createDeferred();
      const record = {
        phases: [] as string[],
        promises: [] as Promise<void>[],
      };
      const reentrantErr = createReentrantError(
        "getter-rollback",
        host,
        record,
      );
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await Promise.resolve();
                throw new Error("start-fail");
              });
              ctx.onDispose(async () => {
                disposeEntered.resolve();
                await disposeGate.promise;
                throw reentrantErr;
              });
            },
          });
        }),
      ]);

      const startP = host.start();
      await disposeEntered.promise;
      const joinedP = host.shutdown();
      disposeGate.resolve();
      await expectRejectCode(startP, "ROLLBACK_FAILED");
      const err = await expectRejectCode(joinedP, "DISPOSE_FAILED");
      expect(err.cause).toBe(reentrantErr);
      // Both wrapRollbackError and prepareShutdownSettlement format while still in shutting_down.
      expect(record.phases.length).toBeGreaterThanOrEqual(2);
      expect(record.phases.every((p) => p === "shutting_down")).toBe(true);
      expect(record.promises.every((p) => p === joinedP)).toBe(true);
      expect(host.phase()).toBe("stopped");
    }
  });
});
