import type {
  AnyServiceDefinition,
  DynamicPluginDefinition,
  StaticPluginDefinition,
} from "../layer0/index.ts";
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

/** Validated and snapshotted plugin definition. */
export interface ValidatedPlugin<TDef, TFn> {
  readonly ref: TDef;
  readonly id: string;
  readonly fn: TFn;
}

/** Validated and snapshotted `boot.provide` or `boot.run` specification. */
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

function validatePlugin<TDef, TFn>(
  value: unknown,
  expectedKind: "static" | "dynamic",
  fnKey: "register" | "mount",
  label: string,
): ValidatedPlugin<TDef, TFn> {
  const context = `${label} plugin`;
  if (typeof value !== "object" || value === null) {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context} definition must be a non-null object.`,
      { details: { context } },
    );
  }
  // Read each property once to defend against mutable or getter-backed unfrozen descriptors.
  const record = value as Record<string, unknown>;
  const kind = record["kind"];
  const fn = record[fnKey];
  const rawId = record["id"];
  if (kind !== expectedKind || typeof fn !== "function") {
    const field = kind !== expectedKind ? "kind" : fnKey;
    throw new ZeroError(
      "INVALID_ARGUMENT",
      `${context} definition must have kind "${expectedKind}" and a ${fnKey} function.`,
      { details: { context, field } },
    );
  }
  const id = assertValidId(rawId, context, "id");
  return {
    ref: value as TDef,
    id,
    fn: fn as TFn,
  };
}

/** Validates a `StaticPluginDefinition` shape and snapshots its `id` and `register` callback in a single read. */
export function validateStaticPlugin(
  value: unknown,
): ValidatedPlugin<StaticPluginDefinition, StaticPluginDefinition["register"]> {
  return validatePlugin(value, "static", "register", "Static");
}

/** Validates a `DynamicPluginDefinition` shape and snapshots its `id` and `mount` callback in a single read. */
export function validateDynamicPlugin(
  value: unknown,
): ValidatedPlugin<DynamicPluginDefinition, DynamicPluginDefinition["mount"]> {
  return validatePlugin(value, "dynamic", "mount", "Dynamic");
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

/** Validates and snapshots a `boot.provide` or `boot.run` specification in a single property read per field. */
export function validateSpec<TFn>(
  spec: unknown,
  fnKey: "create" | "execute",
  specName: "provide" | "run",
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

const ABORT_SIGNAL_REASON_GETTER = Object.getOwnPropertyDescriptor(
  AbortSignal.prototype,
  "reason",
)?.get as (() => unknown) | undefined;

const ABORT_SIGNAL_ANY =
  typeof AbortSignal.any === "function"
    ? (AbortSignal.any as (signals: readonly AbortSignal[]) => AbortSignal)
    : undefined;

const EVENT_TARGET_ADD_LISTENER = EventTarget.prototype.addEventListener;
const EVENT_TARGET_REMOVE_LISTENER = EventTarget.prototype.removeEventListener;

/**
 * Reads `AbortSignal.aborted` via the prototype getter when available so own-property
 * shadowing on forged or mutated instances cannot spoof the internal `[[AbortSignal]]` brand.
 */
export function readAbortSignalAborted(signal: AbortSignal): boolean {
  return ABORT_SIGNAL_ABORTED_GETTER
    ? Boolean(ABORT_SIGNAL_ABORTED_GETTER.call(signal))
    : signal.aborted;
}

/** Defensively reads `AbortSignal.reason` via the prototype getter without throwing. */
export function tryReadAbortSignalReason(
  signal: AbortSignal,
): { readonly ok: true; readonly reason: unknown } | { readonly ok: false } {
  try {
    const reason: unknown = ABORT_SIGNAL_REASON_GETTER
      ? ABORT_SIGNAL_REASON_GETTER.call(signal)
      : signal.reason;
    return { ok: true, reason };
  } catch {
    return { ok: false };
  }
}

/**
 * Subscribes a single-shot callback for genuine aborts of `signal` and returns an idempotent disposer.
 * Prefers an isolated dependent signal via `AbortSignal.any([signal])` so propagation follows
 * `AbortSignal`'s internal abort algorithms rather than `signal`'s public event listener chain
 * (immune to `stopImmediatePropagation()` and synthetic `dispatchEvent(new Event("abort"))`).
 * Falls back to a guarded non-`once` `EventTarget.prototype` listener when `AbortSignal.any` is unavailable.
 */
export function addAbortListenerOnce(
  signal: AbortSignal,
  listener: () => void,
): () => void {
  let target: AbortSignal | null = ABORT_SIGNAL_ANY
    ? ABORT_SIGNAL_ANY.call(AbortSignal, [signal])
    : signal;

  const detach = (): void => {
    const currentTarget = target;
    if (currentTarget === null) {
      return;
    }
    target = null;
    try {
      EVENT_TARGET_REMOVE_LISTENER.call(currentTarget, "abort", onAbort);
    } catch {
      // Best-effort listener cleanup.
    }
  };

  const onAbort = (): void => {
    if (target === null || !readAbortSignalAborted(signal)) {
      return;
    }
    detach();
    listener();
  };

  EVENT_TARGET_ADD_LISTENER.call(target, "abort", onAbort);
  return detach;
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
