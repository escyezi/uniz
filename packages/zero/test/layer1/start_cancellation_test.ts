import { describe, expect, test } from "bun:test";
import { ZeroError } from "../../src/layer1/errors.ts";
import { createStartCancellation } from "../../src/layer1/start_cancellation.ts";

describe("layer1 start cancellation", () => {
  test("passes through non-aborted hook errors verbatim and commits cleanly when no signal aborts", () => {
    const cancel = createStartCancellation();
    expect(cancel.signal.aborted).toBe(false);
    expect(cancel.isAborted()).toBe(false);
    expect(cancel.isShutdownInterrupted()).toBe(false);

    const bizErr = new Error("business failure");
    expect(cancel.resolveUnitError(true, bizErr)).toBe(bizErr);
    expect(cancel.resolveUnitError(true, undefined)).toBeUndefined();
    expect(cancel.finalizeBeforeCommit(true)).toBeUndefined();
  });

  test("bridges pre-aborted signals and reads intrinsic slots even when aborted/reason are shadowed", () => {
    const ac = new AbortController();
    Object.defineProperty(ac.signal, "aborted", {
      get() {
        throw new Error("evil aborted");
      },
    });
    Object.defineProperty(ac.signal, "reason", {
      get() {
        throw new Error("evil reason");
      },
    });
    ac.abort("true-reason");

    const cancel = createStartCancellation(ac.signal);
    expect(cancel.signal.aborted).toBe(true);
    expect(cancel.signal.reason).toBe("true-reason");
    expect(cancel.isAborted()).toBe(true);

    const resolved = cancel.resolveUnitError(
      false,
      undefined,
    ) as ZeroError<"START_ABORTED">;
    expect(resolved).toBeInstanceOf(ZeroError);
    expect(resolved.code).toBe("START_ABORTED");
    expect(resolved.details).toEqual({ reason: "signal" });
    expect(resolved.cause).toBe("true-reason");
    cancel.dispose();
  });

  test("ignores synthetic abort events, survives stopImmediatePropagation(), and detaches idempotently", () => {
    // 1. Dispose before abort stops forwarding and is idempotent.
    const ac1 = new AbortController();
    const cancel1 = createStartCancellation(ac1.signal);
    cancel1.dispose();
    cancel1.dispose();
    ac1.abort("after-dispose");
    expect(cancel1.signal.aborted).toBe(false);
    expect(cancel1.isAborted()).toBe(false);

    // 2. Synthetic abort event is ignored; real abort still fires despite stopImmediatePropagation().
    const ac2 = new AbortController();
    ac2.signal.addEventListener("abort", (event) => {
      event.stopImmediatePropagation();
    });
    const cancel2 = createStartCancellation(ac2.signal);
    let signalFires = 0;
    cancel2.signal.addEventListener("abort", () => {
      signalFires += 1;
    });

    ac2.signal.dispatchEvent(new Event("abort"));
    expect(signalFires).toBe(0);
    expect(cancel2.signal.aborted).toBe(false);
    expect(cancel2.isAborted()).toBe(false);

    ac2.abort("real-abort");
    expect(signalFires).toBe(1);
    expect(cancel2.signal.aborted).toBe(true);
    expect(cancel2.signal.reason).toBe("real-abort");
    expect(cancel2.isAborted()).toBe(true);

    ac2.signal.dispatchEvent(new Event("abort"));
    expect(signalFires).toBe(1);
    cancel2.dispose();
  });

  test("distinguishes no-throw, throwIfAborted, distinct error, throw undefined, and special reasons under external signal abort", () => {
    const reason = new Error("timeout");

    // 1. No throw
    const ac1 = new AbortController();
    const c1 = createStartCancellation(ac1.signal);
    ac1.abort(reason);
    const e1 = c1.resolveUnitError(
      false,
      undefined,
    ) as ZeroError<"START_ABORTED">;
    expect(e1.code).toBe("START_ABORTED");
    expect(e1.details).toEqual({ reason: "signal" });
    expect(e1.cause).toBe(reason);
    c1.dispose();

    // 2. Hook threw userSignal.reason (e.g. signal.throwIfAborted())
    const ac2 = new AbortController();
    const c2 = createStartCancellation(ac2.signal);
    ac2.abort(reason);
    const e2 = c2.resolveUnitError(true, reason) as ZeroError<"START_ABORTED">;
    expect(e2.code).toBe("START_ABORTED");
    expect(e2.details).toEqual({ reason: "signal" });
    expect(e2.cause).toBe(reason);
    c2.dispose();

    // 3. Hook threw distinct error
    const ac3 = new AbortController();
    const c3 = createStartCancellation(ac3.signal);
    ac3.abort(reason);
    const hookErr = new Error("hook boom");
    const e3 = c3.resolveUnitError(true, hookErr) as ZeroError<"START_ABORTED">;
    expect(e3.code).toBe("START_ABORTED");
    expect(e3.details).toEqual({ reason: "signal" });
    expect(e3.cause).toBe(hookErr);
    c3.dispose();

    // 4. Hook explicitly threw undefined
    const ac4 = new AbortController();
    const c4 = createStartCancellation(ac4.signal);
    ac4.abort(reason);
    const e4 = c4.resolveUnitError(
      true,
      undefined,
    ) as ZeroError<"START_ABORTED">;
    expect(e4.code).toBe("START_ABORTED");
    expect(e4.details).toEqual({ reason: "signal" });
    expect("cause" in e4).toBe(true);
    expect(e4.cause).toBeUndefined();
    c4.dispose();

    // 5. Default DOMException and falsy / NaN external abort reasons preserve cause via Object.is
    const acDefault = new AbortController();
    const cDefault = createStartCancellation(acDefault.signal);
    acDefault.abort();
    const eDefault = cDefault.resolveUnitError(
      false,
      undefined,
    ) as ZeroError<"START_ABORTED">;
    expect(eDefault.details).toEqual({ reason: "signal" });
    expect(eDefault.cause).toBe(acDefault.signal.reason);
    cDefault.dispose();

    for (const specialReason of [null, 0, Number.NaN] as const) {
      const ac = new AbortController();
      const c = createStartCancellation(ac.signal);
      ac.abort(specialReason);
      const err = c.resolveUnitError(
        true,
        specialReason,
      ) as ZeroError<"START_ABORTED">;
      expect(err.details).toEqual({ reason: "signal" });
      expect("cause" in err).toBe(true);
      expect(Object.is(err.cause, specialReason)).toBe(true);
      c.dispose();
    }
  });

  test("handles shutdown preemption across no-throw, throwIfAborted, distinct error, throw undefined, and microtask gaps", () => {
    // 1. throwIfAborted() reuses base START_ABORTED with no self-cause; repeated interruptByShutdown() is idempotent.
    const c1 = createStartCancellation();
    c1.interruptByShutdown();
    const baseSignalReason = c1.signal.reason as ZeroError<"START_ABORTED">;
    c1.interruptByShutdown();
    expect(c1.signal.reason).toBe(baseSignalReason);
    expect(c1.isShutdownInterrupted()).toBe(true);
    expect(c1.isAborted()).toBe(true);

    const unitErr1 = c1.resolveUnitError(
      true,
      c1.signal.reason,
    ) as ZeroError<"START_ABORTED">;
    expect(unitErr1).toBe(baseSignalReason);
    expect("cause" in unitErr1).toBe(false);
    expect(c1.resolveShutdownAbortError()).toBe(unitErr1);

    // 2. No-throw (skipped hook) reuses base START_ABORTED without cause.
    const cNoThrow = createStartCancellation();
    cNoThrow.interruptByShutdown();
    const unitNoThrow = cNoThrow.resolveUnitError(
      false,
      undefined,
    ) as ZeroError<"START_ABORTED">;
    expect(unitNoThrow).toBe(cNoThrow.signal.reason);
    expect("cause" in unitNoThrow).toBe(false);
    expect(cNoThrow.resolveShutdownAbortError()).toBe(unitNoThrow);

    // 3. No resolveUnitError() call before resolveShutdownAbortError() still returns memoized base error.
    const cDirect = createStartCancellation();
    cDirect.interruptByShutdown();
    const directA = cDirect.resolveShutdownAbortError();
    const directB = cDirect.resolveShutdownAbortError();
    expect(directA).toBe(cDirect.signal.reason);
    expect(directB).toBe(directA);
    expect("cause" in directA).toBe(false);

    // 4. Distinct Error and throw undefined attach cause and reuse exact instance.
    const cDistinct = createStartCancellation();
    cDistinct.interruptByShutdown();
    const hookErr = new Error("independent failure");
    const unitDistinct = cDistinct.resolveUnitError(
      true,
      hookErr,
    ) as ZeroError<"START_ABORTED">;
    expect(unitDistinct.code).toBe("START_ABORTED");
    expect(unitDistinct.details).toEqual({ reason: "shutdown" });
    expect(unitDistinct.cause).toBe(hookErr);
    expect(cDistinct.resolveShutdownAbortError()).toBe(unitDistinct);

    const cUndef = createStartCancellation();
    cUndef.interruptByShutdown();
    const unitUndef = cUndef.resolveUnitError(
      true,
      undefined,
    ) as ZeroError<"START_ABORTED">;
    expect(unitUndef.code).toBe("START_ABORTED");
    expect(unitUndef.details).toEqual({ reason: "shutdown" });
    expect("cause" in unitUndef).toBe(true);
    expect(unitUndef.cause).toBeUndefined();
    expect(cUndef.resolveShutdownAbortError()).toBe(unitUndef);

    // 5. Microtask gap: hook threw business error (or undefined) before shutdown() preempted (even after dispose());
    //    resolveShutdownAbortError() memoizes the constructed error across repeated calls.
    const acGap = new AbortController();
    const cGap = createStartCancellation(acGap.signal);
    const bizErr = new Error("business boom");
    expect(cGap.resolveUnitError(true, bizErr)).toBe(bizErr);
    cGap.dispose();
    cGap.interruptByShutdown();
    const gapErrA = cGap.resolveShutdownAbortError();
    const gapErrB = cGap.resolveShutdownAbortError();
    expect(gapErrB).toBe(gapErrA);
    expect(gapErrA.code).toBe("START_ABORTED");
    expect(gapErrA.details).toEqual({ reason: "shutdown" });
    expect(gapErrA.cause).toBe(bizErr);

    const cGapUndef = createStartCancellation();
    expect(cGapUndef.resolveUnitError(true, undefined)).toBeUndefined();
    cGapUndef.dispose();
    cGapUndef.interruptByShutdown();
    const gapUndefErr = cGapUndef.resolveShutdownAbortError();
    expect(gapUndefErr.details).toEqual({ reason: "shutdown" });
    expect("cause" in gapUndefErr).toBe(true);
    expect(gapUndefErr.cause).toBeUndefined();

    // 6. Synchronous abort listeners on signal observe shutdown preemption immediately.
    const cSync = createStartCancellation();
    let seenInterrupted = false;
    let seenAborted = false;
    let seenReason: unknown;
    cSync.signal.addEventListener("abort", () => {
      seenInterrupted = cSync.isShutdownInterrupted();
      seenAborted = cSync.isAborted();
      seenReason = cSync.signal.reason;
    });
    cSync.interruptByShutdown();
    expect(seenInterrupted).toBe(true);
    expect(seenAborted).toBe(true);
    expect(seenReason).toBe(cSync.resolveShutdownAbortError());
  });

  test("enforces shutdown > signal attribution priority regardless of abort ordering", () => {
    // 1. userSignal aborts BEFORE interruptByShutdown(): shutdown still wins, and finalizeBeforeCommit(true) does not reclassify as signal.
    const ac1 = new AbortController();
    const userReason1 = new Error("user timeout first");
    const c1 = createStartCancellation(ac1.signal);
    ac1.abort(userReason1);
    c1.interruptByShutdown();

    expect(c1.finalizeBeforeCommit(true)).toBeUndefined();
    const noThrowErr = c1.resolveUnitError(
      false,
      undefined,
    ) as ZeroError<"START_ABORTED">;
    expect(noThrowErr.details).toEqual({ reason: "shutdown" });
    expect("cause" in noThrowErr).toBe(false);

    const ac1b = new AbortController();
    const c1b = createStartCancellation(ac1b.signal);
    ac1b.abort(userReason1);
    c1b.interruptByShutdown();
    const thrownReasonErr = c1b.resolveUnitError(
      true,
      userReason1,
    ) as ZeroError<"START_ABORTED">;
    expect(thrownReasonErr.details).toEqual({ reason: "shutdown" });
    expect(thrownReasonErr.cause).toBe(userReason1);
    expect(c1b.resolveShutdownAbortError()).toBe(thrownReasonErr);

    // 2. interruptByShutdown() BEFORE userSignal aborts: external bridge is detached immediately and signal.reason stays shutdown START_ABORTED.
    const ac2 = new AbortController();
    const c2 = createStartCancellation(ac2.signal);
    c2.interruptByShutdown();
    const shutdownReason = c2.signal.reason;
    ac2.abort(new Error("late user signal"));
    expect(c2.signal.reason).toBe(shutdownReason);
    expect(c2.finalizeBeforeCommit(true)).toBeUndefined();
    expect(c2.resolveShutdownAbortError()).toBe(shutdownReason);
  });

  test("finalizeBeforeCommit checks late external abort only when canCommit is true and always detaches", () => {
    // 1. canCommit=true with late abort -> returns START_ABORTED(reason: "signal").
    const ac1 = new AbortController();
    const c1 = createStartCancellation(ac1.signal);
    const reason1 = new Error("late abort");
    ac1.abort(reason1);
    const err1 = c1.finalizeBeforeCommit(true);
    expect(err1?.code).toBe("START_ABORTED");
    expect(err1?.details).toEqual({ reason: "signal" });
    expect(err1?.cause).toBe(reason1);

    // 2a. canCommit=false with already-aborted signal -> ignores abort and returns undefined.
    const ac2a = new AbortController();
    const c2a = createStartCancellation(ac2a.signal);
    ac2a.abort("ignored");
    expect(c2a.finalizeBeforeCommit(false)).toBeUndefined();

    // 2b. canCommit=false with live signal -> returns undefined and detaches bridge so later aborts are ignored.
    const ac2b = new AbortController();
    const c2b = createStartCancellation(ac2b.signal);
    expect(c2b.finalizeBeforeCommit(false)).toBeUndefined();
    ac2b.abort("after-finalize-false");
    expect(c2b.signal.aborted).toBe(false);

    // 3. canCommit=true with live signal -> returns undefined and detaches before later aborts.
    const ac3 = new AbortController();
    const c3 = createStartCancellation(ac3.signal);
    expect(c3.finalizeBeforeCommit(true)).toBeUndefined();
    ac3.abort("too-late");
    expect(c3.signal.aborted).toBe(false);
    expect(c3.isAborted()).toBe(false);
  });
});
