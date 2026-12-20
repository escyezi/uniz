import { describe, expect, test } from "bun:test";
import {
  type BootRegisterContext,
  createHost,
  defineDynamicPlugin,
  defineService,
  defineStaticPlugin,
  type HostEvent,
  type StaticPluginDefinition,
  ZeroError,
  type ZeroErrorCode,
} from "../../src/index.ts";
import { expectRejectCode } from "./test_helpers.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("layer1 host boot lifecycle", () => {
  test("boots empty plugin list and rejects subsequent boot calls without disturbing booted host", async () => {
    const host = createHost();
    expect(host.phase()).toBe("created");
    expect(host.mountedPlugins()).toEqual([]);

    await host.boot([]);
    expect(host.phase()).toBe("booted");

    await expectRejectCode(host.boot([]), "INVALID_PHASE");
    expect(host.phase()).toBe("booted");

    await host.shutdown();
    expect(host.phase()).toBe("stopped");
    await expectRejectCode(host.boot([]), "INVALID_PHASE");
  });

  test("validates input arrays, plugins, ids, specs, hooks, and transitions to stopped on failure", async () => {
    const cases: Array<{
      readonly name: string;
      readonly run: () => Promise<void>;
      readonly code: ZeroErrorCode;
    }> = [
      {
        name: "non-array staticPlugins",
        run: () =>
          createHost().boot(
            null as unknown as readonly StaticPluginDefinition[],
          ),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "dynamic plugin passed to boot",
        run: () =>
          createHost().boot([
            defineDynamicPlugin(
              "dyn",
              () => {},
            ) as unknown as StaticPluginDefinition,
          ]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "static plugin with non-function register",
        run: () =>
          createHost().boot([
            defineStaticPlugin("bad", null as unknown as () => void),
          ]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "blank plugin id",
        run: () => createHost().boot([defineStaticPlugin(" bad ", () => {})]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "duplicate static plugin reference",
        run: () => {
          const p = defineStaticPlugin("dup", () => {});
          return createHost().boot([p, p]);
        },
        code: "DUPLICATE_PLUGIN",
      },
      {
        name: "duplicate static plugin id",
        run: () =>
          createHost().boot([
            defineStaticPlugin("dup", () => {}),
            defineStaticPlugin("dup", () => {}),
          ]),
        code: "DUPLICATE_PLUGIN",
      },
      {
        name: "invalid service object in provide",
        run: () =>
          createHost().boot([
            defineStaticPlugin("p", (boot) => {
              boot.provide(null as never, { create: () => 1 });
            }),
          ]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "invalid service id in provide",
        run: () =>
          createHost().boot([
            defineStaticPlugin("p", (boot) => {
              boot.provide(defineService<number>(""), { create: () => 1 });
            }),
          ]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "non-object provide spec",
        run: () =>
          createHost().boot([
            defineStaticPlugin("p", (boot) => {
              boot.provide(defineService<number>("a:num"), null as never);
            }),
          ]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "missing create in provide spec",
        run: () =>
          createHost().boot([
            defineStaticPlugin("p", (boot) => {
              boot.provide(defineService<number>("a:num"), {} as never);
            }),
          ]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "non-plain deps object (Map)",
        run: () =>
          createHost().boot([
            defineStaticPlugin("p", (boot) => {
              boot.provide(defineService<number>("a:num"), {
                deps: new Map() as never,
                create: () => 1,
              });
            }),
          ]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "non-plain optDeps object (Array)",
        run: () =>
          createHost().boot([
            defineStaticPlugin("p", (boot) => {
              boot.run("bad-opt-deps", {
                optDeps: [] as never,
                execute: () => {},
              });
            }),
          ]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "blank name in run",
        run: () =>
          createHost().boot([
            defineStaticPlugin("p", (boot) => {
              boot.run(" ", { execute: () => {} });
            }),
          ]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "duplicate run name within same plugin",
        run: () =>
          createHost().boot([
            defineStaticPlugin("p", (boot) => {
              boot.run("dup", { execute: () => {} });
              boot.run("dup", { execute: () => {} });
            }),
          ]),
        code: "DUPLICATE_RUN",
      },
      {
        name: "missing execute in run spec",
        run: () =>
          createHost().boot([
            defineStaticPlugin("p", (boot) => {
              boot.run("missing-exec", {} as never);
            }),
          ]),
        code: "INVALID_ARGUMENT",
      },
      {
        name: "non-function onDispose hook during create",
        run: () =>
          createHost().boot([
            defineStaticPlugin("p", (boot) => {
              boot.run("bad-hook", {
                execute: (ctx) => {
                  ctx.onDispose("nope" as never);
                },
              });
            }),
          ]),
        code: "INVALID_ARGUMENT",
      },
    ];

    for (const item of cases) {
      await expectRejectCode(item.run(), item.code);
    }

    const host = createHost();
    await expectRejectCode(
      host.boot([defineStaticPlugin(" ", () => {})]),
      "INVALID_ARGUMENT",
    );
    expect(host.phase()).toBe("stopped");
  });

  test("rejects async or thenable register() callbacks and revokes BootRegisterContext", async () => {
    const asyncHost = createHost();
    await expectRejectCode(
      asyncHost.boot([
        defineStaticPlugin("async-reg", (async () => {
          throw new Error("should not cause unhandled rejection");
        }) as unknown as () => void),
      ]),
      "ASYNC_NOT_SUPPORTED",
    );
    expect(asyncHost.phase()).toBe("stopped");

    let customThenCalled = false;
    // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing rejection of custom thenables
    const customThenable = Object.defineProperty({}, "then", {
      value() {
        customThenCalled = true;
      },
    });
    const thenableHost = createHost();
    await expectRejectCode(
      thenableHost.boot([
        defineStaticPlugin(
          "thenable-reg",
          (() => customThenable) as unknown as () => void,
        ),
      ]),
      "ASYNC_NOT_SUPPORTED",
    );
    expect(customThenCalled).toBe(false);

    let leakedBoot:
      Parameters<StaticPluginDefinition["register"]>[0] | undefined;
    const svc = defineService<number>("core:n");
    const revokeHost = createHost();
    await revokeHost.boot([
      defineStaticPlugin("leak", (boot) => {
        leakedBoot = boot;
      }),
    ]);

    expect(() => leakedBoot!.provide(svc, { create: () => 1 })).toThrow(
      ZeroError,
    );
    try {
      leakedBoot!.run("after-revoke", { execute: () => {} });
    } catch (error) {
      expect((error as ZeroError).code).toBe("CONTEXT_REVOKED");
    }
    await revokeHost.shutdown();
  });

  test("throws DUPLICATE_SERVICE immediately inside boot.provide without corrupting first registration", async () => {
    const svc = defineService<string>("core:val");
    const svcSameId = defineService<string>("core:val");
    const host = createHost();
    const caughtCodes: string[] = [];

    await host.boot([
      defineStaticPlugin("p", (boot) => {
        boot.provide(svc, { create: () => "first" });
        try {
          boot.provide(svc, { create: () => "second-ref" });
        } catch (error) {
          caughtCodes.push((error as ZeroError).code);
        }
        try {
          boot.provide(svcSameId, { create: () => "second-id" });
        } catch (error) {
          caughtCodes.push((error as ZeroError).code);
        }
      }),
    ]);

    expect(caughtCodes).toEqual(["DUPLICATE_SERVICE", "DUPLICATE_SERVICE"]);
    expect(host.use(svc)).toBe("first");
    await host.shutdown();

    // Cross-plugin duplicate service reference and same-id different-reference are also rejected.
    const refErr = await expectRejectCode(
      createHost().boot([
        defineStaticPlugin("p1", (boot) => {
          boot.provide(svc, { create: () => "a" });
        }),
        defineStaticPlugin("p2", (boot) => {
          boot.provide(svc, { create: () => "b" });
        }),
      ]),
      "DUPLICATE_SERVICE",
    );
    expect(refErr.message).toContain("core:val");
    expect(refErr.message).toContain('plugin "p1"');

    const idErr = await expectRejectCode(
      createHost().boot([
        defineStaticPlugin("p1", (boot) => {
          boot.provide(svc, { create: () => "a" });
        }),
        defineStaticPlugin("p2", (boot) => {
          boot.provide(svcSameId, { create: () => "b" });
        }),
      ]),
      "DUPLICATE_SERVICE",
    );
    expect(idErr.message).toContain("different ServiceDefinition reference");
    expect(idErr.message).toContain('plugin "p1"');
  });

  test("executes static units sequentially in topological order with frozen deps/optDeps and private service isolation", async () => {
    const configSvc = defineService<{ readonly dsn: string }>("core:config");
    const privatePoolSvc = defineService<{ readonly conn: string }>(
      "core:_pool",
    );
    const forgedPoolSvc = defineService<{ readonly conn: string }>(
      "core:_pool",
    );
    const dbSvc = defineService<{ readonly query: (s: string) => string }>(
      "core:db",
    );
    const missingOptSvc = defineService<string>("core:optional");

    const events: string[] = [];
    let observedProtoKey: unknown;
    let observedEmptyDeps: unknown;
    let observedOptHasKey = false;
    let observedOptVal: unknown = "sentinel";
    let observedForgedPool: unknown = "sentinel";
    let leakedBootCtx: { onDispose(fn: () => void): void } | undefined;

    const mutableDeps: Record<string, typeof configSvc> = { cfg: configSvc };

    const host = createHost();
    await host.boot([
      defineStaticPlugin("empty-static", () => {}),
      defineStaticPlugin("core", (boot) => {
        boot.run("init-core", {
          deps: { db: dbSvc, ["__proto__"]: configSvc },
          optDeps: { missing: missingOptSvc, forged: forgedPoolSvc },
          execute: (ctx) => {
            events.push("run:start");
            expect(Object.isFrozen(ctx.deps)).toBe(true);
            expect(Object.isFrozen(ctx.optDeps)).toBe(true);
            observedProtoKey = Object.getOwnPropertyDescriptor(
              ctx.deps,
              "__proto__",
            )?.value;
            observedOptHasKey = Object.hasOwn(ctx.optDeps, "missing");
            observedOptVal = ctx.optDeps.missing;
            observedForgedPool = ctx.optDeps.forged;
            leakedBootCtx = ctx;
            ctx.onDispose(() => {
              events.push("run:dispose");
            });
            events.push("run:end");
            return 123 as unknown as void;
          },
        });

        boot.provide(dbSvc, {
          deps: { pool: privatePoolSvc },
          create: async (ctx) => {
            events.push("db:start");
            await delay(10);
            ctx.onDispose(() => {
              events.push("db:dispose");
            });
            events.push("db:end");
            return { query: (sql) => `${ctx.deps.pool.conn}:${sql}` };
          },
        });

        boot.provide(privatePoolSvc, {
          deps: mutableDeps,
          create: async (ctx) => {
            events.push("pool:start");
            await delay(15);
            ctx.onDispose(async () => {
              await delay(5);
              events.push("pool:dispose");
            });
            events.push("pool:end");
            return { conn: `pool(${ctx.deps.cfg.dsn})` };
          },
        });

        // Mutate original deps object after registration; snapshot must shield planner & runtime.
        mutableDeps.cfg = missingOptSvc as unknown as typeof configSvc;
      }),
      defineStaticPlugin("cfg", (boot) => {
        boot.provide(configSvc, {
          create: (ctx) => {
            events.push("cfg:start");
            observedEmptyDeps = ctx.deps;
            expect(Object.isFrozen(ctx.deps)).toBe(true);
            expect(Object.isFrozen(ctx.optDeps)).toBe(true);
            ctx.onDispose(() => {
              events.push("cfg:dispose");
            });
            events.push("cfg:end");
            return { dsn: "sqlite://mem" };
          },
        });
      }),
    ]);

    // Sequential topological execution: no interleaving between start/end of units.
    expect(events).toEqual([
      "cfg:start",
      "cfg:end",
      "pool:start",
      "pool:end",
      "db:start",
      "db:end",
      "run:start",
      "run:end",
    ]);
    expect(observedEmptyDeps).toEqual({});
    expect(observedProtoKey).toEqual({ dsn: "sqlite://mem" });
    expect(observedOptHasKey).toBe(true);
    expect(observedOptVal).toBeUndefined();
    expect(observedForgedPool).toBeUndefined();
    expect(host.use(dbSvc).query("SELECT 1")).toBe(
      "pool(sqlite://mem):SELECT 1",
    );

    // Private service cannot be accessed via forged token with same id.
    expect(host.tryUse(forgedPoolSvc)).toBeUndefined();
    expect(() => host.use(forgedPoolSvc)).toThrow(ZeroError);

    // BootContext.onDispose was revoked once execute settled.
    expect(() => leakedBootCtx!.onDispose(() => {})).toThrow(ZeroError);

    // Empty static plugin reserved its id in unified active plugin id space.
    expect(() =>
      host.mount(defineDynamicPlugin("empty-static", () => {})),
    ).toThrow(ZeroError);

    await host.shutdown();
    expect(events.slice(8)).toEqual([
      "run:dispose",
      "db:dispose",
      "pool:dispose",
      "cfg:dispose",
    ]);
  });

  test("rejects host mutations during register() and async create() with INVALID_PHASE", async () => {
    const svc = defineService<string>("core:s");
    const dyn = defineDynamicPlugin("dyn", () => {});
    const host = createHost();
    const observedCodes: string[] = [];

    await host.boot([
      defineStaticPlugin("probe", (boot) => {
        for (const action of [
          () => host.mount(dyn),
          () => host.mountAll([dyn]),
          () => host.unmount(dyn),
          () => host.use(svc),
          () => host.tryUse(svc),
        ]) {
          try {
            action();
          } catch (error) {
            observedCodes.push((error as ZeroError).code);
          }
        }
        boot.provide(svc, {
          create: async () => {
            await expectRejectCode(host.shutdown(), "INVALID_PHASE");
            await expectRejectCode(host.boot([]), "INVALID_PHASE");
            return "ok";
          },
        });
      }),
    ]);

    expect(observedCodes).toEqual([
      "INVALID_PHASE",
      "INVALID_PHASE",
      "INVALID_PHASE",
      "INVALID_PHASE",
      "INVALID_PHASE",
    ]);
    await host.shutdown();
  });

  test("zero-side-effect preflight failure never invokes any factory", async () => {
    const a = defineService<string>("core:a");
    const b = defineService<string>("core:b");
    let created = false;
    const host = createHost();

    await expectRejectCode(
      host.boot([
        defineStaticPlugin("p", (boot) => {
          boot.provide(a, {
            create: () => {
              created = true;
              return "a";
            },
          });
          boot.run("needs-b", {
            deps: { b },
            execute: () => {
              created = true;
            },
          });
        }),
      ]),
      "MISSING_DEPENDENCY",
    );

    expect(created).toBe(false);
    expect(host.phase()).toBe("stopped");
  });

  test("rolls back failing unit and started units in strict reverse topological + LIFO order", async () => {
    const svcA = defineService<string>("core:a");
    const svcB = defineService<string>("core:b");
    const svcC = defineService<string>("core:c");
    const order: string[] = [];
    const rootCause = new Error("b boom");
    const host = createHost();

    try {
      await host.boot([
        defineStaticPlugin("p", (boot) => {
          boot.provide(svcA, {
            create: (ctx) => {
              ctx.onDispose(() => {
                order.push("a:1");
              });
              ctx.onDispose(async () => {
                await delay(5);
                order.push("a:2");
              });
              return "a";
            },
          });
          boot.provide(svcB, {
            deps: { a: svcA },
            create: async (ctx) => {
              ctx.onDispose(() => {
                order.push("b:partial-1");
              });
              ctx.onDispose(() => {
                order.push("b:partial-2");
              });
              await delay(5);
              throw rootCause;
            },
          });
          boot.provide(svcC, {
            deps: { b: svcB },
            create: () => {
              order.push("c:should-not-run");
              return "c";
            },
          });
        }),
      ]);
      throw new Error("Expected boot to fail");
    } catch (error) {
      // Clean rollback preserves original primary error unwrapped.
      expect(error).toBe(rootCause);
    }

    expect(order).toEqual(["b:partial-2", "b:partial-1", "a:2", "a:1"]);
    expect(host.phase()).toBe("stopped");
  });

  test("rejects create() returning undefined with INVALID_SERVICE_VALUE and rolls back own onDispose", async () => {
    const svcA = defineService<string>("core:a");
    const svcBad = defineService<string>("core:bad");
    const order: string[] = [];
    const host = createHost();

    await expectRejectCode(
      host.boot([
        defineStaticPlugin("p", (boot) => {
          boot.provide(svcA, {
            create: (ctx) => {
              ctx.onDispose(() => {
                order.push("a:dispose");
              });
              return "a";
            },
          });
          boot.provide(svcBad, {
            deps: { a: svcA },
            create: (ctx) => {
              ctx.onDispose(() => {
                order.push("bad:dispose");
              });
              return undefined as unknown as string;
            },
          });
        }),
      ]),
      "INVALID_SERVICE_VALUE",
    );

    expect(order).toEqual(["bad:dispose", "a:dispose"]);
    expect(host.phase()).toBe("stopped");
  });

  test("wraps boot failure + rollback dispose errors into ROLLBACK_FAILED preserving cause and all errors", async () => {
    const svcA = defineService<string>("core:a");
    const svcB = defineService<string>("core:b");
    const primary = new Error("primary fail");
    const rollbackErr1 = new Error("b dispose fail");
    const rollbackErr2 = new Error("a dispose fail");
    const ran: string[] = [];
    const host = createHost();

    const err = await expectRejectCode(
      host.boot([
        defineStaticPlugin("p", (boot) => {
          boot.provide(svcA, {
            create: (ctx) => {
              ctx.onDispose(() => {
                ran.push("a:ok");
              });
              ctx.onDispose(() => {
                ran.push("a:fail");
                throw rollbackErr2;
              });
              return "a";
            },
          });
          boot.provide(svcB, {
            deps: { a: svcA },
            create: (ctx) => {
              ctx.onDispose(async () => {
                ran.push("b:fail");
                throw rollbackErr1;
              });
              throw primary;
            },
          });
        }),
      ]),
      "ROLLBACK_FAILED",
    );

    expect(err.cause).toBe(primary);
    expect(err.details?.failures).toEqual([
      {
        stage: "static",
        pluginId: "p",
        unitKind: "provide",
        serviceId: "core:b",
        unitLabel: 'service "core:b" (plugin "p")',
        hookIndex: 0,
        error: rollbackErr1,
      },
      {
        stage: "static",
        pluginId: "p",
        unitKind: "provide",
        serviceId: "core:a",
        unitLabel: 'service "core:a" (plugin "p")',
        hookIndex: 1,
        error: rollbackErr2,
      },
    ]);
    expect(Object.isFrozen(err.details?.failures)).toBe(true);
    expect(ran).toEqual(["b:fail", "a:fail", "a:ok"]);
    expect(host.phase()).toBe("stopped");
  });

  test("revokes BootContext.onDispose synchronously when sync create/execute returns before queued microtasks run", async () => {
    const svc = defineService<string>("core:sync");
    const microtaskErrors: unknown[] = [];
    const host = createHost();

    await host.boot([
      defineStaticPlugin("sync-revoke", (boot) => {
        boot.provide(svc, {
          create: (ctx) => {
            queueMicrotask(() => {
              try {
                ctx.onDispose(() => {});
              } catch (error) {
                microtaskErrors.push(error);
              }
            });
            return "sync-value";
          },
        });
        boot.run("sync-run", {
          deps: { svc },
          execute: (ctx) => {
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
    ]);

    // Flush microtasks scheduled inside sync create/execute.
    await Promise.resolve();
    expect(microtaskErrors.length).toBe(2);
    expect((microtaskErrors[0] as ZeroError).code).toBe("CONTEXT_REVOKED");
    expect((microtaskErrors[1] as ZeroError).code).toBe("CONTEXT_REVOKED");
    await host.shutdown();
  });

  test("snapshots getter-based static plugin and spec properties in a single read and preserves undefined throws", async () => {
    const svc = defineService<string>("core:getter");
    let registerReads = 0;
    let createReads = 0;

    const getterStaticPlugin: StaticPluginDefinition = {
      id: "getter-static",
      kind: "static",
      get register() {
        registerReads += 1;
        if (registerReads > 1) {
          return null as unknown as StaticPluginDefinition["register"];
        }
        return (boot: BootRegisterContext) => {
          boot.provide(svc, {
            get create() {
              createReads += 1;
              if (createReads > 1) {
                return null as unknown as () => string;
              }
              return () => "ok";
            },
          });
        };
      },
    };

    const host = createHost();
    await host.boot([getterStaticPlugin]);
    expect(host.use(svc)).toBe("ok");
    expect(registerReads).toBe(1);
    expect(createReads).toBe(1);
    await host.shutdown();

    // Preserves `throw undefined` cleanly both unwrapped and as ROLLBACK_FAILED cause.
    const cleanHost = createHost();
    let caughtClean: unknown = "sentinel";
    try {
      await cleanHost.boot([
        defineStaticPlugin("throw-undef", (boot) => {
          boot.run("undef-run", {
            execute: () => {
              throw undefined;
            },
          });
        }),
      ]);
    } catch (error) {
      caughtClean = error;
    }
    expect(caughtClean).toBeUndefined();

    const dirtyHost = createHost();
    const disposeErr = new Error("cleanup boom");
    const wrapped = await expectRejectCode(
      dirtyHost.boot([
        defineStaticPlugin("throw-undef-dirty", (boot) => {
          boot.run("undef-dirty-run", {
            execute: (ctx) => {
              ctx.onDispose(() => {
                throw disposeErr;
              });
              throw undefined;
            },
          });
        }),
      ]),
      "ROLLBACK_FAILED",
    );
    expect("cause" in wrapped).toBe(true);
    expect(wrapped.cause).toBeUndefined();
    expect(wrapped.details?.failures).toEqual([
      {
        stage: "static",
        pluginId: "throw-undef-dirty",
        unitKind: "run",
        runName: "undef-dirty-run",
        unitLabel: 'boot.run "undef-dirty-run" (plugin "throw-undef-dirty")',
        hookIndex: 0,
        error: disposeErr,
      },
    ]);

    // Rollback formatting also survives throwing null-prototype objects.
    const unprintablePrimary = Object.create(null) as unknown;
    const unprintableDispose = Object.create(null) as unknown;
    const unprintableRollback = await expectRejectCode(
      createHost().boot([
        defineStaticPlugin("throw-unprintable", (boot) => {
          boot.run("unprintable-run", {
            execute: (ctx) => {
              ctx.onDispose(() => {
                throw unprintableDispose;
              });
              throw unprintablePrimary;
            },
          });
        }),
      ]),
      "ROLLBACK_FAILED",
    );
    expect(unprintableRollback.cause).toBe(unprintablePrimary);
    expect(unprintableRollback.details?.failures).toEqual([
      {
        stage: "static",
        pluginId: "throw-unprintable",
        unitKind: "run",
        runName: "unprintable-run",
        unitLabel: 'boot.run "unprintable-run" (plugin "throw-unprintable")',
        hookIndex: 0,
        error: unprintableDispose,
      },
    ]);
    expect(unprintableRollback.message).toContain("[unprintable error]");
  });

  test("commits empty and synchronous boot on the first microtask and snapshots staticPlugins only once", async () => {
    // 1. Empty boot commits "booted" after a single microtask turn (Plan 2 Option A).
    const emptyHost = createHost();
    const emptyBootP = emptyHost.boot([]);
    expect(emptyHost.phase()).toBe("booting");
    await Promise.resolve();
    expect(emptyHost.phase()).toBe("booted");
    await emptyBootP;
    await emptyHost.shutdown();
    expect(emptyHost.phase()).toBe("stopped");

    // 2. Synchronous plugin boot hides state while booting, commits on the first microtask,
    //    and iterates staticPlugins only once.
    let iteratorReads = 0;
    const svc = defineService<string>("core:single-copy");
    const plugins = new Proxy(
      [
        defineStaticPlugin("core", (boot) => {
          boot.provide(svc, { create: () => "ok" });
        }),
      ],
      {
        get(target, prop, receiver) {
          if (prop === Symbol.iterator) {
            iteratorReads += 1;
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      },
    );

    const host = createHost();
    const bootP = host.boot(plugins);
    expect(host.phase()).toBe("booting");
    expect(host.inspect()).toEqual({
      phase: "booting",
      staticPlugins: [],
      services: [],
      dynamicPlugins: [],
    });

    await Promise.resolve();
    expect(host.phase()).toBe("booted");
    expect(iteratorReads).toBe(1);
    expect(host.use(svc)).toBe("ok");
    await bootP;
    await host.shutdown();
    expect(host.phase()).toBe("stopped");
  });

  test("keeps boot() in booting until async settlement when staticPlugins Symbol.iterator throws or Proxy is revoked", async () => {
    // 1. Throwing Symbol.iterator on a real array.
    const iterErr = new Error("iterator failure");
    const badList: StaticPluginDefinition[] = [];
    Object.defineProperty(badList, Symbol.iterator, {
      configurable: true,
      value() {
        throw iterErr;
      },
    });

    const events: HostEvent[] = [];
    const host = createHost({
      onEvent: (event) => events.push(event),
    });

    const bootP = host.boot(badList);
    // Consistent with non-array and plugin validation errors: still booting synchronously on return.
    expect(host.phase()).toBe("booting");
    expect(events).toEqual([
      { type: "phase:change", from: "created", to: "booting" },
      { type: "boot:start", pluginCount: 0 },
    ]);
    await expectRejectCode(host.shutdown(), "INVALID_PHASE");

    await expect(bootP).rejects.toBe(iterErr);
    expect(host.phase()).toBe("stopped");
    expect(events).toEqual([
      { type: "phase:change", from: "created", to: "booting" },
      { type: "boot:start", pluginCount: 0 },
      { type: "phase:change", from: "booting", to: "stopped" },
      { type: "boot:end", ok: false, error: iterErr },
    ]);

    // 2. Revoked Proxy throws TypeError during Array.isArray(), yet still settles asynchronously with paired events.
    const revocable = Proxy.revocable<StaticPluginDefinition[]>([], {});
    revocable.revoke();
    const revokedEvents: HostEvent[] = [];
    const revokedHost = createHost({
      onEvent: (event) => revokedEvents.push(event),
    });
    const revokedBootP = revokedHost.boot(revocable.proxy);
    expect(revokedHost.phase()).toBe("booting");
    expect(revokedEvents).toEqual([
      { type: "phase:change", from: "created", to: "booting" },
      { type: "boot:start", pluginCount: 0 },
    ]);
    await expect(revokedBootP).rejects.toBeInstanceOf(TypeError);
    expect(revokedHost.phase()).toBe("stopped");
    expect(revokedEvents.map((e) => e.type)).toEqual([
      "phase:change",
      "boot:start",
      "phase:change",
      "boot:end",
    ]);
  });
});
