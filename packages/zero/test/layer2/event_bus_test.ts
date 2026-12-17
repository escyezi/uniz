import { describe, expect, test } from "bun:test";
import {
  type BootRegisterContext,
  createDerived,
  createEventBus,
  createHost,
  defineDynamicPlugin,
  defineEventBus,
  defineService,
  defineStaticPlugin,
  type DisposeScope,
  type EventBus,
  type EventBusDefinition,
  EventBusError,
  type EventErrorHandler,
  type EventListener,
  type EventListenerFailure,
  type EventName,
  type EventSubscriber,
  type MountContext,
  ZeroError,
} from "../../src/index.ts";
import {
  createManualScope,
  expectCollected,
  type TrackedRef,
  trackRef,
} from "./test_helpers.ts";

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

async function catchRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject, but it fulfilled.");
}

async function withUnhandledRejectionGuard(
  fn: () => Promise<void>,
): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await fn();
    await flushMicrotasks(6);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  expect(unhandled).toEqual([]);
}

interface SampleEvents {
  readonly "message:received": {
    readonly roomId: string;
    readonly text: string;
  };
  readonly "turn:settled": { readonly roomId: string; readonly ok: boolean };
  readonly ping: void;
  readonly count: number;
  readonly anyPayload: unknown;
}

describe("layer2/event_bus dispatch and serial ordering semantics", () => {
  test("empty bus resolves cleanly and isolates unrelated topics including prototype-sensitive names", async () => {
    interface ProtoEvents {
      readonly __proto__: string;
      readonly constructor: number;
      readonly toString: boolean;
      readonly valueOf: string;
    }

    const bus = createEventBus<ProtoEvents>();
    expect(Object.isFrozen(bus)).toBe(true);
    expect(bus.size).toBe(0);
    expect(bus.version).toBe(0);
    expect(bus.listenerCount("__proto__")).toBe(0);
    expect(bus.listenerCount("constructor")).toBe(0);
    expect(bus.listenerCount("toString")).toBe(0);

    await bus.emit("__proto__", "ignored");
    await bus.emit("constructor", 1);

    const s1 = createManualScope("p1");
    const s2 = createManualScope("p2");
    const log: string[] = [];

    bus.on(s1.scope, "__proto__", (v) => {
      log.push(`proto:${v}`);
    });
    bus.on(s1.scope, "constructor", (v) => {
      log.push(`ctor:${v}`);
    });
    bus.on(s2.scope, "toString", (v) => {
      log.push(`toString:${String(v)}`);
    });
    bus.on(s2.scope, "valueOf", (v) => {
      log.push(`valueOf:${v}`);
    });

    expect(bus.size).toBe(4);
    expect(bus.listenerCount("__proto__")).toBe(1);
    expect(bus.listenerCount("constructor")).toBe(1);
    expect(bus.listenerCount("toString")).toBe(1);
    expect(bus.listenerCount("valueOf")).toBe(1);

    await bus.emit("__proto__", "safe");
    await bus.emit("toString", true);
    expect(log).toEqual(["proto:safe", "toString:true"]);

    s1.dispose();
    expect(bus.size).toBe(2);
    expect(bus.listenerCount("__proto__")).toBe(0);
    expect(bus.listenerCount("constructor")).toBe(0);
    expect(bus.listenerCount("toString")).toBe(1);

    s2.dispose();
    expect(bus.size).toBe(0);
  });

  test("executes listeners strictly serially in registration order and supports sync, async, non-void, and one-shot thenable returns", async () => {
    const bus = createEventBus<SampleEvents>();
    const s1 = createManualScope("p1");
    const s2 = createManualScope("p2");
    const s3 = createManualScope("p3");

    const gate1 = createDeferred<void>();
    const gate2 = createDeferred<void>();
    const order: string[] = [];
    let thenReads = 0;

    bus.on(s1.scope, "count", async (n) => {
      order.push(`l0:start:${n}`);
      await gate1.promise;
      order.push(`l0:end:${n}`);
      return 123 as unknown as void;
    });

    bus.on(s2.scope, "count", (n) => {
      order.push(`l1:thenable:${n}`);
      return {
        // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing single-read custom thenable
        get then() {
          thenReads += 1;
          if (thenReads > 1) {
            throw new Error("then getter must be read strictly once");
          }
          return (resolve: (value: string) => void) => {
            void gate2.promise.then(() => {
              order.push(`l1:settled:${n}`);
              resolve("ignored-value");
            });
          };
        },
      } as PromiseLike<unknown>;
    });

    bus.on(s3.scope, "count", (n) => {
      order.push(`l2:sync:${n}`);
      return n * 2;
    });

    const emitPromise = bus.emit("count", 7);
    await flushMicrotasks();
    // Listener 1 must not start until listener 0 completes.
    expect(order).toEqual(["l0:start:7"]);

    gate1.resolve();
    await flushMicrotasks();
    // Listener 2 must not start until listener 1's thenable settles.
    expect(order).toEqual(["l0:start:7", "l0:end:7", "l1:thenable:7"]);
    expect(thenReads).toBe(1);

    gate2.resolve();
    await emitPromise;
    expect(order).toEqual([
      "l0:start:7",
      "l0:end:7",
      "l1:thenable:7",
      "l1:settled:7",
      "l2:sync:7",
    ]);

    s1.dispose();
    s2.dispose();
    s3.dispose();
  });

  test("preserves falsy/undefined payloads, AbortSignal carriers, and strict-mode undefined this", async () => {
    const bus = createEventBus<SampleEvents>();
    const s = createManualScope("owner");
    const received: unknown[] = [];
    const thisValues: unknown[] = [];

    bus.on(s.scope, "anyPayload", function (this: unknown, payload) {
      thisValues.push(this);
      received.push(payload);
    });

    const controller = new AbortController();
    const samples: unknown[] = [
      undefined,
      null,
      0,
      -0,
      false,
      "",
      Number.NaN,
      0n,
      { signal: controller.signal },
    ];
    for (const sample of samples) {
      await bus.emit("anyPayload", sample);
    }

    expect(received.length).toBe(samples.length);
    for (let i = 0; i < samples.length; i++) {
      expect(Object.is(received[i], samples[i])).toBe(true);
      expect(thisValues[i]).toBeUndefined();
    }

    // void payload explicit undefined
    let pinged = false;
    bus.on(s.scope, "ping", (v) => {
      expect(v).toBeUndefined();
      pinged = true;
    });
    await bus.emit("ping", undefined);
    expect(pinged).toBe(true);

    s.dispose();
  });
});

