/** Machine-readable error codes raised by the `@escyezi/zero` Layer 1 runtime engine. */
export type ZeroErrorCode =
  | "INVALID_ARGUMENT"
  | "INVALID_SERVICE_VALUE"
  | "ASYNC_NOT_SUPPORTED"
  | "INVALID_PHASE"
  | "REENTRANT_OPERATION"
  | "CONTEXT_REVOKED"
  | "PLUGIN_REQUIRES_BOOT"
  | "PLUGIN_NOT_REMOVABLE"
  | "DUPLICATE_PLUGIN"
  | "DUPLICATE_SERVICE"
  | "DUPLICATE_TASK"
  | "MISSING_DEPENDENCY"
  | "DEPENDENCY_CYCLE"
  | "SERVICE_NOT_FOUND"
  | "START_ABORTED"
  | "DISPOSE_FAILED"
  | "ROLLBACK_FAILED";

/** Attributed cleanup failure emitted by a boot unit hook (`"stop"` or `"dispose"`). */
export type UnitHookFailure<TStage extends "stop" | "dispose"> =
  | {
      readonly stage: TStage;
      readonly pluginId: string;
      readonly unitKind: "service";
      readonly serviceId: string;
      readonly unitLabel: string;
      readonly hookIndex: number;
      readonly error: unknown;
    }
  | {
      readonly stage: TStage;
      readonly pluginId: string;
      readonly unitKind: "task";
      readonly taskName: string;
      readonly unitLabel: string;
      readonly hookIndex: number;
      readonly error: unknown;
    };

/** Cleanup failure emitted by a boot unit's `onStop` hook. */
export type StopFailure = UnitHookFailure<"stop">;

/** Cleanup failure emitted by an extension's `onDispose` hook. */
export interface MountFailure {
  readonly stage: "unmount";
  readonly pluginId: string;
  readonly hookIndex: number;
  readonly error: unknown;
}

/** Cleanup failure emitted by a boot unit's `onDispose` hook. */
export type UnitDisposeFailure = UnitHookFailure<"dispose">;

/** Attributed cleanup failure recorded during stop, teardown, or rollback. */
export type DisposeFailure = StopFailure | MountFailure | UnitDisposeFailure;

interface ZeroErrorDetailsTable {
  readonly INVALID_ARGUMENT: {
    readonly context: string;
    readonly field?: string;
  };
  readonly INVALID_SERVICE_VALUE: {
    readonly serviceId: string;
    readonly pluginId: string;
  };
  readonly ASYNC_NOT_SUPPORTED: {
    readonly context: string;
    readonly pluginId?: string;
    readonly hookIndex?: number;
  };
  readonly INVALID_PHASE: {
    readonly operation: string;
    readonly phase: string;
  };
  readonly REENTRANT_OPERATION: {
    readonly operation: string;
    readonly phase: string;
  };
  readonly CONTEXT_REVOKED: {
    readonly contextKind: "registrar" | "boot_unit" | "mount";
    readonly pluginId: string;
    readonly unitLabel?: string;
  };
  readonly PLUGIN_REQUIRES_BOOT: {
    readonly pluginId: string;
    readonly operation: "mount" | "mountAll";
  };
  readonly PLUGIN_NOT_REMOVABLE: {
    readonly pluginId: string;
    readonly operation: "unmount";
  };
  readonly DUPLICATE_PLUGIN: {
    readonly pluginId: string;
    readonly operation: "boot" | "mount" | "mountAll";
    readonly sameReference: boolean;
  };
  readonly DUPLICATE_SERVICE: {
    readonly serviceId: string;
    readonly pluginId: string;
    readonly existingPluginId: string;
    readonly sameReference: boolean;
  };
  readonly DUPLICATE_TASK: {
    readonly taskName: string;
    readonly pluginId: string;
  };
  readonly MISSING_DEPENDENCY: {
    readonly unitLabel: string;
    readonly pluginId: string;
    readonly depKey: string;
    readonly serviceId: string;
    readonly sameIdProviderPluginId?: string;
  };
  readonly DEPENDENCY_CYCLE: {
    readonly cycle: readonly string[];
  };
  readonly SERVICE_NOT_FOUND: {
    readonly serviceId: string;
    readonly context: string;
    readonly sameIdProviderPluginId?: string;
  };
  readonly START_ABORTED: {
    readonly reason: "shutdown" | "signal";
  };
  readonly DISPOSE_FAILED: {
    readonly operation: string;
    readonly failures: readonly DisposeFailure[];
  };
  readonly ROLLBACK_FAILED: {
    readonly operation: string;
    readonly failures: readonly DisposeFailure[];
  };
}

/** Structured diagnostic context associated with a `ZeroErrorCode`. */
export type ZeroErrorDetails<C extends ZeroErrorCode = ZeroErrorCode> =
  ZeroErrorDetailsTable[C];

/** Optional structured metadata attached to a `ZeroError`. */
export interface ZeroErrorOptions<C extends ZeroErrorCode = ZeroErrorCode> {
  readonly cause?: unknown;
  readonly details?: ZeroErrorDetails<C>;
}

const EMPTY_DISPOSE_FAILURES: readonly DisposeFailure[] = Object.freeze([]);

function freezeUnitFailure<TStage extends "stop" | "dispose">(
  failure: UnitHookFailure<TStage>,
): UnitHookFailure<TStage> {
  return Object.freeze(
    failure.unitKind === "service"
      ? {
          stage: failure.stage,
          pluginId: failure.pluginId,
          unitKind: "service" as const,
          serviceId: failure.serviceId,
          unitLabel: failure.unitLabel,
          hookIndex: failure.hookIndex,
          error: failure.error,
        }
      : {
          stage: failure.stage,
          pluginId: failure.pluginId,
          unitKind: "task" as const,
          taskName: failure.taskName,
          unitLabel: failure.unitLabel,
          hookIndex: failure.hookIndex,
          error: failure.error,
        },
  );
}

