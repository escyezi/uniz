import { testPlugin } from "../fixtures.ts";
import { describe, expect, test } from "bun:test";
import {
  type AutoKeyedRegistry,
  createDerived,
  createHost,
  createScopedList,
  createScopedMap,
  defineKeyedRegistry,
  type DerivedValue,
  type ScopedList,
  type ScopedListView,
  type ScopedMap,
  type ScopedMapView,
  type Versioned,
} from "../../src/index.ts";
import {
  createManualScope,
  expectCollected,
  type TrackedRef,
  trackRef,
} from "./test_helpers.ts";

interface MutableVersioned<T> extends Versioned {
  value: T;
  set(next: T, nextVersion?: number): void;
}

function createMutableVersioned<T>(
  initialValue: T,
  initialVersion = 0,
): MutableVersioned<T> {
  let currentVersion = initialVersion;
  let currentValue = initialValue;
  return {
    get value(): T {
      return currentValue;
    },
    set value(next: T) {
      currentValue = next;
    },
    get version(): number {
      return currentVersion;
    },
    set(next: T, nextVersion?: number): void {
      currentValue = next;
      currentVersion = nextVersion ?? currentVersion + 1;
    },
  };
}

describe("layer2/derived single-source createDerived", () => {
  test("lazily computes, memoizes per version, and works with ScopedMap, ScopedList, and custom Versioned", () => {
    const map = createScopedMap<string, number>();
    const s1 = createManualScope("a");
    const s2 = createManualScope("b");

    let runs = 0;
    const sum = createDerived(map, (source) => {
      runs += 1;
      return {
        total: source.values().reduce((acc, n) => acc + n, 0),
        owners: source.entries().map((e) => `${e.key}:${e.owner}`),
      };
    });

    expect(Object.isFrozen(sum)).toBe(true);
    // Lazy: not computed until first get().
    expect(runs).toBe(0);
    expect(sum.version).toBe(0);
    expect(runs).toBe(0);
    expect(sum.get()).toEqual({ total: 0, owners: [] });
    expect(runs).toBe(1);
    expect(sum.get()).toEqual({ total: 0, owners: [] });
    expect(runs).toBe(1);

    map.register(s1.scope, "x", 10);
    map.register(s2.scope, "y", 25);
    expect(sum.version).toBe(2);
    expect(runs).toBe(1);
    expect(sum.get()).toEqual({ total: 35, owners: ["x:a", "y:b"] });
    expect(runs).toBe(2);
    expect(sum.get()).toEqual({ total: 35, owners: ["x:a", "y:b"] });
    expect(runs).toBe(2);

    s1.dispose();
    expect(sum.get()).toEqual({ total: 25, owners: ["y:b"] });
    expect(runs).toBe(3);

    // Works with ScopedList.
    const list = createScopedList<number>();
    const ls = createManualScope("list-owner");
    let listRuns = 0;
    const sorted = createDerived(list, (source) => {
      listRuns += 1;
      return [...source.values()].sort((a, b) => a - b);
    });
    expect(listRuns).toBe(0);
    list.add(ls.scope, 3);
    list.add(ls.scope, 1);
    list.add(ls.scope, 2);
    expect(sorted.version).toBe(3);
    expect(sorted.get()).toEqual([1, 2, 3]);
    expect(sorted.get()).toEqual([1, 2, 3]);
    expect(listRuns).toBe(1);

    // Works with custom Versioned including negative initial version.
    const custom = createMutableVersioned("alpha", -5);
    let customRuns = 0;
    const upper = createDerived(custom, (src) => {
      customRuns += 1;
      return src.value.toUpperCase();
    });
    expect(upper.version).toBe(-5);
    expect(upper.get()).toBe("ALPHA");
    expect(upper.get()).toBe("ALPHA");
    expect(customRuns).toBe(1);
    custom.set("beta", -4);
    expect(upper.version).toBe(-4);
    expect(upper.get()).toBe("BETA");
    expect(customRuns).toBe(2);
  });

  test("handles undefined results, throwing projectors, re-entrancy, mutual recursion, and source mutation during compute", () => {
    const map = createScopedMap<string, number>();
    const s1 = createManualScope("a");
    map.register(s1.scope, "x", 1);

    // Returning undefined is properly cached.
    let undefRuns = 0;
    const undefDerived = createDerived(map, () => {
      undefRuns += 1;
      return undefined;
    });
    expect(undefDerived.get()).toBeUndefined();
    expect(undefDerived.get()).toBeUndefined();
    expect(undefRuns).toBe(1);

    // Throwing does not poison the cache.
    let shouldFail = true;
    let failRuns = 0;
    const flaky = createDerived(map, (src) => {
      failRuns += 1;
      if (shouldFail) {
        throw new Error("temporary failure");
      }
      return src.size;
    });
    expect(() => flaky.get()).toThrow("temporary failure");
    expect(failRuns).toBe(1);
    shouldFail = false;
    expect(flaky.get()).toBe(1);
    expect(failRuns).toBe(2);
    expect(flaky.get()).toBe(1);
    expect(failRuns).toBe(2);

    // Self re-entrancy guard prevents infinite recursion.
    const selfRef: DerivedValue<number> = createDerived(map, () =>
      selfRef.get(),
    );
    expect(() => selfRef.get()).toThrow("Reentrant derivation detected.");

    // Mutual recursion guard (d1 -> d2 -> d1).
    let d2!: DerivedValue<number>;
    const d1: DerivedValue<number> = createDerived(map, () => d2.get());
    d2 = createDerived(map, () => d1.get());
    expect(() => d1.get()).toThrow("Reentrant derivation detected.");

    // Version-getter re-entrancy guard (source.version -> derived.get() / derived.version)
    // must throw Reentrant derivation instead of overflowing the call stack and recover afterward.
    let verGetReenter = false;
    let verGetDerived!: DerivedValue<number>;
    const verGetSource: Versioned = {
      get version() {
        if (verGetReenter) {
          return verGetDerived.get();
        }
        return 1;
      },
    };
    verGetDerived = createDerived(verGetSource, () => 42);
    verGetReenter = true;
    expect(() => verGetDerived.get()).toThrow("Reentrant derivation detected.");
    verGetReenter = false;
    expect(verGetDerived.version).toBe(1);
    expect(verGetDerived.get()).toBe(42);

    let verPropReenter = false;
    let verPropDerived!: DerivedValue<number>;
    const verPropSource: Versioned = {
      get version() {
        if (verPropReenter) {
          return verPropDerived.version;
        }
        return 2;
      },
    };
    verPropDerived = createDerived(verPropSource, () => 99);
    verPropReenter = true;
    expect(() => verPropDerived.version).toThrow(
      "Reentrant derivation detected.",
    );
    expect(() => verPropDerived.get()).toThrow(
      "Reentrant derivation detected.",
    );
    verPropReenter = false;
    expect(verPropDerived.version).toBe(2);
    expect(verPropDerived.get()).toBe(99);

    // Reading derived.version legitimately inside project must remain allowed.
    const selfVerReader: DerivedValue<string> = createDerived(
      map,
      (src) => `v=${selfVerReader.version}:size=${src.size}`,
    );
    expect(selfVerReader.get()).toBe("v=1:size=1");
    expect(selfVerReader.get()).toBe("v=1:size=1");

    // Mutating the source during compute does not cache a stale version.
    const s2 = createManualScope("mutator");
    let mutatingRuns = 0;
    const mutating = createDerived(map, (src) => {
      mutatingRuns += 1;
      const before = src.size;
      if (mutatingRuns === 1) {
        map.register(s2.scope, "y", 2);
      }
      return before;
    });
    expect(mutating.get()).toBe(1);
    expect(mutating.get()).toBe(2);
    expect(mutating.get()).toBe(2);
    expect(mutatingRuns).toBe(2);
  });
});

