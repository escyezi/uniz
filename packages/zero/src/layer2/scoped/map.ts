import type { DisposeScope } from "../../layer0/index.ts";
import {
  type ValidatedScope,
  validateOptionalOptions,
  validateScope,
} from "../_internal/index.ts";
import { createDuplicateKeyError, createKeyNotFoundError } from "./errors.ts";
import type { ScopedEntry } from "./list.ts";
import { assertDefinedValue, validateOptionalLabel } from "./validate.ts";

/** Frozen keyed entry stored inside a `ScopedMap`. */
export interface ScopedMapEntry<K, V> extends ScopedEntry<V> {
  readonly key: K;
}

/** Read-only view over a keyed scoped container. */
export interface ScopedMapView<K, V> {
  has(key: K): boolean;
  get(key: K): V | undefined;
  /**
   * Returns the value registered under `key`, throwing `KEY_NOT_FOUND` if absent.
   *
   * @throws {ScopedError} With `KEY_NOT_FOUND` when `key` is not registered.
   */
  require(key: K): V;
  ownerOf(key: K): string | undefined;
  keys(): readonly K[];
  values(): readonly V[];
  entries(): readonly ScopedMapEntry<K, V>[];
  readonly size: number;
  readonly version: number;
}

/** Optional configuration for `createScopedMap`. */
export interface ScopedMapOptions {
  /** Human-readable container name included in conflict and missing-key diagnostics. */
  readonly label?: string;
}

/**
 * Key-unique registry bound to `@escyezi/zero`'s `DisposeScope`.
 * Enforces the 3-step safe registration order: validate conflict -> hook `onDispose` -> mutate state.
 */
export interface ScopedMap<K, V> extends ScopedMapView<K, V> {
  /**
   * Registers a unique key bound to `scope`. Automatically detached by entry identity on dispose.
   *
   * @throws {TypeError} When `scope` is invalid or `value` is `undefined`.
   * @throws {ScopedError} With `DUPLICATE_KEY` when `key` is already registered.
   * @throws {ZeroError} With `CONTEXT_REVOKED` when `scope` has been revoked.
   */
  register(scope: DisposeScope, key: K, value: V): void;
}

/** Pure read methods shared by `ScopedMap` and `AutoKeyedRegistry` without getter spread. */
export interface ScopedMapReadMethods<K, V> {
  has(key: K): boolean;
  get(key: K): V | undefined;
  require(key: K): V;
  ownerOf(key: K): string | undefined;
  keys(): readonly K[];
  values(): readonly V[];
  entries(): readonly ScopedMapEntry<K, V>[];
}

/** Internal core exposing pure read methods, live accessors, and single-read registration. */
export interface ScopedMapCore<K, V> {
  readonly methods: ScopedMapReadMethods<K, V>;
  readonly getSize: () => number;
  readonly getVersion: () => number;
  registerValidated(scope: ValidatedScope, key: K, value: V): void;
}

const EMPTY_FROZEN: readonly never[] = Object.freeze([]);

/** Creates an internal `ScopedMap` core to share backing state without redundant wrapper allocation. */
export function createScopedMapCore<K, V>(label?: string): ScopedMapCore<K, V> {
  const store = new Map<K, ScopedMapEntry<K, V>>();
  let version = 0;
  let cachedKeys: readonly K[] | undefined;
  let cachedValues: readonly V[] | undefined;
  let cachedEntries: readonly ScopedMapEntry<K, V>[] | undefined;

  const invalidateSnapshots = (): void => {
    version += 1;
    cachedKeys = undefined;
    cachedValues = undefined;
    cachedEntries = undefined;
  };

  const getKeys = (): readonly K[] => {
    if (cachedKeys === undefined) {
      cachedKeys =
        store.size === 0 ? EMPTY_FROZEN : Object.freeze([...store.keys()]);
    }
    return cachedKeys;
  };

  const getValues = (): readonly V[] => {
    if (cachedValues === undefined) {
      cachedValues =
        store.size === 0
          ? EMPTY_FROZEN
          : Object.freeze(Array.from(store.values(), (e) => e.value));
    }
    return cachedValues;
  };

  const getEntries = (): readonly ScopedMapEntry<K, V>[] => {
    if (cachedEntries === undefined) {
      cachedEntries =
        store.size === 0 ? EMPTY_FROZEN : Object.freeze([...store.values()]);
    }
    return cachedEntries;
  };

  const registerValidated = (
    validatedScope: ValidatedScope,
    key: K,
    value: V,
  ): void => {
    // Match JS Map's SameValueZero key normalization so entry.key agrees with keys() for -0.
    const normalizedKey = Object.is(key, -0) ? (0 as K) : key;
    const existing = store.get(normalizedKey);
    if (existing !== undefined) {
      throw createDuplicateKeyError(normalizedKey, existing.owner, label);
    }
    const entry: ScopedMapEntry<K, V> = Object.freeze({
      key: normalizedKey,
      owner: validatedScope.owner,
      value,
    });
    // Hook onDispose before mutating so a revoked scope fails with zero state pollution,
    // clear the captured entry on dispose or failed registration so surviving scopes cannot
    // retain keys/values, and check entry identity so stale hooks never delete replacements.
    let activeEntry: ScopedMapEntry<K, V> | undefined = entry;
    try {
      validatedScope.registerDispose(() => {
        const target = activeEntry;
        activeEntry = undefined;
        if (target !== undefined && store.get(target.key) === target) {
          store.delete(target.key);
          invalidateSnapshots();
        }
      });
    } catch (error) {
      activeEntry = undefined;
      throw error;
    }
    if (activeEntry === undefined) {
      return;
    }
    const raced = store.get(normalizedKey);
    if (raced !== undefined) {
      activeEntry = undefined;
      throw createDuplicateKeyError(normalizedKey, raced.owner, label);
    }
    store.set(normalizedKey, entry);
    invalidateSnapshots();
  };

  const methods: ScopedMapReadMethods<K, V> = {
    has(key: K): boolean {
      return store.has(key);
    },

    get(key: K): V | undefined {
      return store.get(key)?.value;
    },

    require(key: K): V {
      const entry = store.get(key);
      if (entry === undefined) {
        throw createKeyNotFoundError(key, label);
      }
      return entry.value;
    },

    ownerOf(key: K): string | undefined {
      return store.get(key)?.owner;
    },

    keys: getKeys,
    values: getValues,
    entries: getEntries,
  };

  return {
    methods,
    getSize: () => store.size,
    getVersion: () => version,
    registerValidated,
  };
}

/**
 * Creates a key-unique in-memory container bound to `DisposeScope`.
 *
 * @throws {TypeError} When `options` or `options.label` is invalid.
 */
export function createScopedMap<K, V>(
  options?: ScopedMapOptions,
): ScopedMap<K, V> {
  const opts = validateOptionalOptions(options, "createScopedMap()");
  const label = validateOptionalLabel(opts?.["label"], "createScopedMap()");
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
    register(scope: DisposeScope, key: K, value: V): void {
      const validatedScope = validateScope(scope, "ScopedMap.register()");
      assertDefinedValue(value, "ScopedMap.register()");
      registerValidated(validatedScope, key, value);
    },
  });
}
