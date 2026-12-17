import { describe, expect, test } from "bun:test";
import {
  type BootRegisterContext,
  createDerived,
  createHost,
  createPipeline,
  defineDynamicPlugin,
  definePipeline,
  defineService,
  defineStaticPlugin,
  type DisposeScope,
  type MountContext,
  passthrough,
  type PipelineDefinition,
  PipelineError,
  type PipelineMiddleware,
  type PipelineNext,
  type PipelineView,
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

async function catchRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject, but it fulfilled.");
}

describe("layer2/pipeline execution and passthrough semantics", () => {
  test("empty pipeline forwards directly to terminal and converges all errors into rejected promises", async () => {
    const pipe = createPipeline<number, number>();
    expect(Object.isFrozen(pipe)).toBe(true);
    expect(pipe.size).toBe(0);
    expect(pipe.version).toBe(0);

    // Sync return.
    expect(await pipe.execute(21, (n) => n * 2)).toBe(42);
    expect(await pipe.execute(7, passthrough)).toBe(7);

    // Native Promise returned from terminal is passed through directly.
    const nativePromise = Promise.resolve(99);
    const returned = pipe.execute(1, () => nativePromise);
    expect(returned).toBe(nativePromise);
    expect(await returned).toBe(99);

    // Sync throw converges to a rejected Promise without throwing synchronously.
    const syncErr = new Error("terminal sync boom");
    let syncPromise: Promise<number>;
    try {
      syncPromise = pipe.execute(1, () => {
        throw syncErr;
      });
    } catch {
      throw new Error("execute() must not throw synchronously");
    }
    expect(await catchRejection(syncPromise)).toBe(syncErr);

    // Async rejection propagates verbatim.
    const asyncErr = new Error("terminal async boom");
    expect(
      await catchRejection(pipe.execute(1, () => Promise.reject(asyncErr))),
    ).toBe(asyncErr);

    // Adversarial Promise with throwing constructor getter converges to rejection.
    const ctorErr = new Error("terminal hostile constructor");
    const hostilePromise = Promise.resolve(1);
    Object.defineProperty(hostilePromise, "constructor", {
      get() {
        throw ctorErr;
      },
    });
    expect(await catchRejection(pipe.execute(1, () => hostilePromise))).toBe(
      ctorErr,
    );

    // Custom thenable whose `.then` getter throws converges to rejection.
    const thenErr = new Error("terminal hostile then");
    const hostileThenable = {
      // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing throwing .then getter
      get then(): never {
        throw thenErr;
      },
    };
    expect(
      await catchRejection(pipe.execute(1, () => hostileThenable as never)),
    ).toBe(thenErr);
  });

  test("runs onion chain in registration order, transforms inputs/outputs, and preserves errors verbatim", async () => {
    const pipe = createPipeline<string, string>();
    const s1 = createManualScope("mw-one");
    const s2 = createManualScope("mw-two");
    const trace: string[] = [];

    pipe.add(s1.scope, async (input, next) => {
      trace.push(`m1:before:${input}`);
      const out = await next(`${input}+m1`);
      trace.push(`m1:after:${out}`);
      return `${out}:m1`;
    });
    pipe.add(s2.scope, async (input, next) => {
      trace.push(`m2:before:${input}`);
      const out = await next(`${input}+m2`);
      trace.push(`m2:after:${out}`);
      return `${out}:m2`;
    });

    const result = await pipe.execute("req", (input) => {
      trace.push(`terminal:${input}`);
      return `res(${input})`;
    });
    expect(result).toBe("res(req+m1+m2):m2:m1");
    expect(trace).toEqual([
      "m1:before:req",
      "m2:before:req+m1",
      "terminal:req+m1+m2",
      "m2:after:res(req+m1+m2)",
      "m1:after:res(req+m1+m2):m2",
    ]);

    // try/finally observation and lossless propagation of non-Error thrown values.
    const rawValues: readonly unknown[] = [
      new RangeError("exact error instance"),
      "plain-string-error",
      null,
      undefined,
    ];
    for (const thrown of rawValues) {
      const errPipe = createPipeline<number, number>();
      const s = createManualScope("observer");
      let finallyRan = false;
      errPipe.add(s.scope, async (n, next) => {
        try {
          return await next(n);
        } finally {
          finallyRan = true;
        }
      });
      const caught = await catchRejection(
        errPipe.execute(1, () => {
          throw thrown;
        }),
      );
      expect(finallyRan).toBe(true);
      expect(caught).toBe(thrown);
    }
  });

  test("supports sync and async short-circuiting without invoking downstream or terminal", async () => {
    for (const mode of ["sync", "async"] as const) {
      const pipe = createPipeline<string, string>();
      const s = createManualScope("short");
      let downstreamCalled = false;
      let terminalCalled = false;

      pipe.add(s.scope, (input) => {
        if (mode === "sync") {
          return `short-sync:${input}`;
        }
        return Promise.resolve(`short-async:${input}`);
      });
      pipe.add(s.scope, (input, next) => {
        downstreamCalled = true;
        return next(input);
      });

      const res = await pipe.execute("hi", (input) => {
        terminalCalled = true;
        return input;
      });
      expect(res).toBe(`short-${mode}:hi`);
      expect(downstreamCalled).toBe(false);
      expect(terminalCalled).toBe(false);
    }
  });

  test("handles falsy/undefined payloads, strict `this`, custom thenables, Promise subclasses, and adversarial Promises", async () => {
    // undefined, null, 0, false, "" are all valid inputs and outputs.
    const anyPipe = createPipeline<unknown, unknown>();
    const sAny = createManualScope("falsy");
    anyPipe.add(sAny.scope, (input, next) => next(input));
    for (const value of [undefined, null, 0, false, ""] as const) {
      expect(await anyPipe.execute(value, passthrough)).toBe(value);
    }

    // Strict mode `this === undefined` in middleware and terminal (no ScopedEntry leakage).
    const thisPipe = createPipeline<string, string>();
    const sThis = createManualScope("this-check");
    let mwRan = false;
    let termRan = false;
    thisPipe.add(sThis.scope, function (this: unknown, input, next) {
      mwRan = true;
      expect(this).toBeUndefined();
      return next(input);
    });
    await thisPipe.execute("ok", function (this: unknown, input) {
      termRan = true;
      expect(this).toBeUndefined();
      return input;
    });
    expect(mwRan).toBe(true);
    expect(termRan).toBe(true);

    // Custom thenable reads `.then` strictly once and settles properly.
    const thenablePipe = createPipeline<number, number>();
    const sThen = createManualScope("thenable");
    let thenReads = 0;
    let leakedThenableNext: PipelineNext<number, number> | undefined;
    thenablePipe.add(sThen.scope, (_input, next) => {
      leakedThenableNext = next;
      const customThenable = {
        // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing single-read custom thenable
        get then() {
          thenReads += 1;
          return (resolve: (v: number) => void) => {
            resolve(77);
          };
        },
      };
      return customThenable as unknown as Promise<number>;
    });
    expect(await thenablePipe.execute(1, passthrough)).toBe(77);
    expect(thenReads).toBe(1);
    const staleAfterThenable = await catchRejection(leakedThenableNext!(1));
    expect(staleAfterThenable).toBeInstanceOf(PipelineError);
    if (staleAfterThenable instanceof PipelineError) {
      expect(staleAfterThenable.is("STALE_NEXT_CALL")).toBe(true);
    }

    // Custom thenable whose `.then` getter throws converges to rejection and settles step.
    const badThenPipe = createPipeline<number, number>();
    const sBadThen = createManualScope("bad-thenable");
    const thenBoom = new Error("bad then getter");
    let leakedBadThenNext: PipelineNext<number, number> | undefined;
    badThenPipe.add(sBadThen.scope, (_input, next) => {
      leakedBadThenNext = next;
      return {
        // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing throwing .then getter
        get then(): never {
          throw thenBoom;
        },
      } as unknown as Promise<number>;
    });
    expect(await catchRejection(badThenPipe.execute(1, passthrough))).toBe(
      thenBoom,
    );
    const staleAfterBadThen = await catchRejection(leakedBadThenNext!(1));
    expect(staleAfterBadThen).toBeInstanceOf(PipelineError);
    if (staleAfterBadThen instanceof PipelineError) {
      expect(staleAfterBadThen.is("STALE_NEXT_CALL")).toBe(true);
    }

    // Legitimate Promise subclass assimilates properly and triggers settlement.
    class CustomPromise<T> extends Promise<T> {}
    const subPipe = createPipeline<string, string>();
    const sSub = createManualScope("subclass");
    let leakedSubNext: PipelineNext<string, string> | undefined;
    subPipe.add(sSub.scope, (_input, next) => {
      leakedSubNext = next;
      return CustomPromise.resolve("sub-ok");
    });
    expect(await subPipe.execute("x", passthrough)).toBe("sub-ok");
    const staleAfterSub = await catchRejection(leakedSubNext!("x"));
    expect(staleAfterSub).toBeInstanceOf(PipelineError);
    if (staleAfterSub instanceof PipelineError) {
      expect(staleAfterSub.is("STALE_NEXT_CALL")).toBe(true);
    }

    // Adversarial native Promises: tampered / deleted / throwing own `.then` (fulfilled & rejected)
    // and throwing `constructor` getter (both nextCalled === false and nextCalled === true).
    for (const tamperKind of [
      "override",
      "undefined",
      "throw-getter",
    ] as const) {
      for (const outcome of ["resolve", "reject"] as const) {
        const advPipe = createPipeline<string, string>();
        const sAdv = createManualScope(`adv-${tamperKind}-${outcome}`);
        let leakedAdvNext: PipelineNext<string, string> | undefined;
        let terminalInvoked = false;
        const rejectReason = new Error(`adv-reject-${tamperKind}`);

        advPipe.add(sAdv.scope, (_input, next) => {
          leakedAdvNext = next;
          const p =
            outcome === "resolve"
              ? Promise.resolve(`adv-ok-${tamperKind}`)
              : Promise.reject(rejectReason);
          if (tamperKind === "override") {
            // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing tampered own .then on native Promise
            Object.defineProperty(p, "then", {
              value: () => "hijacked",
            });
          } else if (tamperKind === "undefined") {
            // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing deleted/undefined own .then on native Promise
            Object.defineProperty(p, "then", { value: undefined });
          } else {
            // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing throwing own .then getter on native Promise
            Object.defineProperty(p, "then", {
              get() {
                throw new Error("tampered then getter");
              },
            });
          }
          return p;
        });

        const execPromise = advPipe.execute("in", (v) => {
          terminalInvoked = true;
          return v;
        });
        if (outcome === "resolve") {
          expect(await execPromise).toBe(`adv-ok-${tamperKind}`);
        } else {
          expect(await catchRejection(execPromise)).toBe(rejectReason);
        }
        expect(terminalInvoked).toBe(false);

        const staleErr = await catchRejection(leakedAdvNext!("late"));
        expect(staleErr).toBeInstanceOf(PipelineError);
        if (staleErr instanceof PipelineError) {
          expect(staleErr.is("STALE_NEXT_CALL")).toBe(true);
        }
        expect(terminalInvoked).toBe(false);
      }
    }

    // Adversarial throwing constructor getter (nextCalled === false and nextCalled === true).
    for (const callNextFirst of [false, true] as const) {
      const ctorPipe = createPipeline<string, string>();
      const sCtor = createManualScope(`ctor-${String(callNextFirst)}`);
      const ctorBoom = new Error(`ctor-boom-${String(callNextFirst)}`);
      let leakedCtorNext: PipelineNext<string, string> | undefined;
      ctorPipe.add(sCtor.scope, (input, next) => {
        leakedCtorNext = next;
        if (callNextFirst) {
          void next(input);
        }
        const p = Promise.resolve("never");
        Object.defineProperty(p, "constructor", {
          get() {
            throw ctorBoom;
          },
        });
        return p;
      });
      const caught = await catchRejection(ctorPipe.execute("in", passthrough));
      expect(caught).toBe(ctorBoom);

      const postErr = await catchRejection(leakedCtorNext!("after"));
      expect(postErr).toBeInstanceOf(PipelineError);
      if (postErr instanceof PipelineError) {
        expect(
          postErr.is(callNextFirst ? "DUPLICATE_NEXT_CALL" : "STALE_NEXT_CALL"),
        ).toBe(true);
      }
    }
  });

  test("passes AbortSignal and AsyncIterable streams through without hidden buffering", async () => {
    interface StreamRequest {
      readonly prompt: string;
      readonly signal: AbortSignal;
    }

    const streamPipe = createPipeline<StreamRequest, AsyncIterable<string>>();
    const s = createManualScope("uppercase-frame");

    streamPipe.add(s.scope, async (req, next) => {
      const upstream = await next(req);
      return (async function* () {
        for await (const chunk of upstream) {
          yield chunk.toUpperCase();
        }
      })();
    });

    const controller = new AbortController();
    const frameGate = createDeferred<void>();
    let producedCount = 0;

    const output = await streamPipe.execute(
      { prompt: "hello", signal: controller.signal },
      (req) => ({
        async *[Symbol.asyncIterator]() {
          producedCount += 1;
          yield `${req.prompt}:1`;
          await frameGate.promise;
          if (req.signal.aborted) {
            throw req.signal.reason;
          }
          producedCount += 1;
          yield `${req.prompt}:2`;
        },
      }),
    );

    const iterator = output[Symbol.asyncIterator]();
    // First frame arrives immediately before frameGate resolves (proves zero buffering).
    const first = await iterator.next();
    expect(first).toEqual({ value: "HELLO:1", done: false });
    expect(producedCount).toBe(1);

    // Abort propagates directly through the stream.
    const abortReason = new Error("client aborted");
    controller.abort(abortReason);
    frameGate.resolve();
    expect(await catchRejection(iterator.next())).toBe(abortReason);
  });
});

