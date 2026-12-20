import {
  type AnyServiceDefinition,
  type BootContext,
  type BootRegisterContext,
  type DisposeFailure,
  type DisposeScope,
  type DynamicPluginDefinition,
  type Host,
  type HostPhase,
  type MountContext,
  type ServiceDefinition,
  ZeroError,
  type ZeroErrorCode,
} from "../../../src/index.ts";

/** Monotonic rank for each HostPhase. */
export const PHASE_RANK: Readonly<Record<HostPhase, number>> = Object.freeze({
  created: 0,
  booting: 1,
  booted: 2,
  starting: 3,
  running: 4,
  shutting_down: 5,
  stopped: 6,
});

/** All 15 error codes specified by Layer 1. */
export const ALL_ZERO_ERROR_CODES: readonly ZeroErrorCode[] = Object.freeze([
  "INVALID_ARGUMENT",
  "INVALID_SERVICE_VALUE",
  "ASYNC_NOT_SUPPORTED",
  "INVALID_PHASE",
  "REENTRANT_OPERATION",
  "CONTEXT_REVOKED",
  "DUPLICATE_PLUGIN",
  "DUPLICATE_SERVICE",
  "DUPLICATE_RUN",
  "MISSING_DEPENDENCY",
  "DEPENDENCY_CYCLE",
  "SERVICE_NOT_FOUND",
  "START_ABORTED",
  "DISPOSE_FAILED",
  "ROLLBACK_FAILED",
]);

/** Reports whether `phase` is a quiescent active phase (`booted` or `running`). */
export function isActiveQuiescentPhase(phase: HostPhase): boolean {
  return phase === "booted" || phase === "running";
}

/** Deterministic zero-dependency PRNG (xorshift32). */
export interface Rng {
  next(): number;
  int(minInclusive: number, maxInclusive: number): number;
  bool(probability?: number): boolean;
  pick<T>(items: readonly T[]): T;
  shuffle<T>(items: readonly T[]): T[];
}

export function createRng(seed: number): Rng {
  // SplitMix32 avalanche: eliminates correlation across sequential seeds.
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return ((z ^ (z >>> 16)) >>> 0) / 0x100000000;
  };
  return {
    next,
    int(minInclusive: number, maxInclusive: number): number {
      return (
        minInclusive + Math.floor(next() * (maxInclusive - minInclusive + 1))
      );
    },
    bool(probability = 0.5): boolean {
      return next() < probability;
    },
    pick<T>(items: readonly T[]): T {
      if (items.length === 0) {
        throw new Error("Rng.pick called on empty array");
      }
      return items[Math.floor(next() * items.length)]!;
    },
    shuffle<T>(items: readonly T[]): T[] {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        const tmp = copy[i]!;
        copy[i] = copy[j]!;
        copy[j] = tmp;
      }
      return copy;
    },
  };
}

/** Manual Deferred gate for deterministic async interleaving. */
export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
  readonly isSettled: () => boolean;
}

export function createDeferred<T = void>(): Deferred<T> {
  let settled = false;
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return {
    promise,
    resolve(value: T | PromiseLike<T>): void {
      settled = true;
      resolve(value);
    },
    reject(reason?: unknown): void {
      settled = true;
      reject(reason);
    },
    isSettled: () => settled,
  };
}

export async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

/** Standard DisposeScope-backed registry used to verify external side-effect atomicity. */
export class ScopedMap<K, V> {
  readonly #entries = new Map<
    K,
    { readonly owner: string; readonly value: V }
  >();

  register(scope: DisposeScope, key: K, value: V): void {
    const existing = this.#entries.get(key);
    if (existing) {
      throw new Error(
        `Key "${String(key)}" already registered by "${existing.owner}".`,
      );
    }
    const entry = { owner: scope.id, value };
    scope.onDispose(() => {
      if (this.#entries.get(key) === entry) {
        this.#entries.delete(key);
      }
    });
    this.#entries.set(key, entry);
  }

  snapshot(): ReadonlyArray<readonly [K, string, V]> {
    return [...this.#entries.entries()].map(
      ([k, entry]) => [k, entry.owner, entry.value] as const,
    );
  }

  keys(): K[] {
    return [...this.#entries.keys()];
  }

  get size(): number {
    return this.#entries.size;
  }
}

export function snapshotsEqual<K, V>(
  a: ReadonlyArray<readonly [K, string, V]>,
  b: ReadonlyArray<readonly [K, string, V]>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const [ak, ao, av] = a[i]!;
    const [bk, bo, bv] = b[i]!;
    if (!Object.is(ak, bk) || ao !== bo || !Object.is(av, bv)) {
      return false;
    }
  }
  return true;
}

/** Recorded dispose/stop hook descriptor tracked independently by the Reference Oracle. */
export interface TrackedHook {
  readonly hookId: string;
  readonly kind: "static" | "stop" | "dynamic";
  readonly ownerId: string;
  readonly unitId?: string;
  readonly expectedRuns: number;
}

