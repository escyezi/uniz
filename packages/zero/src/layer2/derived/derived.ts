/** Structural contract for any pull-based versioned state source. */
export interface Versioned {
  /** Monotonic numeric version that changes whenever the underlying state changes. */
  readonly version: number;
}

/**
 * Lazily computed, version-memoized derived value backed by one or more `Versioned` sources.
 * Implements `Versioned` itself so derived values can be chained or combined.
 */
export interface DerivedValue<R> extends Versioned {
  /**
   * Returns the latest derived value, recomputing only when any upstream source's `version` changes.
   *
   * @throws {Error} When derivation re-enters itself recursively or the projector throws.
   * @throws {TypeError} When an upstream source returns a non-finite or non-numeric `version`.
   */
  get(): R;

  /**
   * Current version of this derived value; reading it also drops any stale cached value.
   *
   * @throws {Error} When reading an upstream `version` re-enters this derived value recursively.
   * @throws {TypeError} When an upstream source returns a non-finite or non-numeric `version`.
   */
  readonly version: number;
}

function readVersion(source: unknown, context: string, field: string): number {
  if (typeof source !== "object" || source === null || Array.isArray(source)) {
    throw new TypeError(`${context}: ${field} must be a non-null object.`);
  }
  const version = (source as Record<string, unknown>)["version"];
  if (typeof version !== "number" || !Number.isFinite(version)) {
    throw new TypeError(
      `${context}: ${field}.version must be a finite number.`,
    );
  }
  return version;
}

function createVersionedDerived<R>(
  readCurrentVersion: (context: string) => number,
  compute: () => R,
): DerivedValue<R> {
  let hasCache = false;
  let cachedVersion = 0;
  let cachedValue: R = undefined as R;
  let computing = false;
  let readingVersion = false;

  const safeReadVersion = (context: string): number => {
    if (readingVersion) {
      throw new Error("Reentrant derivation detected.");
    }
    readingVersion = true;
    try {
      return readCurrentVersion(context);
    } finally {
      readingVersion = false;
    }
  };

  const dropStaleCache = (currentVersion: number): void => {
    if (hasCache && cachedVersion !== currentVersion) {
      hasCache = false;
      cachedValue = undefined as R;
    }
  };

  return Object.freeze({
    get(): R {
      if (computing || readingVersion) {
        throw new Error("Reentrant derivation detected.");
      }
      const startVersion = safeReadVersion("DerivedValue.get()");
      if (hasCache && cachedVersion === startVersion) {
        return cachedValue;
      }
      dropStaleCache(startVersion);
      computing = true;
      try {
        const next = compute();
        if (safeReadVersion("DerivedValue.get()") === startVersion) {
          cachedValue = next;
          cachedVersion = startVersion;
          hasCache = true;
        }
        return next;
      } finally {
        computing = false;
      }
    },

    get version(): number {
      const currentVersion = safeReadVersion("DerivedValue.version");
      dropStaleCache(currentVersion);
      return currentVersion;
    },
  });
}

function createMultiDerived<S extends readonly [Versioned, ...Versioned[]], R>(
  rawSources: S,
  project: (sources: Readonly<S>) => R,
): DerivedValue<R> {
  const sources = Object.freeze([...rawSources]) as Readonly<S>;
  if (sources.length === 0) {
    throw new TypeError("createDerived(): sources array must not be empty.");
  }
  const observedVersions: number[] = [];
  for (let i = 0; i < sources.length; i++) {
    observedVersions.push(
      readVersion(sources[i], "createDerived()", `sources[${i}]`),
    );
  }

  let derivedVersion = 0;
  const syncVersion = (context: string): number => {
    // Stage changed versions before committing so a throwing source mid-loop
    // never leaves observedVersions partially updated.
    let nextVersions: number[] | undefined;
    for (let i = 0; i < sources.length; i++) {
      const nextVersion = readVersion(sources[i], context, `sources[${i}]`);
      if (nextVersions !== undefined) {
        nextVersions.push(nextVersion);
      } else if (nextVersion !== observedVersions[i]) {
        nextVersions = observedVersions.slice(0, i);
        nextVersions.push(nextVersion);
      }
    }
    if (nextVersions !== undefined) {
      for (let i = 0; i < sources.length; i++) {
        observedVersions[i] = nextVersions[i]!;
      }
      derivedVersion += 1;
    }
    return derivedVersion;
  };

  return createVersionedDerived(syncVersion, () => project(sources));
}

/**
 * Creates a lazily computed, version-memoized `DerivedValue` from a single `Versioned` source.
 *
 * @throws {TypeError} When `source` is not a valid `Versioned` object or `project` is not a function.
 */
export function createDerived<S extends Versioned, R>(
  source: S,
  project: (source: S) => R,
): DerivedValue<R>;

/**
 * Creates a lazily computed, version-memoized `DerivedValue` from a non-empty tuple of `Versioned` sources.
 *
 * @throws {TypeError} When `sources` is empty or contains an invalid `Versioned` item, or `project` is not a function.
 */
export function createDerived<
  S extends readonly [Versioned, ...Versioned[]],
  R,
>(sources: S, project: (sources: Readonly<S>) => R): DerivedValue<R>;

export function createDerived<R>(
  source: Versioned | readonly [Versioned, ...Versioned[]],
  project: (source: never) => R,
): DerivedValue<R> {
  if (typeof project !== "function") {
    throw new TypeError("createDerived(): project must be a function.");
  }
  if (Array.isArray(source)) {
    return createMultiDerived(
      source as readonly [Versioned, ...Versioned[]],
      project as (sources: readonly Versioned[]) => R,
    );
  }
  const singleSource = source as Versioned;
  const singleProject = project as (source: Versioned) => R;
  readVersion(singleSource, "createDerived()", "source");
  return createVersionedDerived(
    (context) => readVersion(singleSource, context, "source"),
    () => singleProject(singleSource),
  );
}
