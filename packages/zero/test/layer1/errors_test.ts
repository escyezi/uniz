import { describe, expect, test } from "bun:test";
import {
  createDisposeError,
  createDuplicateServiceError,
  type DisposeFailure,
  formatDisposeFailure,
  formatErrorSummary,
  wrapRollbackError,
  ZeroError,
} from "../../src/layer1/errors.ts";

describe("layer1 errors", () => {
  test("constructs general ZeroError with optional cause, defensive frozen details, and .is(code) narrowing", () => {
    const bare = new ZeroError("INVALID_ARGUMENT", "bad input");
    expect(bare).toBeInstanceOf(Error);
    expect(bare).toBeInstanceOf(ZeroError);
    expect(bare.name).toBe("ZeroError");
    expect(bare.code).toBe("INVALID_ARGUMENT");
    expect(bare.message).toBe("bad input");
    expect("cause" in bare).toBe(false);
    expect(bare.details).toBeUndefined();
    expect(bare.is("INVALID_ARGUMENT")).toBe(true);
    expect(bare.is("DISPOSE_FAILED")).toBe(false);

    const explicitUndefinedCause = new ZeroError("ROLLBACK_FAILED", "msg", {
      cause: undefined,
    });
    expect("cause" in explicitUndefinedCause).toBe(true);
    expect(explicitUndefinedCause.cause).toBeUndefined();
    expect(explicitUndefinedCause.details).toBeUndefined();

    // Array details (e.g. cycle) are defensively copied and frozen.
    const rawCycle = ["core:a", "core:b", "core:a"];
    const cycleErr = new ZeroError("DEPENDENCY_CYCLE", "cycle", {
      details: { cycle: rawCycle },
    });
    rawCycle.push("tamper");
    expect(cycleErr.details).toEqual({ cycle: ["core:a", "core:b", "core:a"] });
    expect(Object.isFrozen(cycleErr.details)).toBe(true);
    expect(Object.isFrozen(cycleErr.details?.cycle)).toBe(true);

    // Failures inside details are deeply copied and frozen.
    const root = new Error("root");
    const firstFailure: {
      stage: "dynamic";
      pluginId: string;
      hookIndex: number;
      error: unknown;
    } = {
      stage: "dynamic",
      pluginId: "dyn",
      hookIndex: 1,
      error: new Error("d1"),
    };
    const rawFailures: DisposeFailure[] = [
      {
        stage: "stop",
        pluginId: "core",
        unitKind: "provide",
        serviceId: "core:http",
        unitLabel: 'service "core:http" (plugin "core")',
        hookIndex: 2,
        error: "stop-fail",
      },
      firstFailure,
      {
        stage: "static",
        pluginId: "core",
        unitKind: "run",
        runName: "seed",
        unitLabel: 'boot.run "seed" (plugin "core")',
        hookIndex: 0,
        error: "d2",
      },
    ];
    const withFailures: ZeroError = new ZeroError(
      "ROLLBACK_FAILED",
      "wrapped",
      {
        cause: root,
        details: { operation: "boot()", failures: rawFailures },
      },
    );
    firstFailure.pluginId = "tampered";
    rawFailures.push({
      stage: "dynamic",
      pluginId: "late",
      hookIndex: 0,
      error: "tamper",
    });

    expect(withFailures.cause).toBe(root);
    expect(withFailures.is("ROLLBACK_FAILED")).toBe(true);
    if (withFailures.is("ROLLBACK_FAILED")) {
      expect(withFailures.details?.operation).toBe("boot()");
      expect(withFailures.details?.failures).toEqual([
        {
          stage: "stop",
          pluginId: "core",
          unitKind: "provide",
          serviceId: "core:http",
          unitLabel: 'service "core:http" (plugin "core")',
          hookIndex: 2,
          error: "stop-fail",
        },
        {
          stage: "dynamic",
          pluginId: "dyn",
          hookIndex: 1,
          error: firstFailure.error,
        },
        {
          stage: "static",
          pluginId: "core",
          unitKind: "run",
          runName: "seed",
          unitLabel: 'boot.run "seed" (plugin "core")',
          hookIndex: 0,
          error: "d2",
        },
      ]);
      expect(Object.isFrozen(withFailures.details)).toBe(true);
      expect(Object.isFrozen(withFailures.details?.failures)).toBe(true);
      expect(Object.isFrozen(withFailures.details?.failures[0])).toBe(true);
      expect(Object.isFrozen(withFailures.details?.failures[1])).toBe(true);
      expect(Object.isFrozen(withFailures.details?.failures[2])).toBe(true);
    }

    const startAborted = new ZeroError("START_ABORTED", "aborted", {
      details: { reason: "shutdown" },
    });
    expect(startAborted.is("START_ABORTED")).toBe(true);
    expect(startAborted.details).toEqual({ reason: "shutdown" });
    expect(Object.isFrozen(startAborted.details)).toBe(true);

    const emptyFailures = new ZeroError("DISPOSE_FAILED", "empty", {
      details: { operation: "shutdown()", failures: [] },
    });
    expect(emptyFailures.details?.failures).toEqual([]);
    expect(Object.isFrozen(emptyFailures.details?.failures)).toBe(true);
  });

  test("formatErrorSummary and formatDisposeFailure format Error, primitives, and unprintable values without throwing", () => {
    expect(formatErrorSummary(new Error("boom"))).toBe("boom");
    expect(formatErrorSummary(new TypeError(""))).toBe("TypeError");

    const nonStringMessageErr = new Error("ignored");
    Object.defineProperty(nonStringMessageErr, "message", { value: 42 });
    expect(formatErrorSummary(nonStringMessageErr)).toBe("42");

    const emptyErr = new Error("");
    emptyErr.name = "";
    expect(formatErrorSummary(emptyErr)).toBe("");

    const throwingMessageErr = new Error("ok");
    Object.defineProperty(throwingMessageErr, "message", {
      get() {
        throw new Error("getter boom");
      },
    });
    expect(formatErrorSummary(throwingMessageErr)).toBe("[unprintable error]");

    expect(formatErrorSummary(null)).toBe("null");
    expect(formatErrorSummary(undefined)).toBe("undefined");
    expect(formatErrorSummary(0)).toBe("0");
    expect(formatErrorSummary(false)).toBe("false");
    expect(formatErrorSummary("")).toBe("");
    expect(formatErrorSummary(Symbol("sym"))).toBe("Symbol(sym)");
    expect(formatErrorSummary(10n)).toBe("10");

    const nullProto = Object.create(null) as unknown;
    const throwingToString = {
      toString() {
        throw new Error("evil toString");
      },
    };
    const throwingToPrimitive = {
      [Symbol.toPrimitive]() {
        throw new Error("evil toPrimitive");
      },
    };
    const throwingProxy = new Proxy(
      {},
      {
        get() {
          throw new Error("evil proxy");
        },
      },
    );

    expect(formatErrorSummary(nullProto)).toBe("[unprintable error]");
    expect(formatErrorSummary(throwingToString)).toBe("[unprintable error]");
    expect(formatErrorSummary(throwingToPrimitive)).toBe("[unprintable error]");
    expect(formatErrorSummary(throwingProxy)).toBe("[unprintable error]");

    expect(
      formatDisposeFailure({
        stage: "dynamic",
        pluginId: "greeter",
        hookIndex: 2,
        error: new Error("boom"),
      }),
    ).toBe('dynamic plugin "greeter" hook[2]: boom');
    expect(
      formatDisposeFailure({
        stage: "stop",
        pluginId: "core",
        unitKind: "run",
        runName: "worker",
        unitLabel: 'boot.run "worker" (plugin "core")',
        hookIndex: 1,
        error: nullProto,
      }),
    ).toBe('boot.run "worker" (plugin "core") onStop[1]: [unprintable error]');
    expect(
      formatDisposeFailure({
        stage: "static",
        pluginId: "core",
        unitKind: "provide",
        serviceId: "core:db",
        unitLabel: 'service "core:db" (plugin "core")',
        hookIndex: 0,
        error: nullProto,
      }),
    ).toBe('service "core:db" (plugin "core") hook[0]: [unprintable error]');
  });

  test("createDuplicateServiceError builds frozen DUPLICATE_SERVICE errors for provided/bound and same/different references", () => {
    const cases: readonly {
      readonly sameReference: boolean;
      readonly verb: "provided" | "bound";
      readonly expectedMessage: string;
    }[] = [
      {
        sameReference: true,
        verb: "provided",
        expectedMessage:
          'Service "core:db" is already provided by plugin "p1".',
      },
      {
        sameReference: false,
        verb: "provided",
        expectedMessage:
          'Service id "core:db" is already provided by plugin "p1" (different ServiceDefinition reference).',
      },
      {
        sameReference: true,
        verb: "bound",
        expectedMessage: 'Service "core:db" is already bound by plugin "p1".',
      },
      {
        sameReference: false,
        verb: "bound",
        expectedMessage:
          'Service id "core:db" is already bound by plugin "p1" (different ServiceDefinition reference).',
      },
    ];

    for (const c of cases) {
      const err = createDuplicateServiceError({
        serviceId: "core:db",
        pluginId: "p2",
        existingPluginId: "p1",
        sameReference: c.sameReference,
        verb: c.verb,
      });
      expect(err).toBeInstanceOf(ZeroError);
      expect(err.code).toBe("DUPLICATE_SERVICE");
      expect("cause" in err).toBe(false);
      expect(err.message).toBe(c.expectedMessage);
      expect(err.details).toEqual({
        serviceId: "core:db",
        pluginId: "p2",
        existingPluginId: "p1",
        sameReference: c.sameReference,
      });
      expect(Object.isFrozen(err.details)).toBe(true);
    }
  });

  test("createDisposeError builds DISPOSE_FAILED with first failure error as cause and frozen attributed failures in details", () => {
    const err1 = new Error("first fail");
    const unprintable = Object.create(null) as unknown;
    const input: DisposeFailure[] = [
      { stage: "dynamic", pluginId: "dyn", hookIndex: 1, error: err1 },
      {
        stage: "static",
        pluginId: "core",
        unitKind: "provide",
        serviceId: "core:db",
        unitLabel: 'service "core:db" (plugin "core")',
        hookIndex: 0,
        error: "second fail",
      },
      {
        stage: "static",
        pluginId: "core",
        unitKind: "run",
        runName: "seed",
        unitLabel: 'boot.run "seed" (plugin "core")',
        hookIndex: 0,
        error: unprintable,
      },
    ];

    const disposeErr = createDisposeError("shutdown()", input);
    input.push({
      stage: "dynamic",
      pluginId: "later",
      hookIndex: 0,
      error: "later",
    });

    expect(disposeErr).toBeInstanceOf(ZeroError);
    expect(disposeErr.code).toBe("DISPOSE_FAILED");
    expect(disposeErr.cause).toBe(err1);
    expect(disposeErr.details?.operation).toBe("shutdown()");
    expect(disposeErr.details?.failures).toEqual([
      { stage: "dynamic", pluginId: "dyn", hookIndex: 1, error: err1 },
      {
        stage: "static",
        pluginId: "core",
        unitKind: "provide",
        serviceId: "core:db",
        unitLabel: 'service "core:db" (plugin "core")',
        hookIndex: 0,
        error: "second fail",
      },
      {
        stage: "static",
        pluginId: "core",
        unitKind: "run",
        runName: "seed",
        unitLabel: 'boot.run "seed" (plugin "core")',
        hookIndex: 0,
        error: unprintable,
      },
    ]);
    expect(Object.isFrozen(disposeErr.details?.failures)).toBe(true);
    expect(disposeErr.message).toBe(
      'shutdown() failed with 3 dispose error(s): dynamic plugin "dyn" hook[1]: first fail; service "core:db" (plugin "core") hook[0]: second fail; boot.run "seed" (plugin "core") hook[0]: [unprintable error]',
    );

    const undefinedFirst = createDisposeError('unmount("x")', [
      { stage: "dynamic", pluginId: "x", hookIndex: 0, error: undefined },
    ]);
    expect("cause" in undefinedFirst).toBe(true);
    expect(undefinedFirst.cause).toBeUndefined();
    expect(undefinedFirst.details?.failures).toEqual([
      { stage: "dynamic", pluginId: "x", hookIndex: 0, error: undefined },
    ]);

    const emptyDispose = createDisposeError("shutdown()", []);
    expect("cause" in emptyDispose).toBe(false);
    expect(emptyDispose.details?.failures).toEqual([]);
  });

  test("wrapRollbackError preserves primary error when rollback is clean and wraps attributed failures on dirty rollback", () => {
    const primaries: readonly unknown[] = [
      new Error("primary"),
      undefined,
      null,
      Number.NaN,
      -0,
      0,
      "",
      Object.create(null),
    ];

    for (const primary of primaries) {
      const result = wrapRollbackError("boot()", primary, []);
      expect(Object.is(result, primary)).toBe(true);
    }

    const d1 = new Error("cleanup 1");
    const d2 = Object.create(null) as unknown;
    const disposeList: DisposeFailure[] = [
      { stage: "dynamic", pluginId: "p", hookIndex: 1, error: d1 },
      { stage: "dynamic", pluginId: "p", hookIndex: 0, error: d2 },
    ];
    const wrapped = wrapRollbackError('mount("p")', undefined, disposeList);
    disposeList.push({
      stage: "dynamic",
      pluginId: "mutated",
      hookIndex: 0,
      error: "mutated",
    });

    expect(wrapped).toBeInstanceOf(ZeroError);
    const zeroErr = wrapped as ZeroError;
    expect(zeroErr.is("ROLLBACK_FAILED")).toBe(true);
    expect("cause" in zeroErr).toBe(true);
    expect(zeroErr.cause).toBeUndefined();
    if (zeroErr.is("ROLLBACK_FAILED")) {
      expect(zeroErr.details?.operation).toBe('mount("p")');
      expect(zeroErr.details?.failures).toEqual([
        { stage: "dynamic", pluginId: "p", hookIndex: 1, error: d1 },
        { stage: "dynamic", pluginId: "p", hookIndex: 0, error: d2 },
      ]);
      expect(Object.isFrozen(zeroErr.details?.failures)).toBe(true);
    }
    expect(zeroErr.message).toBe(
      'mount("p") failed (undefined) and rollback encountered 2 dispose error(s): dynamic plugin "p" hook[1]: cleanup 1; dynamic plugin "p" hook[0]: [unprintable error]',
    );
  });
});