/** Expected error matcher for exact error list verification across rollback and teardown. */
export type ExpectedErrorMatcher =
  | { readonly kind: "exact"; readonly value: unknown }
  | { readonly kind: "zeroCode"; readonly code: ZeroErrorCode };

export interface OracleMountedPlugin {
  readonly plugin: DynamicPluginDefinition;
  readonly id: string;
  readonly hookIds: readonly string[];
  readonly expectedDisposeErrors: readonly ExpectedErrorMatcher[];
  readonly mutableRef: boolean;
}

export type RevokedContextEntry =
  | { readonly kind: "boot_register"; readonly ctx: BootRegisterContext }
  | { readonly kind: "boot_unit"; readonly ctx: BootContext<unknown, unknown> }
  | { readonly kind: "mount"; readonly ctx: MountContext };

export interface OracleBinding {
  readonly service: AnyServiceDefinition;
  readonly serviceId: string;
  readonly pluginId: string;
  readonly value: unknown;
}

/** Independent static graph specification for differential verification via Kahn's algorithm. */
export interface GraphUnitSpec {
  readonly unitId: string;
  readonly kind: "provide" | "run";
  readonly pluginId: string;
  readonly service?: AnyServiceDefinition;
  readonly serviceId?: string;
  readonly reqDeps: readonly AnyServiceDefinition[];
  readonly optDeps: readonly AnyServiceDefinition[];
}

export type KahnOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "MISSING_DEPENDENCY" }
  | { readonly ok: false; readonly code: "DEPENDENCY_CYCLE" };

/**
 * Independent graph validator using Kahn's in-degree algorithm (distinct from Layer 1's 3-color DFS)
 * for differential verification of acyclicity and missing-dependency detection.
 */
export function verifyGraphWithKahn(
  units: readonly GraphUnitSpec[],
): KahnOutcome {
  const providerByRef = new Map<AnyServiceDefinition, GraphUnitSpec>();
  for (const unit of units) {
    if (unit.kind === "provide" && unit.service !== undefined) {
      providerByRef.set(unit.service, unit);
    }
  }

  const dependents = new Map<GraphUnitSpec, GraphUnitSpec[]>();
  const inDegree = new Map<GraphUnitSpec, number>();
  for (const unit of units) {
    dependents.set(unit, []);
    inDegree.set(unit, 0);
  }

  for (const unit of units) {
    const upstreams = new Set<GraphUnitSpec>();
    for (const dep of unit.reqDeps) {
      const provider = providerByRef.get(dep);
      if (!provider) {
        return { ok: false, code: "MISSING_DEPENDENCY" };
      }
      upstreams.add(provider);
    }
    for (const optDep of unit.optDeps) {
      const provider = providerByRef.get(optDep);
      if (provider) {
        upstreams.add(provider);
      }
    }
    inDegree.set(unit, upstreams.size);
    for (const up of upstreams) {
      dependents.get(up)!.push(unit);
    }
  }

  const queue: GraphUnitSpec[] = [];
  for (const [unit, deg] of inDegree) {
    if (deg === 0) queue.push(unit);
  }

  let visited = 0;
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    visited += 1;
    for (const next of dependents.get(cur)!) {
      const deg = inDegree.get(next)! - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }

  if (visited !== units.length) {
    return { ok: false, code: "DEPENDENCY_CYCLE" };
  }
  return { ok: true };
}

/** Stats aggregated across all state-machine runs to confirm thorough state-space exploration. */
export interface RunTelemetry {
  runs: number;
  steps: number;
  invariantChecks: number;
  phasesObserved: Record<HostPhase, number>;
  actionsExecuted: Record<string, number>;
  errorCodesObserved: Record<ZeroErrorCode, number>;
  inCallbackProbes: Record<string, number>;
  revokedProbes: Record<RevokedContextEntry["kind"], number>;
  adversarialFeatures: Record<string, number>;
}

export function createEmptyTelemetry(): RunTelemetry {
  return {
    runs: 0,
    steps: 0,
    invariantChecks: 0,
    phasesObserved: {
      created: 0,
      booting: 0,
      booted: 0,
      starting: 0,
      running: 0,
      shutting_down: 0,
      stopped: 0,
    },
    actionsExecuted: {},
    errorCodesObserved: {
      INVALID_ARGUMENT: 0,
      INVALID_SERVICE_VALUE: 0,
      ASYNC_NOT_SUPPORTED: 0,
      INVALID_PHASE: 0,
      REENTRANT_OPERATION: 0,
      CONTEXT_REVOKED: 0,
      DUPLICATE_PLUGIN: 0,
      DUPLICATE_SERVICE: 0,
      DUPLICATE_RUN: 0,
      MISSING_DEPENDENCY: 0,
      DEPENDENCY_CYCLE: 0,
      SERVICE_NOT_FOUND: 0,
      START_ABORTED: 0,
      DISPOSE_FAILED: 0,
      ROLLBACK_FAILED: 0,
    },
    inCallbackProbes: {},
    revokedProbes: {
      boot_register: 0,
      boot_unit: 0,
      mount: 0,
    },
    adversarialFeatures: {},
  };
}

