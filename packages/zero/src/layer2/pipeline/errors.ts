/** Machine-readable error codes raised by `@escyezi/zero` Layer 2 pipelines. */
export type PipelineErrorCode = "DUPLICATE_NEXT_CALL" | "STALE_NEXT_CALL";

/** Optional diagnostic metadata attached to a `PipelineError`. */
export interface PipelineErrorOptions {
  readonly middlewareIndex?: number;
  readonly owner?: string;
}

/**
 * Structured error raised by `@escyezi/zero` Layer 2 pipelines when a middleware
 * violates the `next()` invocation contract (duplicate or post-settlement call).
 */
export class PipelineError<
  C extends PipelineErrorCode = PipelineErrorCode,
> extends Error {
  readonly code: C;
  declare readonly middlewareIndex?: number;
  declare readonly owner?: string;

  constructor(code: C, message: string, options?: PipelineErrorOptions) {
    super(message);
    this.name = "PipelineError";
    this.code = code;
    if (typeof options === "object" && options !== null) {
      const middlewareIndex = options.middlewareIndex;
      if (middlewareIndex !== undefined) {
        this.middlewareIndex = middlewareIndex;
      }
      const owner = options.owner;
      if (owner !== undefined) {
        this.owner = owner;
      }
    }
  }

  /** Type guard narrowing `code` to a specific `PipelineErrorCode`. */
  is<K extends PipelineErrorCode>(code: K): this is PipelineError<K> {
    return (this.code as PipelineErrorCode) === code;
  }
}

/** Creates a `DUPLICATE_NEXT_CALL` error preserving middleware index and owner. */
export function createDuplicateNextCallError(
  middlewareIndex: number,
  owner: string,
): PipelineError<"DUPLICATE_NEXT_CALL"> {
  return new PipelineError(
    "DUPLICATE_NEXT_CALL",
    `Pipeline middleware #${middlewareIndex} (owner "${owner}") called next() more than once.`,
    { middlewareIndex, owner },
  );
}

/** Creates a `STALE_NEXT_CALL` error preserving middleware index and owner. */
export function createStaleNextCallError(
  middlewareIndex: number,
  owner: string,
): PipelineError<"STALE_NEXT_CALL"> {
  return new PipelineError(
    "STALE_NEXT_CALL",
    `Pipeline middleware #${middlewareIndex} (owner "${owner}") called next() after settling.`,
    { middlewareIndex, owner },
  );
}