describe("layer2/event_bus fault isolation, EventBusError, and onError", () => {
  test("aggregates sync throws and async rejections into EventBusError without stopping remaining listeners", async () => {
    await withUnhandledRejectionGuard(async () => {
      const bus = createEventBus<SampleEvents>();
      const s0 = createManualScope("plugin-0");
      const s1 = createManualScope("plugin-1");
      const s2 = createManualScope("plugin-2");
      const s3 = createManualScope("plugin-3");

      const err0 = new Error("sync failure at index 0");
      const err2 = new Error("async failure at index 2");
      const executed: string[] = [];

      bus.on(s0.scope, "count", () => {
        executed.push("l0");
        throw err0;
      });
      bus.on(s1.scope, "count", async () => {
        await Promise.resolve();
        executed.push("l1");
      });
      bus.on(s2.scope, "count", async () => {
        executed.push("l2");
        await Promise.resolve();
        throw err2;
      });
      bus.on(s3.scope, "count", () => {
        executed.push("l3");
      });

      const rejected = await catchRejection(bus.emit("count", 1));
      expect(executed).toEqual(["l0", "l1", "l2", "l3"]);
      expect(rejected).toBeInstanceOf(EventBusError);
      const busErr = rejected as EventBusError;
      expect(busErr.name).toBe("EventBusError");
      expect(busErr.code).toBe("LISTENER_FAILED");
      expect(busErr.is("LISTENER_FAILED")).toBe(true);
      expect(busErr.event).toBe("count");
      expect(busErr.cause).toBe(err0);
      expect(Object.isFrozen(busErr.failures)).toBe(true);
      expect(busErr.failures).toEqual([
        { event: "count", listenerIndex: 0, owner: "plugin-0", error: err0 },
        { event: "count", listenerIndex: 2, owner: "plugin-2", error: err2 },
      ]);
      expect(Object.isFrozen(busErr.failures[0])).toBe(true);
      expect(busErr.message).toContain('Event "count" failed in 2 listeners');
      expect(busErr.message).toContain('listener #0 (owner "plugin-0")');
      expect(busErr.message).toContain('listener #2 (owner "plugin-2")');

      // Single-failure singular message phrasing.
      s0.dispose();
      const singleRejected = await catchRejection(bus.emit("count", 2));
      expect(singleRejected).toBeInstanceOf(EventBusError);
      const singleErr = singleRejected as EventBusError;
      expect(singleErr.message).toContain(
        'Event "count" failed in 1 listener:',
      );
      expect(singleErr.failures).toEqual([
        { event: "count", listenerIndex: 1, owner: "plugin-2", error: err2 },
      ]);
      expect(singleErr.cause).toBe(err2);

      s1.dispose();
      s2.dispose();
      s3.dispose();
    });
  });

  test("handles hostile, non-Error, falsy, and unprintable thrown values without secondary TypeError", async () => {
    await withUnhandledRejectionGuard(async () => {
      const bus = createEventBus<SampleEvents>();
      const nullProto = Object.create(null) as object;
      const evilToString = {
        toString() {
          throw new Error("evil toString");
        },
      };
      const evilPrimitive = {
        [Symbol.toPrimitive]() {
          throw new Error("evil primitive");
        },
      };
      class EvilMessageError extends Error {
        override get message(): string {
          throw new Error("evil message getter");
        }
      }
      const evilMessageErr = new EvilMessageError("unused");
      const emptyMsgErr = new Error("");
      emptyMsgErr.name = "CustomNamedError";
      const nonStringNameErr = new Error("");
      Object.defineProperty(nonStringNameErr, "name", { value: 404 });
      const sym = Symbol("boom");
      // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing throwing .then getter
      const throwingThenable = Object.defineProperty({}, "then", {
        get() {
          throw new Error("hostile then getter");
        },
      });
      const hostilePromise = Promise.resolve("ok");
      Object.defineProperty(hostilePromise, "constructor", {
        get() {
          throw new Error("hostile constructor getter");
        },
      });

      const payloads: unknown[] = [
        nullProto,
        evilToString,
        evilPrimitive,
        evilMessageErr,
        emptyMsgErr,
        nonStringNameErr,
        sym,
        null,
        undefined,
        0,
        "",
      ];

      for (const thrown of payloads) {
        const s = createManualScope("hostile");
        bus.on(s.scope, "ping", () => {
          throw thrown;
        });
        const err = (await catchRejection(
          bus.emit("ping", undefined),
        )) as EventBusError;
        expect(err).toBeInstanceOf(EventBusError);
        expect(Object.is(err.cause, thrown)).toBe(true);
        expect(Object.is(err.failures[0]!.error, thrown)).toBe(true);
        expect(typeof err.message).toBe("string");
        s.dispose();
      }

      // Hostile thenable and hostile native Promise returns converge cleanly as listener failures.
      const sThen = createManualScope("thenable");
      bus.on(
        sThen.scope,
        "ping",
        () => throwingThenable as PromiseLike<unknown>,
      );
      bus.on(sThen.scope, "ping", () => hostilePromise);
      const errThen = (await catchRejection(
        bus.emit("ping", undefined),
      )) as EventBusError;
      expect(errThen).toBeInstanceOf(EventBusError);
      expect(errThen.failures.length).toBe(2);
      expect((errThen.failures[0]!.error as Error).message).toBe(
        "hostile then getter",
      );
      expect((errThen.failures[1]!.error as Error).message).toBe(
        "hostile constructor getter",
      );
      sThen.dispose();
    });
  });

  test("bus-level and per-call onError isolate failures in serial order and isolate throwing/rejecting onError", async () => {
    await withUnhandledRejectionGuard(async () => {
      const timeline: string[] = [];
      const busErrors: EventListenerFailure[] = [];
      const onErrorThisValues: unknown[] = [];

      const bus = createEventBus<SampleEvents>({
        async onError(this: unknown, failure) {
          onErrorThisValues.push(this);
          timeline.push(
            `bus-onError:start:${failure.listenerIndex}:${failure.owner}`,
          );
          await Promise.resolve();
          busErrors.push(failure);
          timeline.push(`bus-onError:end:${failure.listenerIndex}`);
        },
      });

      const s0 = createManualScope("a");
      const s1 = createManualScope("b");
      const s2 = createManualScope("c");

      bus.on(s0.scope, "count", () => {
        timeline.push("l0");
        throw new Error("e0");
      });
      bus.on(s1.scope, "count", () => {
        timeline.push("l1");
      });
      bus.on(s2.scope, "count", async () => {
        timeline.push("l2");
        throw new Error("e2");
      });

      // Bus-level onError is awaited immediately after each failing listener before the next runs.
      await bus.emit("count", 1);
      expect(timeline).toEqual([
        "l0",
        "bus-onError:start:0:a",
        "bus-onError:end:0",
        "l1",
        "l2",
        "bus-onError:start:2:c",
        "bus-onError:end:2",
      ]);
      expect(busErrors.length).toBe(2);
      expect(Object.isFrozen(busErrors[0])).toBe(true);
      expect(onErrorThisValues).toEqual([undefined, undefined]);

      // Per-call onError overrides bus-level onError for this call only.
      const callErrors: EventListenerFailure[] = [];
      await bus.emit("count", 2, {
        onError(this: unknown, failure) {
          expect(this).toBeUndefined();
          callErrors.push(failure);
        },
      });
      expect(callErrors.length).toBe(2);
      expect(busErrors.length).toBe(2);

      // Next call without per-call onError, with empty options, or with explicit undefined falls back to bus-level onError.
      await bus.emit("count", 3);
      await bus.emit("count", 4, {});
      await bus.emit("count", 5, {
        onError: undefined,
      } as unknown as { readonly onError?: EventErrorHandler });
      expect(busErrors.length).toBe(8);

      // Per-call options.onError getter is read strictly once even across multiple failing listeners.
      let emitOnErrorReads = 0;
      const oneShotCallErrors: string[] = [];
      await bus.emit("count", 6, {
        get onError(): EventErrorHandler {
          emitOnErrorReads += 1;
          return emitOnErrorReads === 1
            ? (failure) => {
                oneShotCallErrors.push(failure.owner);
              }
            : () => {
                throw new Error("emit options.onError must be read once");
              };
        },
      });
      expect(emitOnErrorReads).toBe(1);
      expect(oneShotCallErrors).toEqual(["a", "c"]);

      // Native Promises with tampered own `.then` returned by listeners or onError settle normally.
      const tamperedOrder: string[] = [];
      const tamperedBus = createEventBus<SampleEvents>();
      const sTampered = createManualScope("tampered");
      tamperedBus.on(sTampered.scope, "count", () => {
        tamperedOrder.push("l0");
        const p = Promise.resolve("ignored");
        // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing tampered own .then on a native Promise
        Object.defineProperty(p, "then", {
          value: () => {
            throw new Error("tampered own .then must not be called");
          },
        });
        return p;
      });
      tamperedBus.on(sTampered.scope, "count", () => {
        tamperedOrder.push("l1");
        throw new Error("trigger-onError");
      });
      tamperedBus.on(sTampered.scope, "count", () => {
        tamperedOrder.push("l2");
      });
      await tamperedBus.emit("count", 1, {
        onError() {
          tamperedOrder.push("onError");
          const p = Promise.resolve();
          // Non-settling own `.then` must not stall await on a native Promise.
          // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing tampered own .then on a native Promise
          Object.defineProperty(p, "then", {
            value: () => {},
          });
          return p;
        },
      });
      expect(tamperedOrder).toEqual(["l0", "l1", "onError", "l2"]);
      sTampered.dispose();

      // Sync-throwing and async-rejecting onError are silently isolated without aborting dispatch.
      const seenAfterBadOnError: string[] = [];
      let callCount = 0;
      const isolatedBus = createEventBus<SampleEvents>();
      const sBad = createManualScope("bad");
      isolatedBus.on(sBad.scope, "count", () => {
        seenAfterBadOnError.push("first");
        throw new Error("first-fail");
      });
      isolatedBus.on(sBad.scope, "count", () => {
        seenAfterBadOnError.push("second");
        throw new Error("second-fail");
      });
      isolatedBus.on(sBad.scope, "count", () => {
        seenAfterBadOnError.push("third");
      });

      await isolatedBus.emit("count", 1, {
        onError() {
          callCount += 1;
          if (callCount === 1) {
            throw new Error("onError sync throw");
          }
          return Promise.reject(new Error("onError async reject"));
        },
      });
      expect(seenAfterBadOnError).toEqual(["first", "second", "third"]);
      expect(callCount).toBe(2);

      s0.dispose();
      s1.dispose();
      s2.dispose();
      sBad.dispose();
    });
  });

  test("EventBusError constructor handles missing, primitive, one-shot getter, and mutable options safely", () => {
    const bare = new EventBusError("LISTENER_FAILED", "bare");
    expect(bare.name).toBe("EventBusError");
    expect(bare.code).toBe("LISTENER_FAILED");
    expect(bare.is("LISTENER_FAILED")).toBe(true);
    expect("event" in bare).toBe(false);
    expect("cause" in bare).toBe(false);
    expect(bare.failures).toEqual([]);
    expect(Object.isFrozen(bare.failures)).toBe(true);

    const fromNull = new EventBusError(
      "LISTENER_FAILED",
      "from-null",
      null as unknown as undefined,
    );
    expect(fromNull.failures).toEqual([]);
    expect("cause" in fromNull).toBe(false);

    const fromPrimitive = new EventBusError(
      "LISTENER_FAILED",
      "from-prim",
      42 as unknown as undefined,
    );
    expect(fromPrimitive.failures).toEqual([]);

    const undefCause = new EventBusError("LISTENER_FAILED", "undef-cause", {
      cause: undefined,
      failures: [],
    });
    expect("cause" in undefCause).toBe(true);
    expect(undefCause.cause).toBeUndefined();
    expect(undefCause.failures).toEqual([]);

    const nonArrayFailures = new EventBusError("LISTENER_FAILED", "non-array", {
      failures: "bad" as unknown as readonly EventListenerFailure[],
    });
    expect(nonArrayFailures.failures).toEqual([]);

    const sparseFailures: EventListenerFailure[] = [];
    sparseFailures[1] = {
      event: "ev",
      listenerIndex: 1,
      owner: "p",
      error: "boom",
    };
    const fromSparse = new EventBusError("LISTENER_FAILED", "sparse", {
      failures: sparseFailures,
    });
    expect(fromSparse.failures).toEqual([
      { event: "ev", listenerIndex: 1, owner: "p", error: "boom" },
    ]);
    expect(Object.isFrozen(fromSparse.failures)).toBe(true);
    expect(Object.isFrozen(fromSparse.failures[0])).toBe(true);

    const fromInvalidElements = new EventBusError(
      "LISTENER_FAILED",
      "invalid-elements",
      {
        failures: [
          null,
          undefined,
          42,
          "bad",
        ] as unknown as readonly EventListenerFailure[],
      },
    );
    expect(fromInvalidElements.failures).toEqual([]);
    expect(Object.isFrozen(fromInvalidElements.failures)).toBe(true);

    // Defensive copy + freeze on failures, and single-read of options properties.
    const mutableFailure = {
      event: "ev",
      listenerIndex: 0,
      owner: "p",
      error: "boom",
    };
    const mutableArray: EventListenerFailure[] = [mutableFailure];
    let eventReads = 0;
    let causeReads = 0;
    let failuresReads = 0;
    const oneShotOptions = {
      get event() {
        eventReads += 1;
        return eventReads === 1 ? "ev" : "tampered";
      },
      get cause() {
        causeReads += 1;
        return causeReads === 1 ? "root-cause" : "tampered-cause";
      },
      get failures() {
        failuresReads += 1;
        return failuresReads === 1 ? mutableArray : [];
      },
    };
    const err = new EventBusError("LISTENER_FAILED", "msg", oneShotOptions);
    mutableFailure.owner = "mutated";
    mutableArray.push({
      event: "ev",
      listenerIndex: 1,
      owner: "extra",
      error: "extra",
    });

    expect(eventReads).toBe(1);
    expect(causeReads).toBe(1);
    expect(failuresReads).toBe(1);
    expect(err.event).toBe("ev");
    expect(err.cause).toBe("root-cause");
    expect(err.failures).toEqual([
      { event: "ev", listenerIndex: 0, owner: "p", error: "boom" },
    ]);
    expect(Object.isFrozen(err.failures)).toBe(true);
    expect(Object.isFrozen(err.failures[0])).toBe(true);
  });
});

