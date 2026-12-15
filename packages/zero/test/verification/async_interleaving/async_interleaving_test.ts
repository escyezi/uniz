import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createHost,
  defineDynamicPlugin,
  defineService,
  defineStaticPlugin,
  type DynamicPluginDefinition,
  type Host,
  type ServiceDefinition,
} from "../../../src/index.ts";
import {
  createDeferred,
  expectRejectCode,
  expectRejectZeroErrorNoSyncThrow,
  expectZeroError,
} from "../../layer1/test_helpers.ts";

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

function observeSettlement(promise: Promise<unknown>): {
  readonly isSettled: () => boolean;
} {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return { isSettled: () => settled };
}

function makeThenable(
  then: (
    resolve: (value: unknown | PromiseLike<unknown>) => void,
    reject: (reason?: unknown) => void,
  ) => void,
): unknown {
  // oxlint-disable-next-line unicorn/no-thenable -- intentionally exercising custom thenable scheduling
  return { then };
}

function createRejectedPromise(
  mode: "immediate" | "async" | "microtask",
  error: Error,
): Promise<void> {
  if (mode === "immediate") {
    return Promise.reject(error);
  }
  if (mode === "async") {
    return (async () => {
      throw error;
    })();
  }
  const deferred = createDeferred();
  queueMicrotask(() => deferred.reject(error));
  return deferred.promise;
}

async function probeBootingHost<T>(
  host: Host,
  service: ServiceDefinition<T>,
  dynamic: DynamicPluginDefinition,
): Promise<void> {
  expect(host.phase()).toBe("booting");
  expect(host.mountedPlugins()).toEqual([]);
  expect(host.inspect().phase).toBe("booting");

  await expectRejectZeroErrorNoSyncThrow(() => host.boot([]), "INVALID_PHASE");
  await expectRejectZeroErrorNoSyncThrow(
    () => host.shutdown(),
    "INVALID_PHASE",
  );

  for (const operation of [
    () => host.mount(dynamic),
    () => host.mountAll([dynamic]),
    () => host.unmount(dynamic),
    () => host.use(service),
    () => host.tryUse(service),
  ]) {
    expectZeroError(operation, "INVALID_PHASE");
  }
  expect(host.phase()).toBe("booting");
}

let unhandled: unknown[];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

beforeEach(() => {
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  await flushMicrotasks(8);
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]);
});

