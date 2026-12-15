import { describe, expect, test } from "bun:test";
import {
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
  let staticDisposeCount = 0;
  const staticPlugin = defineStaticPlugin("gc:shutdown-static", (boot) => {
    boot.provide(service, {
      create: (ctx) => {
        const value = { payload: new Uint8Array(MIB) };
        const hook = (): void => {
          staticDisposeCount++;
          void value.payload.byteLength;
        };
        refs.push(track("shutdown service", value));
        refs.push(track("shutdown static hook", hook));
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
  expect(aliveLabels(refs).length).toBe(refs.length);
  await host.shutdown();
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
        const hook = (): void => {
          onRollback();
          void value.payload.byteLength;
        };
        refs.push(track("rollback service", value));
        refs.push(track("rollback static hook", hook));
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

describe("layer1 GC strong-reference release", () => {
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
});