describe("layer2/event_bus dynamic lifecycle, snapshot isolation, concurrency, and Versioned", () => {
  test("supports duplicate listener references per scope and preserves in-flight snapshot across dynamic add/dispose", async () => {
    const bus = createEventBus<SampleEvents>();
    const s1 = createManualScope("dup");
    const s2 = createManualScope("second");
    const s3 = createManualScope("late");
    const log: string[] = [];

    const sameFn: EventListener<number> = (n) => {
      log.push(`dup:${n}`);
    };
    bus.on(s1.scope, "count", sameFn);
    bus.on(s1.scope, "count", sameFn);
    expect(bus.size).toBe(2);
    expect(bus.listenerCount("count")).toBe(2);
    expect(s1.hookCount()).toBe(2);

    await bus.emit("count", 1);
    expect(log).toEqual(["dup:1", "dup:1"]);
    s1.dispose();
    expect(bus.size).toBe(0);
    expect(bus.listenerCount("count")).toBe(0);

    // Snapshot isolation during async emit: dispose s2 and add s3 while l0 runs.
    log.length = 0;
    const gate = createDeferred<void>();
    const s0 = createManualScope("first");
    bus.on(s0.scope, "count", async (n) => {
      log.push(`l0:start:${n}`);
      s2.dispose();
      bus.on(s3.scope, "count", (v) => {
        log.push(`l3:${v}`);
      });
      await gate.promise;
      log.push(`l0:end:${n}`);
    });
    bus.on(s2.scope, "count", (n) => {
      log.push(`l1:${n}`);
    });

    const p = bus.emit("count", 10);
    await flushMicrotasks();
    // Even though s2 was already disposed synchronously inside l0, in-flight snapshot still runs l1,
    // and newly added s3 is NOT in the in-flight snapshot.
    expect(bus.listenerCount("count")).toBe(2);
    gate.resolve();
    await p;
    expect(log).toEqual(["l0:start:10", "l0:end:10", "l1:10"]);

    // Subsequent emit uses the updated subscriber list.
    log.length = 0;
    const s0Next = createManualScope("first-next");
    s0.dispose();
    bus.on(s0Next.scope, "count", (n) => {
      log.push(`l0next:${n}`);
    });
    await bus.emit("count", 20);
    expect(log).toEqual(["l3:20", "l0next:20"]);

    // Sync snapshot capture before emit() is awaited.
    log.length = 0;
    const pendingGate = createDeferred<void>();
    const sA = createManualScope("a");
    const sB = createManualScope("b");
    bus.on(sA.scope, "count", async () => {
      await pendingGate.promise;
      log.push("a");
    });
    bus.on(sB.scope, "count", () => {
      log.push("b");
    });
    const emitBeforeUnmount = bus.emit("count", 30);
    sB.dispose();
    pendingGate.resolve();
    await emitBeforeUnmount;
    expect(log).toEqual(["l3:30", "l0next:30", "a", "b"]);

    sA.dispose();
    s0Next.dispose();
    s3.dispose();
    expect(bus.size).toBe(0);
  });

  test("handles concurrent emits, recursive re-entrant emits, and Versioned integration with createDerived", async () => {
    const bus = createEventBus<SampleEvents>();
    const subscriber: EventSubscriber<SampleEvents> = bus;
    const derived = createDerived(
      subscriber,
      (view) => `${view.size}:${view.listenerCount("count")}`,
    );
    expect(derived.get()).toBe("0:0");

    const s = createManualScope("rec");
    const events: string[] = [];
    const gate = createDeferred<void>();

    bus.on(s.scope, "count", async (n) => {
      events.push(`start:${n}`);
      if (n === 1) {
        await gate.promise;
        await bus.emit("count", 0);
      }
      events.push(`end:${n}`);
    });
    expect(derived.get()).toBe("1:1");

    const p1 = bus.emit("count", 1);
    const p2 = bus.emit("count", 2);
    await p2;
    expect(events).toEqual(["start:1", "start:2", "end:2"]);

    gate.resolve();
    await p1;
    expect(events).toEqual([
      "start:1",
      "start:2",
      "end:2",
      "start:0",
      "end:0",
      "end:1",
    ]);

    const versionBeforeDispose = bus.version;
    s.dispose();
    expect(bus.version).toBe(versionBeforeDispose + 1);
    expect(derived.get()).toBe("0:0");
  });
});

