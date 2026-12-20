import { describe, expect, test } from "bun:test";
import {
  defineDynamicPlugin,
  defineStaticPlugin,
} from "../../src/layer0/plugin.ts";
import { defineService } from "../../src/layer0/service.ts";
import {
  addAbortListenerOnce,
  assertArray,
  assertHookFunction,
  assertNotThenable,
  assertValidId,
  getThenMethod,
  readAbortSignalAborted,
  tryReadAbortSignalReason,
  validateDynamicPlugin,
  validateService,
  validateSignalOptions,
  validateSpec,
  validateStaticPlugin,
} from "../../src/layer1/validate.ts";
import { expectZeroError } from "./test_helpers.ts";

describe("layer1 validate", () => {
  test("assertArray returns a defensive shallow copy and rejects non-arrays", () => {
    expect(assertArray([], "items")).toEqual([]);

    const original = [1, 2];
    const copied = assertArray<number>(original, "items");
    original.push(3);
    expect(copied).toEqual([1, 2]);

    for (const invalid of [
      null,
      undefined,
      "abc",
      123,
      {},
      { length: 0 },
      new Set(),
    ]) {
      const err = expectZeroError(
        () => assertArray(invalid, "boot(staticPlugins)"),
        "INVALID_ARGUMENT",
      );
      expect(err.message).toContain("boot(staticPlugins)");
      expect(err.details).toEqual({ context: "boot(staticPlugins)" });
    }
  });

  test("assertValidId validates non-empty trimmed identifiers with structured field details", () => {
    expect(assertValidId("seed-data", 'plugin "core" boot.run', "name")).toBe(
      "seed-data",
    );
    const err = expectZeroError(
      () => assertValidId(" bad ", 'plugin "core" boot.run', "name"),
      "INVALID_ARGUMENT",
    );
    expect(err.details).toEqual({
      context: 'plugin "core" boot.run',
      field: "name",
    });
  });

  test("validateService snapshots id in one read and rejects invalid shapes or ids", () => {
    const svc = defineService<string>("core:db");
    expect(validateService(svc, "ctx")).toEqual({ ref: svc, id: "core:db" });

    let idReads = 0;
    const oneShotSvc = {
      get id() {
        idReads += 1;
        return idReads === 1 ? "core:oneshot" : "";
      },
    };
    const validated = validateService(oneShotSvc, "ctx");
    expect(validated.ref).toBe(oneShotSvc as never);
    expect(validated.id).toBe("core:oneshot");
    expect(idReads).toBe(1);

    for (const invalidObj of [null, undefined, "core:db", 123, true]) {
      expectZeroError(
        () => validateService(invalidObj, "ctx"),
        "INVALID_ARGUMENT",
      );
    }

    for (const badId of [
      "",
      "   ",
      " core:db",
      "core:db ",
      "\tcore:db",
      "core:db\n",
      "\rcore:db",
      "\u00A0core:db",
      123,
      null,
      undefined,
      Symbol("id"),
      { toString: () => "core:db" },
    ]) {
      expectZeroError(
        () => validateService({ id: badId }, "ctx"),
        "INVALID_ARGUMENT",
      );
    }
  });

  test("validateStaticPlugin and validateDynamicPlugin snapshot fields once and reject invalid shapes", () => {
    const staticPlugin = defineStaticPlugin("core", () => {});
    const vs = validateStaticPlugin(staticPlugin);
    expect(vs.ref).toBe(staticPlugin);
    expect(vs.id).toBe("core");
    expect(vs.fn).toBe(staticPlugin.register);

    const dynamicPlugin = defineDynamicPlugin("feature", () => {});
    const vd = validateDynamicPlugin(dynamicPlugin);
    expect(vd.ref).toBe(dynamicPlugin);
    expect(vd.id).toBe("feature");
    expect(vd.fn).toBe(dynamicPlugin.mount);

    let kindReads = 0;
    let idReads = 0;
    let fnReads = 0;
    const registerFn = () => {};
    const oneShotStatic = {
      get kind() {
        kindReads += 1;
        return kindReads === 1 ? "static" : "dynamic";
      },
      get id() {
        idReads += 1;
        return idReads === 1 ? "oneshot-static" : "";
      },
      get register() {
        fnReads += 1;
        return fnReads === 1 ? registerFn : null;
      },
    };
    const snappedStatic = validateStaticPlugin(oneShotStatic);
    expect(snappedStatic.id).toBe("oneshot-static");
    expect(snappedStatic.fn).toBe(registerFn);
    expect([kindReads, idReads, fnReads]).toEqual([1, 1, 1]);

    let dynKindReads = 0;
    let dynIdReads = 0;
    let dynFnReads = 0;
    const mountFn = () => {};
    const oneShotDynamic = {
      get kind() {
        dynKindReads += 1;
        return dynKindReads === 1 ? "dynamic" : "static";
      },
      get id() {
        dynIdReads += 1;
        return dynIdReads === 1 ? "oneshot-dyn" : "";
      },
      get mount() {
        dynFnReads += 1;
        return dynFnReads === 1 ? mountFn : null;
      },
    };
    const snappedDynamic = validateDynamicPlugin(oneShotDynamic);
    expect(snappedDynamic.id).toBe("oneshot-dyn");
    expect(snappedDynamic.fn).toBe(mountFn);
    expect([dynKindReads, dynIdReads, dynFnReads]).toEqual([1, 1, 1]);

    for (const invalid of [
      null,
      undefined,
      "p",
      dynamicPlugin,
      { id: "s", kind: "static", register: "nope" },
      { id: " bad ", kind: "static", register: () => {} },
    ]) {
      expectZeroError(() => validateStaticPlugin(invalid), "INVALID_ARGUMENT");
    }

    for (const invalid of [
      null,
      undefined,
      42,
      staticPlugin,
      { id: "d", kind: "dynamic", mount: null },
      { id: "", kind: "dynamic", mount: () => {} },
    ]) {
      expectZeroError(() => validateDynamicPlugin(invalid), "INVALID_ARGUMENT");
    }
  });

  test("validateSpec snapshots plain/null-prototype deps once and rejects invalid specs or dep maps", () => {
    const svcA = defineService<string>("core:a");
    const svcB = defineService<number>("core:b");

    // Omitted and explicit empty deps/optDeps both yield frozen empty snapshots.
    const createFn = () => "ok";
    const omitted = validateSpec(
      { create: createFn },
      "create",
      "provide",
      "unit",
    );
    expect(omitted.fn).toBe(createFn);
    expect(omitted.deps).toEqual([]);
    expect(omitted.optDeps).toEqual([]);
    expect(Object.isFrozen(omitted.deps)).toBe(true);
    expect(Object.isFrozen(omitted.optDeps)).toBe(true);

    const explicitEmpty = validateSpec(
      { deps: {}, optDeps: {}, execute: () => {} },
      "execute",
      "run",
      "unit",
    );
    expect(explicitEmpty.deps).toEqual([]);
    expect(explicitEmpty.optDeps).toEqual([]);
    expect(Object.isFrozen(explicitEmpty.deps)).toBe(true);
    expect(Object.isFrozen(explicitEmpty.optDeps)).toBe(true);

    // Supports Object.create(null), ignores non-enumerable/symbol/inherited properties,
    // freezes returned entries, and shields from later mutation.
    const nullProtoDeps = Object.create(null) as Record<PropertyKey, unknown>;
    nullProtoDeps.a = svcA;
    Object.defineProperty(nullProtoDeps, "hidden", {
      value: "not-a-service",
      enumerable: false,
    });
    nullProtoDeps[Symbol("sym")] = "not-a-service";

    const mutableOptDeps: Record<string, unknown> = { b: svcB };
    let depsReads = 0;
    let optDepsReads = 0;
    let execReads = 0;
    const executeFn = () => {};
    const oneShotSpec = {
      get deps() {
        depsReads += 1;
        return depsReads === 1 ? nullProtoDeps : null;
      },
      get optDeps() {
        optDepsReads += 1;
        return optDepsReads === 1 ? mutableOptDeps : [];
      },
      get execute() {
        execReads += 1;
        return execReads === 1 ? executeFn : null;
      },
    };

    const validated = validateSpec(oneShotSpec, "execute", "run", "unit");
    nullProtoDeps.a = null;
    mutableOptDeps.b = null;

    expect([depsReads, optDepsReads, execReads]).toEqual([1, 1, 1]);
    expect(validated.fn).toBe(executeFn);
    expect(validated.deps).toEqual([["a", { ref: svcA, id: "core:a" }]]);
    expect(validated.optDeps).toEqual([["b", { ref: svcB, id: "core:b" }]]);
    expect(Object.isFrozen(validated.deps)).toBe(true);
    expect(Object.isFrozen(validated.deps[0])).toBe(true);
    expect(Object.isFrozen(validated.optDeps)).toBe(true);
    expect(Object.isFrozen(validated.optDeps[0])).toBe(true);

    // Rejects non-object specs and missing callback with proper grammar.
    expectZeroError(
      () => validateSpec(null, "create", "provide", "ctx"),
      "INVALID_ARGUMENT",
    );
    const missingCreate = expectZeroError(
      () => validateSpec({}, "create", "provide", "ctx"),
      "INVALID_ARGUMENT",
    );
    expect(missingCreate.message).toContain("a create function");

    const missingExec = expectZeroError(
      () => validateSpec({}, "execute", "run", "ctx"),
      "INVALID_ARGUMENT",
    );
    expect(missingExec.message).toContain("an execute function");

    // Rejects non-plain objects for deps / optDeps.
    class CustomBox {
      a = svcA;
    }
    for (const nonPlain of [
      null,
      123,
      "str",
      true,
      [],
      new Map(),
      new Date(),
      new CustomBox(),
      () => {},
    ]) {
      expectZeroError(
        () =>
          validateSpec(
            { deps: nonPlain, create: () => 1 },
            "create",
            "provide",
            "ctx",
          ),
        "INVALID_ARGUMENT",
      );
      expectZeroError(
        () =>
          validateSpec(
            { optDeps: nonPlain, execute: () => {} },
            "execute",
            "run",
            "ctx",
          ),
        "INVALID_ARGUMENT",
      );
    }

    // Rejects invalid service entries inside deps / optDeps.
    expectZeroError(
      () =>
        validateSpec(
          { deps: { bad: { id: "" } }, create: () => 1 },
          "create",
          "provide",
          "ctx",
        ),
      "INVALID_ARGUMENT",
    );
  });

  test("assertHookFunction accepts functions and rejects non-functions with hook-specific message", () => {
    expect(() => assertHookFunction(() => {}, "ctx")).not.toThrow();
    expect(() =>
      assertHookFunction(async () => {}, "ctx", "onStart"),
    ).not.toThrow();

    for (const invalid of [null, undefined, 123, "fn", {}, { call() {} }]) {
      const err = expectZeroError(
        () => assertHookFunction(invalid, "ctx", "onStop"),
        "INVALID_ARGUMENT",
      );
      expect(err.message).toContain("onStop hook must be a function");
      expect(err.details).toEqual({ context: "ctx", field: "hook" });
    }
  });

  test("validateSignalOptions validates options once, rejects forged AbortSignal prototypes, and bridges abort safely", () => {
    expect(validateSignalOptions(undefined, "host.start(options)")).toBe(
      undefined,
    );
    expect(validateSignalOptions({}, "host.start(options)")).toBe(undefined);
    expect(
      validateSignalOptions({ signal: undefined }, "host.start(options)"),
    ).toBe(undefined);

    const ac = new AbortController();
    let reads = 0;
    const oneShotOpts = {
      get signal() {
        reads += 1;
        return reads === 1 ? ac.signal : ("corrupted" as unknown);
      },
    };
    expect(validateSignalOptions(oneShotOpts, "host.start(options)")).toBe(
      ac.signal,
    );
    expect(reads).toBe(1);

    for (const invalidOpts of [null, "bad", 123, true, []]) {
      const err = expectZeroError(
        () => validateSignalOptions(invalidOpts, "host.start(options)"),
        "INVALID_ARGUMENT",
      );
      expect(err.details).toEqual({ context: "host.start(options)" });
    }

    const forgedBare = Object.create(AbortSignal.prototype) as unknown;
    const forgedShadowed = Object.create(AbortSignal.prototype, {
      aborted: { value: false },
    }) as unknown;
    const proxiedSignal = new Proxy(ac.signal, {});

    for (const badSignal of [
      null,
      123,
      "abort",
      {},
      { aborted: false },
      forgedBare,
      forgedShadowed,
      proxiedSignal,
    ]) {
      const err = expectZeroError(
        () =>
          validateSignalOptions(
            { signal: badSignal },
            "host.shutdown(options)",
          ),
        "INVALID_ARGUMENT",
      );
      expect(err.details).toEqual({
        context: "host.shutdown(options)",
        field: "signal",
      });
    }

    // Throwing signal getter propagates directly without being converted to INVALID_ARGUMENT.
    const getterBoom = new Error("signal getter boom");
    expect(() =>
      validateSignalOptions(
        {
          get signal(): AbortSignal {
            throw getterBoom;
          },
        },
        "host.start(options)",
      ),
    ).toThrow(getterBoom);

    // Intrinsic AbortSignal helpers work and detach cleanly.
    const ac2 = new AbortController();
    expect(readAbortSignalAborted(ac2.signal)).toBe(false);
    let fires = 0;
    const detach = addAbortListenerOnce(ac2.signal, () => {
      fires += 1;
    });
    detach();
    detach(); // idempotent
    ac2.abort("custom-reason");
    expect(fires).toBe(0);
    expect(readAbortSignalAborted(ac2.signal)).toBe(true);
    expect(tryReadAbortSignalReason(ac2.signal)).toEqual({
      ok: true,
      reason: "custom-reason",
    });

    // Real AbortSignal with shadowed own aborted/reason properties still reads intrinsic slots.
    const ac3 = new AbortController();
    Object.defineProperty(ac3.signal, "aborted", {
      get() {
        throw new Error("evil aborted");
      },
    });
    Object.defineProperty(ac3.signal, "reason", {
      get() {
        throw new Error("evil reason");
      },
    });
    expect(validateSignalOptions({ signal: ac3.signal }, "ctx")).toBe(
      ac3.signal,
    );
    ac3.abort("true-reason");
    expect(readAbortSignalAborted(ac3.signal)).toBe(true);
    expect(tryReadAbortSignalReason(ac3.signal)).toEqual({
      ok: true,
      reason: "true-reason",
    });

    // addAbortListenerOnce ignores synthetic abort events and still fires on real abort
    // even when an existing listener stops immediate propagation.
    const ac4 = new AbortController();
    ac4.signal.addEventListener("abort", (event) => {
      event.stopImmediatePropagation();
    });
    let fires4 = 0;
    const detach4 = addAbortListenerOnce(ac4.signal, () => {
      fires4 += 1;
    });
    ac4.signal.dispatchEvent(new Event("abort"));
    expect(fires4).toBe(0);
    ac4.abort("real-abort");
    expect(fires4).toBe(1);
    ac4.signal.dispatchEvent(new Event("abort"));
    expect(fires4).toBe(1);
    detach4();
  });

  test("getThenMethod reads .then once and propagates throwing getters", () => {
    for (const nonThenable of [
      null,
      undefined,
      0,
      "str",
      true,
      Symbol("s"),
      {},
      // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing non-callable .then property
      { then: 123 },
      // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing non-callable .then property
      Object.assign(() => {}, { then: null }),
    ]) {
      expect(getThenMethod(nonThenable)).toBeUndefined();
    }

    let reads = 0;
    const thenFn = () => {};
    // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing single-read getter snapshot
    const oneShotThenable = Object.defineProperty({}, "then", {
      get() {
        reads += 1;
        return reads === 1 ? thenFn : undefined;
      },
    });
    expect(getThenMethod(oneShotThenable)).toBe(thenFn);
    expect(reads).toBe(1);

    // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing callable thenable detection
    const callableThenable = Object.assign(() => {}, { then: thenFn });
    expect(getThenMethod(callableThenable)).toBe(thenFn);
    expect(
      Object.is(getThenMethod(Promise.resolve(1)), Promise.prototype.then),
    ).toBe(true);

    const boom = new Error("getter boom");
    // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing throwing .then getter
    const throwingThenable = Object.defineProperty({}, "then", {
      get() {
        throw boom;
      },
    });
    expect(() => getThenMethod(throwingThenable)).toThrow(boom);
  });

  test("assertNotThenable rejects promises and custom thenables safely without side effects or unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      for (const safe of [
        null,
        undefined,
        0,
        "ok",
        {},
        () => {},
        // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing non-callable .then property
        { then: "not-a-fn" },
      ]) {
        expect(() => assertNotThenable(safe, "op")).not.toThrow();
      }

      // Custom object and function thenables must NOT be invoked.
      let objectThenCalled = false;
      // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing custom object thenable rejection
      const objectThenable = Object.defineProperty({}, "then", {
        value() {
          objectThenCalled = true;
        },
      });
      const asyncErr = expectZeroError(
        () =>
          assertNotThenable(objectThenable, "op", {
            pluginId: "dyn",
            hookIndex: 2,
          }),
        "ASYNC_NOT_SUPPORTED",
      );
      expect(asyncErr.details).toEqual({
        context: "op",
        pluginId: "dyn",
        hookIndex: 2,
      });
      expect(objectThenCalled).toBe(false);

      let fnThenCalled = false;
      const fnThenable = Object.assign(() => {}, {
        // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing callable thenable rejection
        then() {
          fnThenCalled = true;
        },
      });
      expectZeroError(
        () => assertNotThenable(fnThenable, "op"),
        "ASYNC_NOT_SUPPORTED",
      );
      expect(fnThenCalled).toBe(false);

      // Native resolved and delayed-rejected Promises are rejected with no unhandled rejection.
      expectZeroError(
        () => assertNotThenable(Promise.resolve(1), "op"),
        "ASYNC_NOT_SUPPORTED",
      );
      const delayedReject = new Promise<void>((_, reject) => {
        queueMicrotask(() => reject(new Error("delayed")));
      });
      expectZeroError(
        () => assertNotThenable(delayedReject, "op"),
        "ASYNC_NOT_SUPPORTED",
      );

      // Hostile Promise subclass overriding .catch, .then, and Symbol.species still fails with ASYNC_NOT_SUPPORTED.
      class HostilePromise<T> extends Promise<T> {
        static override get [Symbol.species](): PromiseConstructor {
          throw new Error("evil species");
        }

        override catch(): never {
          throw new Error("evil catch");
        }

        // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing hostile Promise subclass override
        override then(): never {
          throw new Error("evil then");
        }
      }
      const hostile = new HostilePromise<void>(() => {});
      expectZeroError(
        () => assertNotThenable(hostile, "op"),
        "ASYNC_NOT_SUPPORTED",
      );

      // Rejected Promise with overridden instance .catch / .then must still have rejection silenced.
      const tamperedRejected = Promise.reject(new Error("tampered"));
      Object.defineProperty(tamperedRejected, "catch", {
        value() {
          throw new Error("evil catch");
        },
      });
      // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing overridden .then on rejected Promise
      Object.defineProperty(tamperedRejected, "then", {
        value() {
          throw new Error("evil then");
        },
      });
      expectZeroError(
        () => assertNotThenable(tamperedRejected, "op"),
        "ASYNC_NOT_SUPPORTED",
      );

      // Flush microtask and macrotask ticks to ensure no unhandledRejection fires.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