describe("layer2/pipeline next() guards and PipelineError", () => {
  test("rejects every form of duplicate next() invocation with DUPLICATE_NEXT_CALL and accurate metadata", async () => {
    // 1. Synchronous double call at index 0.
    {
      const pipe = createPipeline<number, number>();
      const s = createManualScope("sync-dup");
      let secondErr: unknown;
      pipe.add(s.scope, async (n, next) => {
        const first = await next(n);
        secondErr = await catchRejection(next(n));
        return first;
      });
      expect(await pipe.execute(5, passthrough)).toBe(5);
      expect(secondErr).toBeInstanceOf(PipelineError);
      if (secondErr instanceof PipelineError) {
        expect(secondErr.is("DUPLICATE_NEXT_CALL")).toBe(true);
        expect(secondErr.is("STALE_NEXT_CALL")).toBe(false);
        expect(secondErr.middlewareIndex).toBe(0);
        expect(secondErr.owner).toBe("sync-dup");
        expect(secondErr.message).toContain("#0");
        expect(secondErr.message).toContain('"sync-dup"');
      }
    }

    // 2. Two synchronous calls before any await at index 1.
    {
      const pipe = createPipeline<number, number>();
      const s0 = createManualScope("outer");
      const s1 = createManualScope("inner-dup");
      pipe.add(s0.scope, (n, next) => next(n));
      pipe.add(s1.scope, (n, next) => {
        void next(n);
        return next(n);
      });
      const err = await catchRejection(pipe.execute(1, passthrough));
      expect(err).toBeInstanceOf(PipelineError);
      if (err instanceof PipelineError) {
        expect(err.is("DUPLICATE_NEXT_CALL")).toBe(true);
        expect(err.middlewareIndex).toBe(1);
        expect(err.owner).toBe("inner-dup");
      }
    }

    // 3. Await first, then call next() twice before settling -> DUPLICATE_NEXT_CALL.
    {
      const pipe = createPipeline<string, string>();
      const s = createManualScope("async-in-flight-dup");
      let secondErr: unknown;
      pipe.add(s.scope, async (input, next) => {
        await Promise.resolve();
        const first = await next(input);
        secondErr = await catchRejection(next(input));
        return first;
      });
      expect(await pipe.execute("ok", passthrough)).toBe("ok");
      expect(secondErr).toBeInstanceOf(PipelineError);
      if (secondErr instanceof PipelineError) {
        expect(secondErr.is("DUPLICATE_NEXT_CALL")).toBe(true);
        expect(secondErr.is("STALE_NEXT_CALL")).toBe(false);
        expect(secondErr.middlewareIndex).toBe(0);
        expect(secondErr.owner).toBe("async-in-flight-dup");
      }
    }

    // 4. Await first, call next(), return early via Promise.race, then call next() again:
    // must still report DUPLICATE_NEXT_CALL (not STALE_NEXT_CALL).
    {
      const pipe = createPipeline<string, string>();
      const s = createManualScope("race-dup");
      const slowTerminal = createDeferred<string>();
      let leakedNext: PipelineNext<string, string> | undefined;

      pipe.add(s.scope, async (input, next) => {
        leakedNext = next;
        await Promise.resolve();
        const downstream = next(input);
        return await Promise.race([downstream, Promise.resolve("fast-win")]);
      });

      expect(await pipe.execute("x", () => slowTerminal.promise)).toBe(
        "fast-win",
      );
      slowTerminal.resolve("late-terminal");

      const err = await catchRejection(leakedNext!("again"));
      expect(err).toBeInstanceOf(PipelineError);
      if (err instanceof PipelineError) {
        expect(err.is("DUPLICATE_NEXT_CALL")).toBe(true);
        expect(err.middlewareIndex).toBe(0);
        expect(err.owner).toBe("race-dup");
      }
    }

    // 5. Outer resumes after execute, then leaked next() called again.
    {
      const pipe = createPipeline<string, string>();
      const s = createManualScope("post-exec-dup");
      let leaked: PipelineNext<string, string> | undefined;
      pipe.add(s.scope, (input, next) => {
        leaked = next;
        return next(input);
      });
      expect(await pipe.execute("ok", passthrough)).toBe("ok");
      const err = await catchRejection(leaked!("retry"));
      expect(err).toBeInstanceOf(PipelineError);
      if (err instanceof PipelineError) {
        expect(err.is("DUPLICATE_NEXT_CALL")).toBe(true);
        expect(err.owner).toBe("post-exec-dup");
      }
    }

    // 6. Downstream short-circuits or throws, then upstream retries next().
    for (const downstreamMode of ["short-circuit", "throw"] as const) {
      const pipe = createPipeline<string, string>();
      const sUp = createManualScope("retry-upstream");
      const sDown = createManualScope("downstream");
      pipe.add(sUp.scope, async (input, next) => {
        try {
          await next(input);
        } catch {
          // Swallow and attempt illegal retry.
        }
        return await next(input);
      });
      pipe.add(sDown.scope, () => {
        if (downstreamMode === "short-circuit") {
          return "stopped";
        }
        throw new Error("downstream fail");
      });
      const err = await catchRejection(pipe.execute("in", passthrough));
      expect(err).toBeInstanceOf(PipelineError);
      if (err instanceof PipelineError) {
        expect(err.is("DUPLICATE_NEXT_CALL")).toBe(true);
        expect(err.middlewareIndex).toBe(0);
        expect(err.owner).toBe("retry-upstream");
      }
    }

    // 7. Downstream invokes an upstream leaked next().
    {
      const pipe = createPipeline<string, string>();
      const sUp = createManualScope("leaker");
      const sDown = createManualScope("abuser");
      let upstreamNext: PipelineNext<string, string> | undefined;
      pipe.add(sUp.scope, (input, next) => {
        upstreamNext = next;
        return next(input);
      });
      pipe.add(sDown.scope, async (input) => {
        return await upstreamNext!(input);
      });
      const err = await catchRejection(pipe.execute("in", passthrough));
      expect(err).toBeInstanceOf(PipelineError);
      if (err instanceof PipelineError) {
        expect(err.is("DUPLICATE_NEXT_CALL")).toBe(true);
        expect(err.middlewareIndex).toBe(0);
        expect(err.owner).toBe("leaker");
      }
    }
  });

  test("rejects late next() calls after settlement with STALE_NEXT_CALL without running downstream", async () => {
    const scenarios = [
      "sync-throw",
      "sync-short-circuit",
      "async-short-circuit",
      "async-reject",
    ] as const;

    for (const scenario of scenarios) {
      const pipe = createPipeline<string, string>();
      const sOuter = createManualScope("outer");
      const sTarget = createManualScope(`target-${scenario}`);
      const sDown = createManualScope("downstream");
      let leakedNext: PipelineNext<string, string> | undefined;
      let downstreamRan = false;
      let terminalRan = false;
      let immediateOuterErr: unknown;

      pipe.add(sOuter.scope, async (input, next) => {
        try {
          const out = await next(input);
          immediateOuterErr = await catchRejection(leakedNext!("from-outer"));
          return out;
        } catch (error) {
          immediateOuterErr = await catchRejection(leakedNext!("from-outer"));
          throw error;
        }
      });

      pipe.add(sTarget.scope, (_input, next) => {
        leakedNext = next;
        if (scenario === "sync-throw") {
          throw new Error("boom-sync");
        }
        if (scenario === "sync-short-circuit") {
          return "short-sync";
        }
        if (scenario === "async-short-circuit") {
          return Promise.resolve("short-async");
        }
        return Promise.reject(new Error("boom-async"));
      });

      pipe.add(sDown.scope, (input, next) => {
        downstreamRan = true;
        return next(input);
      });

      const execPromise = pipe.execute("req", (input) => {
        terminalRan = true;
        return input;
      });

      if (scenario === "sync-throw") {
        // Sync throw sets stepSettled immediately even before awaiting execPromise.
        const syncLate = await catchRejection(leakedNext!("immediate"));
        expect(syncLate).toBeInstanceOf(PipelineError);
        if (syncLate instanceof PipelineError) {
          expect(syncLate.is("STALE_NEXT_CALL")).toBe(true);
          expect(syncLate.middlewareIndex).toBe(1);
          expect(syncLate.owner).toBe(`target-${scenario}`);
        }
      }

      if (scenario === "sync-throw" || scenario === "async-reject") {
        await catchRejection(execPromise);
      } else {
        await execPromise;
      }

      // Immediately after outer `await next()` resumed.
      expect(immediateOuterErr).toBeInstanceOf(PipelineError);
      if (immediateOuterErr instanceof PipelineError) {
        expect(immediateOuterErr.is("STALE_NEXT_CALL")).toBe(true);
        expect(immediateOuterErr.middlewareIndex).toBe(1);
        expect(immediateOuterErr.owner).toBe(`target-${scenario}`);
      }

      // After caller `await execute()` and in a subsequent macrotask.
      const macroErr = await new Promise<unknown>((resolve) => {
        setTimeout(() => {
          void catchRejection(leakedNext!("from-timer")).then(resolve);
        }, 0);
      });
      expect(macroErr).toBeInstanceOf(PipelineError);
      if (macroErr instanceof PipelineError) {
        expect(macroErr.is("STALE_NEXT_CALL")).toBe(true);
        expect(macroErr.middlewareIndex).toBe(1);
        expect(macroErr.owner).toBe(`target-${scenario}`);
      }

      expect(downstreamRan).toBe(false);
      expect(terminalRan).toBe(false);
    }
  });

  test("stepSettled is per-layer: upstream Promise.race early return does not break downstream next()", async () => {
    const pipe = createPipeline<string, string>();
    const sUp = createManualScope("upstream-race");
    const sDown = createManualScope("downstream-slow");
    const gate = createDeferred<void>();
    const downstreamDone = createDeferred<string>();

    pipe.add(sUp.scope, async (input, next) => {
      const p = next(input);
      return await Promise.race([p, Promise.resolve("timeout-fallback")]);
    });
    pipe.add(sDown.scope, async (input, next) => {
      await gate.promise;
      const result = await next(`${input}+down`);
      downstreamDone.resolve(result);
      return result;
    });

    const early = await pipe.execute("req", (input) => `term:${input}`);
    expect(early).toBe("timeout-fallback");

    // Release downstream after upstream already settled: downstream's own next() must succeed.
    gate.resolve();
    expect(await downstreamDone.promise).toBe("term:req+down");
  });

  test("PipelineError constructor handles omitted/non-object options, index 0, and single-read getters safely", () => {
    const bare = new PipelineError("DUPLICATE_NEXT_CALL", "dup");
    expect(bare.name).toBe("PipelineError");
    expect(bare.code).toBe("DUPLICATE_NEXT_CALL");
    expect(bare.message).toBe("dup");
    expect("middlewareIndex" in bare).toBe(false);
    expect("owner" in bare).toBe(false);

    for (const badOpts of [null, 123, "bad", true] as const) {
      const err = new PipelineError(
        "STALE_NEXT_CALL",
        "stale",
        badOpts as never,
      );
      expect(err.is("STALE_NEXT_CALL")).toBe(true);
      expect(err.is("DUPLICATE_NEXT_CALL")).toBe(false);
      expect("middlewareIndex" in err).toBe(false);
      expect("owner" in err).toBe(false);
    }

    const zeroIdx = new PipelineError("STALE_NEXT_CALL", "zero", {
      middlewareIndex: 0,
    });
    expect("middlewareIndex" in zeroIdx).toBe(true);
    expect(zeroIdx.middlewareIndex).toBe(0);
    expect("owner" in zeroIdx).toBe(false);

    let indexReads = 0;
    let ownerReads = 0;
    const singleRead = new PipelineError("DUPLICATE_NEXT_CALL", "once", {
      get middlewareIndex() {
        indexReads += 1;
        return indexReads === 1 ? 0 : 99;
      },
      get owner() {
        ownerReads += 1;
        return ownerReads === 1 ? "first" : "mutated";
      },
    });
    expect(indexReads).toBe(1);
    expect(ownerReads).toBe(1);
    expect(singleRead.middlewareIndex).toBe(0);
    expect(singleRead.owner).toBe("first");
  });
});