describe("layer2/event_bus validation, adversarial single-read, re-entrant onDispose, and destructuring", () => {
  test("validates createEventBus, on, listenerCount, emit, and defineEventBus arguments without state pollution", async () => {
    // createEventBus options validation & single-read snapshot.
    expect(() => createEventBus(null as unknown as undefined)).toThrow(
      TypeError,
    );
    expect(() => createEventBus([] as unknown as undefined)).toThrow(TypeError);
    expect(() =>
      createEventBus({ onError: "bad" as unknown as EventErrorHandler }),
    ).toThrow(TypeError);

    let optionReads = 0;
    const captured: string[] = [];
    const opts = {
      get onError(): EventErrorHandler {
        optionReads += 1;
        return optionReads === 1
          ? (f) => {
              captured.push(f.owner);
            }
          : () => {
              throw new Error("should not be read twice");
            };
      },
    };
    const busWithOpts = createEventBus<SampleEvents>(opts);
    expect(optionReads).toBe(1);
    const sOpt = createManualScope("snap");
    busWithOpts.on(sOpt.scope, "ping", () => {
      throw new Error("boom");
    });
    await busWithOpts.emit("ping", undefined);
    expect(captured).toEqual(["snap"]);
    sOpt.dispose();

    // on() rejects invalid event or non-function listener before touching scope.
    const bus = createEventBus<SampleEvents>();
    let scopeTouched = false;
    const spyScope: DisposeScope = {
      get id() {
        scopeTouched = true;
        return "spy";
      },
      onDispose() {
        scopeTouched = true;
      },
    };
    for (const badEvent of ["", "   ", " count", "count ", "\tcount", 123]) {
      expect(() => bus.on(spyScope, badEvent as "count", () => {})).toThrow(
        TypeError,
      );
      expect(() => bus.listenerCount(badEvent as "count")).toThrow(TypeError);
    }
    expect(() =>
      bus.on(spyScope, "count", "not-a-fn" as unknown as EventListener<number>),
    ).toThrow(TypeError);
    expect(scopeTouched).toBe(false);

    // on() rejects invalid scope and revoked scope cleanly.
    expect(() =>
      bus.on(null as unknown as DisposeScope, "count", () => {}),
    ).toThrow(TypeError);
    expect(() =>
      bus.on({ id: "  ", onDispose: () => {} }, "count", () => {}),
    ).toThrow(TypeError);
    expect(() =>
      bus.on(
        { id: "ok", onDispose: null as unknown as () => void },
        "count",
        () => {},
      ),
    ).toThrow(TypeError);

    const revoked = createManualScope("revoked");
    revoked.revoke();
    const versionBefore = bus.version;
    try {
      bus.on(revoked.scope, "count", () => {});
      throw new Error("expected ZeroError");
    } catch (error) {
      expect(error).toBeInstanceOf(ZeroError);
      expect((error as ZeroError).is("CONTEXT_REVOKED")).toBe(true);
    }
    expect(bus.size).toBe(0);
    expect(bus.version).toBe(versionBefore);

    // One-shot scope getters read strictly once & custom TypeError passes through untouched.
    let idReads = 0;
    let disposeReads = 0;
    let savedHook: (() => void) | undefined;
    const oneShotScope: DisposeScope = {
      get id() {
        idReads += 1;
        return idReads === 1 ? "one-shot" : "";
      },
      get onDispose() {
        disposeReads += 1;
        return disposeReads === 1
          ? function (this: unknown, hook: () => void) {
              expect(this).toBe(oneShotScope);
              savedHook = hook;
            }
          : (null as unknown as (hook: () => void) => void);
      },
    };
    bus.on(oneShotScope, "count", () => {});
    expect(idReads).toBe(1);
    expect(disposeReads).toBe(1);
    expect(bus.size).toBe(1);
    // Repeated dispose invocations are strictly idempotent.
    savedHook!();
    savedHook!();
    expect(bus.size).toBe(0);
    expect(bus.listenerCount("count")).toBe(0);

    const customTypeErr = new TypeError("custom scope onDispose error");
    expect(() =>
      bus.on(
        {
          id: "throwing-scope",
          onDispose() {
            throw customTypeErr;
          },
        },
        "count",
        () => {},
      ),
    ).toThrow(customTypeErr);
    expect(bus.size).toBe(0);

    // emit() converges ALL validation errors into rejected Promises even with 0 listeners.
    for (const badEvent of ["", " ", " ping", 42]) {
      let p: Promise<void>;
      try {
        p = bus.emit(badEvent as "ping", undefined);
      } catch {
        throw new Error("emit() must not throw synchronously");
      }
      expect(await catchRejection(p)).toBeInstanceOf(TypeError);
    }
    expect(
      await catchRejection(
        bus.emit("ping", undefined, null as unknown as undefined),
      ),
    ).toBeInstanceOf(TypeError);
    expect(
      await catchRejection(
        bus.emit("ping", undefined, [] as unknown as undefined),
      ),
    ).toBeInstanceOf(TypeError);
    expect(
      await catchRejection(
        bus.emit("ping", undefined, {
          onError: 123 as unknown as EventErrorHandler,
        }),
      ),
    ).toBeInstanceOf(TypeError);
    const getterErr = new Error("hostile emit options getter");
    expect(
      await catchRejection(
        bus.emit("ping", undefined, {
          get onError(): EventErrorHandler {
            throw getterErr;
          },
        }),
      ),
    ).toBe(getterErr);

    // Destructured methods and frozen immutability.
    const { on, emit, listenerCount } = bus;
    const sDestruct = createManualScope("destruct");
    let got = 0;
    on(sDestruct.scope, "count", (n) => {
      got = n;
    });
    expect(listenerCount("count")).toBe(1);
    await emit("count", 55);
    expect(got).toBe(55);
    sDestruct.dispose();
    expect(() => {
      (bus as unknown as Record<string, unknown>)["size"] = 999;
    }).toThrow(TypeError);
  });

  test("handles inline synchronous dispose and re-entrant subscribe/dispose/emit during scope.onDispose", async () => {
    const bus = createEventBus<SampleEvents>();
    const initialVersion = bus.version;

    // 1. Inline synchronous dispose leaves size, version, and listenerCount untouched.
    const inlineScope: DisposeScope = {
      id: "inline",
      onDispose(hook) {
        hook();
      },
    };
    bus.on(inlineScope, "count", () => {
      throw new Error("should never run");
    });
    expect(bus.size).toBe(0);
    expect(bus.listenerCount("count")).toBe(0);
    expect(bus.version).toBe(initialVersion);
    await bus.emit("count", 1);

    // 2. Re-entrant subscribe + immediate dispose + emit on the SAME empty bucket during onDispose.
    const seen: number[] = [];
    const innerScope = createManualScope("inner");
    let emitDuringAddPromise: Promise<void> | undefined;
    let outerCleanup: (() => void) | undefined;

    const reentrantScope: DisposeScope = {
      id: "outer",
      onDispose(hook) {
        outerCleanup = hook;
        // Bucket exists with size === 0 and pendingAdds === 1; emit must resolve cleanly.
        emitDuringAddPromise = bus.emit("count", 99);
        // Re-entrantly add and immediately dispose another listener on the same event.
        bus.on(innerScope.scope, "count", () => {
          seen.push(-1);
        });
        innerScope.dispose();
      },
    };
    bus.on(reentrantScope, "count", (n) => {
      seen.push(n);
    });
    await emitDuringAddPromise;
    // Outer listener must survive because pendingAdds protected the shared bucket.
    expect(bus.size).toBe(1);
    expect(bus.listenerCount("count")).toBe(1);
    await bus.emit("count", 42);
    expect(seen).toEqual([42]);

    outerCleanup!();
    expect(bus.size).toBe(0);
    expect(bus.listenerCount("count")).toBe(0);

    // 3. Inline synchronous dispose followed by a throw leaves size/version untouched and prunes bucket.
    const versionBeforeInlineThrow = bus.version;
    const inlineThrowErr = new Error("inline dispose then throw");
    const inlineThrowScope: DisposeScope = {
      id: "inline-throw",
      onDispose(hook) {
        hook();
        throw inlineThrowErr;
      },
    };
    expect(() => bus.on(inlineThrowScope, "count", () => {})).toThrow(
      inlineThrowErr,
    );
    expect(bus.size).toBe(0);
    expect(bus.listenerCount("count")).toBe(0);
    expect(bus.version).toBe(versionBeforeInlineThrow);

    // 4. Existing non-empty bucket: s2.onDispose disposes sole existing s1 (both succeed and throw variants).
    const existingLog: string[] = [];
    const s1 = createManualScope("existing-1");
    bus.on(s1.scope, "count", () => {
      existingLog.push("s1");
    });
    let s2Cleanup: (() => void) | undefined;
    const s2Scope: DisposeScope = {
      id: "existing-2",
      onDispose(hook) {
        s2Cleanup = hook;
        // Empties the existing bucket while s2 has pendingAdds === 1; bucket must survive for s2.
        s1.dispose();
      },
    };
    bus.on(s2Scope, "count", () => {
      existingLog.push("s2");
    });
    expect(bus.size).toBe(1);
    expect(bus.listenerCount("count")).toBe(1);
    await bus.emit("count", 7);
    expect(existingLog).toEqual(["s2"]);

    // Now s3.onDispose disposes sole existing s2 and then throws; finally must prune the now-empty bucket.
    const s3ThrowErr = new Error("s3 failed after disposing s2");
    const s3Scope: DisposeScope = {
      id: "existing-3",
      onDispose() {
        s2Cleanup!();
        throw s3ThrowErr;
      },
    };
    expect(() => bus.on(s3Scope, "count", () => {})).toThrow(s3ThrowErr);
    expect(bus.size).toBe(0);
    expect(bus.listenerCount("count")).toBe(0);
    await bus.emit("count", 8);
    expect(existingLog).toEqual(["s2"]);
  });

  test("defineEventBus validates id, boot, and ctx with single-read semantics, destructuring, and frozen blueprint", () => {
    for (const badId of ["", "   ", " bus", "bus ", 123, null]) {
      expect(() => defineEventBus<SampleEvents>(badId as string)).toThrow(
        TypeError,
      );
    }

    const def = defineEventBus<SampleEvents>("test:bus");
    expect(Object.isFrozen(def)).toBe(true);
    expect(def.id).toBe("test:bus");
    expect(def.service.id).toBe("test:bus");
    expect(() => {
      (def as unknown as Record<string, unknown>)["id"] = "tampered";
    }).toThrow(TypeError);

    // attach() invalid boot & single-read boot.provide preserving `this`.
    expect(() => def.attach(null as unknown as BootRegisterContext)).toThrow(
      TypeError,
    );
    expect(() =>
      def.attach({ provide: "bad" } as unknown as BootRegisterContext),
    ).toThrow(TypeError);
    let provideReads = 0;
    let providedService: unknown;
    const fakeBoot = {
      get provide() {
        provideReads += 1;
        return provideReads === 1
          ? function (this: unknown, svc: unknown) {
              expect(this).toBe(fakeBoot);
              providedService = svc;
            }
          : null;
      },
    };
    const { attach, on, use } = def;
    attach(fakeBoot as unknown as BootRegisterContext);
    expect(provideReads).toBe(1);
    expect(providedService).toBe(def.service);

    // on() / use() invalid ctx & single-read ctx.use preserving `this`.
    expect(() => use(null as unknown as MountContext)).toThrow(TypeError);
    expect(() => use({ use: 123 } as unknown as MountContext)).toThrow(
      TypeError,
    );
    expect(() => on(null as unknown as MountContext, "ping", () => {})).toThrow(
      TypeError,
    );

    const backingBus = createEventBus<SampleEvents>();
    let useReads = 0;
    let idReads = 0;
    let disposeReads = 0;
    const fakeCtx = {
      get id() {
        idReads += 1;
        return idReads === 1 ? "dyn" : "";
      },
      get use() {
        useReads += 1;
        return useReads === 1
          ? function (this: unknown, svc: unknown) {
              expect(this).toBe(fakeCtx);
              expect(svc).toBe(def.service);
              return backingBus;
            }
          : null;
      },
      get onDispose() {
        disposeReads += 1;
        return disposeReads === 1 ? () => {} : null;
      },
    };
    on(fakeCtx as unknown as MountContext, "ping", () => {});
    expect(useReads).toBe(1);
    expect(idReads).toBe(1);
    expect(disposeReads).toBe(1);
    expect(backingBus.size).toBe(1);
  });
});

