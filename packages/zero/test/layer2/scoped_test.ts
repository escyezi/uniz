import { describe, expect, test } from "bun:test";
import {
  type AutoKeyedRegistryDefinition,
  type BootRegisterContext,
  createDerived,
  createHost,
  createScopedList,
  createScopedMap,
  defineDynamicPlugin,
  defineKeyedRegistry,
  defineListRegistry,
  defineService,
  defineStaticPlugin,
  type DisposeScope,
  type KeyedRegistryDefinition,
  type MountContext,
  ScopedError,
  type ScopedListView,
  type ScopedMapView,
  ZeroError,
} from "../../src/index.ts";
import {
  createManualScope,
  expectCollected,
  type TrackedRef,
  trackRef,
} from "./test_helpers.ts";

describe("layer2/scoped ScopedMap", () => {
  test("supports keyed CRUD, insertion order, falsy values, and automatic disposal", () => {
    const map = createScopedMap<string, unknown>({ label: "setting" });
    const s1 = createManualScope("plugin-a");
    const s2 = createManualScope("plugin-b");

    expect(Object.isFrozen(map)).toBe(true);
    expect(() => {
      (map as { register: unknown }).register = () => {};
    }).toThrow(TypeError);
    expect(map.size).toBe(0);
    expect(map.version).toBe(0);
    expect(map.keys()).toEqual([]);
    expect(map.values()).toEqual([]);
    expect(map.entries()).toEqual([]);
    expect(map.has("a")).toBe(false);
    expect(map.get("a")).toBeUndefined();
    expect(map.ownerOf("a")).toBeUndefined();

    map.register(s1.scope, "zero", 0);
    map.register(s1.scope, "empty", "");
    map.register(s2.scope, "false", false);
    map.register(s2.scope, "nil", null);

    expect(map.size).toBe(4);
    expect(map.version).toBe(4);
    expect(map.keys()).toEqual(["zero", "empty", "false", "nil"]);
    expect(map.values()).toEqual([0, "", false, null]);
    expect(map.entries()).toEqual([
      { key: "zero", owner: "plugin-a", value: 0 },
      { key: "empty", owner: "plugin-a", value: "" },
      { key: "false", owner: "plugin-b", value: false },
      { key: "nil", owner: "plugin-b", value: null },
    ]);
    expect(map.has("zero")).toBe(true);
    expect(map.get("zero")).toBe(0);
    expect(map.require("zero")).toBe(0);
    expect(map.require("nil")).toBeNull();
    expect(map.ownerOf("zero")).toBe("plugin-a");
    expect(map.ownerOf("nil")).toBe("plugin-b");

    expect(Object.isFrozen(map.keys())).toBe(true);
    expect(Object.isFrozen(map.values())).toBe(true);
    expect(Object.isFrozen(map.entries())).toBe(true);
    expect(Object.isFrozen(map.entries()[0])).toBe(true);
    // Repeated snapshot reads within the same version reuse cached frozen arrays.
    const keysV4 = map.keys();
    const valuesV4 = map.values();
    const entriesV4 = map.entries();
    expect(map.keys()).toBe(keysV4);
    expect(map.values()).toBe(valuesV4);
    expect(map.entries()).toBe(entriesV4);

    s1.dispose();
    expect(map.size).toBe(2);
    expect(map.version).toBe(6);
    expect(map.keys()).not.toBe(keysV4);
    expect(map.values()).not.toBe(valuesV4);
    expect(map.entries()).not.toBe(entriesV4);
    expect(map.keys()).toEqual(["false", "nil"]);
    expect(map.has("zero")).toBe(false);
    expect(map.get("zero")).toBeUndefined();

    s2.dispose();
    expect(map.size).toBe(0);
    expect(map.version).toBe(8);
  });

  test("handles symbols, object keys, NaN, __proto__, and unprintable keys safely", () => {
    const map = createScopedMap<unknown, string>({ label: "any" });
    const s = createManualScope("owner");
    const sym = Symbol("k");
    const obj = { tag: 1 };
    const hostileKey = {
      toString() {
        throw new Error("boom");
      },
    };

    map.register(s.scope, sym, "sym-val");
    map.register(s.scope, obj, "obj-val");
    map.register(s.scope, Number.NaN, "nan-val");
    map.register(s.scope, -0, "zero-val");
    map.register(s.scope, "__proto__", "proto-val");
    map.register(s.scope, hostileKey, "hostile-val");

    expect(map.require(sym)).toBe("sym-val");
    expect(map.require(obj)).toBe("obj-val");
    expect(map.require(Number.NaN)).toBe("nan-val");
    expect(map.require(0)).toBe("zero-val");
    expect(map.require(-0)).toBe("zero-val");
    const zeroEntry = map.entries().find((e) => e.value === "zero-val");
    expect(Object.is(zeroEntry?.key, 0)).toBe(true);
    expect(map.require("__proto__")).toBe("proto-val");
    expect(map.require(hostileKey)).toBe("hostile-val");

    // Undefined key is allowed when K permits it and preserved via `"key" in err`.
    const undefKeyMap = createScopedMap<string | undefined, number>();
    let missingUndefErr: unknown;
    try {
      undefKeyMap.require(undefined);
    } catch (error) {
      missingUndefErr = error;
    }
    expect(missingUndefErr).toBeInstanceOf(ScopedError);
    if (missingUndefErr instanceof ScopedError) {
      expect(missingUndefErr.is("KEY_NOT_FOUND")).toBe(true);
      expect("key" in missingUndefErr).toBe(true);
      expect(missingUndefErr.key).toBeUndefined();
      expect("label" in missingUndefErr).toBe(false);
    }
    undefKeyMap.register(s.scope, undefined, 7);
    expect(undefKeyMap.has(undefined)).toBe(true);
    expect(undefKeyMap.require(undefined)).toBe(7);

    // ScopedError constructor reads option fields once (defends against getter drift).
    let labelReads = 0;
    let keyReads = 0;
    let ownerReads = 0;
    const singleReadErr = new ScopedError("DUPLICATE_KEY", "dup", {
      get label() {
        labelReads += 1;
        return labelReads === 1 ? "reg" : "mutated";
      },
      get key() {
        keyReads += 1;
        return keyReads === 1 ? "k1" : "mutated";
      },
      get owner() {
        ownerReads += 1;
        return ownerReads === 1 ? "owner1" : "mutated";
      },
    });
    expect(labelReads).toBe(1);
    expect(keyReads).toBe(1);
    expect(ownerReads).toBe(1);
    expect(singleReadErr.label).toBe("reg");
    expect(singleReadErr.key).toBe("k1");
    expect(singleReadErr.owner).toBe("owner1");

    // ScopedError tolerates null and primitive non-object options consistently without crashing on `in`.
    for (const badOpts of [null, 123, "bad", true] as const) {
      const nonObjOptsErr = new ScopedError(
        "KEY_NOT_FOUND",
        "missing",
        badOpts as never,
      );
      expect(nonObjOptsErr.is("KEY_NOT_FOUND")).toBe(true);
      expect(nonObjOptsErr.message).toBe("missing");
      expect("label" in nonObjOptsErr).toBe(false);
      expect("key" in nonObjOptsErr).toBe(false);
      expect("owner" in nonObjOptsErr).toBe(false);
    }

    let dupErr: unknown;
    try {
      map.register(s.scope, hostileKey, "dup");
    } catch (error) {
      dupErr = error;
    }
    expect(dupErr).toBeInstanceOf(ScopedError);
    if (dupErr instanceof ScopedError) {
      expect(dupErr.is("DUPLICATE_KEY")).toBe(true);
      expect(dupErr.is("KEY_NOT_FOUND")).toBe(false);
      expect(dupErr.label).toBe("any");
      expect(dupErr.key).toBe(hostileKey);
      expect(dupErr.owner).toBe("owner");
      expect(dupErr.message).toContain("[unprintable key]");
    }
  });

  test("enforces 3-step order: conflicts never hook onDispose, revoked scope leaves state untouched, and stale hooks never delete replacements", () => {
    const map = createScopedMap<string, string>({ label: "cmd" });
    const s1 = createManualScope("first");
    const s2 = createManualScope("second");
    const s3 = createManualScope("third");

    map.register(s1.scope, "ping", "v1");
    expect(s1.hookCount()).toBe(1);
    expect(map.version).toBe(1);

    // Step 1 failure (conflict) must NOT invoke s2.onDispose or change version.
    let conflict: unknown;
    try {
      map.register(s2.scope, "ping", "hijack");
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(ScopedError);
    if (conflict instanceof ScopedError) {
      expect(conflict.is("DUPLICATE_KEY")).toBe(true);
      expect(conflict.owner).toBe("first");
      expect(conflict.key).toBe("ping");
      expect(conflict.label).toBe("cmd");
    }
    expect(s2.hookCount()).toBe(0);
    expect(map.version).toBe(1);
    expect(map.get("ping")).toBe("v1");

    // Step 2 failure (revoked scope) must NOT mutate state or bump version.
    s3.revoke();
    let revokedErr: unknown;
    try {
      map.register(s3.scope, "fresh", "val");
    } catch (error) {
      revokedErr = error;
    }
    expect(revokedErr).toBeInstanceOf(ZeroError);
    if (revokedErr instanceof ZeroError) {
      expect(revokedErr.is("CONTEXT_REVOKED")).toBe(true);
    }
    expect(map.has("fresh")).toBe(false);
    expect(map.size).toBe(1);
    expect(map.version).toBe(1);

    // Entry-identity cleanup: stale s1 hook must NOT delete s2's replacement.
    const staleS1Hook = s1.hooks()[0]!;
    s1.dispose();
    expect(map.has("ping")).toBe(false);
    expect(map.version).toBe(2);

    map.register(s2.scope, "ping", "v2");
    expect(map.version).toBe(3);

    staleS1Hook();
    expect(map.get("ping")).toBe("v2");
    expect(map.ownerOf("ping")).toBe("second");
    expect(map.version).toBe(3);
  });

  test("require throws ScopedError(KEY_NOT_FOUND) and validates options, scope, and undefined values", () => {
    expect(() => createScopedMap(null as never)).toThrow(TypeError);
    expect(() => createScopedMap([] as never)).toThrow(TypeError);
    expect(() => createScopedMap({ label: "" })).toThrow(TypeError);
    expect(() => createScopedMap({ label: " cmd " })).toThrow(TypeError);

    const map = createScopedMap<string, number>({ label: "tool" });
    const s = createManualScope("owner");

    let missingErr: unknown;
    try {
      map.require("ghost");
    } catch (error) {
      missingErr = error;
    }
    expect(missingErr).toBeInstanceOf(ScopedError);
    if (missingErr instanceof ScopedError) {
      expect(missingErr.is("KEY_NOT_FOUND")).toBe(true);
      expect(missingErr.label).toBe("tool");
      expect(missingErr.key).toBe("ghost");
      expect(missingErr.owner).toBeUndefined();
    }

    expect(() => map.register(null as never, "a", 1)).toThrow(TypeError);
    expect(() =>
      map.register({ id: "  ", onDispose: () => {} }, "a", 1),
    ).toThrow(TypeError);
    // Invalid scope.id must fail before touching scope.onDispose getter.
    let onDisposeRead = false;
    expect(() =>
      map.register(
        {
          id: "",
          get onDispose() {
            onDisposeRead = true;
            return () => {};
          },
        },
        "a",
        1,
      ),
    ).toThrow(TypeError);
    expect(onDisposeRead).toBe(false);
    expect(() =>
      map.register({ id: "ok", onDispose: "nope" as never }, "a", 1),
    ).toThrow(TypeError);
    expect(() => map.register(s.scope, "a", undefined as never)).toThrow(
      TypeError,
    );
    expect(s.hookCount()).toBe(0);
    expect(map.version).toBe(0);

    // Single-read getter defense on unfrozen scope.
    let idReads = 0;
    let disposeReads = 0;
    let registeredHook: (() => void) | undefined;
    const getterScope = {
      get id() {
        idReads += 1;
        return idReads === 1 ? "once-owner" : "";
      },
      get onDispose() {
        disposeReads += 1;
        return disposeReads === 1
          ? (hook: () => void) => {
              registeredHook = hook;
            }
          : undefined;
      },
    } as unknown as DisposeScope;

    map.register(getterScope, "k", 42);
    expect(idReads).toBe(1);
    expect(disposeReads).toBe(1);
    expect(map.ownerOf("k")).toBe("once-owner");
    expect(map.require("k")).toBe(42);
    registeredHook?.();
    expect(map.has("k")).toBe(false);
  });

  test("guards against inline-disposing scopes and re-entrant duplicate registration during onDispose", () => {
    const map = createScopedMap<string, string>({ label: "svc" });
    const inlineScope: DisposeScope = {
      id: "already-disposed",
      onDispose(hook) {
        hook();
      },
    };

    // Synchronously running the cleanup hook inside onDispose must not leak the entry.
    map.register(inlineScope, "ephemeral", "v0");
    expect(map.has("ephemeral")).toBe(false);
    expect(map.size).toBe(0);
    expect(map.version).toBe(0);

    // Re-entrant registration of the same key during onDispose must fail with DUPLICATE_KEY
    // without overwriting the winner, and running the failed registration's hook must be a no-op.
    const winner = createManualScope("winner");
    let loserHook: (() => void) | undefined;
    const reentrantScope: DisposeScope = {
      id: "loser",
      onDispose(hook) {
        loserHook = hook;
        map.register(winner.scope, "shared", "winner-val");
      },
    };

    let raceErr: unknown;
    try {
      map.register(reentrantScope, "shared", "loser-val");
    } catch (error) {
      raceErr = error;
    }
    expect(raceErr).toBeInstanceOf(ScopedError);
    if (raceErr instanceof ScopedError) {
      expect(raceErr.is("DUPLICATE_KEY")).toBe(true);
      expect(raceErr.label).toBe("svc");
      expect(raceErr.key).toBe("shared");
      expect(raceErr.owner).toBe("winner");
    }
    expect(map.require("shared")).toBe("winner-val");
    expect(map.ownerOf("shared")).toBe("winner");
    const versionAfterWinner = map.version;

    loserHook?.();
    expect(map.require("shared")).toBe("winner-val");
    expect(map.version).toBe(versionAfterWinner);
  });
});

describe("layer2/scoped ScopedList", () => {
  test("preserves order, allows duplicate values and repeated owners, and detaches by entry identity", () => {
    const list = createScopedList<string>();
    const s1 = createManualScope("p1");
    const s2 = createManualScope("p2");
    const s3 = createManualScope("p3");

    expect(Object.isFrozen(list)).toBe(true);
    expect(() => {
      (list as { add: unknown }).add = () => {};
    }).toThrow(TypeError);
    expect(list.size).toBe(0);
    expect(list.version).toBe(0);

    list.add(s1.scope, "dup");
    list.add(s2.scope, "dup");
    list.add(s1.scope, "tail");
    list.add(s3.scope, "last");

    expect(list.size).toBe(4);
    expect(list.version).toBe(4);
    expect(list.values()).toEqual(["dup", "dup", "tail", "last"]);
    expect(list.entries()).toEqual([
      { owner: "p1", value: "dup" },
      { owner: "p2", value: "dup" },
      { owner: "p1", value: "tail" },
      { owner: "p3", value: "last" },
    ]);
    expect(Object.isFrozen(list.values())).toBe(true);
    expect(Object.isFrozen(list.entries())).toBe(true);
    expect(Object.isFrozen(list.entries()[0])).toBe(true);
    // Repeated snapshot reads within the same version reuse cached frozen arrays.
    const listValuesV4 = list.values();
    const listEntriesV4 = list.entries();
    expect(list.values()).toBe(listValuesV4);
    expect(list.entries()).toBe(listEntriesV4);

    // Disposing s2 removes only index 1 ("dup" owned by p2), preserving p1's entries.
    const staleS2Hook = s2.hooks()[0]!;
    s2.dispose();
    expect(list.values()).not.toBe(listValuesV4);
    expect(list.entries()).not.toBe(listEntriesV4);
    expect(list.values()).toEqual(["dup", "tail", "last"]);
    expect(list.entries().map((e) => e.owner)).toEqual(["p1", "p1", "p3"]);
    expect(list.version).toBe(5);

    // Re-running stale cleanup is an idempotent no-op and does not bump version.
    staleS2Hook();
    expect(list.values()).toEqual(["dup", "tail", "last"]);
    expect(list.version).toBe(5);

    s1.dispose();
    expect(list.values()).toEqual(["last"]);
    expect(list.version).toBe(7);

    // Validation & revoked scope leave state intact.
    expect(() => list.add(s3.scope, undefined as never)).toThrow(TypeError);
    expect(() => list.add(null as never, "x")).toThrow(TypeError);
    s3.revoke();
    expect(() => list.add(s3.scope, "after-revoke")).toThrow(ZeroError);
    expect(list.values()).toEqual(["last"]);
    expect(list.version).toBe(7);

    // Inline-disposing scope must not leak an entry into the list.
    const inlineScope: DisposeScope = {
      id: "inline-list",
      onDispose(hook) {
        hook();
      },
    };
    list.add(inlineScope, "ephemeral");
    expect(list.values()).toEqual(["last"]);
    expect(list.size).toBe(1);
    expect(list.version).toBe(7);

    // Single-read getter defense on ScopedList.add.
    let listIdReads = 0;
    let listDisposeReads = 0;
    let listRegisteredHook: (() => void) | undefined;
    const getterScope = {
      get id() {
        listIdReads += 1;
        return listIdReads === 1 ? "once-list-owner" : "";
      },
      get onDispose() {
        listDisposeReads += 1;
        return listDisposeReads === 1
          ? (hook: () => void) => {
              listRegisteredHook = hook;
            }
          : undefined;
      },
    } as unknown as DisposeScope;
    list.add(getterScope, "guarded");
    expect(listIdReads).toBe(1);
    expect(listDisposeReads).toBe(1);
    expect(list.entries().at(-1)).toEqual({
      owner: "once-list-owner",
      value: "guarded",
    });
    listRegisteredHook?.();
    expect(list.values()).toEqual(["last"]);

    // Large LIFO & arbitrary-order teardown remains exact and O(1) per detach.
    const bulkList = createScopedList<number>();
    const scopes = Array.from({ length: 1000 }, (_, i) =>
      createManualScope(`owner-${i}`),
    );
    for (let i = 0; i < scopes.length; i++) {
      bulkList.add(scopes[i]!.scope, i);
    }
    expect(bulkList.size).toBe(1000);
    for (let i = scopes.length - 1; i >= 0; i--) {
      scopes[i]!.dispose();
    }
    expect(bulkList.size).toBe(0);
    expect(bulkList.values()).toEqual([]);
    expect(bulkList.entries()).toEqual([]);
  });
});

describe("layer2/scoped declarative registries with Layer 1 Host", () => {
  test("integrates auto-keyed, explicit-keyed, and list registries across static boot, dynamic mount/hot-swap/rollback, and shutdown", async () => {
    interface Tool {
      readonly name: string;
      run(arg: string): string;
    }

    interface ToolRuntime {
      listNames(): readonly string[];
      run(name: string, arg: string): string;
    }

    const toolRegistry = defineKeyedRegistry<string, Tool>("uni:tools", {
      keyOf: (tool) => tool.name,
    });
    const counterRegistry = defineKeyedRegistry<string, number>("uni:counters");
    const hookRegistry = defineListRegistry<string>("uni:hooks");
    const toolRuntimeService = defineService<ToolRuntime>("uni:tool-runtime");

    expect(Object.isFrozen(toolRegistry)).toBe(true);
    expect(Object.isFrozen(counterRegistry)).toBe(true);
    expect(Object.isFrozen(hookRegistry)).toBe(true);

    let indexBuildCount = 0;

    const corePlugin = defineStaticPlugin("core", (boot) => {
      toolRegistry.attach(boot);
      counterRegistry.attach(boot);
      hookRegistry.attach(boot);

      // Business service consumes toolRegistry via standalone createDerived without managing registrations.
      boot.provide(toolRuntimeService, {
        deps: { tools: toolRegistry.service },
        create: ({ deps: { tools } }) => {
          const sortedIndex = createDerived(tools, (reg) => {
            indexBuildCount += 1;
            const entries = [...reg.values()].sort((a, b) =>
              a.name.localeCompare(b.name),
            );
            return {
              names: entries.map((tool) => tool.name),
              byName: new Map(
                entries.map((tool) => [
                  tool.name,
                  (arg: string) => `[${tool.name}] ${tool.run(arg)}`,
                ]),
              ),
            };
          });
          return {
            listNames: () => sortedIndex.get().names,
            run: (name, arg) => {
              const invoke = sortedIndex.get().byName.get(name);
              if (invoke === undefined) {
                throw new Error(`Unknown tool: ${name}`);
              }
              return invoke(arg);
            },
          };
        },
      });

      // Static plugin contributes built-in tool via native boot.run + deps.
      boot.run("register-builtin-tools", {
        deps: {
          tools: toolRegistry.service,
          hooks: hookRegistry.service,
        },
        execute: (ctx) => {
          ctx.deps.tools.register(ctx, {
            name: "ping",
            run: (arg) => `pong:${arg}`,
          });
          ctx.deps.hooks.add(ctx, "static:hook");
        },
      });
    });

    let plannedUnitCount = 0;
    const host = createHost({
      onEvent(event) {
        if (event.type === "boot:plan") {
          plannedUnitCount = event.units.length;
        }
      },
    });
    await host.boot([corePlugin]);

    // Single-token check: each declarative registry created exactly 1 static service & boot unit.
    const snap = host.inspect();
    expect(snap.services.map((s) => s.serviceId)).toEqual([
      "uni:tools",
      "uni:counters",
      "uni:hooks",
      "uni:tool-runtime",
    ]);
    expect(plannedUnitCount).toBe(5);

    const runtime = host.use(toolRuntimeService);
    const tools = host.use(toolRegistry.service);
    const hooks = host.use(hookRegistry.service);
    const counters = host.use(counterRegistry.service);

    expect(Object.isFrozen(tools)).toBe(true);
    expect(Object.isFrozen(counters)).toBe(true);
    expect(Object.isFrozen(hooks)).toBe(true);
    expect(() => {
      (tools as { register: unknown }).register = () => {};
    }).toThrow(TypeError);

    expect(indexBuildCount).toBe(0); // lazy until first read
    expect(runtime.listNames()).toEqual(["ping"]);
    expect(runtime.run("ping", "1")).toBe("[ping] pong:1");
    expect(indexBuildCount).toBe(1);

    // Dynamic plugin contributes via 1-line helpers.
    const memoV1 = defineDynamicPlugin("memo", (ctx) => {
      toolRegistry.register(ctx, {
        name: "memo_write",
        run: (arg) => `v1:${arg}`,
      });
      counterRegistry.register(ctx, "memo", 1);
      hookRegistry.add(ctx, "memo:v1");

      // Dynamic consumer can also read via registry.use(ctx).
      expect(toolRegistry.use(ctx).has("memo_write")).toBe(true);
      expect(counterRegistry.use(ctx).require("memo")).toBe(1);
      expect(hookRegistry.use(ctx).values()).toContain("memo:v1");
    });

    host.mount(memoV1);
    expect(runtime.listNames()).toEqual(["memo_write", "ping"]);
    expect(runtime.run("memo_write", "hi")).toBe("[memo_write] v1:hi");
    // Rebuilt once for the new version and memoized across subsequent calls.
    expect(indexBuildCount).toBe(2);

    // Faulty dynamic plugin collides on "ping" after registering valid entries -> zero-leak rollback.
    const faulty = defineDynamicPlugin("faulty", (ctx) => {
      toolRegistry.register(ctx, {
        name: "ghost",
        run: () => "boo",
      });
      hookRegistry.add(ctx, "faulty:hook");
      toolRegistry.register(ctx, {
        name: "ping",
        run: () => "hijack",
      });
    });

    let mountErr: unknown;
    try {
      host.mount(faulty);
    } catch (error) {
      mountErr = error;
    }
    expect(mountErr).toBeInstanceOf(ScopedError);
    if (mountErr instanceof ScopedError) {
      expect(mountErr.is("DUPLICATE_KEY")).toBe(true);
      expect(mountErr.label).toBe("uni:tools");
      expect(mountErr.owner).toBe("core");
    }
    expect(tools.has("ghost")).toBe(false);
    expect(hooks.values()).toEqual(["static:hook", "memo:v1"]);

    // Hot-swap memo v1 -> v2 under the same plugin id.
    const memoV2 = defineDynamicPlugin("memo", (ctx) => {
      toolRegistry.register(ctx, {
        name: "memo_write",
        run: (arg) => `v2:${arg}`,
      });
      counterRegistry.register(ctx, "memo", 2);
      hookRegistry.add(ctx, "memo:v2");
    });

    expect(host.unmount(memoV1)).toBe(true);
    expect(tools.has("memo_write")).toBe(false);
    expect(counters.has("memo")).toBe(false);
    host.mount(memoV2);
    expect(runtime.run("memo_write", "hi")).toBe("[memo_write] v2:hi");
    expect(counters.require("memo")).toBe(2);
    expect(hooks.values()).toEqual(["static:hook", "memo:v2"]);
    expect(indexBuildCount).toBe(3);

    // Two-phase shutdown clears both dynamic and static registrations.
    await host.shutdown();
    expect(tools.size).toBe(0);
    expect(counters.size).toBe(0);
    expect(hooks.size).toBe(0);
  });

  test("isolates state across multiple Hosts sharing the same registry blueprints", async () => {
    const sharedRegistry = defineKeyedRegistry<string, string>("shared:items");
    const sharedList = defineListRegistry<string>("shared:list");

    const basePlugin = defineStaticPlugin("base", (boot) => {
      sharedRegistry.attach(boot);
      sharedList.attach(boot);
    });
    const pluginA = defineDynamicPlugin("a", (ctx) => {
      sharedRegistry.register(ctx, "k", "host-1-only");
      sharedList.add(ctx, "from-host-1");
    });
    const pluginB = defineDynamicPlugin("b", (ctx) => {
      sharedRegistry.register(ctx, "k", "host-2-only");
      sharedList.add(ctx, "from-host-2");
    });

    const host1 = createHost();
    const host2 = createHost();
    await Promise.all([host1.boot([basePlugin]), host2.boot([basePlugin])]);

    host1.mount(pluginA);
    host2.mount(pluginB);

    expect(host1.use(sharedRegistry.service).require("k")).toBe("host-1-only");
    expect(host2.use(sharedRegistry.service).require("k")).toBe("host-2-only");
    expect(host1.use(sharedList.service).values()).toEqual(["from-host-1"]);
    expect(host2.use(sharedList.service).values()).toEqual(["from-host-2"]);

    await Promise.all([host1.shutdown(), host2.shutdown()]);
  });

  test("validates definition arguments, single-read keyOf/scope, revoked contexts, and missing attach", async () => {
    expect(() => defineKeyedRegistry("")).toThrow(TypeError);
    expect(() => defineKeyedRegistry(" bad ")).toThrow(TypeError);
    expect(() => defineKeyedRegistry("ok", null as never)).toThrow(TypeError);
    expect(() => defineKeyedRegistry("ok", { label: "" })).toThrow(TypeError);
    // Invalid label must fail before touching options.keyOf getter.
    let keyOfRead = false;
    expect(() =>
      defineKeyedRegistry("ok", {
        label: "",
        get keyOf() {
          keyOfRead = true;
          return (v: unknown) => v;
        },
      } as never),
    ).toThrow(TypeError);
    expect(keyOfRead).toBe(false);
    expect(() => defineKeyedRegistry("ok", { keyOf: "nope" as never })).toThrow(
      TypeError,
    );
    expect(() => defineListRegistry("")).toThrow(TypeError);
    expect(() => defineListRegistry(" bad")).toThrow(TypeError);

    let keyOfCalls = 0;
    const autoReg = defineKeyedRegistry<string, { readonly name: string }>(
      "test:auto",
      {
        keyOf: (v) => {
          keyOfCalls += 1;
          if (v.name === "throw") {
            throw new Error("keyOf failed");
          }
          return v.name;
        },
      },
    );
    const keyedReg = defineKeyedRegistry<string, number>("test:keyed");
    const listReg = defineListRegistry<string>("test:list");

    expect(() => autoReg.attach(null as never)).toThrow(TypeError);
    expect(() =>
      autoReg.attach({ provide: "bad" } as unknown as BootRegisterContext),
    ).toThrow(TypeError);
    expect(() => autoReg.use(null as never)).toThrow(TypeError);
    expect(() => keyedReg.use({ use: 123 } as unknown as MountContext)).toThrow(
      TypeError,
    );
    expect(() => listReg.add(null as never, "x")).toThrow(TypeError);

    // Unattached registry fails with SERVICE_NOT_FOUND during dynamic mount.
    const bareHost = createHost();
    await bareHost.boot([]);
    let notFoundErr: unknown;
    try {
      bareHost.mount(
        defineDynamicPlugin("unattached", (ctx) => {
          autoReg.register(ctx, { name: "x" });
        }),
      );
    } catch (error) {
      notFoundErr = error;
    }
    expect(notFoundErr).toBeInstanceOf(ZeroError);
    if (notFoundErr instanceof ZeroError) {
      expect(notFoundErr.is("SERVICE_NOT_FOUND")).toBe(true);
    }
    await bareHost.shutdown();

    // Verify revoked BootRegisterContext, AutoKeyedRegistry single-read scope, keyOf error before onDispose,
    // and revoked MountContext rejection across all three registry types.
    const host = createHost();
    let leakedBoot!: BootRegisterContext;
    await host.boot([
      defineStaticPlugin("reg", (boot) => {
        leakedBoot = boot;
        autoReg.attach(boot);
        keyedReg.attach(boot);
        listReg.attach(boot);
      }),
    ]);

    const expectContextRevoked = (fn: () => void): void => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ZeroError);
      if (caught instanceof ZeroError) {
        expect(caught.is("CONTEXT_REVOKED")).toBe(true);
      }
    };

    const lateExplicitReg = defineKeyedRegistry<string, number>(
      "late:explicit",
    );
    const lateAutoReg = defineKeyedRegistry<string, { readonly id: string }>(
      "late:auto",
      { keyOf: (item) => item.id },
    );
    const lateListReg = defineListRegistry<string>("late:list");
    expectContextRevoked(() => lateExplicitReg.attach(leakedBoot));
    expectContextRevoked(() => lateAutoReg.attach(leakedBoot));
    expectContextRevoked(() => lateListReg.attach(leakedBoot));

    const autoSvc = host.use(autoReg.service);
    const keyedSvc = host.use(keyedReg.service);
    const listSvc = host.use(listReg.service);
    const s = createManualScope("s");
    expect(() => autoSvc.register(s.scope, undefined as never)).toThrow(
      TypeError,
    );
    expect(keyOfCalls).toBe(0);
    expect(() => autoSvc.register(s.scope, { name: "throw" })).toThrow(
      "keyOf failed",
    );
    expect(s.hookCount()).toBe(0);
    expect(autoSvc.version).toBe(0);

    // Single-read scope defense on AutoKeyedRegistry.register (must read id and onDispose once).
    let idReads = 0;
    let disposeReads = 0;
    const getterScope = {
      get id() {
        idReads += 1;
        return idReads === 1 ? "getter-owner" : "";
      },
      get onDispose() {
        disposeReads += 1;
        return disposeReads === 1 ? () => {} : undefined;
      },
    } as unknown as DisposeScope;
    autoSvc.register(getterScope, { name: "single-read" });
    expect(idReads).toBe(1);
    expect(disposeReads).toBe(1);
    expect(autoSvc.ownerOf("single-read")).toBe("getter-owner");

    // Captured MountContext after mount returns rejects with CONTEXT_REVOKED across all registries and leaves state clean.
    let leakedCtx!: MountContext;
    host.mount(
      defineDynamicPlugin("leaker", (ctx) => {
        leakedCtx = ctx;
      }),
    );
    const autoVerBefore = autoSvc.version;
    const keyedVerBefore = keyedSvc.version;
    const listVerBefore = listSvc.version;

    expectContextRevoked(() => autoReg.register(leakedCtx, { name: "late" }));
    expectContextRevoked(() => keyedReg.register(leakedCtx, "late-key", 1));
    expectContextRevoked(() => listReg.add(leakedCtx, "late-item"));
    // Passing the revoked MountContext directly as DisposeScope also rejects via onDispose with zero mutation.
    expectContextRevoked(() => autoSvc.register(leakedCtx, { name: "late-2" }));
    expectContextRevoked(() => keyedSvc.register(leakedCtx, "late-key-2", 2));
    expectContextRevoked(() => listSvc.add(leakedCtx, "late-item-2"));

    expect(autoSvc.has("late")).toBe(false);
    expect(autoSvc.has("late-2")).toBe(false);
    expect(autoSvc.version).toBe(autoVerBefore);
    expect(keyedSvc.size).toBe(0);
    expect(keyedSvc.version).toBe(keyedVerBefore);
    expect(listSvc.size).toBe(0);
    expect(listSvc.version).toBe(listVerBefore);

    await host.shutdown();
  });

  test("handles custom label override, duplicate attach rejection, and static boot rollback cleanup", async () => {
    const customExplicit = defineKeyedRegistry<string, number>(
      "custom:explicit",
      { label: "Metric" },
    );
    const customAuto = defineKeyedRegistry<string, { readonly id: string }>(
      "custom:auto",
      { label: "Handler", keyOf: (item) => item.id },
    );
    const rollbackList = defineListRegistry<string>("rollback:list");

    // Duplicate attach in the same boot fails with DUPLICATE_SERVICE.
    const dupHost = createHost();
    let dupErr: unknown;
    try {
      await dupHost.boot([
        defineStaticPlugin("p1", (boot) => {
          customExplicit.attach(boot);
          customExplicit.attach(boot);
        }),
      ]);
    } catch (error) {
      dupErr = error;
    }
    expect(dupErr).toBeInstanceOf(ZeroError);
    if (dupErr instanceof ZeroError) {
      expect(dupErr.is("DUPLICATE_SERVICE")).toBe(true);
    }

    // Custom label overrides registry id in diagnostics for both explicit and auto-keyed registries.
    const labelHost = createHost();
    await labelHost.boot([
      defineStaticPlugin("core", (boot) => {
        customExplicit.attach(boot);
        customAuto.attach(boot);
      }),
    ]);
    let explicitMissing: unknown;
    try {
      labelHost.use(customExplicit.service).require("nope");
    } catch (error) {
      explicitMissing = error;
    }
    expect(explicitMissing).toBeInstanceOf(ScopedError);
    if (explicitMissing instanceof ScopedError) {
      expect(explicitMissing.is("KEY_NOT_FOUND")).toBe(true);
      expect(explicitMissing.label).toBe("Metric");
    }
    let autoMissing: unknown;
    try {
      labelHost.use(customAuto.service).require("nope");
    } catch (error) {
      autoMissing = error;
    }
    expect(autoMissing).toBeInstanceOf(ScopedError);
    if (autoMissing instanceof ScopedError) {
      expect(autoMissing.is("KEY_NOT_FOUND")).toBe(true);
      expect(autoMissing.label).toBe("Handler");
    }
    await labelHost.shutdown();

    // Static boot failure rolls back earlier static registrations cleanly.
    const rollbackHost = createHost();
    let capturedMap: ScopedMapView<string, number> | undefined;
    let capturedList: ScopedListView<string> | undefined;
    const bootFailure = new Error("late static failure");
    await expect(
      rollbackHost.boot([
        defineStaticPlugin("base", (boot) => {
          customExplicit.attach(boot);
          rollbackList.attach(boot);
          boot.run("seed", {
            deps: {
              metrics: customExplicit.service,
              hooks: rollbackList.service,
            },
            execute: (ctx) => {
              capturedMap = ctx.deps.metrics;
              capturedList = ctx.deps.hooks;
              ctx.deps.metrics.register(ctx, "latency", 10);
              ctx.deps.hooks.add(ctx, "boot-hook");
              expect(ctx.deps.metrics.size).toBe(1);
              expect(ctx.deps.hooks.size).toBe(1);
            },
          });
          boot.run("boom", {
            deps: {
              metrics: customExplicit.service,
              hooks: rollbackList.service,
            },
            execute: () => {
              throw bootFailure;
            },
          });
        }),
      ]),
    ).rejects.toBe(bootFailure);

    expect(capturedMap?.size).toBe(0);
    expect(capturedMap?.has("latency")).toBe(false);
    expect(capturedList?.size).toBe(0);
    expect(capturedList?.values()).toEqual([]);
  });

  test("rolls back all earlier batch entries across KeyedRegistry, AutoKeyedRegistry, and ListRegistry when host.mountAll fails", async () => {
    const keyedReg = defineKeyedRegistry<string, number>("batch:keyed");
    const autoReg = defineKeyedRegistry<string, { readonly name: string }>(
      "batch:auto",
      { keyOf: (item) => item.name },
    );
    const listReg = defineListRegistry<string>("batch:list");

    const host = createHost();
    await host.boot([
      defineStaticPlugin("batch:core", (boot) => {
        keyedReg.attach(boot);
        autoReg.attach(boot);
        listReg.attach(boot);
        boot.run("seed-baseline", {
          deps: {
            keyed: keyedReg.service,
            auto: autoReg.service,
            list: listReg.service,
          },
          execute: (ctx) => {
            ctx.deps.keyed.register(ctx, "base", 0);
            ctx.deps.auto.register(ctx, { name: "base-tool" });
            ctx.deps.list.add(ctx, "base-hook");
          },
        });
      }),
    ]);

    const p1 = defineDynamicPlugin("p1", (ctx) => {
      keyedReg.register(ctx, "shared", 1);
      autoReg.register(ctx, { name: "p1-tool" });
      listReg.add(ctx, "p1-hook");
    });
    const p2 = defineDynamicPlugin("p2", (ctx) => {
      keyedReg.register(ctx, "p2-only", 2);
      autoReg.register(ctx, { name: "p2-tool" });
      listReg.add(ctx, "p2-hook");
      // Collides with p1's entry inside the same mountAll batch.
      keyedReg.register(ctx, "shared", 999);
    });

    let batchErr: unknown;
    try {
      host.mountAll([p1, p2]);
    } catch (error) {
      batchErr = error;
    }
    expect(batchErr).toBeInstanceOf(ScopedError);
    if (batchErr instanceof ScopedError) {
      expect(batchErr.is("DUPLICATE_KEY")).toBe(true);
      expect(batchErr.key).toBe("shared");
      expect(batchErr.owner).toBe("p1");
      expect(batchErr.label).toBe("batch:keyed");
    }

    const keyed = host.use(keyedReg.service);
    const auto = host.use(autoReg.service);
    const list = host.use(listReg.service);
    expect(keyed.keys()).toEqual(["base"]);
    expect(auto.keys()).toEqual(["base-tool"]);
    expect(list.values()).toEqual(["base-hook"]);
    expect(host.mountedPlugins()).toEqual([]);

    await host.shutdown();
  });
});

