import assert from "node:assert/strict";
import {
  createHost,
  defineDynamicPlugin,
  defineService,
  defineStaticPlugin,
  ZeroError,
  type ZeroErrorCode,
} from "../../../src/index.ts";

async function expectRejectZeroError<C extends ZeroErrorCode>(
  promise: Promise<unknown>,
  code: C,
): Promise<ZeroError<C>> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ZeroError);
    assert.equal(error.code, code);
    return error as ZeroError<C>;
  }
  assert.fail(`Expected rejected Promise with ZeroError(${code})`);
}

async function verifyStaticTopology(): Promise<void> {
  const config = defineService<string>("runtime:config");
  const privateService = defineService<string>("runtime:private");
  const forgedPrivate = defineService<string>("runtime:private");
  const absent = defineService<number>("runtime:absent");
  const events: string[] = [];
  const host = createHost();

  await host.boot([
    defineStaticPlugin("consumer", (boot) => {
      boot.run("consume", {
        deps: { config },
        optDeps: { privateService, forgedPrivate, absent },
        execute: (ctx) => {
          events.push("consumer:execute");
          assert.equal(ctx.deps.config, "ready");
          assert.equal(ctx.optDeps.privateService, "secret");
          assert.equal(ctx.optDeps.forgedPrivate, undefined);
          assert.equal(ctx.optDeps.absent, undefined);
          assert.ok(Object.isFrozen(ctx.deps));
          assert.ok(Object.isFrozen(ctx.optDeps));
          ctx.onDispose(() => {
            events.push("consumer:dispose:0");
          });
          ctx.onDispose(() => {
            events.push("consumer:dispose:1");
          });
        },
      });
    }),
    defineStaticPlugin("config", (boot) => {
      boot.provide(config, {
        create: (ctx) => {
          events.push("config:create");
          ctx.onDispose(() => {
            events.push("config:dispose");
          });
          return "ready";
        },
      });
    }),
    defineStaticPlugin("private", (boot) => {
      boot.provide(privateService, {
        create: async (ctx) => {
          await Promise.resolve();
          events.push("private:create");
          ctx.onDispose(async () => {
            await Promise.resolve();
            events.push("private:dispose");
          });
          return "secret";
        },
      });
    }),
  ]);

  assert.deepEqual(events, [
    "config:create",
    "private:create",
    "consumer:execute",
  ]);
  assert.equal(host.phase(), "running");
  assert.equal(host.use(config), "ready");
  assert.equal(host.use(privateService), "secret");
  assert.equal(host.tryUse(forgedPrivate), undefined);
  assert.equal(host.tryUse(absent), undefined);

  await host.shutdown();
  assert.deepEqual(events, [
    "config:create",
    "private:create",
    "consumer:execute",
    "consumer:dispose:1",
    "consumer:dispose:0",
    "private:dispose",
    "config:dispose",
  ]);
  assert.equal(host.phase(), "stopped");
}

async function verifyPrivateServiceIsolation(): Promise<void> {
  const privateService = defineService<string>("runtime:required-private");
  const forgedPrivate = defineService<string>("runtime:required-private");
  let executions = 0;
  const host = createHost();

  const error = await expectRejectZeroError(
    host.boot([
      defineStaticPlugin("owner", (boot) => {
        boot.provide(privateService, {
          create: () => {
            executions++;
            return "secret";
          },
        });
      }),
      defineStaticPlugin("intruder", (boot) => {
        boot.run("steal", {
          deps: { privateService: forgedPrivate },
          execute: () => {
            executions++;
          },
        });
      }),
    ]),
    "MISSING_DEPENDENCY",
  );

  assert.equal(error.details?.sameIdProviderPluginId, "owner");
  assert.match(error.message, /another ServiceDefinition with the same id/);
  assert.equal(executions, 0);
  assert.equal(host.phase(), "stopped");
}

async function verifyDynamicLifecycleAndRollback(): Promise<void> {
  const host = createHost();
  await host.boot([]);
  const events: string[] = [];

  const single = defineDynamicPlugin("single", (ctx) => {
    events.push("single:mount");
    ctx.onDispose(() => events.push("single:dispose:0"));
    ctx.onDispose(() => events.push("single:dispose:1"));
  });
  host.mount(single);
  assert.deepEqual(host.mountedPlugins(), [single]);
  assert.equal(host.unmount(defineDynamicPlugin("single", () => {})), false);
  assert.equal(host.unmount(single), true);
  assert.equal(host.unmount(single), false);
  assert.deepEqual(events, [
    "single:mount",
    "single:dispose:1",
    "single:dispose:0",
  ]);

  const mountFailure = new Error("mount failed");
  const failing = defineDynamicPlugin("failing", (ctx) => {
    events.push("failing:mount");
    ctx.onDispose(() => events.push("failing:dispose:0"));
    ctx.onDispose(() => events.push("failing:dispose:1"));
    throw mountFailure;
  });
  assert.throws(
    () => host.mount(failing),
    (error: unknown) => {
      assert.equal(error, mountFailure);
      return true;
    },
  );
  assert.deepEqual(host.mountedPlugins(), []);
  assert.deepEqual(events.slice(-3), [
    "failing:mount",
    "failing:dispose:1",
    "failing:dispose:0",
  ]);

  events.length = 0;
  const batchFailure = new Error("batch failed");
  const a = defineDynamicPlugin("a", (ctx) => {
    events.push("a:mount");
    ctx.onDispose(() => events.push("a:dispose"));
  });
  const b = defineDynamicPlugin("b", (ctx) => {
    events.push("b:mount");
    ctx.onDispose(() => events.push("b:dispose"));
  });
  const c = defineDynamicPlugin("c", (ctx) => {
    events.push("c:mount");
    ctx.onDispose(() => events.push("c:dispose"));
    throw batchFailure;
  });
  assert.throws(
    () => host.mountAll([a, b, c]),
    (error: unknown) => {
      assert.equal(error, batchFailure);
      return true;
    },
  );
  assert.deepEqual(events, [
    "a:mount",
    "b:mount",
    "c:mount",
    "c:dispose",
    "b:dispose",
    "a:dispose",
  ]);
  assert.deepEqual(host.mountedPlugins(), []);

  events.length = 0;
  host.mountAll([a, b]);
  assert.deepEqual(host.mountedPlugins(), [a, b]);
  assert.equal(host.unmount(b), true);
  assert.equal(host.unmount(a), true);
  assert.deepEqual(events, ["a:mount", "b:mount", "b:dispose", "a:dispose"]);
  assert.equal(host.phase(), "running");
  await host.shutdown();
}