describe("layer2/event_bus GC reclamation", () => {
  test("releases listener closures and evicted buckets after dispose even while ManualScope stays alive", async () => {
    const bus = createEventBus<SampleEvents>();
    const survivingScope = createManualScope("survivor");
    const refs: TrackedRef[] = [];

    (() => {
      const cargo = new Uint8Array(64 * 1024);
      const listener: EventListener<number> = (n) => {
        if (cargo[0] === 255) {
          throw new Error(String(n));
        }
      };
      refs.push(trackRef("cargo", cargo), trackRef("listener", listener));
      bus.on(survivingScope.scope, "count", listener);
    })();

    expect(bus.size).toBe(1);
    survivingScope.dispose();
    expect(bus.size).toBe(0);
    expect(bus.listenerCount("count")).toBe(0);
    await expectCollected(refs);
    // Keep survivingScope and bus strongly reachable across GC to prove hook closures dropped references.
    expect(survivingScope.hookCount()).toBe(1);
    expect(bus.size).toBe(0);
  });

  test("releases unreachable EventBus and unrelated topic cargo when surviving scopes dispose or fail registration", async () => {
    const disposedScope = createManualScope("surviving-disposed");
    const retainedHooks: (() => void)[] = [];
    const throwingScope: DisposeScope = {
      id: "surviving-throwing",
      onDispose(hook) {
        retainedHooks.push(hook);
        throw new Error("onDispose failed after recording hook");
      },
    };
    const refs: TrackedRef[] = [];

    (() => {
      const busAfterDispose = createEventBus<SampleEvents>();
      const otherScope = createManualScope("other-topic");
      const otherCargo = new Uint8Array(64 * 1024);
      busAfterDispose.on(otherScope.scope, "ping", () => {
        if (otherCargo[0] === 255) {
          throw new Error("unreachable");
        }
      });
      busAfterDispose.on(disposedScope.scope, "count", () => {});
      refs.push(
        trackRef("busAfterDispose", busAfterDispose),
        trackRef("otherCargo", otherCargo),
      );
      disposedScope.dispose();

      const busAfterThrow = createEventBus<SampleEvents>();
      const throwBusOtherScope = createManualScope("throw-other");
      const throwBusCargo = new Uint8Array(64 * 1024);
      busAfterThrow.on(throwBusOtherScope.scope, "ping", () => {
        if (throwBusCargo[0] === 255) {
          throw new Error("unreachable");
        }
      });
      expect(() => busAfterThrow.on(throwingScope, "count", () => {})).toThrow(
        "onDispose failed after recording hook",
      );
      refs.push(
        trackRef("busAfterThrow", busAfterThrow),
        trackRef("throwBusCargo", throwBusCargo),
      );
    })();

    // Calling the failed registration's recorded hook later must be a safe no-op.
    retainedHooks[0]!();

    await expectCollected(refs);
    // Keep surviving scopes and retained hooks strongly reachable across GC.
    expect(disposedScope.hookCount()).toBe(1);
    expect(retainedHooks.length).toBe(1);
  });

  test("evicts ephemeral dynamic event buckets and releases settled emit payloads", async () => {
    const bus = createEventBus<Record<string, unknown>>();
    const refs: TrackedRef[] = [];

    for (let i = 0; i < 500; i++) {
      const scope = createManualScope(`ephemeral-${i}`);
      const topic = `ephemeral:topic:${i}`;
      const marker = { index: i, buf: new Uint8Array(1024) };
      if (i % 50 === 0) {
        refs.push(trackRef(`ephemeral-${i}`, marker));
      }
      bus.on(scope.scope, topic, () => {
        void marker.index;
      });
      scope.dispose();
    }
    expect(bus.size).toBe(0);

    // Emit a large payload through both success and onError paths, then verify collection.
    const liveScope = createManualScope("live");
    bus.on(liveScope.scope, "big", () => {});
    bus.on(liveScope.scope, "bigFail", () => {
      throw new Error("isolated");
    });

    await (async () => {
      const okPayload = { data: new Uint8Array(64 * 1024) };
      const failPayload = { data: new Uint8Array(64 * 1024) };
      refs.push(
        trackRef("okPayload", okPayload),
        trackRef("failPayload", failPayload),
      );
      await bus.emit("big", okPayload);
      await bus.emit("bigFail", failPayload, { onError: () => {} });
    })();

    await expectCollected(refs);
    liveScope.dispose();
  });

  test("does not leak across repeated Host + defineEventBus + createDerived hot swaps", async () => {
    const busDef = defineEventBus<SampleEvents>("gc:events");
    const host = createHost();
    await host.boot([
      defineStaticPlugin("core", (boot) => {
        busDef.attach(boot);
      }),
    ]);

    const bus = host.use(busDef.service);
    const derived = createDerived(bus, (b) => b.listenerCount("count"));
    const refs: TrackedRef[] = [];

    for (let i = 0; i < 500; i++) {
      const plugin = (() => {
        const cargo = { id: i, buf: new Uint8Array(2048) };
        if (i % 50 === 0) {
          refs.push(trackRef(`swap-${i}`, cargo));
        }
        return defineDynamicPlugin(`dyn-${i}`, (ctx) => {
          busDef.on(ctx, "count", (n) => {
            if (cargo.id < 0) {
              throw new Error(String(n));
            }
          });
        });
      })();

      host.mount(plugin);
      expect(derived.get()).toBe(1);
      await bus.emit("count", i);
      host.unmount(plugin);
      expect(derived.get()).toBe(0);
    }

    await expectCollected(refs);
    await host.shutdown();
  });
});

