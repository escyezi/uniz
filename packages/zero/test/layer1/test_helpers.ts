import { expect } from "bun:test";
import { ZeroError, type ZeroErrorCode } from "../../src/layer1/errors.ts";
import type { HostEvent } from "../../src/layer1/observer.ts";

export function expectZeroError<C extends ZeroErrorCode>(
  fn: () => unknown,
  code: C,
): ZeroError<C> {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ZeroError);
    const zeroErr = error as ZeroError;
    expect(zeroErr.code).toBe(code);
    expect(zeroErr.is(code)).toBe(true);
    return zeroErr as ZeroError<C>;
  }
  throw new Error(`Expected ZeroError(${code}) to be thrown.`);
}

export async function expectRejectCode<C extends ZeroErrorCode>(
  promise: Promise<unknown>,
  code: C,
): Promise<ZeroError<C>> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ZeroError);
    const zeroErr = error as ZeroError;
    expect(zeroErr.code).toBe(code);
    expect(zeroErr.is(code)).toBe(true);
    return zeroErr as ZeroError<C>;
  }
  throw new Error(`Expected rejection with ZeroError(${code}).`);
}

export function expectRejectZeroErrorNoSyncThrow<C extends ZeroErrorCode>(
  invoke: () => Promise<unknown>,
  code: C,
): Promise<ZeroError<C>> {
  let promise: Promise<unknown>;
  try {
    promise = invoke();
  } catch (error) {
    throw new Error(
      `Expected rejected Promise with ZeroError(${code}), but threw synchronously: ${String(error)}`,
    );
  }
  expect(promise).toBeInstanceOf(Promise);
  return expectRejectCode(promise, code);
}

export function createDeferred<T = void>(): {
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

export async function withUnhandledRejectionGuard(
  fn: () => Promise<void>,
): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await fn();
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

export function expectFailedEventError(
  events: readonly HostEvent[],
  type: "static:start:end" | "start:end",
  expected: unknown,
): void {
  const ev = events.find((e) => e.type === type);
  expect(ev?.type).toBe(type);
  expect(ev && "ok" in ev ? ev.ok : undefined).toBe(false);
  expect(ev && "error" in ev ? ev.error : undefined).toBe(expected);
}