describe("layer2/derived multi-source and cascading createDerived", () => {
  test("combines tuples of Versioned sources, freezes snapshot tuple, and tracks monotonic local version", () => {
    const map = createScopedMap<string, number>();
    const list = createScopedList<string>();
    const flag = createMutableVersioned(true, 10);
    const s1 = createManualScope("p1");
    const s2 = createManualScope("p2");

    const inputTuple: [
      ScopedMap<string, number>,
      ScopedList<string>,
      MutableVersioned<boolean>,
    ] = [map, list, flag];

    let runs = 0;
    const summary = createDerived(inputTuple, (sources) => {
      runs += 1;
      expect(Object.isFrozen(sources)).toBe(true);
      const [m, l, f] = sources;
      return {
        keys: m.keys(),
        tags: l.values(),
        enabled: f.value,
      };
    });

    // Mutating caller's outer array after creation does not affect the derived snapshot.
    (inputTuple as unknown as Versioned[]).push(createMutableVersioned(999));

    expect(Object.isFrozen(summary)).toBe(true);
    expect(runs).toBe(0);
    expect(summary.version).toBe(0);
    expect(summary.version).toBe(0);
    expect(summary.get()).toEqual({ keys: [], tags: [], enabled: true });
    expect(runs).toBe(1);
    expect(summary.get()).toEqual({ keys: [], tags: [], enabled: true });
    expect(runs).toBe(1);

    // Changing only map invalidates cache and bumps local version.
    map.register(s1.scope, "a", 1);
    expect(summary.version).toBe(1);
    expect(summary.version).toBe(1);
    expect(summary.get()).toEqual({ keys: ["a"], tags: [], enabled: true });
    expect(runs).toBe(2);

    // Changing only list invalidates cache and bumps local version.
    list.add(s2.scope, "tag-1");
    expect(summary.get()).toEqual({
      keys: ["a"],
      tags: ["tag-1"],
      enabled: true,
    });
    expect(summary.version).toBe(2);
    expect(runs).toBe(3);

    // Non-monotonic custom version change still invalidates and keeps local version monotonic.
    flag.set(false, 5);
    expect(summary.version).toBe(3);
    expect(summary.get()).toEqual({
      keys: ["a"],
      tags: ["tag-1"],
      enabled: false,
    });
    expect(runs).toBe(4);

    // Duplicate source reference in tuple works cleanly.
    let dupRuns = 0;
    const dupSource = createDerived([map, map], ([left, right]) => {
      dupRuns += 1;
      return left.size + right.size;
    });
    expect(dupSource.get()).toBe(2);
    expect(dupSource.get()).toBe(2);
    expect(dupRuns).toBe(1);
    s1.dispose();
    expect(dupSource.version).toBe(1);
    expect(dupSource.get()).toBe(0);
    expect(dupRuns).toBe(2);

    // Single-element tuple works cleanly with local version tracking and memoization.
    const soloScope = createManualScope("solo");
    let soloRuns = 0;
    const soloTuple = createDerived([map], ([m]) => {
      soloRuns += 1;
      return m.keys();
    });
    expect(soloTuple.version).toBe(0);
    expect(soloTuple.get()).toEqual([]);
    expect(soloTuple.get()).toEqual([]);
    expect(soloRuns).toBe(1);
    map.register(soloScope.scope, "only", 7);
    expect(soloTuple.version).toBe(1);
    expect(soloTuple.get()).toEqual(["only"]);
    expect(soloRuns).toBe(2);
    soloScope.dispose();
    expect(soloTuple.version).toBe(2);
    expect(soloTuple.get()).toEqual([]);
    expect(soloRuns).toBe(3);
  });

  test("handles multi-source undefined, errors, re-entrancy, mid-compute mutation, and atomic version sync on throw", () => {
    const a = createMutableVersioned(1, 0);
    const b = createMutableVersioned(2, 0);

    // Returning undefined is cached.
    let undefRuns = 0;
    const multiUndef = createDerived([a, b], () => {
      undefRuns += 1;
      return undefined;
    });
    expect(multiUndef.get()).toBeUndefined();
    expect(multiUndef.get()).toBeUndefined();
    expect(undefRuns).toBe(1);

    // Throwing does not poison cache.
    let fail = true;
    let failRuns = 0;
    const multiFlaky = createDerived([a, b], ([x, y]) => {
      failRuns += 1;
      if (fail) {
        throw new Error("multi fail");
      }
      return x.value + y.value;
    });
    expect(() => multiFlaky.get()).toThrow("multi fail");
    fail = false;
    expect(multiFlaky.get()).toBe(3);
    expect(multiFlaky.get()).toBe(3);
    expect(failRuns).toBe(2);

    // Re-entrancy guard on multi-source (both project and source.version getter).
    const multiReentrant: DerivedValue<number> = createDerived([a, b], () =>
      multiReentrant.get(),
    );
    expect(() => multiReentrant.get()).toThrow(
      "Reentrant derivation detected.",
    );

    let multiVerReenter = false;
    let multiVerDerived!: DerivedValue<number>;
    const multiVerSource: Versioned = {
      get version() {
        if (multiVerReenter) {
          return multiVerDerived.version;
        }
        return 0;
      },
    };
    multiVerDerived = createDerived([a, multiVerSource], ([x]) => x.value);
    multiVerReenter = true;
    expect(() => multiVerDerived.version).toThrow(
      "Reentrant derivation detected.",
    );
    expect(() => multiVerDerived.get()).toThrow(
      "Reentrant derivation detected.",
    );
    multiVerReenter = false;
    expect(multiVerDerived.get()).toBe(1);

    // Reading multi-source derived.version legitimately inside project must remain allowed.
    const multiSelfVerReader: DerivedValue<string> = createDerived(
      [a, b],
      ([x, y]) => `v=${multiSelfVerReader.version}:${x.value + y.value}`,
    );
    expect(multiSelfVerReader.get()).toBe("v=0:3");

    // Mutating an upstream source during compute avoids caching stale result and bumps version.
    let mutRuns = 0;
    const multiMut = createDerived([a, b], ([x, y]) => {
      mutRuns += 1;
      const total = x.value + y.value;
      if (mutRuns === 1) {
        b.set(20);
      }
      return total;
    });
    expect(multiMut.get()).toBe(3);
    expect(multiMut.version).toBe(1);
    expect(multiMut.get()).toBe(21);
    expect(multiMut.get()).toBe(21);
    expect(mutRuns).toBe(2);

    // Atomic syncVersion: if s0 changed and s1 throws while reading version, observedVersions is NOT corrupted.
    let s0Ver = 0;
    let s1Ver = 0;
    let s1ShouldThrow = false;
    const s0: Versioned = {
      get version() {
        return s0Ver;
      },
    };
    const s1: Versioned = {
      get version() {
        if (s1ShouldThrow) {
          throw new Error("s1 unreadable");
        }
        return s1Ver;
      },
    };
    let atomicRuns = 0;
    const atomic = createDerived([s0, s1], () => {
      atomicRuns += 1;
      return `${s0Ver}:${s1Ver}`;
    });
    expect(atomic.get()).toBe("0:0");
    expect(atomicRuns).toBe(1);

    s0Ver = 1;
    s1ShouldThrow = true;
    expect(() => atomic.get()).toThrow("s1 unreadable");

    // Once s1 recovers, atomic must still detect that s0 moved from 0 -> 1.
    s1ShouldThrow = false;
    expect(atomic.get()).toBe("1:0");
    expect(atomicRuns).toBe(2);
    s1Ver = 1;
    expect(atomic.get()).toBe("1:1");
    expect(atomicRuns).toBe(3);
  });

  test("chains DerivedValue instances linearly without exponential blowup", () => {
    const map = createScopedMap<string, number>();
    const s1 = createManualScope("p1");
    const list = createScopedList<string>();
    const s2 = createManualScope("p2");

    let stage1Runs = 0;
    const stage1 = createDerived(map, (m) => {
      stage1Runs += 1;
      return m.values().reduce((acc, n) => acc + n, 0);
    });
    let stage2Runs = 0;
    const stage2 = createDerived(stage1, (d) => {
      stage2Runs += 1;
      return d.get() * 10;
    });
    let stage3Runs = 0;
    const stage3 = createDerived([stage2, list], ([d, l]) => {
      stage3Runs += 1;
      return `${d.get()}:${l.values().join(",")}`;
    });

    expect(stage3.get()).toBe("0:");
    expect(stage1Runs).toBe(1);
    expect(stage2Runs).toBe(1);
    expect(stage3Runs).toBe(1);

    // Mutating list only recomputes stage3; stage1 & stage2 stay cached.
    list.add(s2.scope, "x");
    expect(stage3.get()).toBe("0:x");
    expect(stage1Runs).toBe(1);
    expect(stage2Runs).toBe(1);
    expect(stage3Runs).toBe(2);

    // Mutating map invalidates the entire chain.
    map.register(s1.scope, "a", 4);
    expect(stage3.get()).toBe("40:x");
    expect(stage1Runs).toBe(2);
    expect(stage2Runs).toBe(2);
    expect(stage3Runs).toBe(3);

    // Deep chain (depth 25) stays strictly O(D) with zero exponential blowup.
    let versionReads = 0;
    let baseVer = 0;
    const root: Versioned = {
      get version() {
        versionReads += 1;
        return baseVer;
      },
    };
    let chain: DerivedValue<number> = createDerived(root, (src) => src.version);
    for (let i = 0; i < 24; i++) {
      const prev = chain;
      chain = createDerived(prev, (src) => src.get() + 1);
    }
    versionReads = 0;
    expect(chain.version).toBe(0);
    expect(versionReads).toBe(1);
    expect(chain.get()).toBe(24);
    baseVer = 1;
    versionReads = 0;
    expect(chain.get()).toBe(25);
    // Start read + end read inside single-source chain (linear in depth, never 2^D).
    expect(versionReads).toBeLessThanOrEqual(60);
  });

  test("propagates multi-source upstream mutations to downstream derived values and keeps diamond graphs coherent", () => {
    // 1. Multi-source DerivedValue fed as upstream into a downstream DerivedValue,
    // including mid-compute mutation inside the upstream multi-source projector.
    const a = createMutableVersioned(1, 0);
    const b = createMutableVersioned(2, 0);
    let upstreamRuns = 0;
    const upstream = createDerived([a, b], ([x, y]) => {
      upstreamRuns += 1;
      const sum = x.value + y.value;
      if (upstreamRuns === 1) {
        b.set(20);
      }
      return sum;
    });
    let downstreamRuns = 0;
    const downstream = createDerived(upstream, (u) => {
      downstreamRuns += 1;
      return u.get() * 10;
    });

    // First read observes transient result (3 * 10) without caching stale value in either stage.
    expect(downstream.get()).toBe(30);
    expect(upstreamRuns).toBe(1);
    expect(downstreamRuns).toBe(1);

    // Second read recomputes both stages cleanly to the settled state and memoizes.
    expect(downstream.get()).toBe(210);
    expect(downstream.get()).toBe(210);
    expect(upstreamRuns).toBe(2);
    expect(downstreamRuns).toBe(2);

    // 2. Diamond dependency graph (root -> [left, right] -> join) stays coherent and memoized.
    const root = createScopedMap<string, number>();
    const s = createManualScope("diamond");
    let leftRuns = 0;
    let rightRuns = 0;
    let joinRuns = 0;
    const left = createDerived(root, (m) => {
      leftRuns += 1;
      return m.size + 1;
    });
    const right = createDerived(root, (m) => {
      rightRuns += 1;
      return m.values().reduce((acc, n) => acc + n, 0);
    });
    const join = createDerived([left, right], ([l, r]) => {
      joinRuns += 1;
      return `${l.get()}:${r.get()}`;
    });

    expect(join.get()).toBe("1:0");
    expect(join.get()).toBe("1:0");
    expect([leftRuns, rightRuns, joinRuns]).toEqual([1, 1, 1]);

    root.register(s.scope, "x", 5);
    expect(join.get()).toBe("2:5");
    expect(join.get()).toBe("2:5");
    expect([leftRuns, rightRuns, joinRuns]).toEqual([2, 2, 2]);

    s.dispose();
    expect(join.get()).toBe("1:0");
    expect([leftRuns, rightRuns, joinRuns]).toEqual([3, 3, 3]);
  });
});

