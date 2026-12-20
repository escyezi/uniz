import { describe, expect, test } from "bun:test";
import {
  type BootContext,
  type BootRegisterContext,
  createHost,
  defineDynamicPlugin,
  defineService,
  defineStaticPlugin,
  type Host,
  type MountContext,
} from "../../../src/index.ts";
import { expectZeroError } from "../../layer1/test_helpers.ts";

interface TrackedRef {
  readonly label: string;
  readonly ref: WeakRef<object>;
}

const MIB = 1024 * 1024;
const MAX_HEAP_GROWTH = 8 * MIB;

function track(label: string, value: object): TrackedRef {
  return { label, ref: new WeakRef(value) };
}

function aliveLabels(refs: readonly TrackedRef[]): string[] {
  return refs
    .filter(({ ref }) => ref.deref() !== undefined)
    .map(({ label }) => label);
}

async function collectGarbage(): Promise<void> {
  Bun.gc(true);
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

async function expectCollected(
  refs: readonly TrackedRef[],
  retainedControl: object,
): Promise<void> {
  const controlRef = new WeakRef(retainedControl);
  for (let attempt = 0; attempt < 12; attempt++) {
    await collectGarbage();
    if (aliveLabels(refs).length === 0) {
      expect(controlRef.deref()).toBe(retainedControl);
      return;
    }
  }
  expect(controlRef.deref()).toBe(retainedControl);
  expect(aliveLabels(refs)).toEqual([]);
}

async function exerciseShutdown(host: Host): Promise<TrackedRef[]> {
  const refs: TrackedRef[] = [];
  const service = defineService<{ readonly payload: Uint8Array }>(
    "gc:shutdown-service",
  );
  let staticStartCount = 0;
  let staticStopCount = 0;
  let staticDisposeCount = 0;
  const staticPlugin = defineStaticPlugin("gc:shutdown-static", (boot) => {
    boot.provide(service, {
      create: (ctx) => {
        const value = { payload: new Uint8Array(MIB) };
        const startHook = (): void => {
          staticStartCount++;
          void value.payload.byteLength;
        };
        const stopHook = (): void => {
          staticStopCount++;
          void value.payload.byteLength;
        };
        const hook = (): void => {
          staticDisposeCount++;
          void value.payload.byteLength;
        };
        refs.push(track("shutdown service", value));
        refs.push(track("shutdown start hook", startHook));
        refs.push(track("shutdown stop hook", stopHook));
        refs.push(track("shutdown static hook", hook));
        ctx.onStart(startHook);
        ctx.onStop(stopHook);
        ctx.onDispose(hook);
        return value;
      },
    });
  });
  const dynamic = defineDynamicPlugin("gc:shutdown-dynamic", (ctx) => {
    const payload = new Uint8Array(MIB);
    const hook = (): void => {
      void payload.byteLength;
    };
    refs.push(track("shutdown dynamic hook", hook));
    ctx.onDispose(hook);
  });
  refs.push(track("shutdown dynamic plugin", dynamic));

  await host.boot([staticPlugin]);
  host.mount(dynamic);
  await host.start();
  expect(staticStartCount).toBe(1);
  const stopAc = new AbortController();
  refs.push(track("shutdown stop signal", stopAc.signal));
  await host.shutdown({ signal: stopAc.signal });
  expect(staticStopCount).toBe(1);
  expect(staticDisposeCount).toBe(1);
  return refs;
}

async function exerciseBootRollback(
  host: Host,
  primary: Error,
  onRollback: () => void,
): Promise<TrackedRef[]> {
  const refs: TrackedRef[] = [];
  const service = defineService<{ readonly payload: Uint8Array }>(
    "gc:rollback-service",
  );
  const started = defineStaticPlugin("gc:rollback-started", (boot) => {
    boot.provide(service, {
      create: (ctx) => {
        const value = { payload: new Uint8Array(MIB) };
        const startHook = (): void => {
          void value.payload.byteLength;
        };
        const stopHook = (): void => {
          void value.payload.byteLength;
        };
        const hook = (): void => {
          onRollback();
          void value.payload.byteLength;
        };
        refs.push(track("rollback service", value));
        refs.push(track("rollback start hook", startHook));
        refs.push(track("rollback stop hook", stopHook));
        refs.push(track("rollback static hook", hook));
        ctx.onStart(startHook);
        ctx.onStop(stopHook);
        ctx.onDispose(hook);
        return value;
      },
    });
  });
  const failing = defineStaticPlugin("gc:rollback-failing", (boot) => {
    boot.run("fail", {
      deps: { service },
      execute: () => {
        throw primary;
      },
    });
  });

  await expect(host.boot([started, failing])).rejects.toBe(primary);
  return refs;
}

function runHotSwapCycle(
  host: Host,
  index: number,
  primary: Error,
  refs: TrackedRef[],
): void {
  const payload = new Uint8Array(64 * 1024);
  const hook = (): void => {
    void payload.byteLength;
  };
  const shouldFail = index % 5 === 0;
  const plugin = defineDynamicPlugin("gc:hot-swap", (ctx) => {
    ctx.onDispose(hook);
    if (shouldFail) throw primary;
  });
  if (index % 500 === 0) {
    refs.push(track(`hot-swap plugin ${index}`, plugin));
    refs.push(track(`hot-swap hook ${index}`, hook));
    refs.push(track(`hot-swap payload ${index}`, payload));
  }

  if (shouldFail) {
    let failure: unknown;
    try {
      host.mount(plugin);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBe(primary);
    return;
  }
  host.mount(plugin);
  expect(host.unmount(plugin)).toBe(true);
}

function runLaterDynamicCycle(
  host: Host,
  index: number,
  refs: TrackedRef[],
): void {
  const payload = new Uint8Array(64 * 1024);
  const hook = (): void => {
    void payload.byteLength;
  };
  const plugin = defineDynamicPlugin("gc:later-dynamic", (ctx) => {
    ctx.onDispose(hook);
  });
  refs.push(track(`later plugin ${index}`, plugin));
  refs.push(track(`later hook ${index}`, hook));
  refs.push(track(`later payload ${index}`, payload));
  host.mount(plugin);
  expect(host.unmount(plugin)).toBe(true);
}

function makeIndependentStartHook(
  onStarted: () => void,
  startRefs: TrackedRef[],
): () => void {
  const startPayload = new Uint8Array(MIB);
  const hook = (): void => {
    void startPayload.byteLength;
    onStarted();
  };
  startRefs.push(
    track("running start hook", hook),
    track("running start payload", startPayload),
  );
  return hook;
}

function makeIndependentStopHook(
  onStopped: () => void,
  stopRefs: TrackedRef[],
): () => void {
  const stopPayload = new Uint8Array(MIB);
  const hook = (): void => {
    void stopPayload.byteLength;
    onStopped();
  };
  stopRefs.push(
    track("stopped stop hook", hook),
    track("stopped stop payload", stopPayload),
  );
  return hook;
}

function makeIndependentDisposeHook(
  onDisposed: () => void,
  disposeRefs: TrackedRef[],
): () => void {
  const disposePayload = new Uint8Array(MIB);
  const hook = (): void => {
    void disposePayload.byteLength;
    onDisposed();
  };
  disposeRefs.push(
    track("stopped dispose hook", hook),
    track("stopped dispose payload", disposePayload),
  );
  return hook;
}

async function exerciseThreeStageReclamation(
  host: Host,
  onStarted: () => void,
  onStopped: () => void,
  onDisposed: () => void,
): Promise<{
  readonly bootedRefs: readonly TrackedRef[];
  readonly runningRefs: TrackedRef[];
  readonly stoppedRefs: TrackedRef[];
  readonly retainedRevokedBootCtx: BootContext;
  readonly service: ReturnType<typeof defineService<{ readonly ok: true }>>;
}> {
  const bootedRefs: TrackedRef[] = [];
  const runningRefs: TrackedRef[] = [];
  const stoppedRefs: TrackedRef[] = [];
  const service = defineService<{ readonly ok: true }>("gc:3stage-service");
  const absentOpt = defineService<unknown>("gc:3stage-absent-opt");
  const initPayload = new Uint8Array(MIB);
  const runPayload = new Uint8Array(MIB);
  const startHook = makeIndependentStartHook(onStarted, runningRefs);
  const stopHook = makeIndependentStopHook(onStopped, stoppedRefs);
  const disposeHook = makeIndependentDisposeHook(onDisposed, stoppedRefs);

  let retainedRevokedBootCtx!: BootContext;

  const create = (ctx: BootContext<unknown, { readonly absent?: unknown }>) => {
    void initPayload.byteLength;
    retainedRevokedBootCtx = ctx as BootContext;
    ctx.onStart(startHook);
    ctx.onStop(stopHook);
    ctx.onDispose(disposeHook);
    return { ok: true as const };
  };
  const execute = (): void => {
    void runPayload.byteLength;
  };
  const plugin = defineStaticPlugin("gc:3stage-static", (boot) => {
    boot.provide(service, {
      optDeps: { absent: absentOpt },
      create,
    });
    boot.run("gc:init-task", {
      deps: { service },
      optDeps: { absent: absentOpt },
      execute,
    });
  });

  bootedRefs.push(
    track("booted static plugin", plugin),
    track("booted absent optDep token", absentOpt),
    track("booted create closure", create),
    track("booted create init payload", initPayload),
    track("booted execute closure", execute),
    track("booted execute payload", runPayload),
  );

  await host.boot([plugin]);
  return {
    bootedRefs,
    runningRefs,
    stoppedRefs,
    retainedRevokedBootCtx,
    service,
  };
}

async function callStartWithTrackedSignal(
  host: Host,
  runningRefs: TrackedRef[],
): Promise<void> {
  const startAc = new AbortController();
  const startOptions = { signal: startAc.signal };
  runningRefs.push(
    track("running start options", startOptions),
    track("running start AbortController", startAc),
    track("running start signal", startAc.signal),
  );
  await host.start(startOptions);
}

async function callShutdownWithTrackedSignal(
  host: Host,
  stoppedRefs: TrackedRef[],
): Promise<void> {
  const stopAc = new AbortController();
  const stopOptions = { signal: stopAc.signal };
  stoppedRefs.push(
    track("stopped shutdown options", stopOptions),
    track("stopped shutdown signal", stopAc.signal),
  );
  await host.shutdown(stopOptions);
}

async function exerciseBootedSkipStartShutdown(
  host: Host,
): Promise<TrackedRef[]> {
  const refs: TrackedRef[] = [];
  const startPayload = new Uint8Array(MIB);
  const stopPayload = new Uint8Array(MIB);
  const startHook = (): void => {
    void startPayload.byteLength;
  };
  const stopHook = (): void => {
    void stopPayload.byteLength;
  };
  refs.push(
    track("skipped start hook", startHook),
    track("skipped start payload", startPayload),
    track("skipped stop hook", stopHook),
    track("skipped stop payload", stopPayload),
  );
  await host.boot([
    defineStaticPlugin("gc:skip-start", (boot) => {
      boot.run("unused", {
        execute: (ctx) => {
          ctx.onStart(startHook);
          ctx.onStop(stopHook);
        },
      });
    }),
  ]);
  await host.shutdown();
  return refs;
}

async function exerciseFailedRegisterWithRetainedBootContext(
  host: Host,
  registerBoom: Error,
): Promise<{
  readonly refs: readonly TrackedRef[];
  readonly retainedBootCtx: BootRegisterContext;
}> {
  const refs: TrackedRef[] = [];
  const svc = defineService<string>("gc:failed-register-svc");
  const factoryPayload = new Uint8Array(MIB);
  const taskPayload = new Uint8Array(MIB);
  const create = (): string => {
    void factoryPayload.byteLength;
    return "val";
  };
  const execute = (): void => {
    void taskPayload.byteLength;
  };
  let retainedBootCtx!: BootRegisterContext;

  const first = defineStaticPlugin("gc:reg-first", (boot) => {
    retainedBootCtx = boot;
    boot.provide(svc, { create });
    boot.run("task", { execute });
  });
  const second = defineStaticPlugin("gc:reg-second", () => {
    throw registerBoom;
  });

  refs.push(
    track("failed-reg service token", svc),
    track("failed-reg create closure", create),
    track("failed-reg factory payload", factoryPayload),
    track("failed-reg execute closure", execute),
    track("failed-reg task payload", taskPayload),
  );

  await expect(host.boot([first, second])).rejects.toBe(registerBoom);
  return { refs, retainedBootCtx };
}

function mountAndUnmountWithRetainedMountContext(host: Host): {
  readonly refs: readonly TrackedRef[];
  readonly retainedMountCtx: MountContext;
} {
  const refs: TrackedRef[] = [];
  const ownPayload = new Uint8Array(MIB);
  const ownHook = (): void => {
    void ownPayload.byteLength;
  };
  let retainedMountCtx!: MountContext;
  const plugin = defineDynamicPlugin("gc:retained-own-mount", (ctx) => {
    retainedMountCtx = ctx;
    ctx.onDispose(ownHook);
  });
  refs.push(
    track("retained-mount own plugin", plugin),
    track("retained-mount own dispose hook", ownHook),
    track("retained-mount own payload", ownPayload),
  );
  host.mount(plugin);
  expect(host.unmount(plugin)).toBe(true);
  return { refs, retainedMountCtx };
}

describe("layer1 GC strong-reference release", () => {
  test("reclaims references across three lifecycle stages (booted -> running -> stopped) even with retained revoked BootContext", async () => {
    for (const observed of [false, true]) {
      const counters = { started: 0, stopped: 0, disposed: 0 };
      let eventCount = 0;
      const host = observed
        ? createHost({
            onEvent: () => {
              eventCount += 1;
            },
          })
        : createHost();
      const retainedControl = { retained: true };
      const {
        bootedRefs,
        runningRefs,
        stoppedRefs,
        retainedRevokedBootCtx,
        service,
      } = await exerciseThreeStageReclamation(
        host,
        () => {
          counters.started += 1;
        },
        () => {
          counters.stopped += 1;
        },
        () => {
          counters.disposed += 1;
        },
      );

      // Stage 1 ("booted"): BootUnit closures, init payloads, and unprovided optDep tokens are already reclaimed.
      expect(host.phase()).toBe("booted");
      expectZeroError(
        () => retainedRevokedBootCtx.onStart(() => {}),
        "CONTEXT_REVOKED",
      );
      expectZeroError(
        () => retainedRevokedBootCtx.onStop(() => {}),
        "CONTEXT_REVOKED",
      );
      expectZeroError(
        () => retainedRevokedBootCtx.onDispose(() => {}),
        "CONTEXT_REVOKED",
      );
      await expectCollected(bootedRefs, retainedControl);
      expect(host.use(service)).toEqual({ ok: true });
      expect(host.inspect()).toEqual({
        phase: "booted",
        staticPlugins: ["gc:3stage-static"],
        services: [
          { serviceId: "gc:3stage-service", pluginId: "gc:3stage-static" },
        ],
        dynamicPlugins: [],
      });

      // Stage 2 ("running"): onStart hooks, start(options), and start AbortController are reclaimed,
      // even though retainedRevokedBootCtx is STILL held by the caller!
      await callStartWithTrackedSignal(host, runningRefs);
      expect(host.phase()).toBe("running");
      expect(counters.started).toBe(1);
      await expectCollected(runningRefs, retainedControl);
      expect(counters.stopped).toBe(0);
      expect(counters.disposed).toBe(0);

      // Stage 3 ("stopped"): onStop, stopSignal, onDispose hooks are all reclaimed,
      // still with retainedRevokedBootCtx held alive!
      await callShutdownWithTrackedSignal(host, stoppedRefs);
      expect(host.phase()).toBe("stopped");
      expect(counters.stopped).toBe(1);
      expect(counters.disposed).toBe(1);
      await expectCollected(stoppedRefs, retainedControl);
      expect(retainedRevokedBootCtx.id).toBe("gc:3stage-static");
      if (observed) {
        expect(eventCount).toBeGreaterThan(0);
      }
    }
  });

  test("releases unused onStart/onStop closures when shutting down directly from booted without start()", async () => {
    const host = createHost();
    const retainedControl = { retained: true };
    const refs = await exerciseBootedSkipStartShutdown(host);
    expect(host.phase()).toBe("stopped");
    await expectCollected(refs, retainedControl);
  });

  test("releases static services, hooks, and dynamic plugins after shutdown", async () => {
    const host = createHost();
    const retainedControl = { retained: true };
    const refs = await exerciseShutdown(host);

    await expectCollected(refs, retainedControl);
    expect(host.phase()).toBe("stopped");
    expect(host.inspect().services).toEqual([]);
    expect(host.inspect().dynamicPlugins).toEqual([]);
  });

  test("releases service instances and hooks after boot rollback", async () => {
    const host = createHost();
    const primary = new Error("boot failed");
    const retainedControl = { retained: true };
    let rollbackCount = 0;
    const refs = await exerciseBootRollback(host, primary, () => {
      rollbackCount++;
    });

    expect(rollbackCount).toBe(1);
    expect(host.phase()).toBe("stopped");
    await expectCollected(refs, retainedControl);
    expect(host.inspect().services).toEqual([]);
  });

  test("does not retain sampled plugins or payloads across 10000 hot swaps", async () => {
    const host = createHost();
    await host.boot([]);
    await host.start();
    for (let index = 0; index < 500; index++) {
      const plugin = defineDynamicPlugin("gc:warmup", () => {});
      host.mount(plugin);
      host.unmount(plugin);
    }
    await collectGarbage();

    const retainedControl = { retained: true };
    const primary = new Error("mount rollback");
    const refs: TrackedRef[] = [];
    const heapBefore = process.memoryUsage().heapUsed;
    for (let index = 0; index < 10_000; index++) {
      runHotSwapCycle(host, index, primary, refs);
    }

    expect(host.mountedPlugins()).toEqual([]);
    expect(refs.length).toBe(60);
    await expectCollected(refs, retainedControl);
    await collectGarbage();
    const heapGrowth = process.memoryUsage().heapUsed - heapBefore;
    expect(heapGrowth).toBeLessThanOrEqual(MAX_HEAP_GROWTH);
    expect(host.phase()).toBe("running");
    await host.shutdown();
  });

  test("retained revoked contexts do not retain later unmounted plugins", async () => {
    const host = createHost();
    await host.boot([]);
    const retainedControl = { retained: true };
    const service = defineService("gc:revoked-service");
    let retainedContext!: MountContext;
    const first = defineDynamicPlugin("gc:retained-context", (ctx) => {
      retainedContext = ctx;
    });
    host.mount(first);
    host.unmount(first);
    expectZeroError(
      () => retainedContext.onDispose(() => {}),
      "CONTEXT_REVOKED",
    );
    expectZeroError(() => retainedContext.use(service), "CONTEXT_REVOKED");
    expectZeroError(() => retainedContext.tryUse(service), "CONTEXT_REVOKED");

    const refs: TrackedRef[] = [];
    for (let index = 0; index < 20; index++) {
      runLaterDynamicCycle(host, index, refs);
    }
    await expectCollected(refs, retainedControl);
    expect(retainedContext.id).toBe("gc:retained-context");
    expect(host.mountedPlugins()).toEqual([]);
    await host.shutdown();
  });

  test("retained revoked BootRegisterContext (failed register) and MountContext (unmounted) do not pin own closures", async () => {
    const retainedControl = { retained: true };

    // 1. Failed register() leaves a retained revoked BootRegisterContext: earlier factories/tokens must still be GC'd.
    const host1 = createHost();
    const registerBoom = new Error("register failed");
    const { refs: bootRegRefs, retainedBootCtx } =
      await exerciseFailedRegisterWithRetainedBootContext(host1, registerBoom);
    expect(host1.phase()).toBe("stopped");
    expectZeroError(
      () =>
        retainedBootCtx.provide(defineService("x"), {
          create: () => 1,
        }),
      "CONTEXT_REVOKED",
    );
    expectZeroError(
      () => retainedBootCtx.run("x", { execute: () => {} }),
      "CONTEXT_REVOKED",
    );
    await expectCollected(bootRegRefs, retainedControl);
    expect(retainedBootCtx.id).toBe("gc:reg-first");

    // 2. Unmounted dynamic plugin whose MountContext was retained: its own onDispose hook & payload must be GC'd.
    const host2 = createHost();
    await host2.boot([]);
    const { refs: mountOwnRefs, retainedMountCtx } =
      mountAndUnmountWithRetainedMountContext(host2);
    expectZeroError(
      () => retainedMountCtx.onDispose(() => {}),
      "CONTEXT_REVOKED",
    );
    await expectCollected(mountOwnRefs, retainedControl);
    expect(retainedMountCtx.id).toBe("gc:retained-own-mount");
    await host2.shutdown();
  });
});
