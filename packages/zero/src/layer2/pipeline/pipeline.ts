import type { DisposeScope } from "../../layer0/index.ts";
import { createScopedList, type ScopedEntry } from "../scoped/index.ts";
import {
  createDuplicateNextCallError,
  createStaleNextCallError,
} from "./errors.ts";

/** Downstream continuation passed into each middleware. May be invoked at most once. */
export type PipelineNext<I, O = I> = (input: I) => Promise<O>;

/** Terminal action invoked after all registered middlewares have forwarded the input. */
export type PipelineTerminal<I, O = I> = (input: I) => O | Promise<O>;

/** Onion middleware registered in a `Pipeline`. */
export type PipelineMiddleware<I, O = I> = (
  input: I,
  next: PipelineNext<I, O>,
) => O | Promise<O>;

/** Read/execute view over a scoped onion pipeline. Structurally satisfies `Versioned`. */
export interface PipelineView<I, O = I> {
  /**
   * Executes the current middleware snapshot in registration order, forwarding to `terminal`.
   *
   * Rejects with `TypeError` when `terminal` is not a function, with `PipelineError` when a
   * middleware invokes `next` more than once (`DUPLICATE_NEXT_CALL`) or after settling
   * (`STALE_NEXT_CALL`), or with any error thrown by a middleware or `terminal`.
   */
  execute(input: I, terminal: PipelineTerminal<I, O>): Promise<O>;
  readonly size: number;
  readonly version: number;
}

/** In-memory scoped onion pipeline bound to `@escyezi/zero`'s `DisposeScope`. */
export interface Pipeline<I, O = I> extends PipelineView<I, O> {
  /**
   * Appends a middleware bound to `scope`. Automatically detached by entry identity on dispose.
   *
   * @throws {TypeError} When `scope` is invalid or `middleware` is not a function.
   * @throws {ZeroError} With `CONTEXT_REVOKED` when `scope` has been revoked.
   */
  add(scope: DisposeScope, middleware: PipelineMiddleware<I, O>): void;
}

/**
 * Pass-through terminal helper returning its input unchanged.
 * Useful with `Pipeline<T>` or `Pipeline<I, O>` where `I extends O`:
 * `await pipeline.execute(input, passthrough)`.
 */
export function passthrough<T>(value: T): T {
  return value;
}

function invokeTerminal<I, O>(
  terminal: PipelineTerminal<I, O>,
  input: I,
): Promise<O> {
  try {
    return Promise.resolve(terminal(input)) as Promise<O>;
  } catch (error) {
    return Promise.reject(error);
  }
}

function dispatch<I, O>(
  entries: readonly ScopedEntry<PipelineMiddleware<I, O>>[],
  index: number,
  currentInput: I,
  terminal: PipelineTerminal<I, O>,
): Promise<O> {
  if (index === entries.length) {
    return invokeTerminal(terminal, currentInput);
  }

  const entry = entries[index]!;
  const handler = entry.value;
  const owner = entry.owner;

  let nextCalled = false;
  let stepSettled = false;
  // Clear continuation slots once next() is called or the step settles so a leaked
  // next closure cannot retain downstream entries or terminal; outer parameters and
  // handler/input/rawResult are intentionally never referenced by any closure.
  let activeEntries:
    readonly ScopedEntry<PipelineMiddleware<I, O>>[] | undefined = entries;
  let activeTerminal: PipelineTerminal<I, O> | undefined = terminal;

  const releaseContinuation = (): void => {
    activeEntries = undefined;
    activeTerminal = undefined;
  };

  const next: PipelineNext<I, O> = (nextInput: I): Promise<O> => {
    if (nextCalled) {
      return Promise.reject(createDuplicateNextCallError(index, owner));
    }
    if (stepSettled) {
      return Promise.reject(createStaleNextCallError(index, owner));
    }
    nextCalled = true;
    const nextEntries = activeEntries!;
    const nextTerminal = activeTerminal!;
    releaseContinuation();
    return dispatch(nextEntries, index + 1, nextInput, nextTerminal);
  };

  try {
    const rawResult = handler(currentInput, next);
    if (nextCalled) {
      return Promise.resolve(rawResult) as Promise<O>;
    }
    // Use Promise.prototype.then.call on Promise.resolve(rawResult) so tampered own
    // `.then` on a native Promise cannot bypass settlement while custom thenables
    // still read `.then` strictly once.
    return Promise.prototype.then.call(
      Promise.resolve(rawResult),
      (value: O): O => {
        stepSettled = true;
        releaseContinuation();
        return value;
      },
      (reason: unknown): never => {
        stepSettled = true;
        releaseContinuation();
        throw reason;
      },
    ) as Promise<O>;
  } catch (error) {
    stepSettled = true;
    releaseContinuation();
    return Promise.reject(error);
  }
}

/** Creates an in-memory scoped onion pipeline backed by `ScopedList`. */
export function createPipeline<I, O = I>(): Pipeline<I, O> {
  const list = createScopedList<PipelineMiddleware<I, O>>();

  return Object.freeze({
    add(scope: DisposeScope, middleware: PipelineMiddleware<I, O>): void {
      if (typeof middleware !== "function") {
        throw new TypeError("Pipeline.add(): middleware must be a function.");
      }
      // Delegate directly so ScopedList performs single-read scope validation and
      // any TypeError thrown by a custom scope.onDispose passes through untouched.
      list.add(scope, middleware);
    },

    execute(input: I, terminal: PipelineTerminal<I, O>): Promise<O> {
      if (typeof terminal !== "function") {
        return Promise.reject(
          new TypeError("Pipeline.execute(): terminal must be a function."),
        );
      }
      return dispatch(list.entries(), 0, input, terminal);
    },

    get size(): number {
      return list.size;
    },

    get version(): number {
      return list.version;
    },
  });
}
