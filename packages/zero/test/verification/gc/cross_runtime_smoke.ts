import { testPlugin, testExtension } from "../../fixtures.ts";
import assert from "node:assert/strict";
import {
  createHost,
  defineService,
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
    testPlugin("consumer", (boot) => {
      boot.task("consume", {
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
    testPlugin("config", (boot) => {
      boot.service(config, {
        create: (ctx) => {
          events.push("config:create");
          ctx.onDispose(() => {
            events.push("config:dispose");
          });
          return "ready";
        },
      });
    }),
    testPlugin("private", (boot) => {
      boot.service(privateService, {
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
  assert.equal(host.phase(), "booted");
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
      testPlugin("owner", (boot) => {
        boot.service(privateService, {
          create: () => {
            executions++;
            return "secret";
          },
        });
      }),
      testPlugin("intruder", (boot) => {
        boot.task("steal", {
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

  const single = testExtension("single", (ctx) => {
    events.push("single:mount");
    ctx.onDispose(() => events.push("single:dispose:0"));
    ctx.onDispose(() => events.push("single:dispose:1"));
  });
  assert.equal(host.mount(single), undefined);
  assert.deepEqual(
    host
      .inspect()
      .plugins.filter((p) => p.mounted)
      .map((p) => p.pluginId),
    [single.id],
  );
  assert.equal(host.unmount("missing"), false);
  assert.equal(host.unmount(single.id), true);
  assert.equal(host.unmount(single.id), false);
  assert.deepEqual(events, [
    "single:mount",
    "single:dispose:1",
    "single:dispose:0",
  ]);

  const mountFailure = new Error("mount failed");
  const failing = testExtension("failing", (ctx) => {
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
  assert.deepEqual(
    host
      .inspect()
      .plugins.filter((p) => p.mounted)
      .map((p) => p.pluginId),
    [],
  );
  assert.deepEqual(events.slice(-3), [
    "failing:mount",
    "failing:dispose:1",
    "failing:dispose:0",
  ]);

  events.length = 0;
  const batchFailure = new Error("batch failed");
  const a = testExtension("a", (ctx) => {
    events.push("a:mount");
    ctx.onDispose(() => events.push("a:dispose"));
  });
  const b = testExtension("b", (ctx) => {
    events.push("b:mount");
    ctx.onDispose(() => events.push("b:dispose"));
  });
  const c = testExtension("c", (ctx) => {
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
  assert.deepEqual(
    host
      .inspect()
      .plugins.filter((p) => p.mounted)
      .map((p) => p.pluginId),
    [],
  );

  events.length = 0;
  assert.equal(host.mountAll([a, b]), undefined);
  assert.deepEqual(
    host
      .inspect()
      .plugins.filter((p) => p.mounted)
      .map((p) => p.pluginId),
    [a.id, b.id],
  );
  assert.equal(host.unmount(b.id), true);
  assert.equal(host.unmount(a.id), true);
  assert.deepEqual(events, ["a:mount", "b:mount", "b:dispose", "a:dispose"]);
  assert.equal(host.phase(), "booted");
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
    testPlugin("gated", (boot) => {
      boot.task("gated-dispose", {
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
      testPlugin("rollback", (boot) => {
        boot.task("started", {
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
        boot.task("failure", {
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
  const dynamicFailure = new Error("extension cleanup failed");
  const staticFailure0 = new Error("unit cleanup 0 failed");
  const staticFailure1 = new Error("unit cleanup 1 failed");
  const events: string[] = [];

  await host.boot([
    testPlugin("dispose", (boot) => {
      boot.task("static", {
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
    testExtension("dynamic", (ctx) => {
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
      { stage: "unmount", hookIndex: 1, error: dynamicFailure },
      { stage: "dispose", hookIndex: 1, error: staticFailure1 },
      { stage: "dispose", hookIndex: 0, error: staticFailure0 },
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

async function verifyStartStopAndAbortSignal(): Promise<void> {
  const host = createHost();
  const events: string[] = [];
  const dbSvc = defineService<string>("runtime:db");
  const ingressSvc = defineService<string>("runtime:ingress");

  await host.boot([
    testPlugin("core", (boot) => {
      boot.service(dbSvc, {
        create: (ctx) => {
          ctx.onDispose(() => {
            events.push("dispose:db");
          });
          return "db";
        },
      });
      boot.service(ingressSvc, {
        deps: { db: dbSvc },
        create: (ctx) => {
          ctx.onStart(async (signal) => {
            assert.equal(signal.aborted, false);
            await Promise.resolve();
            events.push("start:ingress");
          });
          ctx.onStop(async (signal) => {
            events.push(`stop:ingress:aborted=${signal.aborted}`);
            await Promise.resolve();
          });
          return "ingress";
        },
      });
    }),
  ]);
  assert.equal(host.phase(), "booted");

  host.mount(
    testExtension("dyn", (ctx) => {
      events.push("mount:dyn");
      ctx.onDispose(() => {
        events.push("unmount:dyn");
      });
    }),
  );

  const startAc = new AbortController();
  await host.start({ signal: startAc.signal });
  assert.equal(host.phase(), "running");

  const stopAc = new AbortController();
  stopAc.abort();
  await host.shutdown({ signal: stopAc.signal });
  assert.equal(host.phase(), "stopped");
  assert.deepEqual(events, [
    "mount:dyn",
    "start:ingress",
    "stop:ingress:aborted=true",
    "unmount:dyn",
    "dispose:db",
  ]);
}

async function verifyUnifiedBoot(): Promise<void> {
  const host = createHost();
  const token = defineService<number>("value");
  const log: string[] = [];
  const ext = testExtension("removable", (ctx) => {
    log.push(String(ctx.use(token)));
    ctx.onDispose(() => log.push("detached"));
  });
  const result = await host.boot([
    ext,
    testPlugin("core", (r) => {
      r.service(token, { create: () => 42 });
      r.task("read", {
        deps: { token },
        execute(ctx) {
          log.push("task:" + ctx.deps.token);
          ctx.onDispose(() => {
            log.push("disposed");
          });
        },
      });
      r.ext((ctx) => {
        log.push("mounted");
        ctx.onDispose(() => log.push("unmounted"));
      });
    }),
  ]);
  assert.equal(result, undefined);
  assert.throws(() => host.unmount("core"), {
    code: "PLUGIN_NOT_REMOVABLE",
    details: { pluginId: "core", operation: "unmount" },
  });
  assert.equal(host.use(token), 42);
  assert.equal(host.unmount(ext.id), true);
  assert.equal(host.unmount(ext.id), false);
  host.mount(ext);
  assert.equal(host.unmount(ext.id), true);
  await host.shutdown();
  assert.deepEqual(log, [
    "task:42",
    "42",
    "mounted",
    "detached",
    "42",
    "detached",
    "unmounted",
    "disposed",
  ]);
}

async function main(): Promise<void> {
  await verifyStaticTopology();
  await verifyPrivateServiceIsolation();
  await verifyDynamicLifecycleAndRollback();
  await verifyConcurrentShutdown();
  await verifyRollbackFailureAggregation();
  await verifyDisposeFailureAggregation();
  await verifyStartStopAndAbortSignal();
  await verifyUnifiedBoot();
  console.log("Cross-runtime smoke verification passed.");
}

await main();