describe("layer2/pipeline dynamic lifecycle, concurrency, snapshots, derived, and GC", () => {
  test("supports duplicate middleware references per scope, snapshot isolation during mid-flight mutations, concurrency, re-entrancy, and createDerived", async () => {
    const pipe = createPipeline<string, string>();
    const derived = createDerived(pipe, (p) => ({
      active: p.size > 0,
      count: p.size,
      ver: p.version,
    }));
    expect(derived.get()).toEqual({ active: false, count: 0, ver: 0 });

    // Same middleware function added twice under one scope runs twice and detaches cleanly.
    const sDup = createManualScope("dup-mw");
    const appendStar: PipelineMiddleware<string, string> = (input, next) =>
      next(`${input}*`);
    pipe.add(sDup.scope, appendStar);
    pipe.add(sDup.scope, appendStar);
    expect(pipe.size).toBe(2);
    expect(pipe.version).toBe(2);
    expect(derived.get()).toEqual({ active: true, count: 2, ver: 2 });
    expect(await pipe.execute("a", passthrough)).toBe("a**");

    sDup.dispose();
    expect(pipe.size).toBe(0);
    expect(pipe.version).toBe(4);
    expect(derived.get()).toEqual({ active: false, count: 0, ver: 4 });

    // Snapshot isolation: uninstalling self + downstream and appending a new node mid-flight.
    const sSelf = createManualScope("self");
    const sDown = createManualScope("down");
    const sLate = createManualScope("late");
    const gate = createDeferred<void>();
    const midFlightLog: string[] = [];

    pipe.add(sSelf.scope, async (input, next) => {
      midFlightLog.push("self:before");
      await gate.promise;
      // Mutate topology mid-flight: remove self and downstream, add late node.
      sSelf.dispose();
      sDown.dispose();
      pipe.add(sLate.scope, (v, n) => {
        midFlightLog.push("late");
        return n(`${v}+late`);
      });
      const out = await next(`${input}+self`);
      midFlightLog.push("self:after");
      return out;
    });
    pipe.add(sDown.scope, (input, next) => {
      midFlightLog.push("down");
      return next(`${input}+down`);
    });

    const inFlight = pipe.execute("req1", (v) => `term(${v})`);
    gate.resolve();
    expect(await inFlight).toBe("term(req1+self+down)");
    expect(midFlightLog).toEqual(["self:before", "down", "self:after"]);

    // Subsequent execution sees the updated topology immediately.
    midFlightLog.length = 0;
    expect(await pipe.execute("req2", (v) => `term(${v})`)).toBe(
      "term(req2+late)",
    );
    expect(midFlightLog).toEqual(["late"]);
    sLate.dispose();

    // Concurrent requests and recursive re-entrancy remain completely isolated.
    const sConc = createManualScope("conc");
    const g1 = createDeferred<void>();
    const g2 = createDeferred<void>();
    pipe.add(sConc.scope, async (input, next) => {
      if (input === "outer") {
        const inner = await pipe.execute("inner", (v) => `[${v}]`);
        return await next(`${input}(${inner})`);
      }
      if (input === "r1") {
        await g1.promise;
      } else if (input === "r2") {
        await g2.promise;
      }
      return await next(`${input}:ok`);
    });

    const p1 = pipe.execute("r1", passthrough);
    const p2 = pipe.execute("r2", passthrough);
    const pOuter = pipe.execute("outer", passthrough);
    g2.resolve();
    expect(await p2).toBe("r2:ok");
    g1.resolve();
    expect(await p1).toBe("r1:ok");
    expect(await pOuter).toBe("outer([inner:ok])");
    sConc.dispose();
  });

  test("releases disposed middleware closures and leaked next() continuation references for GC", async () => {
    interface HeavyPayload {
      readonly tag: string;
      readonly buf: Uint8Array;
    }

    // 1. Disposed middleware closure is collectable even when surviving DisposeScope retains hooks.
    const pipe1 = createPipeline<string, string>();
    const survivingScope = createManualScope("surviving");
    const mwRefs: TrackedRef[] = [];

    const registerAndDispose = (): void => {
      const cargo = { label: "mw-cargo", buf: new Uint8Array(64 * 1024) };
      const mw: PipelineMiddleware<string, string> = (input, next) => {
        void cargo.buf.byteLength;
        return next(input);
      };
      mwRefs.push(trackRef("mw:cargo", cargo), trackRef("mw:fn", mw));
      pipe1.add(survivingScope.scope, mw);
      survivingScope.dispose();
    };
    registerAndDispose();
    await expectCollected(mwRefs);
    expect(survivingScope.hookCount()).toBe(1);
    expect(pipe1.size).toBe(0);

    // 2. Leaked next() closures across all 6 settlement paths do NOT retain own middleware,
    // downstream middleware, terminal closures, or large input/output payloads.
    type LeakMode =
      | "next-called"
      | "async-next-called"
      | "sync-short"
      | "async-short"
      | "sync-throw"
      | "async-reject";

    const modes: readonly LeakMode[] = [
      "next-called",
      "async-next-called",
      "sync-short",
      "async-short",
      "sync-throw",
      "async-reject",
    ];
    const leakPipe = createPipeline<HeavyPayload, HeavyPayload>();
    const retainedNexts: {
      readonly mode: LeakMode;
      readonly next: PipelineNext<HeavyPayload, HeavyPayload>;
    }[] = [];
    const leakRefs: TrackedRef[] = [];

    const runLeakScenario = async (mode: LeakMode): Promise<void> => {
      const s1 = createManualScope(`leak-1-${mode}`);
      const s2 = createManualScope(`leak-2-${mode}`);
      const inputPayload: HeavyPayload = {
        tag: `in:${mode}`,
        buf: new Uint8Array(64 * 1024),
      };
      const outputPayload: HeavyPayload = {
        tag: `out:${mode}`,
        buf: new Uint8Array(64 * 1024),
      };
      const upCargo = { tag: `up:${mode}`, buf: new Uint8Array(64 * 1024) };
      const downCargo = { tag: `down:${mode}`, buf: new Uint8Array(64 * 1024) };
      const termCargo = { tag: `term:${mode}`, buf: new Uint8Array(64 * 1024) };

      let capturedNext!: PipelineNext<HeavyPayload, HeavyPayload>;
      const mw1: PipelineMiddleware<HeavyPayload, HeavyPayload> = (
        input,
        next,
      ) => {
        void upCargo.buf.byteLength;
        capturedNext = next;
        if (mode === "next-called") {
          return next(input).then(() => outputPayload);
        }
        if (mode === "async-next-called") {
          return Promise.resolve().then(async () => {
            await next(input);
            return outputPayload;
          });
        }
        if (mode === "sync-short") {
          return outputPayload;
        }
        if (mode === "async-short") {
          return Promise.resolve().then(() => outputPayload);
        }
        if (mode === "sync-throw") {
          throw new Error(`sync-throw:${mode}`);
        }
        return Promise.resolve().then(() => {
          throw new Error(`async-reject:${mode}`);
        });
      };
      const mw2: PipelineMiddleware<HeavyPayload, HeavyPayload> = (
        input,
        next,
      ) => {
        void downCargo.buf.byteLength;
        return next(input);
      };
      const terminal = (input: HeavyPayload): HeavyPayload => {
        void termCargo.buf.byteLength;
        return input;
      };

      leakRefs.push(
        trackRef(`${mode}:input`, inputPayload),
        trackRef(`${mode}:output`, outputPayload),
        trackRef(`${mode}:upCargo`, upCargo),
        trackRef(`${mode}:mw1`, mw1),
        trackRef(`${mode}:downCargo`, downCargo),
        trackRef(`${mode}:termCargo`, termCargo),
      );

      leakPipe.add(s1.scope, mw1);
      leakPipe.add(s2.scope, mw2);

      if (mode === "sync-throw" || mode === "async-reject") {
        await catchRejection(leakPipe.execute(inputPayload, terminal));
      } else {
        const res = await leakPipe.execute(inputPayload, terminal);
        expect(res.tag).toBe(`out:${mode}`);
      }

      // Detach middlewares so the pipeline itself no longer references the old snapshot.
      s1.dispose();
      s2.dispose();
      retainedNexts.push({ mode, next: capturedNext });
    };

    for (const mode of modes) {
      await runLeakScenario(mode);
    }

    await expectCollected(leakRefs);

    // Invoke all strongly retained next() closures after GC verification to prove they stayed live
    // and still enforce the exact error codes.
    const dummy: HeavyPayload = { tag: "probe", buf: new Uint8Array(0) };
    expect(retainedNexts.length).toBe(6);
    for (const { mode, next } of retainedNexts) {
      const err = await catchRejection(next(dummy));
      expect(err).toBeInstanceOf(PipelineError);
      if (err instanceof PipelineError) {
        expect(
          err.is(
            mode === "next-called" || mode === "async-next-called"
              ? "DUPLICATE_NEXT_CALL"
              : "STALE_NEXT_CALL",
          ),
        ).toBe(true);
      }
    }
  });

  test("does not retain middleware closures, payloads, or derived values across repeated dynamic Host hot swaps", async () => {
    const hotPipe = definePipeline<string>("gc:hot-pipe");
    const host = createHost();
    await host.boot([
      defineStaticPlugin("gc:pipe-core", (boot) => {
        hotPipe.attach(boot);
      }),
    ]);

    const pipe = host.use(hotPipe.service);
    const derived = createDerived(pipe, (p) => ({
      active: p.size > 0,
      version: p.version,
      snapshotBuf: new Uint8Array(16 * 1024),
    }));
    const refs: TrackedRef[] = [];

    const runSwap = async (index: number): Promise<void> => {
      const cargo = { tag: `hot:${index}`, buf: new Uint8Array(16 * 1024) };
      const mw: PipelineMiddleware<string, string> = (text, next) =>
        next(`${text}:${cargo.tag}`);
      const plugin = defineDynamicPlugin("gc:hot-mw", (ctx) => {
        hotPipe.add(ctx, mw);
      });
      host.mount(plugin);
      const snap = derived.get();
      expect(snap.active).toBe(true);
      expect(await pipe.execute("req", passthrough)).toBe(`req:hot:${index}`);
      if (index % 200 === 0) {
        refs.push(
          trackRef(`cargo:${index}`, cargo),
          trackRef(`mw:${index}`, mw),
          trackRef(`derived:${index}`, snap),
        );
      }
      expect(host.unmount(plugin)).toBe(true);
    };

    for (let i = 0; i < 1000; i++) {
      await runSwap(i);
    }

    expect(pipe.size).toBe(0);
    expect(derived.version).toBe(pipe.version);
    expect(refs.length).toBe(15);
    await expectCollected(refs);
    await host.shutdown();
  });
});