describe("layer2/scoped GC reclamation", () => {
  test("does not retain payloads or derived values across repeated dynamic hot swaps", async () => {
    interface HeavyTool {
      readonly name: string;
      readonly buf: Uint8Array;
    }

    const toolReg = defineKeyedRegistry<string, HeavyTool>("gc:tools", {
      keyOf: (t) => t.name,
    });
    const host = createHost();
    await host.boot([
      defineStaticPlugin("gc:core", (boot) => {
        toolReg.attach(boot);
      }),
    ]);

    const tools = host.use(toolReg.service);
    const refs: TrackedRef[] = [];
    const compiled = createDerived(tools, (reg) => {
      const tool = reg.get("hot-tool");
      if (tool === undefined) {
        return undefined;
      }
      return {
        name: tool.name,
        copy: new Uint8Array(16 * 1024),
        len: tool.buf.byteLength,
      };
    });

    const runSwap = (index: number): void => {
      const payload: HeavyTool = {
        name: "hot-tool",
        buf: new Uint8Array(16 * 1024),
      };
      const plugin = defineDynamicPlugin("gc:dyn", (ctx) => {
        toolReg.register(ctx, payload);
      });
      host.mount(plugin);
      const val = compiled.get();
      expect(val?.len).toBe(16 * 1024);
      expect(tools.values()).toHaveLength(1);
      if (index % 200 === 0 && val !== undefined) {
        refs.push(trackRef(`raw:${index}`, payload));
        refs.push(trackRef(`derived:${index}`, val));
      }
      expect(host.unmount(plugin)).toBe(true);
    };

    for (let i = 0; i < 1000; i++) {
      runSwap(i);
    }
    expect(tools.size).toBe(0);
    expect(compiled.version).toBe(tools.version);
    expect(refs.length).toBe(10);
    await expectCollected(refs);
    await host.shutdown();
  });

  test("releases entry, object key, and value references after dispose even when a custom DisposeScope retains its hooks", async () => {
    const map = createScopedMap<object, object>({ label: "gc-map" });
    const list = createScopedList<object>();
    // createManualScope intentionally retains registeredHooks after dispose().
    const survivingScope = createManualScope("surviving-owner");
    const refs: TrackedRef[] = [];

    const registerAndDispose = (): void => {
      const mapKey = { kind: "key", buf: new Uint8Array(64 * 1024) };
      const mapVal = { kind: "map-val", buf: new Uint8Array(64 * 1024) };
      const listVal = { kind: "list-val", buf: new Uint8Array(64 * 1024) };
      refs.push(
        trackRef("map:key", mapKey),
        trackRef("map:val", mapVal),
        trackRef("list:val", listVal),
      );
      map.register(survivingScope.scope, mapKey, mapVal);
      list.add(survivingScope.scope, listVal);
      survivingScope.dispose();
    };

    registerAndDispose();
    await expectCollected(refs);

    // Keep container and scope strongly reachable past GC verification.
    expect(survivingScope.hookCount()).toBe(2);
    expect(map.size).toBe(0);
    expect(list.size).toBe(0);
  });

  test("releases key and value references when registration fails during re-entrant DUPLICATE_KEY race or throwing onDispose", async () => {
    const map = createScopedMap<object, object>({ label: "gc-race" });
    const list = createScopedList<object>();
    const retainedHooks: (() => void)[] = [];
    const raceRefs: TrackedRef[] = [];

    // 1. Re-entrant DUPLICATE_KEY race: outer scope retains the loser's hook.
    const winnerScope = createManualScope("winner");
    const runRace = (): void => {
      const sharedKey = { kind: "shared-key", buf: new Uint8Array(64 * 1024) };
      const winnerVal = { kind: "winner-val", buf: new Uint8Array(64 * 1024) };
      const loserVal = { kind: "loser-val", buf: new Uint8Array(64 * 1024) };
      raceRefs.push(trackRef("race:loserVal", loserVal));

      const outerScope: DisposeScope = {
        id: "loser",
        onDispose(hook) {
          retainedHooks.push(hook);
          map.register(winnerScope.scope, sharedKey, winnerVal);
        },
      };

      let err: unknown;
      try {
        map.register(outerScope, sharedKey, loserVal);
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(ScopedError);
      raceRefs.push(
        trackRef("race:sharedKey", sharedKey),
        trackRef("race:winnerVal", winnerVal),
      );
    };

    runRace();
    // While winner is still active, loserVal must already be collectable despite retainedHooks.
    await expectCollected([raceRefs[0]!]);

    // Once winner disposes, sharedKey and winnerVal must also be collectable despite loser's retainedHooks.
    winnerScope.dispose();
    await expectCollected(raceRefs);

    // 2. Throwing onDispose after capturing the hook: neither map nor list retains key/value.
    const throwRefs: TrackedRef[] = [];
    const throwingScope: DisposeScope = {
      id: "throwing-scope",
      onDispose(hook) {
        retainedHooks.push(hook);
        throw new Error("onDispose failed after recording hook");
      },
    };

    const runThrowingRegistrations = (): void => {
      const mapKey = { kind: "throw-key", buf: new Uint8Array(64 * 1024) };
      const mapVal = { kind: "throw-map-val", buf: new Uint8Array(64 * 1024) };
      const listVal = {
        kind: "throw-list-val",
        buf: new Uint8Array(64 * 1024),
      };
      throwRefs.push(
        trackRef("throw:mapKey", mapKey),
        trackRef("throw:mapVal", mapVal),
        trackRef("throw:listVal", listVal),
      );

      expect(() => map.register(throwingScope, mapKey, mapVal)).toThrow(
        "onDispose failed after recording hook",
      );
      expect(() => list.add(throwingScope, listVal)).toThrow(
        "onDispose failed after recording hook",
      );
    };

    runThrowingRegistrations();
    await expectCollected(throwRefs);

    // Invoking all captured hooks from failed registrations must be harmless no-ops.
    const mapVerBefore = map.version;
    const listVerBefore = list.version;
    for (const hook of retainedHooks) {
      hook();
    }
    expect(retainedHooks.length).toBe(3);
    expect(map.version).toBe(mapVerBefore);
    expect(list.version).toBe(listVerBefore);
    expect(winnerScope.hookCount()).toBe(1);
  });
});

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Expect<T extends true> = T;

describe("layer2/scoped compile-time type contracts", () => {
  test("enforces defineKeyedRegistry overload exclusivity, inference, read-only views, and ScopedError narrowing", () => {
    interface Tool {
      readonly name: string;
    }

    // Automatic inference from keyOf without explicit generics.
    const inferredAuto = defineKeyedRegistry("typed:auto-infer", {
      keyOf: (tool: Tool) => tool.name,
    });
    const _assertInferredAuto: Expect<
      Equal<typeof inferredAuto, AutoKeyedRegistryDefinition<string, Tool>>
    > = true;
    expect(_assertInferredAuto).toBe(true);

    // Explicit-key overloads (omitted options, label-only, explicit keyOf: undefined).
    const explicitBare = defineKeyedRegistry<string, number>("typed:explicit");
    const explicitLabeled = defineKeyedRegistry<string, number>(
      "typed:explicit-label",
      { label: "counts" },
    );
    const explicitUndefKeyOf = defineKeyedRegistry<string, number>(
      "typed:explicit-undef",
      { keyOf: undefined },
    );
    const _assertExplicitBare: Expect<
      Equal<typeof explicitBare, KeyedRegistryDefinition<string, number>>
    > = true;
    const _assertExplicitLabeled: Expect<
      Equal<typeof explicitLabeled, KeyedRegistryDefinition<string, number>>
    > = true;
    const _assertExplicitUndef: Expect<
      Equal<typeof explicitUndefKeyOf, KeyedRegistryDefinition<string, number>>
    > = true;
    expect(
      _assertExplicitBare && _assertExplicitLabeled && _assertExplicitUndef,
    ).toBe(true);

    // Non-literal options objects with incompatible or optional keyOf must NOT fall back to explicit-key overload.
    const checkRejections = (
      ctx: MountContext,
      mapView: ScopedMapView<string, number>,
      listView: ScopedListView<number>,
      err: ScopedError,
    ): void => {
      const wrongKeyOfOpts = { label: "tools", keyOf: (_tool: Tool) => 123 };
      // @ts-expect-error mismatched non-literal keyOf must not silently match explicit-key overload
      defineKeyedRegistry<string, Tool>("typed:bad-keyof", wrongKeyOfOpts);

      const maybeKeyOfOpts: {
        readonly label?: string;
        readonly keyOf?: (tool: Tool) => string;
      } = { label: "tools" };
      // @ts-expect-error optional keyOf must not silently match explicit-key overload
      defineKeyedRegistry<string, Tool>("typed:maybe-keyof", maybeKeyOfOpts);

      // @ts-expect-error AutoKeyedRegistryDefinition.register does not accept an explicit key
      inferredAuto.register(ctx, "k", { name: "k" });

      // @ts-expect-error KeyedRegistryDefinition.register requires an explicit key
      explicitBare.register(ctx, 42);

      // @ts-expect-error ScopedMapView does not expose register
      mapView.register(ctx, "a", 1);

      // @ts-expect-error ScopedListView does not expose add
      listView.add(ctx, 1);

      if (err.is("DUPLICATE_KEY")) {
        const _dupCode: Expect<Equal<typeof err.code, "DUPLICATE_KEY">> = true;
        void _dupCode;
      }
      if (err.is("KEY_NOT_FOUND")) {
        const _notFoundCode: Expect<Equal<typeof err.code, "KEY_NOT_FOUND">> =
          true;
        void _notFoundCode;
      }
    };
    expect(typeof checkRejections).toBe("function");
  });
});
