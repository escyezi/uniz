import { testPlugin, testExtension } from "../fixtures.ts";
import { describe, expect, test } from "bun:test";
import {
  type BootContext,
  createHost,
  defineEventBus,
  defineKeyedRegistry,
  definePipeline,
  defineService,
  type HostEvent,
  type HostShutdownOptions,
  type HostStartOptions,
  passthrough,
} from "../../src/index.ts";
import {
  createDeferred,
  expectRejectCode,
  expectRejectZeroErrorNoSyncThrow,
  expectZeroError,
} from "./test_helpers.ts";

describe("layer1 host native application lifecycle (onStart / onStop / host.start)", () => {
  describe("normal lifecycle and hook semantics", () => {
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
        testPlugin("core", (boot) => {
          boot.service(dbSvc, {
            create: (ctx) => {
              log.push("boot:db");
              ctx.onDispose(() => {
                log.push("dispose:db");
              });
              return "db";
            },
          });
          boot.service(platformSvc, {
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
          boot.service(passiveReaderSvc, {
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
          boot.service(ingressSvc, {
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
                // Extensions are still alive during onStop!
                expect(
                  host
                    .inspect()
                    .plugins.filter((p) => p.mounted)
                    .map((p) => p.pluginId).length,
                ).toBe(2);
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

      // Mount initial extension before start().
      const dyn1 = testExtension("dyn-1", (ctx) => {
        log.push("mount:dyn-1");
        ctx.onDispose(() => {
          log.push("unmount:dyn-1");
        });
      });
      host.mount(dyn1);

      await host.start();
      expect(host.phase()).toBe("running");

      // Mount another extension while running.
      const dyn2 = testExtension("dyn-2", (ctx) => {
        log.push("mount:dyn-2");
        ctx.onDispose(() => {
          log.push("unmount:dyn-2");
        });
      });
      host.mount(dyn2);

      // Calling start() again in running rejects with INVALID_PHASE without side effects.
      await expectRejectZeroErrorNoSyncThrow(
        () => host.start(),
        "INVALID_PHASE",
      );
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
      expect(events.filter((e) => e.type === "start:unit:start").length).toBe(
        2,
      );

      // shutdown:start counts all entered stopHooks > 0 units (platform + reader + ingress = 3).
      const shutdownStart = events.find((e) => e.type === "shutdown:start");
      expect(shutdownStart).toEqual({
        type: "shutdown:start",
        fromPhase: "running",
        stopUnitCount: 3,
        mountCount: 2,
        disposeUnitCount: 3,
      });
    });

    test("skips onStop when shutting down from booted", async () => {
      const log: string[] = [];
      const host = createHost();
      await host.boot([
        testPlugin("core", (boot) => {
          boot.task("svc", {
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
      host.mount(
        testExtension("dyn", (ctx) => {
          ctx.onDispose(() => {
            log.push("unmount");
          });
        }),
      );
      await host.shutdown();
      expect(log).toEqual(["unmount", "dispose"]);
    });

    test("skips onStop when rolling back failed boot()", async () => {
      const bootRbLog: string[] = [];
      const host = createHost();
      const boom = new Error("boot fail");
      await expect(
        host.boot([
          testPlugin("core", (boot) => {
            boot.task("first", {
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
            boot.task("fail", {
              execute: () => {
                throw boom;
              },
            });
          }),
        ]),
      ).rejects.toBe(boom);
      expect(bootRbLog).toEqual(["dispose"]);
      expect(host.phase()).toBe("stopped");
    });

    test("validates onStart/onStop hook arguments and revokes after boot unit settles", async () => {
      let leakedCtx!: BootContext;
      const host = createHost();
      await host.boot([
        testPlugin("core", (boot) => {
          boot.task("check", {
            execute: (ctx) => {
              leakedCtx = ctx;
              expectZeroError(
                () => ctx.onStart("bad" as never),
                "INVALID_ARGUMENT",
              );
              expectZeroError(
                () => ctx.onStop(123 as never),
                "INVALID_ARGUMENT",
              );
            },
          });
        }),
      ]);
      expectZeroError(() => leakedCtx.onStart(() => {}), "CONTEXT_REVOKED");
      expectZeroError(() => leakedCtx.onStop(() => {}), "CONTEXT_REVOKED");
      await host.shutdown();
    });

    test("aggregates unprintable onStop errors best-effort without blocking subsequent cleanup", async () => {
      const unprintable = Object.create(null) as unknown;
      const log: string[] = [];
      const host = createHost();
      await host.boot([
        testPlugin("core", (boot) => {
          boot.task("u1", {
            execute: (ctx) => {
              ctx.onStop(() => {
                log.push("stop:u1");
              });
              ctx.onDispose(() => {
                log.push("dispose:u1");
              });
            },
          });
          boot.task("u2", {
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
      host.mount(
        testExtension("dyn", (ctx) => {
          ctx.onDispose(() => {
            log.push("unmount:dyn");
          });
        }),
      );
      await host.start();
      const err = await expectRejectCode(host.shutdown(), "DISPOSE_FAILED");
      expect(log).toEqual([
        "stop:u2:1",
        "stop:u2:0",
        "stop:u1",
        "unmount:dyn",
        "dispose:u1",
      ]);
      expect(err.message).toContain(
        'r.task "u2" (plugin "core") onStop[1]: stop async boom',
      );
      expect(err.message).toContain(
        'r.task "u2" (plugin "core") onStop[0]: [unprintable error]',
      );
      expect(err.details?.failures.length).toBe(2);
      expect(err.details?.failures[0]!.stage).toBe("stop");
      expect(err.details?.failures[1]!.stage).toBe("stop");
      expect(err.details?.failures[1]!.error).toBe(unprintable);
      expect(host.phase()).toBe("stopped");
    });
  });

  describe("options preflight validation and Layer 2 integration", () => {
    const forgedBare = Object.create(AbortSignal.prototype) as AbortSignal;
    const forgedShadowed = Object.create(AbortSignal.prototype, {
      aborted: { value: false },
    }) as AbortSignal;

    test("validates shutdown options with zero side effects and syncBusy re-entrancy guard in created phase", async () => {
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
    });

    test("validates start and shutdown options with zero side effects and re-entrancy guard in booted phase", async () => {
      const svc = defineService<string>("core:svc");
      const hBooted = createHost();
      await hBooted.boot([
        testPlugin("core", (boot) => {
          boot.service(svc, { create: () => "ok" });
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
              () => hBooted.mount(testExtension("d", () => {})),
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
      await hBooted.shutdown();
    });

    test("guards starting phase against invalid shutdown options and hostile service id getters", async () => {
      const svc = defineService<string>("core:svc");
      const hStarting = createHost();
      const startGate = createDeferred();
      await hStarting.boot([
        testPlugin("core", (boot) => {
          boot.service(svc, {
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
      await hStarting.shutdown();
    });

    test("guards running, shutting_down, and stopped options and never skips cleanup on already-aborted shutdown signal", async () => {
      const hAbortedStop = createHost();
      const stopGate = createDeferred();
      const abortedStopLog: string[] = [];
      const alreadyAborted = AbortSignal.abort("fast-shutdown");

      await hAbortedStop.boot([
        testPlugin("core", (boot) => {
          boot.task("svc", {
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
        testExtension("dyn", (ctx) => {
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
    });

    test("integrates end-to-end with Layer 2 ScopedMap, Pipeline, and EventBus: dynamic & static capabilities stay live during onStop draining", async () => {
      const commands = defineKeyedRegistry<string, () => string>(
        "app:commands",
      );
      const replyPipe = definePipeline<string>("app:reply-pipe");
      const bus = defineEventBus<{ readonly drained: string }>("app:bus");
      const ingressSvc = defineService<{
        readonly isOpen: () => boolean;
      }>("app:ingress");

      const audit: string[] = [];
      let open = false;
      const host = createHost();

      await host.boot([
        testPlugin("core", (boot) => {
          commands.attach(boot);
          replyPipe.attach(boot);
          bus.attach(boot);

          boot.task("static-registrations", {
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

          boot.service(ingressSvc, {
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
                // By onDispose, extensions are already unmounted!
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
        testExtension("dyn-feature", (ctx) => {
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
});