describe("layer1 deterministic async interleaving", () => {
  test("revokes synchronous create and execute scopes before queued microtasks", async () => {
    const service = defineService<string>("async:sync-success");
    const errors: unknown[] = [];
    const host = createHost();

    const bootPromise = host.boot([
      defineStaticPlugin("sync-success", (boot) => {
        boot.provide(service, {
          create: (ctx) => {
            queueMicrotask(() => {
              try {
                ctx.onDispose(() => {});
              } catch (error) {
                errors.push(error);
              }
            });
            return "value";
          },
        });
        boot.run("sync-run", {
          deps: { service },
          execute: (ctx) => {
            queueMicrotask(() => {
              try {
                ctx.onDispose(() => {});
              } catch (error) {
                errors.push(error);
              }
            });
          },
        });
      }),
    ]);

    expect(bootPromise).toBeInstanceOf(Promise);
    await bootPromise;
    await flushMicrotasks();
    expect(errors.length).toBe(2);
    for (const error of errors) {
      expectZeroError(() => {
        throw error;
      }, "CONTEXT_REVOKED");
    }
    expect(host.phase()).toBe("running");
    await host.shutdown();
  });

  test("revokes synchronous create and execute scopes when callbacks throw", async () => {
    for (const kind of ["provide", "run"] as const) {
      const service = defineService<string>(`async:sync-throw:${kind}`);
      const primary = new Error(`${kind} failed`);
      const errors: unknown[] = [];
      const host = createHost();
      const callback = (ctx: {
        onDispose: (hook: () => void | Promise<void>) => void;
      }): never => {
        queueMicrotask(() => {
          try {
            ctx.onDispose(() => {});
          } catch (error) {
            errors.push(error);
          }
        });
        throw primary;
      };

      const bootPromise = host.boot([
        defineStaticPlugin(`sync-throw-${kind}`, (boot) => {
          if (kind === "provide") {
            boot.provide(service, { create: callback });
          } else {
            boot.run("sync-throw-run", { execute: callback });
          }
        }),
      ]);

      await expect(bootPromise).rejects.toBe(primary);
      await flushMicrotasks();
      expect(errors.length).toBe(1);
      expectZeroError(() => {
        throw errors[0];
      }, "CONTEXT_REVOKED");
      expect(host.phase()).toBe("stopped");
    }
  });

  test("allows async registrations only before create and execute settle", async () => {
    const service = defineService<string>("async:async-success");
    const provideGate = createDeferred();
    const runGate = createDeferred();
    const lateRegistrations: (() => void)[] = [];
    const disposalOrder: string[] = [];
    const host = createHost();

    const bootPromise = host.boot([
      defineStaticPlugin("async-success", (boot) => {
        boot.provide(service, {
          create: async (ctx) => {
            ctx.onDispose(() => {
              disposalOrder.push("provide:before");
            });
            lateRegistrations.push(() => ctx.onDispose(() => {}));
            await provideGate.promise;
            ctx.onDispose(() => {
              disposalOrder.push("provide:after");
            });
            queueMicrotask(() =>
              lateRegistrations.push(() => ctx.onDispose(() => {})),
            );
            return "value";
          },
        });
        boot.run("async-run", {
          deps: { service },
          execute: async (ctx) => {
            ctx.onDispose(() => {
              disposalOrder.push("run:before");
            });
            lateRegistrations.push(() => ctx.onDispose(() => {}));
            await runGate.promise;
            ctx.onDispose(() => {
              disposalOrder.push("run:after");
            });
            queueMicrotask(() =>
              lateRegistrations.push(() => ctx.onDispose(() => {})),
            );
          },
        });
      }),
    ]);

    provideGate.resolve();
    await flushMicrotasks();
    runGate.resolve();
    await bootPromise;
    await flushMicrotasks();

    expect(lateRegistrations.length).toBe(4);
    for (const registerLate of lateRegistrations) {
      expectZeroError(registerLate, "CONTEXT_REVOKED");
    }
    await host.shutdown();
    expect(disposalOrder).toEqual([
      "run:after",
      "run:before",
      "provide:after",
      "provide:before",
    ]);
  });

  test("revokes a failed async scope before rollback hooks and later microtasks", async () => {
    const service = defineService<string>("async:async-failure");
    const gate = createDeferred();
    const primary = new Error("async create failed");
    const errors: unknown[] = [];
    let rollbackCalls = 0;
    let registerLate = (): void => {};
    const host = createHost();

    const bootPromise = host.boot([
      defineStaticPlugin("async-failure", (boot) => {
        boot.provide(service, {
          create: async (ctx) => {
            registerLate = () => ctx.onDispose(() => {});
            ctx.onDispose(() => {
              rollbackCalls++;
              try {
                ctx.onDispose(() => {});
              } catch (error) {
                errors.push(error);
              }
            });
            await gate.promise;
            throw primary;
          },
        });
      }),
    ]);

    gate.resolve();
    await expect(bootPromise).rejects.toBe(primary);
    queueMicrotask(() => {
      try {
        registerLate();
      } catch (error) {
        errors.push(error);
      }
    });
    await flushMicrotasks();
    expect(rollbackCalls).toBe(1);
    expect(errors.length).toBe(2);
    for (const error of errors) {
      expectZeroError(() => {
        throw error;
      }, "CONTEXT_REVOKED");
    }
    expect(host.phase()).toBe("stopped");
  });

  test("settles synchronous, nested, and gated custom thenables before revocation", async () => {
    for (const mode of ["sync", "nested", "gated"] as const) {
      const service = defineService<string>(`async:thenable:${mode}`);
      const gate = createDeferred();
      let disposeCalls = 0;
      let registerLate = (): void => {};
      const host = createHost();

      const bootPromise = host.boot([
        defineStaticPlugin(`thenable-${mode}`, (boot) => {
          boot.provide(service, {
            create: (ctx) => {
              registerLate = () => ctx.onDispose(() => {});
              ctx.onDispose(() => {
                disposeCalls++;
              });
              if (mode === "gated") {
                return makeThenable((resolve) => {
                  void gate.promise.then(() => resolve("value"));
                }) as string;
              }
              return makeThenable((resolve) => {
                resolve(mode === "nested" ? Promise.resolve("value") : "value");
              }) as string;
            },
          });
        }),
      ]);

      if (mode === "gated") {
        await flushMicrotasks();
        expect(host.phase()).toBe("booting");
        gate.resolve();
      }
      await bootPromise;
      expect(host.use(service)).toBe("value");
      expectZeroError(registerLate, "CONTEXT_REVOKED");
      await host.shutdown();
      expect(disposeCalls).toBe(1);
    }
  });

  test("rolls back synchronous and gated custom thenable rejections exactly once", async () => {
    for (const mode of ["sync", "gated"] as const) {
      const service = defineService<string>(`async:thenable-reject:${mode}`);
      const gate = createDeferred();
      const primary = new Error(`${mode} thenable failed`);
      let disposeCalls = 0;
      let registerLate = (): void => {};
      const host = createHost();

      const bootPromise = host.boot([
        defineStaticPlugin(`thenable-reject-${mode}`, (boot) => {
          boot.provide(service, {
            create: (ctx) => {
              registerLate = () => ctx.onDispose(() => {});
              ctx.onDispose(() => {
                disposeCalls++;
              });
              return makeThenable((_resolve, reject) => {
                if (mode === "gated") {
                  void gate.promise.then(() => reject(primary));
                } else {
                  reject(primary);
                }
              }) as string;
            },
          });
        }),
      ]);

      if (mode === "gated") {
        await flushMicrotasks();
        expect(host.phase()).toBe("booting");
        gate.resolve();
      }
      await expect(bootPromise).rejects.toBe(primary);
      expectZeroError(registerLate, "CONTEXT_REVOKED");
      expect(disposeCalls).toBe(1);
      expect(host.phase()).toBe("stopped");
    }
  });

  test("gates every public operation while async boot is suspended", async () => {
    const service = defineService<string>("async:boot-probe");
    const dynamic = defineDynamicPlugin("boot-probe-dynamic", () => {});
    const gate = createDeferred();
    const host = createHost();
    const bootPromise = host.boot([
      defineStaticPlugin("boot-probe", (boot) => {
        boot.provide(service, {
          create: async () => {
            await gate.promise;
            return "ready";
          },
        });
      }),
    ]);

    await probeBootingHost(host, service, dynamic);
    gate.resolve();
    await bootPromise;
    expect(host.phase()).toBe("running");
    expect(host.use(service)).toBe("ready");
    host.mount(dynamic);
    expect(host.mountedPlugins()).toEqual([dynamic]);
    await host.shutdown();
  });

  test("gates every public operation while async boot rollback is suspended", async () => {
    const service = defineService<string>("async:rollback-probe");
    const dynamic = defineDynamicPlugin("rollback-probe-dynamic", () => {});
    const failureGate = createDeferred();
    const rollbackGate = createDeferred();
    const primary = new Error("boot execution failed");
    let rollbackStarted = false;
    const host = createHost();

    const bootPromise = host.boot([
      defineStaticPlugin("rollback-probe", (boot) => {
        boot.provide(service, {
          create: (ctx) => {
            ctx.onDispose(async () => {
              rollbackStarted = true;
              await rollbackGate.promise;
            });
            return "value";
          },
        });
        boot.run("fail-after-provide", {
          deps: { service },
          execute: async () => {
            await failureGate.promise;
            throw primary;
          },
        });
      }),
    ]);

    failureGate.resolve();
    await flushMicrotasks(8);
    expect(rollbackStarted).toBe(true);
    await probeBootingHost(host, service, dynamic);

    rollbackGate.resolve();
    await expect(bootPromise).rejects.toBe(primary);
    expect(host.phase()).toBe("stopped");
    expect(host.inspect().phase).toBe("stopped");
    await host.shutdown();
  });

  test("keeps the Promise contract for a fully synchronous boot", async () => {
    const service = defineService<string>("async:sync-boot");
    const dynamic = defineDynamicPlugin("sync-boot-dynamic", () => {});
    const host = createHost();
    const bootPromise = host.boot([
      defineStaticPlugin("sync-boot", (boot) => {
        boot.provide(service, { create: () => "value" });
      }),
    ]);

    expect(bootPromise).toBeInstanceOf(Promise);
    await expectRejectZeroErrorNoSyncThrow(
      () => host.boot([]),
      "INVALID_PHASE",
    );
    await bootPromise;
    expect(host.phase()).toBe("running");
    expect(host.use(service)).toBe("value");
    host.mount(dynamic);

    const shutdownPromise = host.shutdown();
    expect(host.phase()).toBe("shutting_down");
    await shutdownPromise;
    expect(host.phase()).toBe("stopped");
  });

  test("shares shutdown immediately when no static hooks exist", async () => {
    const host = createHost();
    await host.boot([]);

    const first = host.shutdown();
    const second = host.shutdown();
    expect(host.phase()).toBe("shutting_down");
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(host.phase()).toBe("stopped");
    await host.shutdown();
  });

  test("probes every dynamic cleanup position during shutdown phase 1", async () => {
    const host = createHost();
    await host.boot([]);
    const extra = defineDynamicPlugin("shutdown-extra", () => {});
    const service = defineService<string>("async:shutdown-unprovided");
    const nested: Promise<void>[] = [];
    const mountedSnapshots: Array<readonly DynamicPluginDefinition[]> = [];
    const phases: string[] = [];
    const events: string[] = [];
    const invalidPhaseCodes: string[] = [];

    const makeDynamic = (id: string): DynamicPluginDefinition =>
      defineDynamicPlugin(id, (ctx) => {
        ctx.onDispose(() => {
          events.push(id);
          phases.push(host.phase());
          mountedSnapshots.push(host.mountedPlugins());
          nested.push(host.shutdown());
          for (const operation of [
            () => host.mount(extra),
            () => host.mountAll([extra]),
            () => host.unmount(extra),
            () => host.use(service),
            () => host.tryUse(service),
          ]) {
            invalidPhaseCodes.push(
              expectZeroError(operation, "INVALID_PHASE").code,
            );
          }
        });
      });
    const d1 = makeDynamic("shutdown-d1");
    const d2 = makeDynamic("shutdown-d2");
    const d3 = makeDynamic("shutdown-d3");
    host.mountAll([d1, d2, d3]);

    const outer = host.shutdown();
    expect(host.phase()).toBe("shutting_down");
    expect(events).toEqual(["shutdown-d3", "shutdown-d2", "shutdown-d1"]);
    expect(phases).toEqual(["shutting_down", "shutting_down", "shutting_down"]);
    expect(mountedSnapshots).toEqual([[d1, d2], [d1], []]);
    expect(nested.length).toBe(3);
    for (const promise of nested) {
      expect(promise).toBe(outer);
    }
    expect(invalidPhaseCodes).toEqual(Array(15).fill("INVALID_PHASE"));

    await outer;
    expect(host.phase()).toBe("stopped");
  });

  test("holds one unsettled shutdown Promise through every static hook position", async () => {
    const host = createHost();
    const gates = {
      s1: createDeferred(),
      s2: createDeferred(),
      s3: createDeferred(),
    };
    const events: string[] = [];
    const nested: Promise<void>[] = [];

    await host.boot([
      defineStaticPlugin("static-shutdown", (boot) => {
        for (const id of ["s1", "s2", "s3"] as const) {
          boot.run(id, {
            execute: (ctx) => {
              ctx.onDispose(async () => {
                events.push(`${id}:sync`);
                nested.push(host.shutdown());
                await gates[id].promise;
                await Promise.resolve();
                events.push(`${id}:after`);
                nested.push(host.shutdown());
              });
            },
          });
        }
      }),
    ]);

    const outer = host.shutdown();
    const settlement = observeSettlement(outer);
    expect(events).toEqual(["s3:sync"]);
    await flushMicrotasks(8);
    expect(events).toEqual(["s3:sync"]);
    expect(settlement.isSettled()).toBe(false);

    gates.s3.resolve();
    await flushMicrotasks(8);
    expect(events).toEqual(["s3:sync", "s3:after", "s2:sync"]);
    expect(settlement.isSettled()).toBe(false);

    gates.s2.resolve();
    await flushMicrotasks(8);
    expect(events).toEqual([
      "s3:sync",
      "s3:after",
      "s2:sync",
      "s2:after",
      "s1:sync",
    ]);
    expect(settlement.isSettled()).toBe(false);

    gates.s1.resolve();
    await outer;
    await flushMicrotasks();
    expect(events).toEqual([
      "s3:sync",
      "s3:after",
      "s2:sync",
      "s2:after",
      "s1:sync",
      "s1:after",
    ]);
    expect(nested.length).toBe(6);
    for (const promise of nested) {
      expect(promise).toBe(outer);
    }
    expect(settlement.isSettled()).toBe(true);
    expect(host.phase()).toBe("stopped");
  });

  test("shares one shutdown failure and resolves idempotently after stopping", async () => {
    const gate = createDeferred();
    const primary = new Error("shutdown failed");
    let nested: Promise<void> | undefined;
    const host = createHost();
    await host.boot([
      defineStaticPlugin("failed-shutdown", (boot) => {
        boot.run("failed-shutdown-run", {
          execute: (ctx) => {
            ctx.onDispose(async () => {
              nested = host.shutdown();
              await gate.promise;
              throw primary;
            });
          },
        });
      }),
    ]);

    const outer = host.shutdown();
    const immediate = host.shutdown();
    await flushMicrotasks();
    const duringStatic = host.shutdown();
    const settlement = observeSettlement(outer);
    expect(immediate).toBe(outer);
    expect(duringStatic).toBe(outer);
    expect(nested).toBe(outer);
    expect(settlement.isSettled()).toBe(false);

    gate.resolve();
    const outerError = await expectRejectCode(outer, "DISPOSE_FAILED");
    expect(outerError.cause).toBe(primary);
    expect(await expectRejectCode(immediate, "DISPOSE_FAILED")).toBe(
      outerError,
    );
    expect(await expectRejectCode(duringStatic, "DISPOSE_FAILED")).toBe(
      outerError,
    );
    expect(await expectRejectCode(nested!, "DISPOSE_FAILED")).toBe(outerError);
    expect(settlement.isSettled()).toBe(true);
    expect(host.phase()).toBe("stopped");
    await host.shutdown();
  });

  test("starts independent static units strictly serially", async () => {
    const firstGate = createDeferred();
    const secondGate = createDeferred();
    const events: string[] = [];
    const host = createHost();
    const bootPromise = host.boot([
      defineStaticPlugin("serial-boot", (boot) => {
        boot.run("first", {
          execute: async () => {
            events.push("first:start");
            await firstGate.promise;
            events.push("first:end");
          },
        });
        boot.run("second", {
          execute: async () => {
            events.push("second:start");
            await secondGate.promise;
            events.push("second:end");
          },
        });
      }),
    ]);

    await flushMicrotasks(8);
    expect(events).toEqual(["first:start"]);
    firstGate.resolve();
    await flushMicrotasks(8);
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
    secondGate.resolve();
    await bootPromise;
    expect(events).toEqual([
      "first:start",
      "first:end",
      "second:start",
      "second:end",
    ]);
    await host.shutdown();
  });

  test("runs static cleanup serially within and across units", async () => {
    const gates = {
      "u1:h0": createDeferred(),
      "u1:h1": createDeferred(),
      "u1:h2": createDeferred(),
      "u2:h0": createDeferred(),
    };
    const events: string[] = [];
    const gatedHook = (id: keyof typeof gates) => async () => {
      events.push(`${id}:start`);
      await gates[id].promise;
      events.push(`${id}:end`);
    };
    const host = createHost();
    await host.boot([
      defineStaticPlugin("serial-dispose", (boot) => {
        boot.run("u1", {
          execute: (ctx) => {
            ctx.onDispose(gatedHook("u1:h0"));
            ctx.onDispose(gatedHook("u1:h1"));
            ctx.onDispose(gatedHook("u1:h2"));
          },
        });
        boot.run("u2", {
          execute: (ctx) => {
            ctx.onDispose(gatedHook("u2:h0"));
          },
        });
      }),
    ]);

    const shutdownPromise = host.shutdown();
    await flushMicrotasks(8);
    expect(events).toEqual(["u2:h0:start"]);

    gates["u2:h0"].resolve();
    await flushMicrotasks(8);
    expect(events).toEqual(["u2:h0:start", "u2:h0:end", "u1:h2:start"]);

    gates["u1:h2"].resolve();
    await flushMicrotasks(8);
    expect(events).toEqual([
      "u2:h0:start",
      "u2:h0:end",
      "u1:h2:start",
      "u1:h2:end",
      "u1:h1:start",
    ]);

    gates["u1:h1"].resolve();
    await flushMicrotasks(8);
    expect(events).toEqual([
      "u2:h0:start",
      "u2:h0:end",
      "u1:h2:start",
      "u1:h2:end",
      "u1:h1:start",
      "u1:h1:end",
      "u1:h0:start",
    ]);

    gates["u1:h0"].resolve();
    await shutdownPromise;
    expect(events).toEqual([
      "u2:h0:start",
      "u2:h0:end",
      "u1:h2:start",
      "u1:h2:end",
      "u1:h1:start",
      "u1:h1:end",
      "u1:h0:start",
      "u1:h0:end",
    ]);
  });

  test("contains immediate, async, and delayed rejections from synchronous callbacks", async () => {
    for (const operation of ["register", "mount", "dispose"] as const) {
      for (const mode of ["immediate", "async", "microtask"] as const) {
        const error = new Error(`${operation}:${mode}`);
        const host = createHost();

        if (operation === "register") {
          await expectRejectCode(
            host.boot([
              defineStaticPlugin(`reject-${mode}`, (() =>
                createRejectedPromise(mode, error)) as unknown as () => void),
            ]),
            "ASYNC_NOT_SUPPORTED",
          );
          expect(host.phase()).toBe("stopped");
          continue;
        }

        await host.boot([]);
        if (operation === "mount") {
          expectZeroError(
            () =>
              host.mount(
                defineDynamicPlugin(`reject-${mode}`, (() =>
                  createRejectedPromise(mode, error)) as unknown as () => void),
              ),
            "ASYNC_NOT_SUPPORTED",
          );
          expect(host.mountedPlugins()).toEqual([]);
        } else {
          const dynamic = defineDynamicPlugin(
            `reject-dispose-${mode}`,
            (ctx) => {
              ctx.onDispose((() =>
                createRejectedPromise(mode, error)) as unknown as () => void);
            },
          );
          host.mount(dynamic);
          const disposeError = expectZeroError(
            () => host.unmount(dynamic),
            "DISPOSE_FAILED",
          );
          expect(disposeError.details?.failures.length).toBe(1);
          expectZeroError(() => {
            throw disposeError.details?.failures[0]!.error;
          }, "ASYNC_NOT_SUPPORTED");
          expect(host.mountedPlugins()).toEqual([]);
        }
        expect(host.phase()).toBe("running");
        await host.shutdown();
      }
    }
  });
});
