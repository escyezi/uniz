import {
  type BootRegisterContext,
  defineService,
  type DisposeScope,
  type MountContext,
  type ServiceDefinition,
} from "../../layer0/index.ts";
import { createScopedList, type ScopedList } from "./list.ts";
import {
  createScopedMap,
  createScopedMapCore,
  type ScopedMap,
  type ScopedMapView,
} from "./map.ts";
import {
  assertDefinedValue,
  assertFunction,
  validateOptionalLabel,
  validateOptionalOptions,
  validateScope,
  validateTrimmedString,
} from "./validate.ts";

/** Runtime registry service instance backed by a key extractor `keyOf`. */
export interface AutoKeyedRegistry<K, V> extends ScopedMapView<K, V> {
  /**
   * Extracts the key via `keyOf(value)` and registers `value` under `scope`.
   *
   * @throws {TypeError} When `scope` is invalid or `value` is `undefined`.
   * @throws {ScopedError} With `DUPLICATE_KEY` when the extracted key is already registered.
   * @throws {ZeroError} With `CONTEXT_REVOKED` when `scope` has been revoked.
   */
  register(scope: DisposeScope, value: V): void;
}

/** Options for `defineKeyedRegistry` using explicit keys. */
export interface KeyedRegistryOptions {
  /** Human-readable name used in diagnostics; defaults to the registry `id`. */
  readonly label?: string;
  /** Must be omitted or `undefined` when registering with explicit keys. */
  readonly keyOf?: undefined;
}

/** Options for `defineKeyedRegistry` using automatic key extraction. */
export interface AutoKeyedRegistryOptions<K, V> {
  /** Human-readable name used in diagnostics; defaults to the registry `id`. */
  readonly label?: string;
  /** Extracts the unique key from each registered value before hooking `scope.onDispose`. */
  readonly keyOf: (value: V) => K;
}

/**
 * Stateless single-token declarative blueprint for a keyed static registry service.
 * Each `Host` that calls `attach(boot)` gets its own isolated `ScopedMap` instance.
 */
export interface KeyedRegistryDefinition<K, V> {
  readonly id: string;
  readonly service: ServiceDefinition<ScopedMap<K, V>>;
  /**
   * Registers this registry's static service provider inside a static plugin's `register(boot)`.
   *
   * @throws {TypeError} When `boot` is not a valid `BootRegisterContext`.
   * @throws {ZeroError} When `boot` is revoked or the service is already registered.
   */
  attach(boot: BootRegisterContext): void;
  /**
   * Convenience helper for dynamic plugins: resolves the registry from `ctx` and registers `(key, value)`.
   *
   * @throws {TypeError} When `ctx` is invalid or `value` is `undefined`.
   * @throws {ScopedError} With `DUPLICATE_KEY` when `key` is already registered.
   * @throws {ZeroError} When `ctx` is revoked or this registry service was not attached.
   */
  register(ctx: MountContext, key: K, value: V): void;
  /**
   * Convenience helper for dynamic plugins: resolves this registry from `ctx`.
   *
   * @throws {TypeError} When `ctx` is not a valid `MountContext`.
   * @throws {ZeroError} When `ctx` is revoked or this registry service was not attached.
   */
  use(ctx: MountContext): ScopedMap<K, V>;
}

/**
 * Stateless single-token declarative blueprint for an auto-keyed static registry service.
 * Each `Host` that calls `attach(boot)` gets its own isolated registry instance.
 */