/** Creates a frozen defensive copy of a `DisposeFailure`. */
export function freezeDisposeFailure(failure: DisposeFailure): DisposeFailure {
  if (failure.stage === "unmount") {
    return Object.freeze({
      stage: "unmount" as const,
      pluginId: failure.pluginId,
      hookIndex: failure.hookIndex,
      error: failure.error,
    });
  }
  return freezeUnitFailure(failure);
}

/** Creates a frozen defensive copy of a `DisposeFailure` list. */
export function freezeDisposeFailures(
  failures: readonly DisposeFailure[],
): readonly DisposeFailure[] {
  return failures.length === 0
    ? EMPTY_DISPOSE_FAILURES
    : Object.freeze(failures.map(freezeDisposeFailure));
}

function cloneAndFreezeDetails<C extends ZeroErrorCode>(
  details: ZeroErrorDetails<C>,
): ZeroErrorDetails<C> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined) {
      continue;
    }
    if (key === "failures" && Array.isArray(value)) {
      copy[key] = freezeDisposeFailures(value as readonly DisposeFailure[]);
    } else if (Array.isArray(value)) {
      copy[key] = Object.freeze([...value]);
    } else {
      copy[key] = value;
    }
  }
  return Object.freeze(copy) as ZeroErrorDetails<C>;
}

/**
 * Structured error thrown by `@escyezi/zero` when runtime contracts, lifecycle rules,
 * dependency graph invariants, or teardown hooks fail.
 */
export class ZeroError<C extends ZeroErrorCode = ZeroErrorCode> extends Error {
  readonly code: C;
  readonly details?: ZeroErrorDetails<C>;

  constructor(code: C, message: string, options?: ZeroErrorOptions<C>) {
    super(
      message,
      options && "cause" in options ? { cause: options.cause } : undefined,
    );
    this.name = "ZeroError";
    this.code = code;
    if (options?.details !== undefined) {
      this.details = cloneAndFreezeDetails(options.details);
    }
  }

  /** Type guard narrowing `code` and `details` to a specific `ZeroErrorCode`. */
  is<K extends ZeroErrorCode>(code: K): this is ZeroError<K> {
    return (this.code as ZeroErrorCode) === code;
  }
}

/** Formats an unknown thrown value into a concise diagnostic string without throwing. */
export function formatErrorSummary(error: unknown): string {
  try {
    if (error instanceof Error) {
      const summary = error.message || error.name;
      return typeof summary === "string" ? summary : String(summary);
    }
    return String(error);
  } catch {
    return "[unprintable error]";
  }
}

/** Formats an attributed `DisposeFailure` into a concise diagnostic entry. */
export function formatDisposeFailure(failure: DisposeFailure): string {
  if (failure.stage === "stop") {
    return `${failure.unitLabel} onStop[${failure.hookIndex}]: ${formatErrorSummary(failure.error)}`;
  }
  const owner =
    failure.stage === "unmount"
      ? `extension "${failure.pluginId}"`
      : failure.unitLabel;
  return `${owner} hook[${failure.hookIndex}]: ${formatErrorSummary(failure.error)}`;
}

/** Input describing a duplicate service registration or binding conflict. */
export interface DuplicateServiceErrorInput {
  readonly serviceId: string;
  readonly pluginId: string;
  readonly existingPluginId: string;
  readonly sameReference: boolean;
  readonly verb: "provided" | "bound";
}

/** Creates a structured `DUPLICATE_SERVICE` error with consistent messaging and details. */
export function createDuplicateServiceError(
  input: DuplicateServiceErrorInput,
): ZeroError<"DUPLICATE_SERVICE"> {
  const { serviceId, pluginId, existingPluginId, sameReference, verb } = input;
  const message = sameReference
    ? `Service "${serviceId}" is already ${verb} by plugin "${existingPluginId}".`
    : `Service id "${serviceId}" is already ${verb} by plugin "${existingPluginId}" (different ServiceDefinition reference).`;
  return new ZeroError("DUPLICATE_SERVICE", message, {
    details: {
      serviceId,
      pluginId,
      existingPluginId,
      sameReference,
    },
  });
}

/** Creates an aggregated `DISPOSE_FAILED` error for pure teardown operations. */
export function createDisposeError(
  operation: string,
  failures: readonly DisposeFailure[],
): ZeroError<"DISPOSE_FAILED"> {
  const summary = failures.map(formatDisposeFailure).join("; ");
  const details: ZeroErrorDetails<"DISPOSE_FAILED"> = {
    operation,
    failures,
  };
  return new ZeroError(
    "DISPOSE_FAILED",
    `${operation} failed with ${failures.length} dispose error(s): ${summary}`,
    failures.length > 0 ? { cause: failures[0]!.error, details } : { details },
  );
}

/**
 * Preserves the original primary failure when rollback succeeds cleanly,
 * or wraps both the primary cause and attributed rollback dispose failures in `ROLLBACK_FAILED`.
 */
export function wrapRollbackError(
  operation: string,
  primaryError: unknown,
  failures: readonly DisposeFailure[],
): unknown {
  if (failures.length === 0) {
    return primaryError;
  }
  const summary = failures.map(formatDisposeFailure).join("; ");
  return new ZeroError(
    "ROLLBACK_FAILED",
    `${operation} failed (${formatErrorSummary(primaryError)}) and rollback encountered ${failures.length} dispose error(s): ${summary}`,
    {
      cause: primaryError,
      details: {
        operation,
        failures,
      },
    },
  );
}
