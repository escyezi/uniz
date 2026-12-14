import { describe, expect, test } from "bun:test";
import {
  createHost,
  defineDynamicPlugin,
  defineService,
  defineStaticPlugin,
  type DisposeScope,
  type DynamicPluginDefinition,
  type MountContext,
  ZeroError,
} from "../../src/index.ts";
import { expectZeroError } from "./test_helpers.ts";

class ScopedMap<K, V> {
  readonly #entries = new Map<
    K,
    { readonly owner: string; readonly value: V }
  >();

  register(scope: DisposeScope, key: K, value: V): void {
    const existing = this.#entries.get(key);
    if (existing) {
      throw new Error(
        `Key "${String(key)}" already registered by "${existing.owner}".`,
      );
    }
    const entry = { owner: scope.id, value };
    scope.onDispose(() => {
      if (this.#entries.get(key) === entry) {
        this.#entries.delete(key);
      }
    });
    this.#entries.set(key, entry);
  }

  get(key: K): V | undefined {
    return this.#entries.get(key)?.value;
  }

  keys(): K[] {
    return [...this.#entries.keys()];
  }
}

describe("layer1 dynamic mount, mountAll, unmount, and use", () => {
  test("enforces phase checks before boot and validates services in use/tryUse", async () => {
    const svc = defineService<string>("core:s");
    const otherSvc = defineService<string>("core:s");
    const dyn = defineDynamicPlugin("dyn", () => {});
    const host = createHost();

    expectZeroError(() => host.mount(dyn), "INVALID_PHASE");
    expectZeroError(() => host.mountAll([]), "INVALID_PHASE");
    expectZeroError(() => host.unmount(dyn), "INVALID_PHASE");
    expectZeroError(() => host.use(svc), "INVALID_PHASE");
    expectZeroError(() => host.tryUse(svc), "INVALID_PHASE");

    await host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(svc, { create: () => "hello" });
      }),
    ]);

    expect(host.use(svc)).toBe("hello");
    expect(host.tryUse(svc)).toBe("hello");
    expect(host.tryUse(otherSvc)).toBeUndefined();

    const notFound = expectZeroError(
      () => host.use(otherSvc),
      "SERVICE_NOT_FOUND",
    );
    expect(notFound.message).toContain(
      "another ServiceDefinition with the same id",
    );
    expect(notFound.message).toContain('plugin "core"');
    expectZeroError(() => host.use(null as never), "INVALID_ARGUMENT");
    expectZeroError(
      () => host.tryUse(defineService(" bad ")),
      "INVALID_ARGUMENT",
    );