export interface AutoKeyedRegistryDefinition<K, V> {
  readonly id: string;
  readonly service: ServiceDefinition<AutoKeyedRegistry<K, V>>;
  /**
   * Registers this registry's static service provider inside a static plugin's `register(boot)`.
   *
   * @throws {TypeError} When `boot` is not a valid `BootRegisterContext`.
   * @throws {ZeroError} When `boot` is revoked or the service is already registered.
   */
  attach(boot: BootRegisterContext): void;
  /**
   * Convenience helper for dynamic plugins: resolves the registry from `ctx` and registers `value` using `keyOf`.
   *
   * @throws {TypeError} When `ctx` is invalid or `value` is `undefined`.
   * @throws {ScopedError} With `DUPLICATE_KEY` when the extracted key is already registered.
   * @throws {ZeroError} When `ctx` is revoked or this registry service was not attached.
   */
  register(ctx: MountContext, value: V): void;
  /**
   * Convenience helper for dynamic plugins: resolves this registry from `ctx`.
   *
   * @throws {TypeError} When `ctx` is not a valid `MountContext`.
   * @throws {ZeroError} When `ctx` is revoked or this registry service was not attached.
   */
  use(ctx: MountContext): AutoKeyedRegistry<K, V>;
}

/**
 * Stateless single-token declarative blueprint for a list static registry service.
 * Each `Host` that calls `attach(boot)` gets its own isolated `ScopedList` instance.
 */
export interface ListRegistryDefinition<V> {
  readonly id: string;
  readonly service: ServiceDefinition<ScopedList<V>>;
  /**
   * Registers this registry's static service provider inside a static plugin's `register(boot)`.
   *
   * @throws {TypeError} When `boot` is not a valid `BootRegisterContext`.
   * @throws {ZeroError} When `boot` is revoked or the service is already registered.
   */
  attach(boot: BootRegisterContext): void;
  /**
   * Convenience helper for dynamic plugins: resolves the list registry from `ctx` and appends `value`.
   *
   * @throws {TypeError} When `ctx` is invalid or `value` is `undefined`.
   * @throws {ZeroError} When `ctx` is revoked or this registry service was not attached.
   */
  add(ctx: MountContext, value: V): void;
  /**
   * Convenience helper for dynamic plugins: resolves this registry from `ctx`.
   *
   * @throws {TypeError} When `ctx` is not a valid `MountContext`.
   * @throws {ZeroError} When `ctx` is revoked or this registry service was not attached.
   */
  use(ctx: MountContext): ScopedList<V>;
}

function provideService<T>(
  boot: unknown,
  service: ServiceDefinition<T>,
  create: () => T,
  context: string,
): void {
  if (typeof boot !== "object" || boot === null) {
    throw new TypeError(`${context}: boot must be a non-null object.`);
  }
  const provide = (boot as Record<string, unknown>)["provide"];
  if (typeof provide !== "function") {
    throw new TypeError(`${context}: boot.provide must be a function.`);
  }
  (
    provide as (
      this: BootRegisterContext,
      svc: ServiceDefinition<T>,
      spec: { readonly create: () => T },
    ) => void
  ).call(boot as BootRegisterContext, service, { create });
}

function readFromMount<T>(
  ctx: unknown,
  service: ServiceDefinition<T>,
  context: string,
): T {
  if (typeof ctx !== "object" || ctx === null) {
    throw new TypeError(`${context}: ctx must be a non-null object.`);
  }
  const useFn = (ctx as Record<string, unknown>)["use"];
  if (typeof useFn !== "function") {
    throw new TypeError(`${context}: ctx.use must be a function.`);
  }
  return (useFn as (this: MountContext, svc: ServiceDefinition<T>) => T).call(
    ctx as MountContext,
    service,
  );
}

function createAutoKeyedRegistry<K, V>(
  keyOf: (value: V) => K,
  label: string,
): AutoKeyedRegistry<K, V> {
  const { methods, getSize, getVersion, registerValidated } =
    createScopedMapCore<K, V>(label);

  return Object.freeze({
    ...methods,
    get size(): number {
      return getSize();
    },
    get version(): number {
      return getVersion();
    },
    register(scope: DisposeScope, value: V): void {
      const validatedScope = validateScope(
        scope,
        "AutoKeyedRegistry.register()",
      );
      assertDefinedValue(value, "AutoKeyedRegistry.register()");
      const key = keyOf(value);
      registerValidated(validatedScope, key, value);
    },
  });
}