describe("layer2/derived input and version validation", () => {
  test("rejects invalid sources, empty tuples, non-function projectors, and non-finite versions", () => {
    const valid = createScopedMap<string, number>();

    // Non-function projector must reject before invoking source.version getter.
    let getterCalled = false;
    const spySource: Versioned = {
      get version() {
        getterCalled = true;
        return 0;
      },
    };
    expect(() => createDerived(spySource, "nope" as never)).toThrow(TypeError);
    expect(getterCalled).toBe(false);
    expect(() => createDerived([spySource], null as never)).toThrow(TypeError);
    expect(getterCalled).toBe(false);

    // Invalid single sources.
    expect(() => createDerived(null as never, () => 1)).toThrow(TypeError);
    expect(() => createDerived(undefined as never, () => 1)).toThrow(TypeError);
    expect(() => createDerived(123 as never, () => 1)).toThrow(TypeError);
    expect(() => createDerived({} as never, () => 1)).toThrow(TypeError);
    expect(() =>
      createDerived({ version: "0" } as unknown as Versioned, () => 1),
    ).toThrow(TypeError);
    expect(() => createDerived({ version: Number.NaN }, () => 1)).toThrow(
      TypeError,
    );
    expect(() =>
      createDerived({ version: Number.POSITIVE_INFINITY }, () => 1),
    ).toThrow(TypeError);
    expect(() =>
      createDerived({ version: Number.NEGATIVE_INFINITY }, () => 1),
    ).toThrow(TypeError);

    // Invalid multi-source tuples.
    expect(() => createDerived([] as never, () => 1)).toThrow(TypeError);
    expect(() =>
      createDerived([valid, null as unknown as Versioned], () => 1),
    ).toThrow(TypeError);
    expect(() =>
      createDerived([valid, [valid] as unknown as Versioned], () => 1),
    ).toThrow(TypeError);
    expect(() =>
      createDerived([valid, { version: Number.NaN }], () => 1),
    ).toThrow(TypeError);

    // Runtime version corruption after creation.
    let dynamicVersion: unknown = 0;
    const flakyVersion = {
      get version() {
        return dynamicVersion as number;
      },
    };
    const single = createDerived(flakyVersion, () => 1);
    const multi = createDerived([valid, flakyVersion], () => 1);
    expect(single.get()).toBe(1);
    expect(multi.get()).toBe(1);

    dynamicVersion = Number.NaN;
    expect(() => single.version).toThrow(TypeError);
    expect(() => single.get()).toThrow(TypeError);
    expect(() => multi.version).toThrow(TypeError);
    expect(() => multi.get()).toThrow(TypeError);
  });
});