async function verifyConcurrentShutdown(): Promise<void> {
  const host = createHost();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let nested: Promise<void> | undefined;

  await host.boot([
    defineStaticPlugin("gated", (boot) => {
      boot.run("gated-dispose", {
        execute: (ctx) => {
          ctx.onDispose(async () => {
            nested = host.shutdown();
            await gate;
          });
        },
      });
    }),
  ]);

  const first = host.shutdown();
  const second = host.shutdown();
  assert.equal(host.phase(), "shutting_down");
  assert.strictEqual(second, first);
  assert.strictEqual(nested, first);
  release();
  await Promise.all([first, second]);
  assert.equal(host.phase(), "stopped");
  await host.shutdown();
}

async function verifyRollbackFailureAggregation(): Promise<void> {
  const host = createHost();
  const primary = new Error("boot failed");
  const cleanup0 = new Error("cleanup 0 failed");
  const cleanup1 = new Error("cleanup 1 failed");
  const events: string[] = [];

  const error = await expectRejectZeroError(
    host.boot([
      defineStaticPlugin("rollback", (boot) => {
        boot.run("started", {
          execute: (ctx) => {
            ctx.onDispose(() => {
              events.push("dispose:0");
              throw cleanup0;
            });
            ctx.onDispose(() => {
              events.push("dispose:1");
              throw cleanup1;
            });
          },
        });
        boot.run("failure", {
          execute: () => {
            throw primary;
          },
        });
      }),
    ]),
    "ROLLBACK_FAILED",
  );

  assert.equal(error.cause, primary);
  assert.equal(error.details?.operation, "boot()");
  assert.ok(Object.isFrozen(error.details));
  assert.ok(Object.isFrozen(error.details?.failures));
  assert.deepEqual(
    error.details?.failures.map((failure) => ({
      hookIndex: failure.hookIndex,
      error: failure.error,
    })),
    [
      { hookIndex: 1, error: cleanup1 },
      { hookIndex: 0, error: cleanup0 },
    ],
  );
  assert.deepEqual(events, ["dispose:1", "dispose:0"]);
  assert.equal(host.phase(), "stopped");
}

async function verifyDisposeFailureAggregation(): Promise<void> {
  const host = createHost();
  const dynamicFailure = new Error("dynamic cleanup failed");
  const staticFailure0 = new Error("static cleanup 0 failed");
  const staticFailure1 = new Error("static cleanup 1 failed");
  const events: string[] = [];

  await host.boot([
    defineStaticPlugin("dispose", (boot) => {
      boot.run("static", {
        execute: (ctx) => {
          ctx.onDispose(() => {
            events.push("static:0");
            throw staticFailure0;
          });
          ctx.onDispose(async () => {
            await Promise.resolve();
            events.push("static:1");
            throw staticFailure1;
          });
        },
      });
    }),
  ]);
  host.mount(
    defineDynamicPlugin("dynamic", (ctx) => {
      ctx.onDispose(() => events.push("dynamic:0"));
      ctx.onDispose(() => {
        events.push("dynamic:1");
        throw dynamicFailure;
      });
    }),
  );

  const first = host.shutdown();
  const second = host.shutdown();
  assert.strictEqual(second, first);
  const error = await expectRejectZeroError(first, "DISPOSE_FAILED");
  assert.equal(error.cause, dynamicFailure);
  assert.equal(error.details?.operation, "shutdown()");
  assert.ok(Object.isFrozen(error.details));
  assert.ok(Object.isFrozen(error.details?.failures));
  assert.deepEqual(
    error.details?.failures.map((failure) => ({
      stage: failure.stage,
      hookIndex: failure.hookIndex,
      error: failure.error,
    })),
    [
      { stage: "dynamic", hookIndex: 1, error: dynamicFailure },
      { stage: "static", hookIndex: 1, error: staticFailure1 },
      { stage: "static", hookIndex: 0, error: staticFailure0 },
    ],
  );
  assert.deepEqual(events, ["dynamic:1", "dynamic:0", "static:1", "static:0"]);
  assert.equal(host.phase(), "stopped");
  assert.strictEqual(
    await expectRejectZeroError(second, "DISPOSE_FAILED"),
    error,
  );
  await host.shutdown();
}

async function main(): Promise<void> {
  await verifyStaticTopology();
  await verifyPrivateServiceIsolation();
  await verifyDynamicLifecycleAndRollback();
  await verifyConcurrentShutdown();
  await verifyRollbackFailureAggregation();
  await verifyDisposeFailureAggregation();
  console.log("Cross-runtime smoke verification passed.");
}

await main();