describe("layer2/event_bus integration with Layer 1 Host (static + dynamic)", () => {
  test("supports static boot.run, static boot.provide (with LIFO teardown), dynamic mount/hot-swap, and two-phase shutdown", async () => {
    const roomEvents = defineEventBus<SampleEvents>("uni:room-events");
    const auditService = defineService<{ readonly records: readonly string[] }>(
      "uni:audit",
    );
    const lifecycleLog: string[] = [];

    const corePlugin = defineStaticPlugin("core", (boot) => {
      roomEvents.attach(boot);

      // Static boot.provide: register resource disposal BEFORE subscribing so LIFO
      // unsubscribes before releasing the resource on shutdown.
      boot.provide(auditService, {
        deps: { events: roomEvents.service },
        create: (ctx) => {
          const records: string[] = [];
          ctx.onDispose(() => {
            lifecycleLog.push("audit:close-resource");
          });
          ctx.deps.events.on(ctx, "turn:settled", (payload) => {
            records.push(`static-provide:${payload.roomId}:${payload.ok}`);
          });
          ctx.onDispose(() => {
            lifecycleLog.push(
              `audit:after-unsubscribe:count=${ctx.deps.events.listenerCount("turn:settled")}`,
            );
          });
          return { records };
        },
      });

      // Static boot.run subscriber using native Layer 0 deps.
      boot.run("static-metrics", {
        deps: { events: roomEvents.service },
        execute: (ctx) => {
          ctx.deps.events.on(ctx, "turn:settled", (payload) => {
            lifecycleLog.push(`static-run:${payload.roomId}`);
          });
        },
      });
    });

    const host = createHost();
    await host.boot([corePlugin]);

    // Single service token in host.inspect().
    const snapshot = host.inspect();
    expect(
      snapshot.services.filter((s) => s.serviceId === "uni:room-events").length,
    ).toBe(1);

    const bus = host.use(roomEvents.service);
    const audit = host.use(auditService);
    expect(bus.size).toBe(2);

    // Dynamic plugin subscribes via one-line def.on(ctx, ...) and reads via def.use(ctx).
    const dynV1 = defineDynamicPlugin("notifier", (ctx) => {
      expect(roomEvents.use(ctx)).toBe(bus);
      roomEvents.on(ctx, "turn:settled", (payload) => {
        lifecycleLog.push(`dyn-v1:${payload.roomId}`);
      });
    });
    const dynV2 = defineDynamicPlugin("notifier", (ctx) => {
      roomEvents.on(ctx, "turn:settled", (payload) => {
        lifecycleLog.push(`dyn-v2:${payload.roomId}`);
      });
    });

    host.mount(dynV1);
    expect(bus.size).toBe(3);
    await bus.emit("turn:settled", { roomId: "r1", ok: true });
    expect(audit.records).toEqual(["static-provide:r1:true"]);
    expect(lifecycleLog).toEqual(["static-run:r1", "dyn-v1:r1"]);

    // Hot swap v1 -> v2 without restarting host.
    lifecycleLog.length = 0;
    host.unmount(dynV1);
    host.mount(dynV2);
    await bus.emit("turn:settled", { roomId: "r2", ok: false });
    expect(audit.records).toEqual([
      "static-provide:r1:true",
      "static-provide:r2:false",
    ]);
    expect(lifecycleLog).toEqual(["static-run:r2", "dyn-v2:r2"]);

    // Shutdown: Phase 1 unmounts dynamic plugins, Phase 2 disposes static units in reverse topological + LIFO order.
    lifecycleLog.length = 0;
    await host.shutdown();
    expect(bus.size).toBe(0);
    expect(bus.listenerCount("turn:settled")).toBe(0);
    // In auditService, LIFO executes: hook registered after `events.on` -> unsubscribe -> close-resource.
    expect(lifecycleLog).toEqual([
      "audit:after-unsubscribe:count=1",
      "audit:close-resource",
    ]);
  });

  test("isolates multiple Hosts sharing one defineEventBus blueprint, including custom native boot.provide with Host-scoped onError", async () => {
    const sharedDef = defineEventBus<SampleEvents>("shared:events");
    const loggerService = defineService<{ warn(msg: string): void }>(
      "app:logger",
    );
    const warnings: string[] = [];

    const hostA = createHost();
    const hostB = createHost();

    await hostA.boot([
      defineStaticPlugin("a", (boot) => {
        sharedDef.attach(boot);
      }),
    ]);

    await hostB.boot([
      defineStaticPlugin("b", (boot) => {
        boot.provide(loggerService, {
          create: () => ({
            warn(msg) {
              warnings.push(msg);
            },
          }),
        });
        boot.provide(sharedDef.service, {
          deps: { logger: loggerService },
          create: ({ deps: { logger } }) =>
            createEventBus<SampleEvents>({
              onError: (failure) => {
                logger.warn(`${failure.event}:${failure.owner}`);
              },
            }),
        });
      }),
    ]);

    const seenA: number[] = [];
    const seenB: number[] = [];
    hostA.mount(
      defineDynamicPlugin("pA", (ctx) => {
        sharedDef.on(ctx, "count", (n) => {
          seenA.push(n);
          throw new Error("a-fail");
        });
      }),
    );
    hostB.mount(
      defineDynamicPlugin("pB", (ctx) => {
        sharedDef.on(ctx, "count", (n) => {
          seenB.push(n);
          throw new Error("b-fail");
        });
      }),
    );

    const busA = hostA.use(sharedDef.service);
    const busB = hostB.use(sharedDef.service);
    expect(busA).not.toBe(busB);

    // Host A rejects with EventBusError; Host B isolates via its Host-scoped logger.
    expect(await catchRejection(busA.emit("count", 1))).toBeInstanceOf(
      EventBusError,
    );
    await busB.emit("count", 2);

    expect(seenA).toEqual([1]);
    expect(seenB).toEqual([2]);
    expect(warnings).toEqual(["count:pB"]);

    await hostA.shutdown();
    await hostB.shutdown();
  });

  test("propagates ZeroError for duplicate attach, unattached service, revoked contexts, and rolls back on boot/mount/mountAll failures", async () => {
    const busDef = defineEventBus<SampleEvents>("err:events");

    // Duplicate attach -> DUPLICATE_SERVICE.
    const dupHost = createHost();
    const dupErr = await catchRejection(
      dupHost.boot([
        defineStaticPlugin("dup", (boot) => {
          busDef.attach(boot);
          busDef.attach(boot);
        }),
      ]),
    );
    expect(dupErr).toBeInstanceOf(ZeroError);
    expect((dupErr as ZeroError).is("DUPLICATE_SERVICE")).toBe(true);

    // Unattached service -> SERVICE_NOT_FOUND.
    const emptyHost = createHost();
    await emptyHost.boot([]);
    try {
      emptyHost.mount(
        defineDynamicPlugin("missing-on", (ctx) => {
          busDef.on(ctx, "ping", () => {});
        }),
      );
      throw new Error("expected ZeroError");
    } catch (error) {
      expect(error).toBeInstanceOf(ZeroError);
      expect((error as ZeroError).is("SERVICE_NOT_FOUND")).toBe(true);
    }
    try {
      emptyHost.mount(
        defineDynamicPlugin("missing-use", (ctx) => {
          busDef.use(ctx);
        }),
      );
      throw new Error("expected ZeroError");
    } catch (error) {
      expect(error).toBeInstanceOf(ZeroError);
      expect((error as ZeroError).is("SERVICE_NOT_FOUND")).toBe(true);
    }
    await emptyHost.shutdown();

    // Static boot failure rolls back earlier static subscriptions.
    let capturedBus: EventBus<SampleEvents> | undefined;
    const failBootHost = createHost();
    const bootErr = await catchRejection(
      failBootHost.boot([
        defineStaticPlugin("rollback-boot", (boot) => {
          busDef.attach(boot);
          boot.run("sub-first", {
            deps: { events: busDef.service },
            execute: (ctx) => {
              capturedBus = ctx.deps.events;
              ctx.deps.events.on(ctx, "ping", () => {});
              expect(ctx.deps.events.size).toBe(1);
            },
          });
          boot.run("fail-second", {
            deps: { events: busDef.service },
            execute: () => {
              throw new Error("boot boom");
            },
          });
        }),
      ]),
    );
    expect((bootErr as Error).message).toBe("boot boom");
    expect(capturedBus?.size).toBe(0);

    // Revoked BootRegisterContext, BootContext, and MountContext -> CONTEXT_REVOKED.
    let leakedBoot: BootRegisterContext | undefined;
    let leakedMount: MountContext | undefined;
    let leakedBootScope: DisposeScope | undefined;

    const host = createHost();
    await host.boot([
      defineStaticPlugin("core", (boot) => {
        leakedBoot = boot;
        busDef.attach(boot);
        boot.run("capture-boot-ctx", {
          deps: { events: busDef.service },
          execute: (ctx) => {
            leakedBootScope = ctx;
          },
        });
      }),
    ]);

    const bus = host.use(busDef.service);
    expect(() => busDef.attach(leakedBoot!)).toThrow(ZeroError);
    try {
      bus.on(leakedBootScope!, "ping", () => {});
      throw new Error("expected ZeroError");
    } catch (error) {
      expect(error).toBeInstanceOf(ZeroError);
      expect((error as ZeroError).is("CONTEXT_REVOKED")).toBe(true);
    }

    host.mount(
      defineDynamicPlugin("capture-mount", (ctx) => {
        leakedMount = ctx;
        busDef.on(ctx, "count", () => {});
      }),
    );
    expect(bus.size).toBe(1);

    try {
      busDef.on(leakedMount!, "ping", () => {});
      throw new Error("expected ZeroError");
    } catch (error) {
      expect(error).toBeInstanceOf(ZeroError);
      expect((error as ZeroError).is("CONTEXT_REVOKED")).toBe(true);
    }
    try {
      busDef.use(leakedMount!);
      throw new Error("expected ZeroError");
    } catch (error) {
      expect(error).toBeInstanceOf(ZeroError);
      expect((error as ZeroError).is("CONTEXT_REVOKED")).toBe(true);
    }

    // Dynamic mount & mountAll failure rollbacks remove all partial subscriptions.
    expect(() =>
      host.mount(
        defineDynamicPlugin("bad-mount", (ctx) => {
          busDef.on(ctx, "ping", () => {});
          throw new Error("mount failed");
        }),
      ),
    ).toThrow("mount failed");
    expect(bus.size).toBe(1);
    expect(bus.listenerCount("ping")).toBe(0);

    const batch1 = defineDynamicPlugin("batch1", (ctx) => {
      busDef.on(ctx, "ping", () => {});
    });
    const batch2 = defineDynamicPlugin("batch2", (ctx) => {
      busDef.on(ctx, "ping", () => {});
      throw new Error("batch failed");
    });
    expect(() => host.mountAll([batch1, batch2])).toThrow("batch failed");
    expect(bus.size).toBe(1);
    expect(bus.listenerCount("ping")).toBe(0);

    await host.shutdown();
    expect(bus.size).toBe(0);
  });
});

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Expect<T extends true> = T;

