import type { DisposeScope } from "../../layer0/index.ts";
import { validateScope } from "../_internal/index.ts";
import { assertDefinedValue } from "./validate.ts";

/** Frozen entry stored inside a `ScopedList`. */
export interface ScopedEntry<V> {
  readonly owner: string;
  readonly value: V;
}

/** Read-only view over an ordered multi-value scoped container. */
export interface ScopedListView<V> {
  values(): readonly V[];
  entries(): readonly ScopedEntry<V>[];
  readonly size: number;
  readonly version: number;
}

/**
 * Ordered multi-value container bound to `@escyezi/zero`'s `DisposeScope`.
 * Allows duplicate values and repeated registrations from the same owner, detaching by entry identity on dispose.
 */
export interface ScopedList<V> extends ScopedListView<V> {
  /**
   * Appends a value bound to `scope`. Automatically detached by entry identity on dispose.
   *
   * @throws {TypeError} When `scope` is invalid or `value` is `undefined`.
   * @throws {ZeroError} With `CONTEXT_REVOKED` when `scope` has been revoked.
   */
  add(scope: DisposeScope, value: V): void;
}

const EMPTY_FROZEN: readonly never[] = Object.freeze([]);

/** Creates an ordered multi-value in-memory container bound to `DisposeScope`. */
export function createScopedList<V>(): ScopedList<V> {
  // Backing by Set<ScopedEntry<V>> preserves insertion order while keeping detach O(1)
  // because every add() allocates a distinct frozen entry object.
  const store = new Set<ScopedEntry<V>>();
  let version = 0;
  let cachedValues: readonly V[] | undefined;
  let cachedEntries: readonly ScopedEntry<V>[] | undefined;

  const invalidateSnapshots = (): void => {
    version += 1;
    cachedValues = undefined;
    cachedEntries = undefined;
  };

  const getValues = (): readonly V[] => {
    if (cachedValues === undefined) {
      cachedValues =
        store.size === 0
          ? EMPTY_FROZEN
          : Object.freeze(Array.from(store, (e) => e.value));
    }
    return cachedValues;
  };

  const getEntries = (): readonly ScopedEntry<V>[] => {
    if (cachedEntries === undefined) {
      cachedEntries =
        store.size === 0 ? EMPTY_FROZEN : Object.freeze([...store]);
    }
    return cachedEntries;
  };

  return Object.freeze({
    add(scope: DisposeScope, value: V): void {
      const validatedScope = validateScope(scope, "ScopedList.add()");
      assertDefinedValue(value, "ScopedList.add()");
      const entry: ScopedEntry<V> = Object.freeze({
        owner: validatedScope.owner,
        value,
      });
      // Hook onDispose before mutating so a revoked scope fails with zero state pollution,
      // clear the captured entry on dispose or failed registration so surviving scopes cannot
      // retain values, and detach by entry identity so duplicates never remove unrelated items.
      let activeEntry: ScopedEntry<V> | undefined = entry;
      try {
        validatedScope.registerDispose(() => {
          const target = activeEntry;
          activeEntry = undefined;
          if (target !== undefined && store.delete(target)) {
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
      store.add(entry);
      invalidateSnapshots();
    },

    values: getValues,
    entries: getEntries,

    get size(): number {
      return store.size;
    },

    get version(): number {
      return version;
    },
  });
}