describe("layer2/pipeline validation, destructuring, and single-read defense", () => {
  test("validates arguments, preserves single-read discipline, avoids swallowing custom onDispose TypeErrors, and supports destructuring", async () => {
    // Invalid definePipeline ids.
    for (const badId of ["", "   ", " lead", "trail ", null, 123, {}]) {
      expect(() => definePipeline(badId as never)).toThrow(TypeError);
    }

    const pipe = createPipeline<number, number>();
    const def = definePipeline<number, number>("valid:pipe");
    expect(Object.isFrozen(pipe)).toBe(true);
    expect(Object.isFrozen(def)).toBe(true);
    expect(() => {
      (pipe as { add: unknown }).add = () => {};
    }).toThrow(TypeError);
    expect(() => {
      (def as { attach: unknown }).attach = () => {};
    }).toThrow(TypeError);
    expect(def.id).toBe("valid:pipe");
    expect(def.service.id).toBe("valid:pipe");

    // Non-function middleware throws synchronously without touching scope or scope.onDispose.
    let scopeTouched = false;
    const guardScope: DisposeScope = {
      get id() {
        scopeTouched = true;
        return "touched";
      },
      get onDispose() {
        scopeTouched = true;
        return () => {};
      },
    };
    for (const badMw of [undefined, null, 123, "fn", {}]) {
      expect(() => pipe.add(guardScope, badMw as never)).toThrow(TypeError);
    }
    expect(scopeTouched).toBe(false);

    // Invalid scopes directly passed to createPipeline().add() throw TypeError with zero pollution.
    const sizeBeforeInvalidScope = pipe.size;
    const verBeforeInvalidScope = pipe.version;
    for (const badScope of [
      null,
      undefined,
      { id: "  ", onDispose: () => {} },
      { id: "x", onDispose: null },
    ]) {
      expect(() => pipe.add(badScope as never, (n, next) => next(n))).toThrow(
        TypeError,
      );
    }
    expect(pipe.size).toBe(sizeBeforeInvalidScope);
    expect(pipe.version).toBe(verBeforeInvalidScope);

    // Revoked DisposeScope directly passed to createPipeline().add() propagates ZeroError("CONTEXT_REVOKED") with zero pollution.
    const revokedDirect = createManualScope("revoked-direct");
    revokedDirect.revoke();
    let revokedDirectErr: unknown;
    try {
      pipe.add(revokedDirect.scope, (n, next) => next(n));
    } catch (error) {
      revokedDirectErr = error;
    }
    expect(revokedDirectErr).toBeInstanceOf(ZeroError);
    if (revokedDirectErr instanceof ZeroError) {
      expect(revokedDirectErr.is("CONTEXT_REVOKED")).toBe(true);
    }
    expect(pipe.size).toBe(sizeBeforeInvalidScope);
    expect(pipe.version).toBe(verBeforeInvalidScope);

    // One-shot getter scope is read strictly once per field.
    let idReads = 0;
    let onDisposeReads = 0;
    let capturedCleanup: (() => void) | undefined;
    const oneShotScope: DisposeScope = {
      get id() {
        idReads += 1;
        return idReads === 1 ? "one-shot" : "";
      },
      get onDispose() {
        onDisposeReads += 1;
        return onDisposeReads === 1
          ? (hook: () => void) => {
              capturedCleanup = hook;
            }
          : (null as never);
      },
    };
    pipe.add(oneShotScope, (n, next) => next(n + 1));
    expect(idReads).toBe(1);
    expect(onDisposeReads).toBe(1);
    expect(pipe.size).toBe(1);
    capturedCleanup!();
    expect(pipe.size).toBe(0);

    // Custom scope.onDispose throwing TypeError passes through untouched.
    const customTypeError = new TypeError("custom scope onDispose failure");
    const badOnDisposeScope: DisposeScope = {
      id: "custom-err",
      onDispose() {
        throw customTypeError;
      },
    };
    let caughtAddErr: unknown;
    try {
      pipe.add(badOnDisposeScope, (n, next) => next(n));
    } catch (error) {
      caughtAddErr = error;
    }
    expect(caughtAddErr).toBe(customTypeError);
    expect(pipe.size).toBe(0);

    // Inline synchronous disposal inside scope.onDispose leaves size and version unchanged.
    const verBefore = pipe.version;
    const inlineDisposeScope: DisposeScope = {
      id: "inline-dispose",
      onDispose(hook) {
        hook();
      },
    };
    pipe.add(inlineDisposeScope, (n, next) => next(n));
    expect(pipe.size).toBe(0);
    expect(pipe.version).toBe(verBefore);

    // Non-function terminal rejects asynchronously (never throws synchronously) and runs 0 middlewares.
    const s = createManualScope("never-runs");
    let mwCalled = false;
    pipe.add(s.scope, () => {
      mwCalled = true;
      return 999;
    });
    for (const badTerm of [undefined, null, 42, "term", {}]) {
      let rejectedPromise: Promise<number>;
      try {
        rejectedPromise = pipe.execute(1, badTerm as never);
      } catch {
        throw new Error("execute() must reject, not throw synchronously");
      }
      const err = await catchRejection(rejectedPromise);
      expect(err).toBeInstanceOf(TypeError);
    }
    expect(mwCalled).toBe(false);
    s.dispose();

    // Destructured Pipeline methods work without `this`.
    const sDestruct = createManualScope("destruct");
    const { add, execute } = pipe;
    add(sDestruct.scope, (n, next) => next(n + 10));
    expect(await execute(5, passthrough)).toBe(15);
    sDestruct.dispose();

    // definePipeline.attach / add / use validate boot / ctx, read single-shot, and bind `this`.
    for (const badBoot of [null, undefined, 123, {}, { provide: "nope" }]) {
      expect(() => def.attach(badBoot as never)).toThrow(TypeError);
    }
    for (const badCtx of [null, undefined, 123, {}, { use: "nope" }]) {
      expect(() => def.use(badCtx as never)).toThrow(TypeError);
      expect(() => def.add(badCtx as never, (n, next) => next(n))).toThrow(
        TypeError,
      );
    }

    let provideReads = 0;
    let provideCalled = false;
    const mockBoot = {
      id: "mock-boot",
      get provide() {
        provideReads += 1;
        return provideReads === 1
          ? function (this: unknown) {
              provideCalled = true;
              expect(this).toBe(mockBoot);
            }
          : null;
      },
    };
    const { attach, add: defAdd, use: defUse } = def;
    attach(mockBoot as unknown as BootRegisterContext);
    expect(provideReads).toBe(1);
    expect(provideCalled).toBe(true);

    let useReads = 0;
    let useCalled = false;
    const backingPipe = createPipeline<number, number>();
    const mockCtx = {
      id: "mock-ctx",
      onDispose: () => {},
      get use() {
        useReads += 1;
        return useReads === 1
          ? function (this: unknown) {
              useCalled = true;
              expect(this).toBe(mockCtx);
              return backingPipe;
            }
          : null;
      },
    };
    expect(defUse(mockCtx as unknown as MountContext)).toBe(backingPipe);
    expect(useReads).toBe(1);
    expect(useCalled).toBe(true);

    let onDisposeCalls = 0;
    const mockCtxForBadMw = {
      id: "mock-ctx-bad-mw",
      onDispose: () => {
        onDisposeCalls += 1;
      },
      use: () => backingPipe,
    };
    const backingSizeBefore = backingPipe.size;
    const backingVerBefore = backingPipe.version;
    for (const badMw of [undefined, null, 123, "fn", {}]) {
      expect(() =>
        defAdd(mockCtxForBadMw as unknown as MountContext, badMw as never),
      ).toThrow(TypeError);
    }
    expect(onDisposeCalls).toBe(0);
    expect(backingPipe.size).toBe(backingSizeBefore);
    expect(backingPipe.version).toBe(backingVerBefore);

    useReads = 0;
    defAdd(mockCtx as unknown as MountContext, (n, next) => next(n * 3));
    expect(useReads).toBe(1);
    expect(await backingPipe.execute(4, passthrough)).toBe(12);
  });
});

