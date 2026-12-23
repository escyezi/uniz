import { testPlugin, testExtension } from "../fixtures.ts";
import { describe, expect, test } from "bun:test";
import {
  createHost,
  defineService,
  type HostEvent,
  type HostOptions,
  type UnitIdentity,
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
      testPlugin("core", (boot) => {
        boot.service(dbSvc, {
          deps: { config: configSvc },
          optDeps: { opt: optSvc },
          create: (ctx) => {
            ctx.onDispose(() => {});
            return `db(${ctx.deps.config})`;
          },
        });
        boot.task("seed", {
          deps: { db: dbSvc },
          optDeps: { resolvedCfg: configSvc, forgedCfg: forgedConfigSvc },
          execute: () => {},
        });
      }),
      testPlugin("cfg", (boot) => {
        // Pure service without onDispose hooks -> should not emit dispose:unit:* on shutdown.
        boot.service(configSvc, { create: () => "mem" });
      }),
    ]);

    const d1 = testExtension("d1", (ctx) => {
      ctx.onDispose(() => {});
    });
    const d2 = testExtension("d2", () => {});

    host.mount(d1);
    host.mountAll([d2]);
    // Unmounting an unmounted plugin returns false and emits no event.
    expect(host.unmount("never-mounted")).toBe(false);
    expect(host.unmount(d1.id)).toBe(true);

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
      "boot:unit:start", // r.task "seed"
      "boot:unit:end",
      "phase:change", // booting -> running
      "boot:end",
      "mount:start", // d1
      "mount:end",
      "mount:start", // d2 (batch)
      "mount:end",
      "unmount:start", // d1 (unmount)
      "unmount:end",
      "phase:change", // running -> shutting_down
      "shutdown:start",
      "unmount:start", // d2 (shutdown)
      "unmount:end",
      "dispose:unit:start", // core:db only (cfg and seed have 0 hooks)
      "dispose:unit:end",
      "phase:change", // shutting_down -> stopped
      "shutdown:end",
    ]);

    const planEvent = events.find((e) => e.type === "boot:plan");
    expect(planEvent).toBeDefined();
    if (planEvent?.type === "boot:plan") {
      expect(Object.isFrozen(planEvent.pluginIds)).toBe(true);
      expect(Object.isFrozen(planEvent.units)).toBe(true);
      expect(planEvent.pluginIds).toEqual(["core", "cfg"]);
      expect(planEvent.units.map((u) => u.label)).toEqual([
        'service "core:config" (plugin "cfg")',
        'service "core:db" (plugin "core")',
        'r.task "seed" (plugin "core")',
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

    // boot:unit:* and dispose:unit:* carry lightweight frozen UnitIdentity without deps/optDeps.
    const dbUnitIdentity: UnitIdentity = {
      kind: "service",
      pluginId: "core",
      serviceId: "core:db",
      label: 'service "core:db" (plugin "core")',
    };
    const seedUnitIdentity: UnitIdentity = {
      kind: "task",
      pluginId: "core",
      taskName: "seed",
      label: 'r.task "seed" (plugin "core")',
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
      (e) => e.type === "dispose:unit:start",
    );
    const staticDisposeEnd = events.find((e) => e.type === "dispose:unit:end");
    expect(staticDisposeStart).toEqual({
      type: "dispose:unit:start",
      unit: dbUnitIdentity,
      reason: "shutdown",
      hookCount: 1,
    });
    expect(Object.isFrozen(staticDisposeStart!.unit)).toBe(true);
    expect("deps" in staticDisposeStart!.unit).toBe(false);
    expect(staticDisposeEnd).toEqual({
      type: "dispose:unit:end",
      unit: dbUnitIdentity,
      reason: "shutdown",
      failures: [],
    });

    const shutdownStart = events.find((e) => e.type === "shutdown:start");
    expect(shutdownStart).toEqual({
      type: "shutdown:start",
      fromPhase: "booted",
      stopUnitCount: 0,
      mountCount: 1,
      disposeUnitCount: 1,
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
        stopUnitCount: 0,
        mountCount: 0,
        disposeUnitCount: 0,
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
        testPlugin("p", (boot) => {
          const a = defineService<string>("core:a");
          boot.service(a, { deps: { a }, create: () => "a" });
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
        testPlugin("p", (boot) => {
          boot.service(svcA, {
            create: (ctx) => {
              ctx.onDispose(() => {
                throw disposeErr;
              });
              return "a";
            },
          });
          boot.task("boom", {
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
      "dispose:unit:start",
      "dispose:unit:end",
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
        kind: "task",
        pluginId: "p",
        taskName: "boom",
        label: 'r.task "boom" (plugin "p")',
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
      (e) => e.type === "dispose:unit:start",
    );
    const rbDisposeEnd = rbEvents.find((e) => e.type === "dispose:unit:end");
    const svcAIdentity: UnitIdentity = {
      kind: "service",
      pluginId: "p",
      serviceId: "core:a",
      label: 'service "core:a" (plugin "p")',
    };
    expect(rbDisposeStart).toEqual({
      type: "dispose:unit:start",
      unit: svcAIdentity,
      reason: "rollback",
      hookCount: 1,
    });
    if (rbDisposeStart?.type === "dispose:unit:start") {
      expect(Object.isFrozen(rbDisposeStart.unit)).toBe(true);
      expect("deps" in rbDisposeStart.unit).toBe(false);
    }
    expect(rbDisposeEnd).toEqual({
      type: "dispose:unit:end",
      unit: svcAIdentity,
      reason: "rollback",
      failures: [
        {
          stage: "dispose",
          pluginId: "p",
          unitKind: "service",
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
    const pA = testExtension("a", (ctx) => {
      ctx.onDispose(() => {
        throw aRbErr;
      });
    });
    const pB = testExtension("b", (ctx) => {
      ctx.onDispose(() => {
        throw bOwnErr;
      });
      throw mountPrimary;
    });
    expectZeroError(() => dynHost.mountAll([pA, pB]), "ROLLBACK_FAILED");

    expect(dynEvents).toEqual([
      { type: "mount:start", pluginId: "a", batch: true },
      {
        type: "mount:end",
        pluginId: "a",
        batch: true,
        ok: true,
        disposeHookCount: 1,
      },
      { type: "mount:start", pluginId: "b", batch: true },
      {
        type: "mount:end",
        pluginId: "b",
        batch: true,
        ok: false,
        error: mountPrimary,
        extIndex: 0,
      },
      {
        type: "unmount:start",
        pluginId: "b",
        reason: "rollback",
        hookCount: 1,
      },
      {
        type: "unmount:end",
        pluginId: "b",
        reason: "rollback",
        failures: [
          { stage: "unmount", pluginId: "b", hookIndex: 0, error: bOwnErr },
        ],
      },
      {
        type: "unmount:start",
        pluginId: "a",
        reason: "rollback",
        hookCount: 1,
      },
      {
        type: "unmount:end",
        pluginId: "a",
        reason: "rollback",
        failures: [
          { stage: "unmount", pluginId: "a", hookIndex: 0, error: aRbErr },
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
      testPlugin("core", (boot) => {
        boot.service(svc, { create: () => "ok" });
      }),
    ]);
    expect(host.phase()).toBe("booted");
    expect(host.use(svc)).toBe("ok");

    const dyn = testExtension("dyn", () => {});
    host.mount(dyn);
    expect(
      host
        .inspect()
        .plugins.filter((p) => p.mounted)
        .map((p) => p.pluginId),
    ).toEqual([dyn.id]);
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

  test("allows only pure inspection (phase, inspect) inside onEvent/onEventError and blocks use, tryUse, and mutations across all phases", async () => {
    const svc = defineService<string>("core:s");
    const probeDyn = testExtension("probe", () => {});
    const asyncRejectChecks: Promise<unknown>[] = [];
    const checkedEvents: string[] = [];
    let onEventErrorChecked = false;

    const assertObserverBoundary = (eventType: string): void => {
      checkedEvents.push(eventType);
      // Pure inspection methods always succeed.
      const phase = host.phase();
      const mounted = host.inspect().plugins;
      const snap = host.inspect();
      expect(snap.phase).toBe(phase);
      expect(Object.isFrozen(mounted)).toBe(true);
      expect(Object.isFrozen(snap)).toBe(true);

      // Service reads (use / tryUse) and mutations are ALWAYS blocked with REENTRANT_OPERATION.
      expectZeroError(() => host.use(svc), "REENTRANT_OPERATION");
      expectZeroError(() => host.tryUse(svc), "REENTRANT_OPERATION");
      expectZeroError(() => host.mount(probeDyn), "REENTRANT_OPERATION");
      expectZeroError(() => host.mountAll([probeDyn]), "REENTRANT_OPERATION");
      expectZeroError(() => host.unmount({} as never), "REENTRANT_OPERATION");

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
      testPlugin("core", (boot) => {
        boot.service(svc, {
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

    const dyn = testExtension("dyn", () => {});
    host.mount(dyn);
    await host.start();
    host.unmount(dyn.id);
    await host.shutdown();

    await Promise.all(asyncRejectChecks);
    expect(onEventErrorChecked).toBe(true);
    expect(checkedEvents).toContain("phase:change");
    expect(checkedEvents).toContain("boot:end");
    expect(checkedEvents).toContain("onEventError:boot:end");
    expect(checkedEvents).toContain("start:start");
    expect(checkedEvents).toContain("start:unit:start");
    expect(checkedEvents).toContain("start:unit:end");
    expect(checkedEvents).toContain("start:end");
    expect(checkedEvents).toContain("stop:unit:start");
    expect(checkedEvents).toContain("stop:unit:end");
    expect(checkedEvents).toContain("mount:start");
    expect(checkedEvents).toContain("mount:end");
    expect(checkedEvents).toContain("unmount:start");
    expect(checkedEvents).toContain("dispose:unit:start");
    expect(checkedEvents).toContain("shutdown:end");
  });

  test("snapshots plugins before boot:start and pairs boot:start/boot:end on hostile array proxy", async () => {
    const svcA = defineService<string>("core:a");
    const svcB = defineService<string>("core:b");
    const pA = testPlugin("a", (boot) => {
      boot.service(svcA, { create: () => "a" });
    });
    const pB = testPlugin("b", (boot) => {
      boot.service(svcB, { create: () => "b" });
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
    expect(plan?.type === "boot:plan" ? plan.pluginIds : []).toEqual(["a"]);
    await host.shutdown();

    // Hostile array Proxy that throws on iteration still pairs boot:start with boot:end and stops cleanly.
    const proxyErr = new Error("proxy iter boom");
    const hostileProxy = new Proxy([] as ReturnType<typeof testPlugin>[], {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) {
          throw proxyErr;
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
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

  test("deeply freezes failures on start:rollback:end and stop:unit:end events", async () => {
    const events: HostEvent[] = [];
    const host = createHost({
      onEvent: (e) => events.push(e),
    });
    const startBoom = new Error("start fail");
    const stopBoom = new Error("stop fail");
    await host.boot([
      testPlugin("core", (boot) => {
        boot.task("worker", {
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

    const stopEnd = events.find((e) => e.type === "stop:unit:end");
    const rollbackEnd = events.find((e) => e.type === "start:rollback:end");
    expect(stopEnd).toBeDefined();
    expect(rollbackEnd).toBeDefined();
    if (stopEnd?.type === "stop:unit:end") {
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