/**
 * Defines a stateless, single-token static registry service backed by `ScopedMap`
 * with automatic key extraction (`keyOf`).
 *
 * @throws {TypeError} When `id`, `options`, `options.label`, or `options.keyOf` is invalid.
 */
export function defineKeyedRegistry<K, V>(
  id: string,
  options: AutoKeyedRegistryOptions<K, V>,
): AutoKeyedRegistryDefinition<K, V>;

/**
 * Defines a stateless, single-token static registry service backed by `ScopedMap`
 * with explicit keys.
 *
 * @throws {TypeError} When `id`, `options`, or `options.label` is invalid.
 */
export function defineKeyedRegistry<K, V>(
  id: string,
  options?: KeyedRegistryOptions,
): KeyedRegistryDefinition<K, V>;

export function defineKeyedRegistry<K, V>(
  rawId: string,
  options?: KeyedRegistryOptions | AutoKeyedRegistryOptions<K, V>,
): KeyedRegistryDefinition<K, V> | AutoKeyedRegistryDefinition<K, V> {
  const id = validateTrimmedString(rawId, "id", "defineKeyedRegistry()");
  const opts = validateOptionalOptions(options, "defineKeyedRegistry()");
  const label =
    validateOptionalLabel(opts?.["label"], "defineKeyedRegistry()") ?? id;
  const rawKeyOf = opts?.["keyOf"];

  if (rawKeyOf !== undefined) {
    const keyOf = assertFunction<(value: V) => K>(
      rawKeyOf,
      "keyOf",
      "defineKeyedRegistry()",
    );
    const service = defineService<AutoKeyedRegistry<K, V>>(id);
    return Object.freeze({
      id,
      service,
      attach(boot: BootRegisterContext): void {
        provideService(
          boot,
          service,
          () => createAutoKeyedRegistry(keyOf, label),
          `AutoKeyedRegistry("${id}").attach()`,
        );
      },
      register(ctx: MountContext, value: V): void {
        readFromMount(
          ctx,
          service,
          `AutoKeyedRegistry("${id}").register()`,
        ).register(ctx, value);
      },
      use(ctx: MountContext): AutoKeyedRegistry<K, V> {
        return readFromMount(ctx, service, `AutoKeyedRegistry("${id}").use()`);
      },
    });
  }

  const service = defineService<ScopedMap<K, V>>(id);
  return Object.freeze({
    id,
    service,
    attach(boot: BootRegisterContext): void {
      provideService(
        boot,
        service,
        () => createScopedMap<K, V>({ label }),
        `KeyedRegistry("${id}").attach()`,
      );
    },
    register(ctx: MountContext, key: K, value: V): void {
      readFromMount(ctx, service, `KeyedRegistry("${id}").register()`).register(
        ctx,
        key,
        value,
      );
    },
    use(ctx: MountContext): ScopedMap<K, V> {
      return readFromMount(ctx, service, `KeyedRegistry("${id}").use()`);
    },
  });
}

/**
 * Defines a stateless, single-token static registry service backed by `ScopedList`.
 *
 * @throws {TypeError} When `id` is not a non-empty trimmed string.
 */
export function defineListRegistry<V>(
  rawId: string,
): ListRegistryDefinition<V> {
  const id = validateTrimmedString(rawId, "id", "defineListRegistry()");
  const service = defineService<ScopedList<V>>(id);

  return Object.freeze({
    id,
    service,
    attach(boot: BootRegisterContext): void {
      provideService(
        boot,
        service,
        () => createScopedList<V>(),
        `ListRegistry("${id}").attach()`,
      );
    },
    add(ctx: MountContext, value: V): void {
      readFromMount(ctx, service, `ListRegistry("${id}").add()`).add(
        ctx,
        value,
      );
    },
    use(ctx: MountContext): ScopedList<V> {
      return readFromMount(ctx, service, `ListRegistry("${id}").use()`);
    },
  });
}
