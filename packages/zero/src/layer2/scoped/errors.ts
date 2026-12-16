/** Machine-readable error codes raised by `@escyezi/zero` Layer 2 scoped containers. */
export type ScopedErrorCode = "DUPLICATE_KEY" | "KEY_NOT_FOUND";

/** Optional diagnostic metadata attached to a `ScopedError`. */
export interface ScopedErrorOptions {
  readonly label?: string;
  readonly key?: unknown;
  readonly owner?: string;
}

/**
 * Structured error thrown by `@escyezi/zero` Layer 2 scoped containers when a domain
 * invariant such as key uniqueness or required lookup fails.
 */
export class ScopedError<
  C extends ScopedErrorCode = ScopedErrorCode,
> extends Error {
  readonly code: C;
  declare readonly label?: string;
  declare readonly key?: unknown;
  declare readonly owner?: string;

  constructor(code: C, message: string, options?: ScopedErrorOptions) {
    super(message);
    this.name = "ScopedError";
    this.code = code;
    if (typeof options === "object" && options !== null) {
      const label = options.label;
      if (label !== undefined) {
        this.label = label;
      }
      if ("key" in options) {
        this.key = options.key;
      }
      const owner = options.owner;
      if (owner !== undefined) {
        this.owner = owner;
      }
    }
  }

  /** Type guard narrowing `code` to a specific `ScopedErrorCode`. */
  is<K extends ScopedErrorCode>(code: K): this is ScopedError<K> {
    return (this.code as ScopedErrorCode) === code;
  }
}

function formatKey(key: unknown): string {
  try {
    return typeof key === "string" ? JSON.stringify(key) : String(key);
  } catch {
    return "[unprintable key]";
  }
}

/** Creates a `DUPLICATE_KEY` error preserving key, existing owner, and optional container label. */
export function createDuplicateKeyError(
  key: unknown,
  owner: string,
  label?: string,
): ScopedError<"DUPLICATE_KEY"> {
  const target = label ? `${label} key` : "Key";
  return new ScopedError(
    "DUPLICATE_KEY",
    `${target} ${formatKey(key)} is already registered by "${owner}".`,
    {
      ...(label !== undefined ? { label } : {}),
      key,
      owner,
    },
  );
}

/** Creates a `KEY_NOT_FOUND` error preserving missing key and optional container label. */
export function createKeyNotFoundError(
  key: unknown,
  label?: string,
): ScopedError<"KEY_NOT_FOUND"> {
  const target = label ? `${label} key` : "Key";
  return new ScopedError(
    "KEY_NOT_FOUND",
    `${target} ${formatKey(key)} is not registered.`,
    {
      ...(label !== undefined ? { label } : {}),
      key,
    },
  );
}
