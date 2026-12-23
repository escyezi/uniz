import type { AnyServiceDefinition, PluginRegister } from "../layer0/index.ts";
import { ZeroError } from "./errors.ts";

/** Validated and snapshotted service definition reference. */
export interface ValidatedService {
  readonly ref: AnyServiceDefinition;
  readonly id: string;
}

/** Immutable snapshot of a `deps` or `optDeps` mapping captured at registration time. */
export type DepSnapshot = readonly (readonly [
  key: string,
  dep: ValidatedService,
])[];

/** In-memory pairing of a caller-supplied manifest ID and its synchronous entry. */
export interface PluginDefinition {
  readonly id: string;
  readonly register: PluginRegister;
}

/** Validated and snapshotted plugin definition. */
export interface ValidatedPlugin extends PluginDefinition {
  readonly ref: PluginDefinition;
}

/** Validated and snapshotted `r.service` or `r.task` specification. */
export interface ValidatedSpec<TFn> {
  readonly deps: DepSnapshot;
  readonly optDeps: DepSnapshot;
  readonly fn: TFn;
}

const EMPTY_DEP_SNAPSHOT: DepSnapshot = Object.freeze([]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Validates that a list input is an array and returns a defensive shallow copy. */
export function assertArray<T>(value: unknown, label: string): readonly T[] {
  if (!Array.isArray(value)) {
    throw new ZeroError("INVALID_ARGUMENT", `${label} must be an array.`, {
      details: { context: label },
    });
  }
  return [...(value as readonly T[])];
}

/** Validates that an identifier or task name is a non-empty string without leading or trailing whitespace. */
export function assertValidId(
  id: unknown,
  context: string,
  field = "id",
): string {
  if (typeof id !== "string" || id.length === 0 || id.trim() !== id) {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context} ${field} must be a non-empty string without leading or trailing whitespace.`,
      { details: { context, field } },
    );
  }
  return id;
}

/** Validates a `ServiceDefinition` shape and snapshots its `id`. */
export function validateService(
  value: unknown,
  context: string,
): ValidatedService {
  if (typeof value !== "object" || value === null) {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context}: service definition must be a non-null object.`,
      { details: { context } },
    );
  }
  const ref = value as AnyServiceDefinition;
  const id = assertValidId(ref.id, `${context}: service`, "id");
  return { ref, id };
}

/** Read each user-controlled property just once. */
export function validatePlugin(value: unknown): ValidatedPlugin {
  const context = "PluginDefinition";
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      "Plugin definition must be an object.",
      { details: { context } },
    );
  }
  const ref = value as PluginDefinition;
  const id = assertValidId(ref.id, context);
  const register = ref.register;
  if (typeof register !== "function")
    throw new ZeroError(
      "INVALID_ARGUMENT",
      "Plugin register must be a function.",
      { details: { context, field: "register" } },
    );
  return { ref, id, register };
}

function snapshotDeps(
  value: unknown,
  field: "deps" | "optDeps",
  context: string,
): DepSnapshot {
  if (value === undefined) {
    return EMPTY_DEP_SNAPSHOT;
  }
  if (!isPlainObject(value)) {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context}: "${field}" must be a plain object.`,
      { details: { context, field } },
    );
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    return EMPTY_DEP_SNAPSHOT;
  }
  return Object.freeze(
    entries.map(([key, dep]) =>
      Object.freeze([
        key,
        validateService(dep, `${context} ${field}.${key}`),
      ] as const),
    ),
  );
}

/** Validates and snapshots a `r.service` or `r.task` specification in a single property read per field. */
export function validateSpec<TFn>(
  spec: unknown,
  fnKey: "create" | "execute",
  specName: "service" | "task",
  context: string,
): ValidatedSpec<TFn> {
  if (typeof spec !== "object" || spec === null) {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context}: ${specName} spec must be a non-null object.`,
      { details: { context } },
    );
  }
  const record = spec as Record<string, unknown>;
  const deps = record["deps"];
  const optDeps = record["optDeps"];
  const fn = record[fnKey];
  if (typeof fn !== "function") {
    const article = fnKey === "execute" ? "an" : "a";
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context}: ${specName} spec must define ${article} ${fnKey} function.`,
      { details: { context, field: fnKey } },
    );
  }
  return {
    deps: snapshotDeps(deps, "deps", context),
    optDeps: snapshotDeps(optDeps, "optDeps", context),
    fn: fn as TFn,
  };
}

/** Validates that a lifecycle or cleanup callback is a function. */
export function assertHookFunction(
  hook: unknown,
  context: string,
  hookName = "onDispose",
): void {
  if (typeof hook !== "function") {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context}: ${hookName} hook must be a function.`,
      { details: { context, field: "hook" } },
    );
  }
}