    await host.shutdown();
  });

  test("mounts, hot-swaps by id after unmount, preserves duplicate-hook LIFO, and revokes MountContext", async () => {
    const log: string[] = [];
    const svc = defineService<string>("core:greeting");
    const host = createHost();

    await host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(svc, { create: () => "hi" });
      }),
    ]);

    let leakedCtx: MountContext | undefined;
    const sharedHook = () => {
      log.push("shared");
    };

    const pV1 = defineDynamicPlugin("feature", (ctx) => {
      leakedCtx = ctx;
      expect(ctx.use(svc)).toBe("hi");
      expect(ctx.tryUse(defineService<number>("core:none"))).toBeUndefined();
      // Host.use is allowed during running sync callbacks.
      expect(host.use(svc)).toBe("hi");
      ctx.onDispose(sharedHook);
      ctx.onDispose(() => log.push("middle"));
      ctx.onDispose(sharedHook);
    });

    host.mount(pV1);
    const snap = host.mountedPlugins();
    expect(snap).toEqual([pV1]);
    expect(Object.isFrozen(snap)).toBe(true);

    // MountContext is revoked immediately after mount returns.
    expectZeroError(() => leakedCtx!.use(svc), "CONTEXT_REVOKED");
    expectZeroError(() => leakedCtx!.tryUse(svc), "CONTEXT_REVOKED");
    expectZeroError(() => leakedCtx!.onDispose(() => {}), "CONTEXT_REVOKED");

    // Duplicate ref, duplicate dynamic id, and duplicate static id are all rejected.
    expectZeroError(() => host.mount(pV1), "DUPLICATE_PLUGIN");
    const pV2 = defineDynamicPlugin("feature", () => {
      log.push("v2:mounted");
    });
    expectZeroError(() => host.mount(pV2), "DUPLICATE_PLUGIN");
    expectZeroError(
      () => host.mount(defineDynamicPlugin("core", () => {})),
      "DUPLICATE_PLUGIN",
    );

    // Unmounting a different object reference with the same id returns false without touching pV1.
    expect(host.unmount(pV2)).toBe(false);
    expect(host.mountedPlugins()).toEqual([pV1]);

    // Unmounting pV1 removes it before hooks run and executes repeated hooks in LIFO order.
    expect(host.unmount(pV1)).toBe(true);
    expect(host.unmount(pV1)).toBe(false);
    expect(log).toEqual(["shared", "middle", "shared"]);
    expect(host.mountedPlugins()).toEqual([]);

    // Now the id is free for hot-swapping to pV2.
    host.mount(pV2);
    expect(log.at(-1)).toBe("v2:mounted");
    expect(host.mountedPlugins()).toEqual([pV2]);

    await host.shutdown();
  });

  test("validates dynamic plugins, rejects thenables, and rolls back failed mount cleanly", async () => {
    const host = createHost();
    await host.boot([]);

    expectZeroError(
      () =>
        host.mount(
          defineStaticPlugin(
            "s",
            () => {},
          ) as unknown as DynamicPluginDefinition,
        ),
      "INVALID_ARGUMENT",
    );
    expectZeroError(
      () => host.mount(defineDynamicPlugin("", () => {})),
      "INVALID_ARGUMENT",
    );
    expectZeroError(
      () => host.unmount(null as unknown as DynamicPluginDefinition),
      "INVALID_ARGUMENT",
    );

    const events: string[] = [];
    const primary = new Error("mount failed");
    const failing = defineDynamicPlugin("failing", (ctx) => {
      ctx.onDispose(() => events.push("d1"));
      ctx.onDispose(() => events.push("d2"));
      throw primary;
    });

    try {
      host.mount(failing);
      throw new Error("Expected throw");
    } catch (error) {
      expect(error).toBe(primary);
    }
    expect(events).toEqual(["d2", "d1"]);
    expect(host.mountedPlugins()).toEqual([]);

    // Async mount returns Promise -> rejected as ASYNC_NOT_SUPPORTED and rolled back.
    const asyncEvents: string[] = [];
    const asyncPlugin = defineDynamicPlugin("async-dyn", (async (
      ctx: MountContext,
    ) => {
      ctx.onDispose(() => asyncEvents.push("async:cleanup"));
      throw new Error("unhandled guard");
    }) as unknown as (ctx: MountContext) => void);
    expectZeroError(() => host.mount(asyncPlugin), "ASYNC_NOT_SUPPORTED");
    expect(asyncEvents).toEqual(["async:cleanup"]);
    expect(host.mountedPlugins()).toEqual([]);

    // Mount failure + rollback dispose failure -> ROLLBACK_FAILED.
    const disposeBoom = new Error("dispose boom");
    const bothFail = defineDynamicPlugin("both", (ctx) => {
      ctx.onDispose(() => {
        throw disposeBoom;
      });
      throw primary;
    });
    const rollbackErr = expectZeroError(
      () => host.mount(bothFail),
      "ROLLBACK_FAILED",
    );
    expect(rollbackErr.cause).toBe(primary);
    expect(rollbackErr.details?.failures).toEqual([
      { stage: "dynamic", pluginId: "both", hookIndex: 0, error: disposeBoom },
    ]);

    // Non-function onDispose hook rejected immediately.
    const badHook = defineDynamicPlugin("bad-hook", (ctx) => {
      ctx.onDispose(123 as never);
    });
    expectZeroError(() => host.mount(badHook), "INVALID_ARGUMENT");

    await host.shutdown();
  });

  test("mountAll pre-validates with zero side effects and atomically rolls back on mid-batch failure", async () => {
    const host = createHost();
    await host.boot([]);

    expectZeroError(
      () =>
        host.mountAll("bad" as unknown as readonly DynamicPluginDefinition[]),
      "INVALID_ARGUMENT",
    );
    host.mountAll([]);
    expect(host.mountedPlugins()).toEqual([]);

    // Preflight rejects duplicate inside batch before mounting first plugin.
    let firstMounted = false;
    const p1 = defineDynamicPlugin("p1", () => {
      firstMounted = true;
    });
    const p1DupId = defineDynamicPlugin("p1", () => {});
    expectZeroError(() => host.mountAll([p1, p1DupId]), "DUPLICATE_PLUGIN");
    expect(firstMounted).toBe(false);

    // Mid-batch visibility + atomic reverse rollback.
    const trace: string[] = [];
    let midBatchVisible: readonly DynamicPluginDefinition[] = [];
    const a = defineDynamicPlugin("a", (ctx) => {
      trace.push("a:mount");
      ctx.onDispose(() => trace.push("a:dispose"));
    });
    const b = defineDynamicPlugin("b", (ctx) => {
      trace.push("b:mount");
      midBatchVisible = host.mountedPlugins();
      ctx.onDispose(() => trace.push("b:dispose"));
    });
    const cFail = new Error("c boom");
    const c = defineDynamicPlugin("c", (ctx) => {
      trace.push("c:mount");
      ctx.onDispose(() => trace.push("c:dispose"));
      throw cFail;
    });

    try {
      host.mountAll([a, b, c]);
      throw new Error("Expected throw");
    } catch (error) {
      expect(error).toBe(cFail);
    }

    expect(midBatchVisible).toEqual([a]);
    expect(trace).toEqual([
      "a:mount",
      "b:mount",
      "c:mount",
      "c:dispose",
      "b:dispose",
      "a:dispose",
    ]);
    expect(host.mountedPlugins()).toEqual([]);

    // All rolled-back plugin ids are free to mount again.
    host.mountAll([a, b]);
    expect(host.mountedPlugins()).toEqual([a, b]);
    await host.shutdown();
  });

  test("blocks synchronous re-entrancy during mount and unmount callbacks", async () => {
    const host = createHost();
    await host.boot([]);

    const other = defineDynamicPlugin("other", () => {});
    const reentrantMount = defineDynamicPlugin("reentrant-mount", () => {
      expectZeroError(() => host.mount(other), "REENTRANT_OPERATION");
      expectZeroError(() => host.mountAll([]), "REENTRANT_OPERATION");
      expectZeroError(() => host.unmount(other), "REENTRANT_OPERATION");
    });
    host.mount(reentrantMount);

    let shutdownRejection: unknown;
    const reentrantUnmount = defineDynamicPlugin("reentrant-unmount", (ctx) => {
      ctx.onDispose(() => {
        expect(host.mountedPlugins()).toEqual([reentrantMount]);
        expectZeroError(() => host.mount(other), "REENTRANT_OPERATION");
        expectZeroError(
          () => host.unmount(reentrantMount),
          "REENTRANT_OPERATION",
        );
        // shutdown() returns a rejected Promise rather than throwing synchronously.
        void host.shutdown().catch((err) => {
          shutdownRejection = err;
        });
      });
    });

    host.mount(reentrantUnmount);
    expect(host.unmount(reentrantUnmount)).toBe(true);
    await Promise.resolve();
    expect(shutdownRejection).toBeInstanceOf(ZeroError);
    expect((shutdownRejection as ZeroError).code).toBe("REENTRANT_OPERATION");

    await host.shutdown();
  });

  test("unmount snapshots mutable plugin ids and aggregates sync dispose + thenable errors", async () => {
    const host = createHost();
    await host.boot([]);

    const err1 = new Error("hook 1");
    const ran: string[] = [];
    const mutablePlugin: {
      id: string;
      kind: "dynamic";
      mount: (ctx: MountContext) => void;
    } = {
      id: "mut",
      kind: "dynamic",
      mount(ctx) {
        ctx.onDispose(() => {
          ran.push("ok-after-errors");
        });
        ctx.onDispose((() => Promise.resolve()) as unknown as () => void);
        ctx.onDispose(() => {
          ran.push("throws");
          throw err1;
        });
      },
    };

    host.mount(mutablePlugin);
    // Externally corrupting id/mount on a hand-crafted non-frozen object must not lock in the plugin
    // or corrupt snapshotted host id tracking during unmount.
    mutablePlugin.id = "";
    mutablePlugin.mount = null as unknown as (ctx: MountContext) => void;

    const disposeErr = expectZeroError(
      () => host.unmount(mutablePlugin),
      "DISPOSE_FAILED",
    );
    const failures = disposeErr.details?.failures ?? [];
    expect(disposeErr.message).toContain('unmount("mut")');
    expect(ran).toEqual(["throws", "ok-after-errors"]);
    expect(disposeErr.cause).toBe(err1);
    expect(failures.length).toBe(2);
    expect(failures[0]).toEqual({
      stage: "dynamic",
      pluginId: "mut",
      hookIndex: 2,
      error: err1,
    });
    expect(failures[1]!.stage).toBe("dynamic");
    expect(failures[1]!.pluginId).toBe("mut");
    expect(failures[1]!.hookIndex).toBe(1);
    expect((failures[1]!.error as ZeroError).code).toBe("ASYNC_NOT_SUPPORTED");
    expect(host.mountedPlugins()).toEqual([]);

    // Original snapshotted id "mut" was properly freed.
    host.mount(defineDynamicPlugin("mut", () => {}));
    await host.shutdown();
  });

  test("supports DisposeScope 3-step safe registration across static boot.run and dynamic mount", async () => {
    const commandsSvc =
      defineService<ScopedMap<string, string>>("cli:commands");
    const host = createHost();

    await host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(commandsSvc, { create: () => new ScopedMap() });
        boot.run("register-ping", {
          deps: { commands: commandsSvc },
          execute: (ctx) => {
            ctx.deps.commands.register(ctx, "ping", "static-ping");
          },
        });
      }),
    ]);

    const commands = host.use(commandsSvc);
    expect(commands.get("ping")).toBe("static-ping");

    // Dynamic plugin registers one valid key then collides on "ping":
    // rollback must remove "hello" and preserve static "ping".
    const colliding = defineDynamicPlugin("colliding", (ctx) => {
      const map = ctx.use(commandsSvc);
      map.register(ctx, "hello", "from-colliding");
      map.register(ctx, "ping", "hijack");
    });
    expect(() => host.mount(colliding)).toThrow(/already registered by "core"/);
    expect(commands.keys()).toEqual(["ping"]);
    expect(commands.get("ping")).toBe("static-ping");

    const okPlugin = defineDynamicPlugin("ok", (ctx) => {
      ctx.use(commandsSvc).register(ctx, "hello", "from-ok");
    });
    host.mount(okPlugin);
    expect(commands.keys()).toEqual(["ping", "hello"]);

    host.unmount(okPlugin);
    expect(commands.keys()).toEqual(["ping"]);

    await host.shutdown();
    expect(commands.keys()).toEqual([]);
  });

  test("mountAll aggregates rollback errors across failing and earlier plugins and snapshots getter mount once", async () => {
    const host = createHost();
    await host.boot([]);

    const primary = new Error("p2 mount boom");
    const p2DisposeErr = new Error("p2 rollback boom");
    const p1DisposeErr = new Error("p1 rollback boom");

    const p1 = defineDynamicPlugin("p1", (ctx) => {
      ctx.onDispose(() => {
        throw p1DisposeErr;
      });
    });
    const p2 = defineDynamicPlugin("p2", (ctx) => {
      ctx.onDispose(() => {
        throw p2DisposeErr;
      });
      throw primary;
    });

    const err = expectZeroError(
      () => host.mountAll([p1, p2]),
      "ROLLBACK_FAILED",
    );
    expect(err.cause).toBe(primary);
    expect(err.details?.failures).toEqual([
      { stage: "dynamic", pluginId: "p2", hookIndex: 0, error: p2DisposeErr },
      { stage: "dynamic", pluginId: "p1", hookIndex: 0, error: p1DisposeErr },
    ]);
    expect(host.mountedPlugins()).toEqual([]);

    // Getter-backed dynamic plugin only reads `mount` once.
    let mountReads = 0;
    let mounted = false;
    const getterDyn: DynamicPluginDefinition = {
      id: "getter-dyn",
      kind: "dynamic",
      get mount() {
        mountReads += 1;
        if (mountReads > 1) {
          return null as unknown as DynamicPluginDefinition["mount"];
        }
        return () => {
          mounted = true;
        };
      },
    };
    host.mount(getterDyn);
    expect(mounted).toBe(true);
    expect(mountReads).toBe(1);
    // Unmounting an already-mounted plugin must not re-read its `mount` getter.
    expect(host.unmount(getterDyn)).toBe(true);
    expect(mountReads).toBe(1);
    expect(host.mountedPlugins()).toEqual([]);

    await host.shutdown();
  });
});