describe("layer2/derived GC reclamation", () => {
  test("single-source DerivedValue drops stale cached values on version read, failed recompute, and mutating recompute", async () => {
    // Case 1: reading .version after disposal releases old cached value.
    const map1 = createScopedMap<string, number>();
    const refs1: TrackedRef[] = [];
    const d1 = createDerived(map1, (m) => {
      const box = { count: m.size, buf: new Uint8Array(64 * 1024) };
      if (m.size === 1) {
        refs1.push(trackRef("single:version", box));
      }
      return box;
    });
    const populate1 = (): void => {
      const s = createManualScope("p1");
      map1.register(s.scope, "a", 1);
      expect(d1.get().count).toBe(1);
      s.dispose();
    };
    populate1();
    expect(d1.version).toBe(2);
    await expectCollected(refs1);

    // Case 2: throwing during recompute releases old cached value.
    const map2 = createScopedMap<string, number>();
    const refs2: TrackedRef[] = [];
    let shouldThrow = false;
    const d2 = createDerived(map2, (m) => {
      if (shouldThrow) {
        throw new Error("boom");
      }
      const box = { count: m.size, buf: new Uint8Array(64 * 1024) };
      if (m.size === 1) {
        refs2.push(trackRef("single:throw", box));
      }
      return box;
    });
    const populate2 = (): void => {
      const s = createManualScope("p2");
      map2.register(s.scope, "a", 1);
      expect(d2.get().count).toBe(1);
      s.dispose();
    };
    populate2();
    shouldThrow = true;
    expect(() => d2.get()).toThrow("boom");
    await expectCollected(refs2);

    // Case 3: mutating source during recompute releases old cached value.
    const list3 = createScopedList<number>();
    const refs3: TrackedRef[] = [];
    const s3Extra = createManualScope("extra");
    let shouldMutate = false;
    const d3 = createDerived(list3, (l) => {
      const count = l.size;
      if (shouldMutate) {
        shouldMutate = false;
        list3.add(s3Extra.scope, 99);
      }
      const box = { count, buf: new Uint8Array(64 * 1024) };
      if (count === 1) {
        refs3.push(trackRef("single:mutate", box));
      }
      return box;
    });
    const populate3 = (): void => {
      const s = createManualScope("p3");
      list3.add(s.scope, 1);
      expect(d3.get().count).toBe(1);
      s.dispose();
    };
    populate3();
    shouldMutate = true;
    expect(d3.get().count).toBe(0);
    await expectCollected(refs3);
  });

  test("multi-source and chained DerivedValue release stale upstream and downstream caches on version read", async () => {
    const map = createScopedMap<string, number>();
    const list = createScopedList<string>();
    const refs: TrackedRef[] = [];

    const stage1 = createDerived(map, (m) => {
      const box = { stage: 1, count: m.size, buf: new Uint8Array(64 * 1024) };
      if (m.size === 1) {
        refs.push(trackRef("chain:stage1", box));
      }
      return box;
    });
    const stage2 = createDerived([stage1, list], ([s1, l]) => {
      const prev = s1.get();
      const box = {
        stage: 2,
        total: prev.count + l.size,
        buf: new Uint8Array(64 * 1024),
      };
      if (prev.count === 1) {
        refs.push(trackRef("chain:stage2", box));
      }
      return box;
    });

    const populateAndDispose = (): void => {
      const s = createManualScope("p");
      map.register(s.scope, "k", 1);
      expect(stage2.get().total).toBe(1);
      s.dispose();
    };

    populateAndDispose();
    // Reading downstream .version cascades to stage1.version and drops both stale caches.
    expect(stage2.version).toBe(2);
    await expectCollected(refs);

    // Multi-source failed recompute & mutating recompute also drop stale cached values.
    const a = createMutableVersioned(1, 0);
    const b = createMutableVersioned(1, 0);
    const refsMulti: TrackedRef[] = [];
    let shouldThrow = false;
    let shouldMutate = false;
    const multi = createDerived([a, b], ([x, y]) => {
      if (shouldThrow) {
        throw new Error("multi boom");
      }
      const sum = x.value + y.value;
      if (shouldMutate) {
        shouldMutate = false;
        b.set(100);
      }
      const box = { sum, buf: new Uint8Array(64 * 1024) };
      if (sum === 2 || sum === 3) {
        refsMulti.push(trackRef(`multi:${sum}`, box));
      }
      return box;
    });

    expect(multi.get().sum).toBe(2);
    a.set(2);
    shouldThrow = true;
    expect(() => multi.get()).toThrow("multi boom");
    await expectCollected([refsMulti[0]!]);

    shouldThrow = false;
    expect(multi.get().sum).toBe(3);
    a.set(3);
    shouldMutate = true;
    expect(multi.get().sum).toBe(4);
    await expectCollected([refsMulti[1]!]);
  });
});

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Expect<T extends true> = T;