const ABORT_SIGNAL_ABORTED_GETTER = Object.getOwnPropertyDescriptor(
  AbortSignal.prototype,
  "aborted",
)?.get as (() => boolean) | undefined;

/**
 * Reads `AbortSignal.aborted` via the prototype getter when available so own-property
 * shadowing on forged or mutated instances cannot spoof the internal `[[AbortSignal]]` brand.
 */
export function readAbortSignalAborted(signal: AbortSignal): boolean {
  return ABORT_SIGNAL_ABORTED_GETTER
    ? Boolean(ABORT_SIGNAL_ABORTED_GETTER.call(signal))
    : signal.aborted;
}

/**
 * Validates optional `{ signal?: AbortSignal }` arguments in a single property read
 * and performs an internal-slot brand check via `AbortSignal.prototype.aborted`.
 */
export function validateSignalOptions(
  options: unknown,
  context: string,
): AbortSignal | undefined {
  if (options === undefined) {
    return undefined;
  }
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context}: options must be an object.`,
      { details: { context } },
    );
  }
  const signal = (options as Record<string, unknown>)["signal"];
  if (signal === undefined) {
    return undefined;
  }
  if (!(signal instanceof AbortSignal)) {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context}: signal must be an AbortSignal.`,
      { details: { context, field: "signal" } },
    );
  }
  try {
    readAbortSignalAborted(signal);
  } catch {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context}: signal must be a valid AbortSignal.`,
      { details: { context, field: "signal" } },
    );
  }
  return signal;
}

/**
 * Reads a runtime value's `.then` property once and returns it if callable.
 * Reading once prevents TOCTOU drift on getter-backed custom thenables.
 */
export function getThenMethod(
  value: unknown,
): ((...args: unknown[]) => unknown) | undefined {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return undefined;
  }
  const then = (value as { readonly then?: unknown }).then;
  return typeof then === "function"
    ? (then as (...args: unknown[]) => unknown)
    : undefined;
}

/** Optional attribution metadata attached to `ASYNC_NOT_SUPPORTED` errors. */
export interface SyncBoundaryMeta {
  readonly pluginId?: string;
  readonly hookIndex?: number;
}

/**
 * Rejects thenable return values from strictly synchronous callbacks.
 * Only attaches a no-op rejection handler to native `Promise` instances via
 * `Promise.prototype.then` so custom thenables and overridden `.catch` methods
 * are never invoked with side effects.
 */
export function assertNotThenable(
  value: unknown,
  context: string,
  meta?: SyncBoundaryMeta,
): void {
  if (value instanceof Promise) {
    try {
      Promise.prototype.then.call(value, undefined, () => {});
    } catch {
      // Ignore hostile Promise subclass overrides; still reject as ASYNC_NOT_SUPPORTED.
    }
  } else if (getThenMethod(value) === undefined) {
    return;
  }
  throw new ZeroError(
    "ASYNC_NOT_SUPPORTED",
    `${context} must be synchronous and cannot return a thenable.`,
    {
      details: {
        context,
        ...(meta?.pluginId !== undefined ? { pluginId: meta.pluginId } : {}),
        ...(meta?.hookIndex !== undefined ? { hookIndex: meta.hookIndex } : {}),
      },
    },
  );
}
