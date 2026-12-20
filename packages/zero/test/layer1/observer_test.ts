import { describe, expect, test } from "bun:test";
import {
  createHost,
  defineDynamicPlugin,
  defineService,
  defineStaticPlugin,
  type HostEvent,
  type HostOptions,
  type StaticUnitIdentity,
} from "../../src/index.ts";
import {
  createDeferred,
  expectRejectCode,
  expectRejectZeroErrorNoSyncThrow,
  expectZeroError,
} from "./test_helpers.ts";

describe("layer1 host observer (onEvent / onEventError)", () => {
  test("validates createHost(options) upfront and snapshots getter-backed callbacks once", async () => {
    for (const invalid of [null, "bad", 123, true, []]) {
      const err = expectZeroError(
        () => createHost(invalid as unknown as HostOptions),
        "INVALID_ARGUMENT",
      );
      expect(err.details).toEqual({ context: "createHost(options)" });
    }

    const badOnEvent = expectZeroError(
      () => createHost({ onEvent: "nope" as unknown as () => void }),
      "INVALID_ARGUMENT",
    );
    expect(badOnEvent.details).toEqual({
      context: "createHost(options)",
      field: "onEvent",
    });

    const badOnEventError = expectZeroError(
      () => createHost({ onEventError: 42 as unknown as () => void }),
      "INVALID_ARGUMENT",
    );
    expect(badOnEventError.details).toEqual({
      context: "createHost(options)",
      field: "onEventError",
    });

    // Single-read snapshot defeats getter TOCTOU drift.
    let onEventReads = 0;
    let onEventErrorReads = 0;
    const captured: HostEvent[] = [];
    const host = createHost({
      get onEvent() {
        onEventReads += 1;
        if (onEventReads > 1) {
          return "corrupted" as unknown as (event: HostEvent) => void;
        }
        return (event: HostEvent) => {
          captured.push(event);
        };
      },
      get onEventError() {
        onEventErrorReads += 1;
        if (onEventErrorReads > 1) {
          return null as unknown as (error: unknown, event: HostEvent) => void;
        }
        return () => {};
      },
    });
    expect([onEventReads, onEventErrorReads]).toEqual([1, 1]);
    await host.boot([]);
    await host.shutdown();
    expect(captured.length).toBeGreaterThan(0);
  });

  test("emits deterministic frozen events across boot, mount/mountAll/unmount, and shutdown without duplicates", async () => {
    const configSvc = defineService<string>("core:config");
    const forgedConfigSvc = defineService<string>("core:config");
    const dbSvc = defineService<string>("core:db");
    const optSvc = defineService<string>("core:opt");
    const events: HostEvent[] = [];

    const host = createHost({
      onEvent: (event) => {
        expect(Object.isFrozen(event)).toBe(true);
        events.push(event);
      },
    });

    await host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(dbSvc, {
          deps: { config: configSvc },
          optDeps: { opt: optSvc },
          create: (ctx) => {
            ctx.onDispose(() => {});
            return `db(${ctx.deps.config})`;
          },
        });
        boot.run("seed", {
          deps: { db: dbSvc },
          optDeps: { resolvedCfg: configSvc, forgedCfg: forgedConfigSvc },
          execute: () => {},
        });
      }),
      defineStaticPlugin("cfg", (boot) => {
        // Pure service without onDispose hooks -> should not emit static:dispose:* on shutdown.
        boot.provide(configSvc, { create: () => "mem" });
      }),
    ]);

    const d1 = defineDynamicPlugin("d1", (ctx) => {
      ctx.onDispose(() => {});
    });
    const d2 = defineDynamicPlugin("d2", () => {});
    const unmounted = defineDynamicPlugin("never-mounted", () => {});

    host.mount(d1);
    host.mountAll([d2]);
    // Unmounting an unmounted plugin returns false and emits no event.
    expect(host.unmount(unmounted)).toBe(false);
    expect(host.unmount(d1)).toBe(true);

    const p1 = host.shutdown();
    const p2 = host.shutdown();
    expect(p1).toBe(p2);
    await p1;
    // Idempotent shutdown after stopped emits no extra events.
    await host.shutdown();

    expect(events.map((e) => e.type)).toEqual([
      "phase:change", // created -> booting
      "boot:start",
      "boot:plan",
      "boot:unit:start", // core:config
      "boot:unit:end",
      "boot:unit:start", // core:db
      "boot:unit:end",
      "boot:unit:start", // boot.run "seed"
      "boot:unit:end",
      "phase:change", // booting -> running
      "boot:end",
      "dynamic:mount:start", // d1
      "dynamic:mount:end",
      "dynamic:mount:start", // d2 (batch)
      "dynamic:mount:end",
      "dynamic:unmount:start", // d1 (unmount)
      "dynamic:unmount:end",
      "phase:change", // running -> shutting_down
      "shutdown:start",
      "dynamic:unmount:start", // d2 (shutdown)
      "dynamic:unmount:end",
      "static:dispose:start", // core:db only (cfg and seed have 0 hooks)
      "static:dispose:end",
      "phase:change", // shutting_down -> stopped
      "shutdown:end",
    ]);

    const planEvent = events.find((e) => e.type === "boot:plan");
    expect(planEvent).toBeDefined();
    if (planEvent?.type === "boot:plan") {
      expect(Object.isFrozen(planEvent.staticPlugins)).toBe(true);
      expect(Object.isFrozen(planEvent.units)).toBe(true);
      expect(planEvent.staticPlugins).toEqual(["core", "cfg"]);
      expect(planEvent.units.map((u) => u.label)).toEqual([
        'service "core:config" (plugin "cfg")',
        'service "core:db" (plugin "core")',
        'boot.run "seed" (plugin "core")',
      ]);
      expect(planEvent.units[1]!.deps).toEqual([
        { key: "config", serviceId: "core:config" },
      ]);
      expect(planEvent.units[1]!.optDeps).toEqual([
        { key: "opt", serviceId: "core:opt", resolved: false },
      ]);
      // Forged same-id different-ref optional token MUST report resolved: false while real ref reports resolved: true.
      expect(planEvent.units[2]!.optDeps).toEqual([
        { key: "resolvedCfg", serviceId: "core:config", resolved: true },
        { key: "forgedCfg", serviceId: "core:config", resolved: false },
      ]);
      for (const unit of planEvent.units) {
        expect(Object.isFrozen(unit)).toBe(true);
        expect(Object.isFrozen(unit.deps)).toBe(true);
        expect(Object.isFrozen(unit.optDeps)).toBe(true);
        for (const dep of unit.deps) expect(Object.isFrozen(dep)).toBe(true);
        for (const opt of unit.optDeps) expect(Object.isFrozen(opt)).toBe(true);
      }
    }

    // boot:unit:* and static:dispose:* carry lightweight frozen StaticUnitIdentity without deps/optDeps.
    const dbUnitIdentity: StaticUnitIdentity = {
      kind: "provide",
      pluginId: "core",
      serviceId: "core:db",
      label: 'service "core:db" (plugin "core")',
    };
    const seedUnitIdentity: StaticUnitIdentity = {
      kind: "run",
      pluginId: "core",
      runName: "seed",
      label: 'boot.run "seed" (plugin "core")',
    };
    const unitStarts = events.filter((e) => e.type === "boot:unit:start");
    const unitEnds = events.filter((e) => e.type === "boot:unit:end");
    expect(unitStarts[1]!.unit).toEqual(dbUnitIdentity);
    expect(Object.isFrozen(unitStarts[1]!.unit)).toBe(true);
    expect("deps" in unitStarts[1]!.unit).toBe(false);
    expect(unitEnds[1]!.unit).toEqual(dbUnitIdentity);
    expect(unitStarts[2]!.unit).toEqual(seedUnitIdentity);
    expect(Object.isFrozen(unitStarts[2]!.unit)).toBe(true);
    expect(unitEnds[2]!.unit).toEqual(seedUnitIdentity);

    const staticDisposeStart = events.find(
      (e) => e.type === "static:dispose:start",
    );
    const staticDisposeEnd = events.find(
      (e) => e.type === "static:dispose:end",
    );
    expect(staticDisposeStart).toEqual({
      type: "static:dispose:start",
      unit: dbUnitIdentity,
      reason: "shutdown",
      hookCount: 1,
    });
    expect(Object.isFrozen(staticDisposeStart!.unit)).toBe(true);
    expect("deps" in staticDisposeStart!.unit).toBe(false);
    expect(staticDisposeEnd).toEqual({
      type: "static:dispose:end",
      unit: dbUnitIdentity,
      reason: "shutdown",
      failures: [],
    });

    const shutdownStart = events.find((e) => e.type === "shutdown:start");
    expect(shutdownStart).toEqual({
      type: "shutdown:start",
      fromPhase: "booted",
      staticStopUnitCount: 0,
      dynamicCount: 1,
      staticDisposeUnitCount: 1,
    });
  });

  test("emits failure and rollback events for boot preflight, boot execution rollback, mountAll rollback, and created shutdown", async () => {
    // 1. created -> shutdown
    const createdEvents: HostEvent[] = [];
    const createdHost = createHost({
      onEvent: (e) => createdEvents.push(e),
    });
    await createdHost.shutdown();
    expect(createdEvents).toEqual([
      { type: "phase:change", from: "created", to: "stopped" },
      {
        type: "shutdown:start",
        fromPhase: "created",
        staticStopUnitCount: 0,
        dynamicCount: 0,
        staticDisposeUnitCount: 0,
      },
      { type: "shutdown:end", failures: [] },
    ]);

    // 2. boot preflight failure (no boot:plan, no boot:rollback)
    const preflightEvents: HostEvent[] = [];
    const preflightHost = createHost({
      onEvent: (e) => preflightEvents.push(e),
    });
    const cycleErr = await expectRejectCode(
      preflightHost.boot([
        defineStaticPlugin("p", (boot) => {
          const a = defineService<string>("core:a");
          boot.provide(a, { deps: { a }, create: () => "a" });
        }),
      ]),
      "DEPENDENCY_CYCLE",
    );
    expect(preflightEvents).toEqual([
      { type: "phase:change", from: "created", to: "booting" },
      { type: "boot:start", pluginCount: 1 },
      { type: "phase:change", from: "booting", to: "stopped" },
      { type: "boot:end", ok: false, error: cycleErr },
    ]);

    // 3. boot execution failure with dirty rollback
    const rbEvents: HostEvent[] = [];
    const primary = new Error("unit boom");
    const disposeErr = new Error("rb boom");
    const svcA = defineService<string>("core:a");
    const rbHost = createHost({ onEvent: (e) => rbEvents.push(e) });
    const rbWrapped = await expectRejectCode(
      rbHost.boot([
        defineStaticPlugin("p", (boot) => {
          boot.provide(svcA, {
            create: (ctx) => {
              ctx.onDispose(() => {
                throw disposeErr;
              });
              return "a";
            },
          });
          boot.run("boom", {
            deps: { a: svcA },
            execute: () => {
              throw primary;
            },
          });
        }),
      ]),
      "ROLLBACK_FAILED",
    );
    expect(rbEvents.map((e) => e.type)).toEqual([
      "phase:change",
      "boot:start",
      "boot:plan",
      "boot:unit:start",
      "boot:unit:end",
      "boot:unit:start",
      "boot:unit:end",
      "boot:rollback:start",
      "static:dispose:start",
      "static:dispose:end",
      "boot:rollback:end",
      "phase:change",
      "boot:end",
    ]);
    const failedUnitEnd = rbEvents.find(
      (e) => e.type === "boot:unit:end" && !e.ok,
    );
    expect(failedUnitEnd).toEqual({
      type: "boot:unit:end",
      unit: {
        kind: "run",
        pluginId: "p",
        runName: "boom",
        label: 'boot.run "boom" (plugin "p")',
      },
      ok: false,
      error: primary,
      startHookCount: 0,
      stopHookCount: 0,
      disposeHookCount: 0,
    });
    if (failedUnitEnd?.type === "boot:unit:end") {
      expect(Object.isFrozen(failedUnitEnd.unit)).toBe(true);
      expect("deps" in failedUnitEnd.unit).toBe(false);
    }

    const rbDisposeStart = rbEvents.find(
      (e) => e.type === "static:dispose:start",
    );
    const rbDisposeEnd = rbEvents.find((e) => e.type === "static:dispose:end");
    const svcAIdentity: StaticUnitIdentity = {
      kind: "provide",
      pluginId: "p",
      serviceId: "core:a",
      label: 'service "core:a" (plugin "p")',
    };
    expect(rbDisposeStart).toEqual({
      type: "static:dispose:start",
      unit: svcAIdentity,
      reason: "rollback",
      hookCount: 1,
    });
    if (rbDisposeStart?.type === "static:dispose:start") {
      expect(Object.isFrozen(rbDisposeStart.unit)).toBe(true);
      expect("deps" in rbDisposeStart.unit).toBe(false);
    }
    expect(rbDisposeEnd).toEqual({
      type: "static:dispose:end",
      unit: svcAIdentity,
      reason: "rollback",
      failures: [
        {
          stage: "static",
          pluginId: "p",
          unitKind: "provide",
          serviceId: "core:a",
          unitLabel: 'service "core:a" (plugin "p")',
          hookIndex: 0,
          error: disposeErr,
        },
      ],
    });

    const bootEnd = rbEvents.at(-1)!;
    expect(bootEnd).toEqual({ type: "boot:end", ok: false, error: rbWrapped });

    // 4. mountAll mid-batch failure rolls back earlier plugins with reason="rollback"
    const dynEvents: HostEvent[] = [];
    const dynHost = createHost({ onEvent: (e) => dynEvents.push(e) });
    await dynHost.boot([]);
    dynEvents.length = 0;

    const mountPrimary = new Error("b boom");
    const bOwnErr = new Error("b cleanup");
    const aRbErr = new Error("a cleanup");
    const pA = defineDynamicPlugin("a", (ctx) => {
      ctx.onDispose(() => {
        throw aRbErr;
      });
    });
    const pB = defineDynamicPlugin("b", (ctx) => {
      ctx.onDispose(() => {
        throw bOwnErr;
      });
      throw mountPrimary;
    });
    expectZeroError(() => dynHost.mountAll([pA, pB]), "ROLLBACK_FAILED");

    expect(dynEvents).toEqual([
      { type: "dynamic:mount:start", pluginId: "a", batch: true },
      {
        type: "dynamic:mount:end",
        pluginId: "a",
        batch: true,
        ok: true,
        disposeHookCount: 1,
      },
      { type: "dynamic:mount:start", pluginId: "b", batch: true },
      {
        type: "dynamic:mount:end",
        pluginId: "b",
        batch: true,
        ok: false,
        error: mountPrimary,
        rollbackFailures: [
          { stage: "dynamic", pluginId: "b", hookIndex: 0, error: bOwnErr },
        ],
      },
      {
        type: "dynamic:unmount:start",
        pluginId: "a",
        reason: "rollback",
        hookCount: 1,
      },
      {
        type: "dynamic:unmount:end",
        pluginId: "a",
        reason: "rollback",
        failures: [
          { stage: "dynamic", pluginId: "a", hookIndex: 0, error: aRbErr },
        ],
      },
    ]);
    await dynHost.shutdown();
  });

  test("isolates errors thrown by onEvent and onEventError and never awaits returned Promises", async () => {
    const reported: Array<{ readonly err: unknown; readonly type: string }> =
      [];
    const observerErr = new Error("observer boom");
    const svc = defineService<string>("core:s");

    const host = createHost({
      onEvent: (event) => {
        if (event.type === "boot:unit:end" || event.type === "shutdown:end") {
          throw observerErr;
        }
        // Returning a thenable must be ignored (synchronous mount must stay synchronous).
        return Promise.resolve("ignored") as unknown as void;
      },
      onEventError: (error, event) => {
        reported.push({ err: error, type: event.type });
        // Throwing inside onEventError itself must still be isolated.
        throw new Error("onEventError boom");
      },
    });

    await host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(svc, { create: () => "ok" });
      }),
    ]);
    expect(host.phase()).toBe("booted");
    expect(host.use(svc)).toBe("ok");

    const dyn = defineDynamicPlugin("dyn", () => {});
    host.mount(dyn);
    expect(host.mountedPlugins()).toEqual([dyn]);
    await host.shutdown();
    expect(host.phase()).toBe("stopped");

    expect(reported).toEqual([
      { err: observerErr, type: "boot:unit:end" },
      { err: observerErr, type: "shutdown:end" },
    ]);

    // Also isolates when onEventError is omitted.
    const hostNoSink = createHost({
      onEvent: () => {
        throw new Error("unhandled observer error");
      },
    });
    await hostNoSink.boot([]);
    await hostNoSink.shutdown();
    expect(hostNoSink.phase()).toBe("stopped");
  });

  test("allows only pure inspection (phase, mountedPlugins, inspect) inside onEvent/onEventError and blocks use, tryUse, and mutations across all phases", async () => {
    const svc = defineService<string>("core:s");
    const probeDyn = defineDynamicPlugin("probe", () => {});
    const asyncRejectChecks: Promise<unknown>[] = [];
    const checkedEvents: string[] = [];
    let onEventErrorChecked = false;

    const assertObserverBoundary = (eventType: string): void => {
      checkedEvents.push(eventType);
      // Pure inspection methods always succeed.
      const phase = host.phase();
      const mounted = host.mountedPlugins();
      const snap = host.inspect();
      expect(snap.phase).toBe(phase);
      expect(Object.isFrozen(mounted)).toBe(true);
      expect(Object.isFrozen(snap)).toBe(true);

      // Service reads (use / tryUse) and mutations are ALWAYS blocked with REENTRANT_OPERATION.
      expectZeroError(() => host.use(svc), "REENTRANT_OPERATION");
      expectZeroError(() => host.tryUse(svc), "REENTRANT_OPERATION");
      expectZeroError(() => host.mount(probeDyn), "REENTRANT_OPERATION");
      expectZeroError(() => host.mountAll([probeDyn]), "REENTRANT_OPERATION");
      expectZeroError(() => host.unmount(probeDyn), "REENTRANT_OPERATION");

      asyncRejectChecks.push(
        expectRejectZeroErrorNoSyncThrow(
          () => host.boot([]),
          "REENTRANT_OPERATION",
        ),
        expectRejectZeroErrorNoSyncThrow(
          () => host.start(),
          "REENTRANT_OPERATION",
        ),
        expectRejectZeroErrorNoSyncThrow(
          () => host.shutdown(),
          "REENTRANT_OPERATION",
        ),
      );
    };

    const gate = createDeferred();
    const host = createHost({
      onEvent: (event) => {
        assertObserverBoundary(event.type);
        if (event.type === "boot:end") {
          throw new Error("trigger onEventError");
        }
      },
      onEventError: (_error, event) => {
        onEventErrorChecked = true;
        assertObserverBoundary(`onEventError:${event.type}`);
      },
    });

    const bootPromise = host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(svc, {
          create: async (ctx) => {
            ctx.onStart(() => {});
            ctx.onStop(() => {});
            ctx.onDispose(() => {});
            await gate.promise;
            return "live-service";
          },
        });
      }),
    ]);
    gate.resolve();
    await bootPromise;

    const dyn = defineDynamicPlugin("dyn", () => {});
    host.mount(dyn);
    await host.start();
    host.unmount(dyn);
    await host.shutdown();

    await Promise.all(asyncRejectChecks);
    expect(onEventErrorChecked).toBe(true);
    expect(checkedEvents).toContain("phase:change");
    expect(checkedEvents).toContain("boot:end");
    expect(checkedEvents).toContain("onEventError:boot:end");
    expect(checkedEvents).toContain("start:start");
    expect(checkedEvents).toContain("static:start:start");
    expect(checkedEvents).toContain("static:start:end");
    expect(checkedEvents).toContain("start:end");
    expect(checkedEvents).toContain("static:stop:start");
    expect(checkedEvents).toContain("static:stop:end");
    expect(checkedEvents).toContain("dynamic:mount:start");
    expect(checkedEvents).toContain("dynamic:mount:end");
    expect(checkedEvents).toContain("dynamic:unmount:start");
    expect(checkedEvents).toContain("static:dispose:start");
    expect(checkedEvents).toContain("shutdown:end");
  });

  test("snapshots staticPlugins before boot:start and pairs boot:start/boot:end on hostile array proxy", async () => {
    const svcA = defineService<string>("core:a");
    const svcB = defineService<string>("core:b");
    const pA = defineStaticPlugin("a", (boot) => {
      boot.provide(svcA, { create: () => "a" });
    });
    const pB = defineStaticPlugin("b", (boot) => {
      boot.provide(svcB, { create: () => "b" });
    });

    // Mutating the caller's array inside onEvent("boot:start") must not change booted plugins.
    const input = [pA];
    const events: HostEvent[] = [];
    const host = createHost({
      onEvent: (event) => {
        events.push(event);
        if (event.type === "boot:start") {
          input.push(pB);
        }
      },
    });
    await host.boot(input);
    expect(host.use(svcA)).toBe("a");
    expect(host.tryUse(svcB)).toBeUndefined();
    expect(events.find((e) => e.type === "boot:start")).toEqual({
      type: "boot:start",
      pluginCount: 1,
    });
    const plan = events.find((e) => e.type === "boot:plan");
    expect(plan?.type === "boot:plan" ? plan.staticPlugins : []).toEqual(["a"]);
    await host.shutdown();

    // Hostile array Proxy that throws on iteration still pairs boot:start with boot:end and stops cleanly.
    const proxyErr = new Error("proxy iter boom");
    const hostileProxy = new Proxy(
      [] as ReturnType<typeof defineStaticPlugin>[],
      {
        get(target, prop, receiver) {
          if (prop === Symbol.iterator) {
            throw proxyErr;
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      },
    );
    const proxyEvents: HostEvent[] = [];
    const proxyHost = createHost({
      onEvent: (event) => {
        proxyEvents.push(event);
      },
    });
    const proxyBootP = proxyHost.boot(hostileProxy);
    expect(proxyHost.phase()).toBe("booting");
    expect(proxyEvents).toEqual([
      { type: "phase:change", from: "created", to: "booting" },
      { type: "boot:start", pluginCount: 0 },
    ]);
    await expect(proxyBootP).rejects.toBe(proxyErr);
    expect(proxyHost.phase()).toBe("stopped");
    expect(proxyEvents).toEqual([
      { type: "phase:change", from: "created", to: "booting" },
      { type: "boot:start", pluginCount: 0 },
      { type: "phase:change", from: "booting", to: "stopped" },
      { type: "boot:end", ok: false, error: proxyErr },
    ]);
  });

  test("deeply freezes failures on start:rollback:end and static:stop:end events", async () => {
    const events: HostEvent[] = [];
    const host = createHost({
      onEvent: (e) => events.push(e),
    });
    const startBoom = new Error("start fail");
    const stopBoom = new Error("stop fail");
    await host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.run("worker", {
          execute: (ctx) => {
            ctx.onStart(() => {
              throw startBoom;
            });
            ctx.onStop(() => {
              throw stopBoom;
            });
          },
        });
      }),
    ]);

    await expectRejectCode(host.start(), "ROLLBACK_FAILED");

    const stopEnd = events.find((e) => e.type === "static:stop:end");
    const rollbackEnd = events.find((e) => e.type === "start:rollback:end");
    expect(stopEnd).toBeDefined();
    expect(rollbackEnd).toBeDefined();
    if (stopEnd?.type === "static:stop:end") {
      expect(stopEnd.reason).toBe("rollback");
      expect(Object.isFrozen(stopEnd.failures)).toBe(true);
      expect(Object.isFrozen(stopEnd.failures[0])).toBe(true);
    }
    if (rollbackEnd?.type === "start:rollback:end") {
      expect(Object.isFrozen(rollbackEnd.failures)).toBe(true);
      expect(Object.isFrozen(rollbackEnd.failures[0])).toBe(true);
    }
  });
});