describe("layer2/pipeline declarative blueprint with Layer 1 Host", () => {
  test("integrates single-token attach, static boot.run + dynamic mount, hot swap, passthrough fallback, isolation, and shutdown", async () => {
    const replyPipe = definePipeline<string>("uni:reply-prepare");
    const replyService = defineService<{
      prepare(text: string): Promise<string>;
    }>("uni:reply-service");

    // Host 1: full static + dynamic lifecycle.
    const host1 = createHost();
    await host1.boot([
      defineStaticPlugin("core", (boot) => {
        replyPipe.attach(boot);
        boot.provide(replyService, {
          deps: { pipe: replyPipe.service },
          create: ({ deps: { pipe } }) => ({
            prepare: (text) => pipe.execute(text, passthrough),
          }),
        });
        boot.run("builtin-trim", {
          deps: { pipe: replyPipe.service },
          execute: (ctx) => {
            ctx.deps.pipe.add(ctx, (text, next) => next(text.trim()));
          },
        });
      }),
    ]);

    // attach() creates exactly 1 static service entry in host.inspect().
    const snapshot = host1.inspect();
    const pipeServices = snapshot.services.filter(
      (svc) => svc.serviceId === replyPipe.id,
    );
    expect(pipeServices).toHaveLength(1);

    const svc1 = host1.use(replyService);
    const rawPipe1 = host1.use(replyPipe.service);
    expect(await svc1.prepare("  hello  ")).toBe("hello");

    // Dynamic plugin v1 mounts via one-liner replyPipe.add(ctx, mw) and use(ctx).
    let resolvedViaUse: PipelineView<string, string> | undefined;
    const dynV1 = defineDynamicPlugin("fmt-v1", (ctx) => {
      resolvedViaUse = replyPipe.use(ctx);
      replyPipe.add(ctx, async (text, next) => `[v1:${await next(text)}]`);
    });
    host1.mount(dynV1);
    expect(resolvedViaUse).toBe(rawPipe1);
    expect(await svc1.prepare("  hello  ")).toBe("[v1:hello]");

    // Hot swap: unmount v1 -> mount v2 without restarting static services.
    const dynV2 = defineDynamicPlugin("fmt-v2", (ctx) => {
      replyPipe.add(ctx, async (text, next) => `<v2:${await next(text)}>`);
    });
    expect(host1.unmount(dynV1)).toBe(true);
    expect(await svc1.prepare("  hello  ")).toBe("hello");
    host1.mount(dynV2);
    expect(await svc1.prepare("  hello  ")).toBe("<v2:hello>");
    expect(host1.unmount(dynV2)).toBe(true);
    expect(await svc1.prepare("  hello  ")).toBe("hello");

    // Host 2 sharing the exact same definePipeline blueprint is completely isolated.
    const host2 = createHost();
    await host2.boot([
      defineStaticPlugin("core2", (boot) => {
        replyPipe.attach(boot);
      }),
    ]);
    const rawPipe2 = host2.use(replyPipe.service);
    expect(rawPipe2).not.toBe(rawPipe1);
    expect(rawPipe2.size).toBe(0);
    expect(rawPipe1.size).toBe(1);
    expect(await rawPipe2.execute("  keep  ", passthrough)).toBe("  keep  ");

    await host1.shutdown();
    await host2.shutdown();
    expect(rawPipe1.size).toBe(0);
    expect(rawPipe2.size).toBe(0);
  });

  test("propagates ZeroError for duplicate attach, unattached service, revoked contexts, and rolls back on boot/mount/mountAll failures", async () => {
    const pipeDef = definePipeline<string>("err:pipe");

    // 1. Duplicate attach -> ZeroError("DUPLICATE_SERVICE").
    const dupHost = createHost();
    const dupErr = await catchRejection(
      dupHost.boot([
        defineStaticPlugin("dup", (boot) => {
          pipeDef.attach(boot);
          pipeDef.attach(boot);
        }),
      ]),
    );
    expect(dupErr).toBeInstanceOf(ZeroError);
    if (dupErr instanceof ZeroError) {
      expect(dupErr.is("DUPLICATE_SERVICE")).toBe(true);
    }

    // 2. Unattached pipeline -> ZeroError("SERVICE_NOT_FOUND") on add and use.
    const bareHost = createHost();
    await bareHost.boot([]);
    for (const op of ["add", "use"] as const) {
      let caught: unknown;
      try {
        bareHost.mount(
          defineDynamicPlugin(`missing-${op}`, (ctx) => {
            if (op === "add") {
              pipeDef.add(ctx, (v, next) => next(v));
            } else {
              pipeDef.use(ctx);
            }
          }),
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ZeroError);
      if (caught instanceof ZeroError) {
        expect(caught.is("SERVICE_NOT_FOUND")).toBe(true);
      }
    }
    await bareHost.shutdown();

    // 3. Static boot failure rolls back earlier boot.run middlewares.
    const bootFailHost = createHost();
    let capturedPipe: PipelineView<string, string> | undefined;
    const bootFailure = new Error("late static boot boom");
    const caughtBootErr = await catchRejection(
      bootFailHost.boot([
        defineStaticPlugin("rollback", (boot) => {
          pipeDef.attach(boot);
          boot.run("seed", {
            deps: { pipe: pipeDef.service },
            execute: (ctx) => {
              capturedPipe = ctx.deps.pipe;
              ctx.deps.pipe.add(ctx, (v, next) => next(`${v}:seed`));
              expect(ctx.deps.pipe.size).toBe(1);
            },
          });
          boot.run("boom", {
            deps: { pipe: pipeDef.service },
            execute: () => {
              throw bootFailure;
            },
          });
        }),
      ]),
    );
    expect(caughtBootErr).toBe(bootFailure);
    expect(capturedPipe?.size).toBe(0);

    // 4. Revoked BootRegisterContext and MountContext throw ZeroError("CONTEXT_REVOKED") with zero pollution,
    // and failed mount / mountAll rolls back middlewares cleanly.
    const host = createHost();
    let revokedBoot!: BootRegisterContext;
    await host.boot([
      defineStaticPlugin("host-core", (boot) => {
        revokedBoot = boot;
        pipeDef.attach(boot);
      }),
    ]);

    let revokedBootErr: unknown;
    try {
      pipeDef.attach(revokedBoot);
    } catch (error) {
      revokedBootErr = error;
    }
    expect(revokedBootErr).toBeInstanceOf(ZeroError);
    if (revokedBootErr instanceof ZeroError) {
      expect(revokedBootErr.is("CONTEXT_REVOKED")).toBe(true);
    }

    const pipe = host.use(pipeDef.service);
    let revokedMount!: MountContext;
    const okPlugin = defineDynamicPlugin("ok-dyn", (ctx) => {
      revokedMount = ctx;
      pipeDef.add(ctx, (v, next) => next(`${v}+ok`));
    });
    host.mount(okPlugin);
    expect(pipe.size).toBe(1);

    for (const op of ["add", "use"] as const) {
      let caught: unknown;
      try {
        if (op === "add") {
          pipeDef.add(revokedMount, (v, next) => next(v));
        } else {
          pipeDef.use(revokedMount);
        }
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ZeroError);
      if (caught instanceof ZeroError) {
        expect(caught.is("CONTEXT_REVOKED")).toBe(true);
      }
    }
    expect(pipe.size).toBe(1);

    // Invalid middleware passed to definePipeline.add() during dynamic mount throws TypeError with zero pollution.
    const sizeBeforeBadMw = pipe.size;
    const verBeforeBadMw = pipe.version;
    for (const badMw of [undefined, null, 123, "fn", {}]) {
      expect(() =>
        host.mount(
          defineDynamicPlugin("bad-mw", (ctx) => {
            pipeDef.add(ctx, badMw as never);
          }),
        ),
      ).toThrow(TypeError);
    }
    expect(pipe.size).toBe(sizeBeforeBadMw);
    expect(pipe.version).toBe(verBeforeBadMw);

    // Failed single mount rolls back its earlier middleware.
    const badSingle = defineDynamicPlugin("bad-single", (ctx) => {
      pipeDef.add(ctx, (v, next) => next(`${v}+bad`));
      throw new Error("mount failed");
    });
    expect(() => host.mount(badSingle)).toThrow("mount failed");
    expect(pipe.size).toBe(1);

    // Failed mountAll rolls back middlewares from earlier plugins in the batch.
    const batch1 = defineDynamicPlugin("batch-1", (ctx) => {
      pipeDef.add(ctx, (v, next) => next(`${v}+b1`));
    });
    const batch2 = defineDynamicPlugin("batch-2", (ctx) => {
      pipeDef.add(ctx, (v, next) => next(`${v}+b2`));
      throw new Error("batch failed");
    });
    expect(() => host.mountAll([batch1, batch2])).toThrow("batch failed");
    expect(pipe.size).toBe(1);
    expect(await pipe.execute("x", passthrough)).toBe("x+ok");

    await host.shutdown();
  });
});

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Expect<T extends true> = T;

describe("layer2/pipeline compile-time type contracts", () => {
  test("enforces default O = I, passthrough compatibility, PipelineView read-only boundary, and PipelineError narrowing", async () => {
    interface Draft {
      readonly text: string;
    }
    interface ToolReq {
      readonly tool: string;
    }
    interface ToolRes {
      readonly ok: boolean;
    }

    const draftDef = definePipeline<Draft>("typed:draft");
    const _assertDefaultOutput: Expect<
      Equal<typeof draftDef, PipelineDefinition<Draft, Draft>>
    > = true;
    const toolDef = definePipeline<ToolReq, ToolRes>("typed:tool");
    const _assertHeteroOutput: Expect<
      Equal<typeof toolDef, PipelineDefinition<ToolReq, ToolRes>>
    > = true;
    expect(_assertDefaultOutput && _assertHeteroOutput).toBe(true);

    const draftPipe = createPipeline<Draft>();
    const draftView: PipelineView<Draft> = draftPipe;
    const viewDerived = createDerived(draftView, (v) => v.size);
    expect(viewDerived.get()).toBe(0);
    expect(await draftView.execute({ text: "hi" }, passthrough)).toEqual({
      text: "hi",
    });

    const nullablePipe = createPipeline<Draft, Draft | null>();
    expect(await nullablePipe.execute({ text: "ok" }, passthrough)).toEqual({
      text: "ok",
    });

    const voidPipe = createPipeline<void, void>();
    expect(await voidPipe.execute(undefined, passthrough)).toBeUndefined();
    expect(await voidPipe.execute(undefined, () => {})).toBeUndefined();

    const checkRejections = (
      ctx: MountContext,
      view: PipelineView<Draft>,
      toolPipe: PipelineView<ToolReq, ToolRes>,
      undefNext: PipelineNext<string | undefined, string>,
      err: PipelineError,
    ): void => {
      // @ts-expect-error incompatible I -> O pipeline must reject passthrough at compile time
      void toolPipe.execute({ tool: "search" }, passthrough);

      // @ts-expect-error PipelineView hides add()
      view.add(ctx, (d, next) => next(d));

      // @ts-expect-error next(input) requires an explicit argument even when I includes undefined
      void undefNext();
      void undefNext(undefined);

      if (err.is("DUPLICATE_NEXT_CALL")) {
        const _dupCode: Expect<Equal<typeof err.code, "DUPLICATE_NEXT_CALL">> =
          true;
        void _dupCode;
      }
      if (err.is("STALE_NEXT_CALL")) {
        const _staleCode: Expect<Equal<typeof err.code, "STALE_NEXT_CALL">> =
          true;
        void _staleCode;
      }
    };
    expect(typeof checkRejections).toBe("function");
  });
});