describe("layer2/event_bus compile-time type contracts", () => {
  test("supports interface & type event maps, infers payloads, enforces EventSubscriber boundary, and narrows EventBusError", async () => {
    const symKey = Symbol("ignored");
    interface InterfaceEvents {
      readonly started: { readonly runId: string };
      readonly ping: void;
      readonly reset: undefined;
      readonly [1]: string;
      readonly [symKey]: boolean;
    }
    type AliasEvents = {
      readonly done: number;
    };

    const def = defineEventBus<InterfaceEvents>("typed:events");
    const _assertDef: Expect<
      Equal<typeof def, EventBusDefinition<InterfaceEvents>>
    > = true;
    const _assertNames: Expect<
      Equal<EventName<InterfaceEvents>, "started" | "ping" | "reset">
    > = true;
    const untypedBus = createEventBus();
    const untypedDef = defineEventBus("untyped:events");
    const aliasBus = createEventBus<AliasEvents>();
    expect(_assertDef && _assertNames).toBe(true);
    expect(untypedBus.size).toBe(0);
    expect(untypedDef.id).toBe("untyped:events");

    const bus = createEventBus<InterfaceEvents>();
    const subscriber: EventSubscriber<InterfaceEvents> = bus;
    const derived = createDerived(subscriber, (v) => v.size);
    expect(derived.get()).toBe(0);

    const s = createManualScope("typed");
    subscriber.on(s.scope, "started", (payload) => {
      const _check: Expect<Equal<typeof payload, { readonly runId: string }>> =
        true;
      void _check;
      return Promise.resolve(42);
    });
    subscriber.on(s.scope, "ping", (payload) => {
      const _check: Expect<Equal<typeof payload, void>> = true;
      void _check;
      return 123;
    });
    await bus.emit("started", { runId: "r1" });
    await bus.emit("ping", undefined);
    await bus.emit("reset", undefined);
    await aliasBus.emit("done", 1);
    s.dispose();

    const checkRejections = (
      ctx: MountContext,
      sub: EventSubscriber<InterfaceEvents>,
      b: EventBus<InterfaceEvents>,
      err: EventBusError,
    ): void => {
      // @ts-expect-error EventSubscriber hides emit()
      void sub.emit("ping", undefined);

      // @ts-expect-error unknown event name must be rejected on on()
      sub.on(ctx, "unknown", () => {});

      // @ts-expect-error unknown event name must be rejected on emit()
      void b.emit("unknown", undefined);

      // @ts-expect-error unknown event name must be rejected on listenerCount()
      sub.listenerCount("unknown");

      // @ts-expect-error unknown event name must be rejected on EventBusDefinition.on()
      def.on(ctx, "unknown", () => {});

      // @ts-expect-error wrong payload type must be rejected
      void b.emit("started", { runId: 123 });

      // @ts-expect-error emit requires explicit payload even for void events
      void b.emit("ping");

      // @ts-expect-error EventBusDefinition does not expose emit()
      void def.emit(ctx, "ping", undefined);

      // @ts-expect-error attach() takes strictly one parameter
      def.attach({} as BootRegisterContext, {});

      // @ts-expect-error EventBusDefinition.on() rejects mismatched listener payload type
      def.on(ctx, "started", (_payload: number) => {});

      // @ts-expect-error Events generic constraint rejects primitive types
      void createEventBus<string>();

      // @ts-expect-error Events generic constraint rejects primitive types on defineEventBus
      void defineEventBus<number>("bad:type");

      // @ts-expect-error omitted Events generic narrows EventName to never
      void untypedBus.emit("anything", undefined);

      // @ts-expect-error omitted Events generic narrows EventName to never on defineEventBus
      untypedDef.on(ctx, "anything", () => {});

      if (err.is("LISTENER_FAILED")) {
        const _code: Expect<Equal<typeof err.code, "LISTENER_FAILED">> = true;
        void _code;
      }
    };
    expect(typeof checkRejections).toBe("function");
  });
});