describe("layer2/derived compile-time type contracts", () => {
  test("infers single/multi-source types, enforces readonly tuples, and verifies Versioned structural compatibility", async () => {
    const map = createScopedMap<string, number>();
    const list = createScopedList<boolean>();
    const autoReg = defineKeyedRegistry("derived:typed-auto", {
      keyOf: (item: { readonly id: string }) => item.id,
    });
    const host = createHost();
    await host.boot([
      testPlugin("derived:core", (boot) => {
        autoReg.attach(boot);
      }),
    ]);
    const autoInstance = host.use(autoReg.service);

    // Single-source inference.
    const single = createDerived(map, (m) => {
      const _checkM: Expect<Equal<typeof m, ScopedMap<string, number>>> = true;
      void _checkM;
      return m.size;
    });
    const _assertSingle: Expect<Equal<typeof single, DerivedValue<number>>> =
      true;

    // Multi-source tuple inference.
    const multi = createDerived([map, list, autoInstance], ([m, l, a]) => {
      const _checkM: Expect<Equal<typeof m, ScopedMap<string, number>>> = true;
      const _checkL: Expect<Equal<typeof l, ScopedList<boolean>>> = true;
      const _checkA: Expect<
        Equal<typeof a, AutoKeyedRegistry<string, { readonly id: string }>>
      > = true;
      void _checkM;
      void _checkL;
      void _checkA;
      return `${m.size}:${l.size}:${a.size}`;
    });
    const _assertMulti: Expect<Equal<typeof multi, DerivedValue<string>>> =
      true;

    // Inline custom Versioned literals inside a multi-source tuple must not be over-narrowed (as const).
    const inlineMulti = createDerived(
      [map, { version: 0, mode: "fast", tags: ["a", "b"] }],
      ([m, cfg]) => {
        const _checkMode: Expect<Equal<typeof cfg.mode, string>> = true;
        const _checkTags: Expect<Equal<typeof cfg.tags, string[]>> = true;
        void _checkMode;
        void _checkTags;
        return m.size === 0 && cfg.mode !== "slow" && !cfg.tags.includes("c");
      },
    );
    expect(inlineMulti.get()).toBe(true);

    // Structural compatibility with Versioned (zero module coupling required).
    const asVersioned = (v: Versioned): number => v.version;
    expect(asVersioned(map)).toBe(0);
    expect(asVersioned(list)).toBe(0);
    expect(asVersioned(autoInstance)).toBe(0);
    expect(asVersioned(single)).toBe(0);
    expect(asVersioned(multi)).toBe(0);

    const checkViewCompatibility = (
      mv: ScopedMapView<string, number>,
      lv: ScopedListView<boolean>,
    ): number => asVersioned(mv) + asVersioned(lv);
    expect(typeof checkViewCompatibility).toBe("function");

    // Compile-time rejections.
    const checkRejections = (
      mutableTuple: [ScopedMap<string, number>, ScopedList<boolean>],
    ): void => {
      // @ts-expect-error empty source tuple must be rejected at compile time
      createDerived([], () => 1);

      // @ts-expect-error non-Versioned object must be rejected
      createDerived({}, () => 1);

      // @ts-expect-error tuple containing non-Versioned item must be rejected
      createDerived([map, {}], () => 1);

      createDerived(mutableTuple, (sources) => {
        // @ts-expect-error sources tuple passed to project is readonly
        sources[0] = map;
        return sources.length;
      });

      // @ts-expect-error DerivedValue.version is readonly
      single.version = 2;
    };

    expect(_assertSingle && _assertMulti).toBe(true);
    expect(typeof checkRejections).toBe("function");
    await host.shutdown();
  });
});