export function bumpCounter(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

/** Shadow state maintained independently of Host internals. */
export class HostOracle {
  phase: HostPhase = "created";
  maxPhaseRank = 0;
  readonly staticPluginIds = new Set<string>();
  readonly bindings = new Map<AnyServiceDefinition, OracleBinding>();
  readonly mounted: OracleMountedPlugin[] = [];
  readonly staticStartHookExpectedOrder: string[] = [];
  readonly staticStartTimeline: string[] = [];
  readonly staticStopHookStack: string[] = [];
  readonly staticStopErrorsInRegOrder: ExpectedErrorMatcher[] = [];
  readonly staticHookStack: string[] = [];
  readonly staticDisposeErrorsInRegOrder: ExpectedErrorMatcher[] = [];
  readonly fatalErrors: Error[] = [];
  readonly revokedContexts: RevokedContextEntry[] = [];
  readonly hooksById = new Map<string, TrackedHook>();
  readonly actualDisposeCounts = new Map<string, number>();
  readonly expectedDisposeCounts = new Map<string, number>();
  readonly disposeTimeline: string[] = [];
  readonly trace: string[] = [];

  /** Dependency edges between started static units for independent reverse-topo verification. */
  readonly staticUnitDeps = new Map<string, Set<string>>();
  readonly staticUnitDependents = new Map<string, Set<string>>();
  readonly staticUnitStarted = new Set<string>();
  readonly staticUnitDisposedHooks = new Map<string, number>();
  readonly staticUnitTotalHooks = new Map<string, number>();

  /** External ScopedMap attached via static registryService when booted with valid static plugins. */
  registryService: ServiceDefinition<ScopedMap<string, string>> | null = null;
  registryInstance: ScopedMap<string, string> | null = null;

  /** Tracks in-flight shutdown Promise when phase === "shutting_down". */
  inFlightShutdownPromise: Promise<void> | null = null;

  /** Pending async probe assertions spawned inside synchronous callbacks. */
  readonly pendingProbeAssertions: Promise<void>[] = [];

  constructor(readonly seed: number) {}

  log(entry: string): void {
    this.trace.push(entry);
  }

  fail(invariant: string, detail: string): never {
    const history = this.trace.slice(-40).join("\n  ");
    const err = new Error(
      `[Seed ${this.seed}] Invariant ${invariant} violated: ${detail}\nRecent trace (last ${Math.min(40, this.trace.length)} of ${this.trace.length}):\n  ${history}`,
    );
    // Record on side-channel so best-effort teardown hooks can never swallow an invariant failure.
    this.fatalErrors.push(err);
    throw err;
  }

  registerHook(hook: TrackedHook): void {
    this.hooksById.set(hook.hookId, hook);
    this.actualDisposeCounts.set(hook.hookId, 0);
    this.expectedDisposeCounts.set(hook.hookId, 0);
    if (hook.kind === "static") {
      this.staticHookStack.push(hook.hookId);
      if (hook.unitId) {
        this.staticUnitTotalHooks.set(
          hook.unitId,
          (this.staticUnitTotalHooks.get(hook.unitId) ?? 0) + hook.expectedRuns,
        );
      }
    } else if (hook.kind === "stop") {
      this.staticStopHookStack.push(hook.hookId);
    }
  }

  recordHookExecuted(hookId: string): void {
    const next = (this.actualDisposeCounts.get(hookId) ?? 0) + 1;
    this.actualDisposeCounts.set(hookId, next);
    this.disposeTimeline.push(hookId);

    const meta = this.hooksById.get(hookId);
    if (meta?.kind === "static" && meta.unitId) {
      const unitId = meta.unitId;
      // Independent reverse-topological check:
      // 1) No upstream service we depend on may have executed any dispose hook yet.
      for (const upstreamId of this.staticUnitDeps.get(unitId) ?? []) {
        const upDisposed = this.staticUnitDisposedHooks.get(upstreamId) ?? 0;
        if (upDisposed > 0) {
          this.fail(
            "DISPOSE_EXACT_ONCE_AND_ORDER",
            `Static unit "${unitId}" ran dispose hook "${hookId}" AFTER upstream "${upstreamId}" had already disposed (${upDisposed} hook(s)).`,
          );
        }
      }
      // 2) Every started downstream unit that depends on us must already have disposed ALL its hooks.
      for (const downstreamId of this.staticUnitDependents.get(unitId) ?? []) {
        if (!this.staticUnitStarted.has(downstreamId)) continue;
        const downTotal = this.staticUnitTotalHooks.get(downstreamId) ?? 0;
        const downDone = this.staticUnitDisposedHooks.get(downstreamId) ?? 0;
        if (downDone < downTotal) {
          this.fail(
            "DISPOSE_EXACT_ONCE_AND_ORDER",
            `Static unit "${unitId}" ran dispose hook "${hookId}" BEFORE downstream "${downstreamId}" finished disposing (${downDone}/${downTotal}).`,
          );
        }
      }
      this.staticUnitDisposedHooks.set(
        unitId,
        (this.staticUnitDisposedHooks.get(unitId) ?? 0) + 1,
      );
    }
  }

  markHooksExpectedDisposed(hookIds: readonly string[]): void {
    for (const id of hookIds) {
      const meta = this.hooksById.get(id);
      if (!meta) {
        this.fail("DISPOSE_EXACT_ONCE_AND_ORDER", `Unknown hookId "${id}"`);
      }
      this.expectedDisposeCounts.set(
        id,
        (this.expectedDisposeCounts.get(id) ?? 0) + meta.expectedRuns,
      );
    }
  }

  clearStoppedState(): void {
    this.phase = "stopped";
    this.staticPluginIds.clear();
    this.bindings.clear();
    this.mounted.length = 0;
    this.staticStartHookExpectedOrder.length = 0;
    this.staticStartTimeline.length = 0;
    this.staticStopHookStack.length = 0;
    this.staticStopErrorsInRegOrder.length = 0;
    this.staticHookStack.length = 0;
    this.staticDisposeErrorsInRegOrder.length = 0;
    this.inFlightShutdownPromise = null;
  }

  findMountedIndex(plugin: DynamicPluginDefinition): number {
    return this.mounted.findIndex((entry) => entry.plugin === plugin);
  }

  hasActivePluginId(id: string): boolean {
    if (this.staticPluginIds.has(id)) return true;
    return this.mounted.some((entry) => entry.id === id);
  }
}

/** Verifies all 8 universal black-box invariants at every quiescent boundary. */
export function assertAllInvariants(
  host: Host,
  oracle: HostOracle,
  telemetry: RunTelemetry,
  allKnownServices: readonly AnyServiceDefinition[],
): void {
  if (oracle.fatalErrors.length > 0) {
    throw oracle.fatalErrors[0]!;
  }
  telemetry.invariantChecks += 1;

  // 1. PHASE_MONOTONIC & exact phase agreement
  const actualPhase = host.phase();
  telemetry.phasesObserved[actualPhase] += 1;
  const actualRank = PHASE_RANK[actualPhase];
  if (actualRank < oracle.maxPhaseRank) {
    oracle.fail(
      "PHASE_MONOTONIC",
      `Phase regressed from rank ${oracle.maxPhaseRank} to "${actualPhase}" (${actualRank})`,
    );
  }
  oracle.maxPhaseRank = actualRank;
  if (actualPhase !== oracle.phase) {
    oracle.fail(
      "PHASE_MONOTONIC",
      `Expected phase "${oracle.phase}", got "${actualPhase}"`,
    );
  }

  // 2. MOUNTED_EXACT_SNAPSHOT
  const snap1 = host.mountedPlugins();
  const snap2 = host.mountedPlugins();
  if (!Object.isFrozen(snap1)) {
    oracle.fail("MOUNTED_EXACT_SNAPSHOT", "mountedPlugins() is not frozen");
  }
  if (snap1 === snap2) {
    oracle.fail(
      "MOUNTED_EXACT_SNAPSHOT",
      "mountedPlugins() did not return a fresh snapshot array",
    );
  }
  const expectedMounted = oracle.mounted.map((m) => m.plugin);
  if (
    snap1.length !== expectedMounted.length ||
    snap1.some((p, i) => p !== expectedMounted[i])
  ) {
    oracle.fail(
      "MOUNTED_EXACT_SNAPSHOT",
      `Mounted mismatch: expected [${oracle.mounted.map((m) => m.id).join(", ")}], got length ${snap1.length}`,
    );
  }
  const isActive = isActiveQuiescentPhase(actualPhase);
  if (!isActive && snap1.length !== 0) {
    oracle.fail(
      "MOUNTED_EXACT_SNAPSHOT",
      `Non-active quiescent phase "${actualPhase}" has non-empty mountedPlugins()`,
    );
  }

  // 3. BINDINGS_EXACT_AND_GATED
  if (isActive) {
    for (const [svc, binding] of oracle.bindings) {
      const used = host.use(svc as ServiceDefinition<unknown>);
      const tried = host.tryUse(svc as ServiceDefinition<unknown>);
      if (!Object.is(used, binding.value) || !Object.is(tried, binding.value)) {
        oracle.fail(
          "BINDINGS_EXACT_AND_GATED",
          `Service "${binding.serviceId}" value drifted`,
        );
      }
    }
    for (const svc of allKnownServices) {
      if (oracle.bindings.has(svc)) continue;
      const tried = host.tryUse(svc as ServiceDefinition<unknown>);
      if (tried !== undefined) {
        oracle.fail(
          "BINDINGS_EXACT_AND_GATED",
          `Unprovided service "${svc.id}" returned non-undefined from tryUse()`,
        );
      }
    }
  } else {
    const probeSvc = allKnownServices[0];
    if (probeSvc) {
      for (const fn of [
        () => host.use(probeSvc as ServiceDefinition<unknown>),
        () => host.tryUse(probeSvc as ServiceDefinition<unknown>),
      ]) {
        try {
          fn();
          oracle.fail(
            "BINDINGS_EXACT_AND_GATED",
            `use/tryUse did not throw in phase "${actualPhase}"`,
          );
        } catch (err) {
          assertZeroError(err, "INVALID_PHASE", oracle, telemetry);
        }
      }
    }
  }

  // 5. DISPOSE_EXACT_ONCE_AND_ORDER (counts exact match across all tracked hooks)
  for (const [hookId, expected] of oracle.expectedDisposeCounts) {
    const actual = oracle.actualDisposeCounts.get(hookId) ?? 0;
    if (actual !== expected) {
      oracle.fail(
        "DISPOSE_EXACT_ONCE_AND_ORDER",
        `Hook "${hookId}" expected ${expected} run(s), got ${actual}`,
      );
    }
  }

  // 8. ID_SPACE_CONSISTENCY (no duplicate ids among active static + mounted dynamic)
  if (isActive) {
    const activeIds = new Set<string>(oracle.staticPluginIds);
    for (const entry of oracle.mounted) {
      if (activeIds.has(entry.id)) {
        oracle.fail(
          "ID_SPACE_CONSISTENCY",
          `Duplicate active plugin id "${entry.id}" in Oracle`,
        );
      }
      activeIds.add(entry.id);
    }
  }

  // 9. INSPECT_SNAPSHOT_CONSISTENCY (pure-data frozen JSON-safe snapshot agrees with Oracle)
  const inspectSnap = host.inspect();
  if (!Object.isFrozen(inspectSnap)) {
    oracle.fail("INSPECT_SNAPSHOT", "host.inspect() is not frozen");
  }
  if (inspectSnap.phase !== actualPhase) {
    oracle.fail(
      "INSPECT_SNAPSHOT",
      `inspect().phase "${inspectSnap.phase}" !== host.phase() "${actualPhase}"`,
    );
  }
  const inspectDynIds = inspectSnap.dynamicPlugins.map((d) => d.pluginId);
  const oracleDynIds = oracle.mounted.map((m) => m.id);
  if (
    inspectDynIds.length !== oracleDynIds.length ||
    inspectDynIds.some((id, i) => id !== oracleDynIds[i])
  ) {
    oracle.fail(
      "INSPECT_SNAPSHOT",
      `inspect().dynamicPlugins mismatch: expected [${oracleDynIds.join(", ")}], got [${inspectDynIds.join(", ")}]`,
    );
  }
  if (isActive) {
    if (
      inspectSnap.staticPlugins.length !== oracle.staticPluginIds.size ||
      inspectSnap.staticPlugins.some((id) => !oracle.staticPluginIds.has(id))
    ) {
      oracle.fail(
        "INSPECT_SNAPSHOT",
        "inspect().staticPlugins disagrees with Oracle staticPluginIds",
      );
    }
    if (inspectSnap.services.length !== oracle.bindings.size) {
      oracle.fail(
        "INSPECT_SNAPSHOT",
        `inspect().services length ${inspectSnap.services.length} !== oracle.bindings.size ${oracle.bindings.size}`,
      );
    }
  } else if (
    inspectSnap.staticPlugins.length !== 0 ||
    inspectSnap.services.length !== 0 ||
    inspectSnap.dynamicPlugins.length !== 0
  ) {
    oracle.fail(
      "INSPECT_SNAPSHOT",
      `Non-active quiescent phase "${actualPhase}" has non-empty inspect() lists`,
    );
  }
  try {
    JSON.stringify(inspectSnap);
  } catch (err) {
    oracle.fail(
      "INSPECT_SNAPSHOT",
      `host.inspect() is not JSON-serializable: ${String(err)}`,
    );
  }
}

export function assertZeroError<C extends ZeroErrorCode>(
  error: unknown,
  expectedCode: C,
  oracle: HostOracle,
  telemetry: RunTelemetry,
  context = "",
): ZeroError<C> {
  if (!(error instanceof ZeroError)) {
    oracle.fail(
      "ERROR_AGGREGATION_CONTRACT",
      `${context}: expected ZeroError("${expectedCode}"), got ${String(error)}`,
    );
  }
  if (!error.is(expectedCode)) {
    oracle.fail(
      "ERROR_AGGREGATION_CONTRACT",
      `${context}: expected ZeroError("${expectedCode}"), got ZeroError("${error.code}"): ${error.message}`,
    );
  }
  telemetry.errorCodesObserved[error.code] += 1;
  return error;
}

/** Verifies that an async host method (boot/shutdown) NEVER throws synchronously. */
export function callAsyncNeverSyncThrow<T>(
  fn: () => Promise<T>,
  label: string,
  oracle: HostOracle,
): Promise<T> {
  let result: Promise<T>;
  try {
    result = fn();
  } catch (syncError) {
    oracle.fail(
      "ASYNC_API_NEVER_SYNC_THROW",
      `${label} threw synchronously: ${String(syncError)}`,
    );
  }
  if (!(result instanceof Promise)) {
    oracle.fail(
      "ASYNC_API_NEVER_SYNC_THROW",
      `${label} did not return a Promise`,
    );
  }
  return result;
}

/** Verifies rollback error contract (primary unwrapped on clean rollback, ROLLBACK_FAILED on dirty). */
export function assertRollbackErrorContract(
  caught: unknown,
  expectedPrimary:
    | { readonly kind: "exact"; readonly value: unknown }
    | { readonly kind: "zeroCode"; readonly code: ZeroErrorCode },
  expectedDisposeErrors: ReadonlyArray<
    | { readonly kind: "exact"; readonly value: unknown }
    | { readonly kind: "zeroCode"; readonly code: ZeroErrorCode }
  >,
  oracle: HostOracle,
  telemetry: RunTelemetry,
  context: string,
): void {
  if (expectedDisposeErrors.length === 0) {
    if (expectedPrimary.kind === "exact") {
      if (!Object.is(caught, expectedPrimary.value)) {
        oracle.fail(
          "ERROR_AGGREGATION_CONTRACT",
          `${context}: clean rollback did not preserve exact primary error`,
        );
      }
    } else {
      assertZeroError(caught, expectedPrimary.code, oracle, telemetry, context);
    }
    return;
  }

  const err = assertZeroError(
    caught,
    "ROLLBACK_FAILED",
    oracle,
    telemetry,
    context,
  );
  if (!("cause" in err)) {
    oracle.fail(
      "ERROR_AGGREGATION_CONTRACT",
      `${context}: ROLLBACK_FAILED missing cause property`,
    );
  }
  if (expectedPrimary.kind === "exact") {
    if (!Object.is(err.cause, expectedPrimary.value)) {
      oracle.fail(
        "ERROR_AGGREGATION_CONTRACT",
        `${context}: ROLLBACK_FAILED cause did not match exact primary error`,
      );
    }
  } else {
    assertZeroError(
      err.cause,
      expectedPrimary.code,
      oracle,
      telemetry,
      `${context} cause`,
    );
  }
  assertDisposeFailuresList(
    err.details?.failures,
    expectedDisposeErrors,
    oracle,
    telemetry,
    context,
  );
}

/** Verifies DISPOSE_FAILED error contract for pure teardown (unmount/shutdown). */
export function assertDisposeFailedContract(
  caught: unknown,
  expectedDisposeErrors: ReadonlyArray<
    | { readonly kind: "exact"; readonly value: unknown }
    | { readonly kind: "zeroCode"; readonly code: ZeroErrorCode }
  >,
  oracle: HostOracle,
  telemetry: RunTelemetry,
  context: string,
): ZeroError<"DISPOSE_FAILED"> {
  const err = assertZeroError(
    caught,
    "DISPOSE_FAILED",
    oracle,
    telemetry,
    context,
  );
  assertDisposeFailuresList(
    err.details?.failures,
    expectedDisposeErrors,
    oracle,
    telemetry,
    context,
  );
  const first = expectedDisposeErrors[0]!;
  if (first.kind === "exact") {
    if (!Object.is(err.cause, first.value)) {
      oracle.fail(
        "ERROR_AGGREGATION_CONTRACT",
        `${context}: DISPOSE_FAILED cause !== failures[0].error`,
      );
    }
  } else {
    assertZeroError(
      err.cause,
      first.code,
      oracle,
      telemetry,
      `${context} cause`,
    );
  }
  return err;
}

function assertDisposeFailuresList(
  actual: readonly DisposeFailure[] | undefined,
  expected: ReadonlyArray<
    | { readonly kind: "exact"; readonly value: unknown }
    | { readonly kind: "zeroCode"; readonly code: ZeroErrorCode }
  >,
  oracle: HostOracle,
  telemetry: RunTelemetry,
  context: string,
): void {
  if (!actual || !Object.isFrozen(actual)) {
    oracle.fail(
      "ERROR_AGGREGATION_CONTRACT",
      `${context}: ZeroError.details.failures missing or not frozen`,
    );
  }
  if (actual.length !== expected.length) {
    oracle.fail(
      "ERROR_AGGREGATION_CONTRACT",
      `${context}: expected ${expected.length} dispose failure(s), got ${actual.length}`,
    );
  }
  for (let i = 0; i < expected.length; i++) {
    const exp = expected[i]!;
    const failure = actual[i]!;
    if (!Object.isFrozen(failure)) {
      oracle.fail(
        "ERROR_AGGREGATION_CONTRACT",
        `${context}: failures[${i}] is not frozen`,
      );
    }
    if (
      typeof failure.pluginId !== "string" ||
      failure.pluginId.length === 0 ||
      typeof failure.hookIndex !== "number" ||
      failure.hookIndex < 0
    ) {
      oracle.fail(
        "ERROR_AGGREGATION_CONTRACT",
        `${context}: failures[${i}] has invalid attribution metadata`,
      );
    }
    const act = failure.error;
    if (exp.kind === "exact") {
      if (!Object.is(act, exp.value)) {
        oracle.fail(
          "ERROR_AGGREGATION_CONTRACT",
          `${context}: dispose failure[${i}] error mismatch`,
        );
      }
    } else {
      assertZeroError(
        act,
        exp.code,
        oracle,
        telemetry,
        `${context} failures[${i}]`,
      );
    }
  }
}

/**
 * Exercises all 11 Host methods from inside a callback or concurrent phase window,
 * checking exact phase/re-entrancy contracts against the Layer 1 matrix.
 */
export function runHostMatrixProbe(
  host: Host,
  oracle: HostOracle,
  telemetry: RunTelemetry,
  probeContext:
    | "boot_register"
    | "boot_unit"
    | "boot_rollback"
    | "mount"
    | "mount_rollback"
    | "mountAll_rollback"
    | "unmount_dispose"
    | "shutdown_stop"
    | "shutdown_phase1"
    | "shutdown_phase2"
    | "concurrent_boot"
    | "concurrent_boot_rollback"
    | "concurrent_start"
    | "concurrent_shutdown",
  dummyDyn: DynamicPluginDefinition,
  probeSvc: ServiceDefinition<unknown>,
  expectedMountedSnapshot?: readonly DynamicPluginDefinition[],
): void {
  bumpCounter(telemetry.inCallbackProbes, probeContext);

  const isActiveSync =
    probeContext === "mount" ||
    probeContext === "mount_rollback" ||
    probeContext === "mountAll_rollback" ||
    probeContext === "unmount_dispose";
  const isBooting =
    probeContext === "boot_register" ||
    probeContext === "boot_unit" ||
    probeContext === "boot_rollback" ||
    probeContext === "concurrent_boot" ||
    probeContext === "concurrent_boot_rollback";
  const isStarting = probeContext === "concurrent_start";
  const isShuttingDown =
    probeContext === "shutdown_stop" ||
    probeContext === "shutdown_phase1" ||
    probeContext === "shutdown_phase2" ||
    probeContext === "concurrent_shutdown";

  // 1. phase()
  const expectedPhase: HostPhase = isActiveSync
    ? oracle.phase
    : isBooting
      ? "booting"
      : isStarting
        ? "starting"
        : "shutting_down";
  telemetry.phasesObserved[expectedPhase] += 1;
  if (host.phase() !== expectedPhase) {
    oracle.fail(
      "PHASE_MONOTONIC",
      `In ${probeContext}: expected phase "${expectedPhase}", got "${host.phase()}"`,
    );
  }
  const probeInspect = host.inspect();
  if (!Object.isFrozen(probeInspect) || probeInspect.phase !== expectedPhase) {
    oracle.fail(
      "INSPECT_SNAPSHOT",
      `In ${probeContext}: inspect() phase mismatch or unfrozen`,
    );
  }

  // 2. mountedPlugins()
  const mountedSnap = host.mountedPlugins();
  if (!Object.isFrozen(mountedSnap)) {
    oracle.fail(
      "MOUNTED_EXACT_SNAPSHOT",
      `In ${probeContext}: mountedPlugins() not frozen`,
    );
  }
  if (expectedMountedSnapshot !== undefined) {
    if (
      mountedSnap.length !== expectedMountedSnapshot.length ||
      mountedSnap.some((p, i) => p !== expectedMountedSnapshot[i])
    ) {
      oracle.fail(
        "MOUNTED_EXACT_SNAPSHOT",
        `In ${probeContext}: mountedPlugins() snapshot mismatch (expected len ${expectedMountedSnapshot.length}, got ${mountedSnap.length})`,
      );
    }
  }

  // 3. boot() -> always rejects INVALID_PHASE (never sync throw)
  const bootP = callAsyncNeverSyncThrow(
    () => host.boot([]),
    `${probeContext}:boot()`,
    oracle,
  );
  oracle.pendingProbeAssertions.push(
    bootP.then(
      () => {
        oracle.fail(
          "PHASE_MONOTONIC",
          `In ${probeContext}: boot() unexpectedly resolved`,
        );
      },
      (err) => {
        assertZeroError(
          err,
          "INVALID_PHASE",
          oracle,
          telemetry,
          `${probeContext}:boot()`,
        );
      },
    ),
  );

  // 3b. start() -> REENTRANT_OPERATION in booted sync callbacks, INVALID_PHASE everywhere else
  const expectedStartCode: ZeroErrorCode =
    isActiveSync && expectedPhase === "booted"
      ? "REENTRANT_OPERATION"
      : "INVALID_PHASE";
  const startP = callAsyncNeverSyncThrow(
    () => host.start(),
    `${probeContext}:start()`,
    oracle,
  );
  oracle.pendingProbeAssertions.push(
    startP.then(
      () => {
        oracle.fail(
          "PHASE_MONOTONIC",
          `In ${probeContext}: start() unexpectedly resolved`,
        );
      },
      (err) => {
        assertZeroError(
          err,
          expectedStartCode,
          oracle,
          telemetry,
          `${probeContext}:start()`,
        );
      },
    ),
  );

  // 4, 5, 6. mount / mountAll / unmount
  const expectedMutCode: ZeroErrorCode = isActiveSync
    ? "REENTRANT_OPERATION"
    : "INVALID_PHASE";
  for (const [name, op] of [
    ["mount", () => host.mount(dummyDyn)],
    ["mountAll", () => host.mountAll([])],
    ["unmount", () => host.unmount(dummyDyn)],
  ] as const) {
    try {
      op();
      oracle.fail(
        "PHASE_MONOTONIC",
        `In ${probeContext}: ${name}() did not throw ${expectedMutCode}`,
      );
    } catch (err) {
      assertZeroError(
        err,
        expectedMutCode,
        oracle,
        telemetry,
        `${probeContext}:${name}()`,
      );
    }
  }

  // 7, 8. use / tryUse
  if (isActiveSync || isStarting) {
    // Reading frozen binding table is ALLOWED inside booted/running sync callbacks and starting.
    const binding = oracle.bindings.get(probeSvc);
    if (binding !== undefined) {
      const u = host.use(probeSvc);
      const t = host.tryUse(probeSvc);
      if (!Object.is(u, binding.value) || !Object.is(t, binding.value)) {
        oracle.fail(
          "BINDINGS_EXACT_AND_GATED",
          `In ${probeContext}: use/tryUse returned wrong value`,
        );
      }
    } else {
      if (host.tryUse(probeSvc) !== undefined) {
        oracle.fail(
          "BINDINGS_EXACT_AND_GATED",
          `In ${probeContext}: tryUse returned non-undefined for missing service`,
        );
      }
    }
  } else {
    for (const [name, op] of [
      ["use", () => host.use(probeSvc)],
      ["tryUse", () => host.tryUse(probeSvc)],
    ] as const) {
      try {
        op();
        oracle.fail(
          "BINDINGS_EXACT_AND_GATED",
          `In ${probeContext}: ${name}() did not throw INVALID_PHASE`,
        );
      } catch (err) {
        assertZeroError(
          err,
          "INVALID_PHASE",
          oracle,
          telemetry,
          `${probeContext}:${name}()`,
        );
      }
    }
  }

  // 9. shutdown() (skip destructive shutdown() during non-interrupting concurrent_start probe)
  if (isStarting) {
    return;
  }
  const shutdownP = callAsyncNeverSyncThrow(
    () => host.shutdown(),
    `${probeContext}:shutdown()`,
    oracle,
  );
  if (isShuttingDown) {
    if (
      oracle.inFlightShutdownPromise !== null &&
      shutdownP !== oracle.inFlightShutdownPromise
    ) {
      oracle.fail(
        "PHASE_MONOTONIC",
        `In ${probeContext}: nested shutdown() did not reuse the exact in-flight Promise`,
      );
    }
    // Attach no-op handler so rejection on expected DISPOSE_FAILED is observed cleanly;
    // the outer shutdown call validates the actual settlement.
    void shutdownP.catch(() => {});
  } else {
    const expectedShutdownCode: ZeroErrorCode = isActiveSync
      ? "REENTRANT_OPERATION"
      : "INVALID_PHASE";
    oracle.pendingProbeAssertions.push(
      shutdownP.then(
        () => {
          oracle.fail(
            "PHASE_MONOTONIC",
            `In ${probeContext}: shutdown() unexpectedly resolved`,
          );
        },
        (err) => {
          assertZeroError(
            err,
            expectedShutdownCode,
            oracle,
            telemetry,
            `${probeContext}:shutdown()`,
          );
        },
      ),
    );
  }
}

/** Probes a previously captured revoked context and asserts every method throws CONTEXT_REVOKED. */
export function probeRevokedContext(
  entry: RevokedContextEntry,
  svc: ServiceDefinition<unknown>,
  oracle: HostOracle,
  telemetry: RunTelemetry,
): void {
  telemetry.revokedProbes[entry.kind] += 1;

  if (entry.kind === "boot_register") {
    for (const op of [
      () => entry.ctx.provide(svc, { create: () => 1 }),
      () => entry.ctx.run("revoked-run", { execute: () => {} }),
    ]) {
      try {
        op();
        oracle.fail(
          "CONTEXT_REVOKED",
          "Revoked BootRegisterContext allowed call",
        );
      } catch (err) {
        assertZeroError(err, "CONTEXT_REVOKED", oracle, telemetry, "revoked");
      }
    }
  } else if (entry.kind === "boot_unit") {
    for (const op of [
      () => entry.ctx.onStart(() => {}),
      () => entry.ctx.onStop(() => {}),
      () => entry.ctx.onDispose(() => {}),
    ]) {
      try {
        op();
        oracle.fail(
          "CONTEXT_REVOKED",
          "Revoked BootContext lifecycle/dispose hook allowed call",
        );
      } catch (err) {
        assertZeroError(err, "CONTEXT_REVOKED", oracle, telemetry, "revoked");
      }
    }
  } else {
    for (const op of [
      () => entry.ctx.use(svc),
      () => entry.ctx.tryUse(svc),
      () => entry.ctx.onDispose(() => {}),
    ]) {
      try {
        op();
        oracle.fail("CONTEXT_REVOKED", "Revoked MountContext allowed call");
      } catch (err) {
        assertZeroError(err, "CONTEXT_REVOKED", oracle, telemetry, "revoked");
      }
    }
  }
}
