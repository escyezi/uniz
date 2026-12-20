import {
  type AnyServiceDefinition,
  type BootContext,
  type BootRegisterContext,
  createHost,
  defineDynamicPlugin,
  defineService,
  defineStaticPlugin,
  type DynamicPluginDefinition,
  type Host,
  type MountContext,
  type ServiceDefinition,
  type StaticPluginDefinition,
  type ZeroErrorCode,
} from "../../../src/index.ts";
import {
  assertAllInvariants,
  assertDisposeFailedContract,
  assertRollbackErrorContract,
  assertZeroError,
  bumpCounter,
  callAsyncNeverSyncThrow,
  createDeferred,
  createRng,
  type Deferred,
  type ExpectedErrorMatcher,
  flushMicrotasks,
  type GraphUnitSpec,
  HostOracle,
  isActiveQuiescentPhase,
  PHASE_RANK,
  probeRevokedContext,
  type Rng,
  runHostMatrixProbe,
  type RunTelemetry,
  ScopedMap,
  snapshotsEqual,
  verifyGraphWithKahn,
} from "./oracle.ts";

export type StateMachineProfile =
  "balanced" | "boot_heavy" | "dynamic_heavy" | "adversarial_heavy";

interface ServicePool {
  readonly registrySvc: ServiceDefinition<ScopedMap<string, string>>;
  readonly publicServices: readonly ServiceDefinition<unknown>[];
  readonly privateServices: readonly ServiceDefinition<unknown>[];
  readonly forgedSameIdServices: readonly ServiceDefinition<unknown>[];
  readonly unprovidedService: ServiceDefinition<unknown>;
  readonly allServices: readonly AnyServiceDefinition[];
}

function createServicePool(runId: number): ServicePool {
  const registrySvc = defineService<ScopedMap<string, string>>(
    `sm${runId}:registry`,
  );
  const publicServices = Array.from({ length: 6 }, (_, i) =>
    defineService<unknown>(`sm${runId}:svc_${i}`),
  );
  const privateServices = Array.from({ length: 2 }, (_, i) =>
    defineService<unknown>(`sm${runId}:_priv_${i}`),
  );
  // Same ids as publicServices[0..1] and privateServices[0] but distinct references.
  const forgedSameIdServices = [
    defineService<unknown>(`sm${runId}:svc_0`),
    defineService<unknown>(`sm${runId}:svc_1`),
    defineService<unknown>(`sm${runId}:_priv_0`),
  ];
  const unprovidedService = defineService<unknown>(`sm${runId}:never_provided`);

  return {
    registrySvc,
    publicServices,
    privateServices,
    forgedSameIdServices,
    unprovidedService,
    allServices: [
      registrySvc,
      ...publicServices,
      ...privateServices,
      ...forgedSameIdServices,
      unprovidedService,
    ],
  };
}

/** Generates diverse service return values, including all JS falsy non-undefined values. */
function pickServiceValue(
  rng: Rng,
  label: string,
  telemetry: RunTelemetry,
): unknown {
  const roll = rng.int(0, 11);
  switch (roll) {
    case 0:
      bumpCounter(telemetry.adversarialFeatures, "falsy_service_value");
      return null;
    case 1:
      bumpCounter(telemetry.adversarialFeatures, "falsy_service_value");
      return false;
    case 2:
      bumpCounter(telemetry.adversarialFeatures, "falsy_service_value");
      return 0;
    case 3:
      bumpCounter(telemetry.adversarialFeatures, "falsy_service_value");
      return -0;
    case 4:
      bumpCounter(telemetry.adversarialFeatures, "falsy_service_value");
      return "";
    case 5:
      bumpCounter(telemetry.adversarialFeatures, "falsy_service_value");
      return Number.NaN;
    case 6:
      bumpCounter(telemetry.adversarialFeatures, "falsy_service_value");
      return 0n;
    default:
      return Object.freeze({ tag: label, n: rng.int(1, 9999) });
  }
}

/** Generates diverse thrown values including non-Error and unprintable objects. */
function pickThrownValue(
  rng: Rng,
  label: string,
  telemetry: RunTelemetry,
): unknown {
  const roll = rng.int(0, 9);
  switch (roll) {
    case 0:
      return new Error(`boom:${label}`);
    case 1:
      bumpCounter(telemetry.adversarialFeatures, "throw_undefined");
      return undefined;
    case 2:
      bumpCounter(telemetry.adversarialFeatures, "throw_null_or_primitive");
      return null;
    case 3:
      bumpCounter(telemetry.adversarialFeatures, "throw_null_or_primitive");
      return 0;
    case 4:
      bumpCounter(telemetry.adversarialFeatures, "throw_null_or_primitive");
      return Symbol(`sym:${label}`);
    case 5: {
      bumpCounter(telemetry.adversarialFeatures, "throw_unprintable");
      return Object.create(null);
    }
    case 6: {
      bumpCounter(telemetry.adversarialFeatures, "throw_unprintable");
      return {
        toString() {
          throw new Error("evil toString");
        },
      };
    }
    case 7: {
      bumpCounter(telemetry.adversarialFeatures, "throw_unprintable");
      const err = new Error("base");
      Object.defineProperty(err, "message", {
        get() {
          throw new Error("evil message getter");
        },
      });
      return err;
    }
    default:
      return new Error(`err:${label}:${rng.int(1, 999)}`);
  }
}

/** Creates a hostile thenable (native rejected Promise, custom object thenable, or callable thenable). */
function makeThenableReturn(
  rng: Rng,
  telemetry: RunTelemetry,
  assertCustomNotInvoked: () => void,
): unknown {
  const kind = rng.int(0, 2);
  if (kind === 0) {
    bumpCounter(telemetry.adversarialFeatures, "native_rejected_promise");
    return Promise.reject(new Error("rejected-from-sync"));
  }
  if (kind === 1) {
    bumpCounter(telemetry.adversarialFeatures, "custom_object_thenable");
    // oxlint-disable-next-line unicorn/no-thenable -- intentionally verifying thenable rejection
    return Object.defineProperty({}, "then", {
      value() {
        assertCustomNotInvoked();
      },
    });
  }
  bumpCounter(telemetry.adversarialFeatures, "callable_thenable");
  const fn = () => {};
  // oxlint-disable-next-line unicorn/no-thenable -- intentionally verifying callable thenable rejection
  Object.defineProperty(fn, "then", {
    value() {
      assertCustomNotInvoked();
    },
  });
  return fn;
}

interface DynamicHookPlan {
  readonly hookId: string;
  readonly fn: () => void;
  readonly expectedError?: ExpectedErrorMatcher;
  readonly duplicateCount: number;
}

function buildDynamicPluginSpec(
  rng: Rng,
  id: string,
  host: Host,
  oracle: HostOracle,
  telemetry: RunTelemetry,
  pool: ServicePool,
  dummyDyn: DynamicPluginDefinition,
  options: {
    readonly failMode:
      | "none"
      | "throw"
      | "thenable"
      | "then_getter_throws"
      | "bad_hook"
      | "use_missing"
      | "use_invalid"
      | "scoped_key_conflict";
    readonly conflictKey?: string;
    readonly allowMutableDescriptor?: boolean;
    readonly dirtyDispose?: boolean;
    readonly probeInMount?: boolean;
    readonly probeInDispose?: boolean;
    readonly isBatchRollback?: boolean;
    readonly expectedMountedDuringMount?: () => readonly DynamicPluginDefinition[];
    readonly expectedMountedDuringDispose?: () => readonly DynamicPluginDefinition[];
  },
  nextId: () => number,
): {
  readonly plugin: DynamicPluginDefinition;
  readonly id: string;
  readonly mutableRef: boolean;
  readonly hookPlans: readonly DynamicHookPlan[];
  readonly primaryFailure?: ExpectedErrorMatcher;
  readonly registeredKeys: readonly string[];
  readonly expectedDisposeErrors: readonly ExpectedErrorMatcher[];
} {
  const hookCount = rng.int(0, 3);
  const hookPlans: DynamicHookPlan[] = [];
  const expectedDisposeErrorsLifo: ExpectedErrorMatcher[] = [];
  const registeredKeys: string[] = [];
  const willRegisterScopedKeys =
    oracle.registryService !== null &&
    oracle.registryInstance !== null &&
    rng.bool(0.65);

  if (willRegisterScopedKeys) {
    registeredKeys.push(`k_${id}_${nextId()}`);
  }

  let capturedMountCtx: MountContext | null = null;

  for (let i = 0; i < hookCount; i++) {
    const hookId = `dyn:${id}:h${nextId()}`;
    const duplicateCount = rng.bool(0.2) ? 2 : 1;
    if (duplicateCount > 1) {
      bumpCounter(telemetry.adversarialFeatures, "duplicate_hook_ref");
    }

    let mode: "ok" | "throw" | "thenable" | "revoked_ctx" = "ok";
    let thrownValue: unknown;
    if (options.dirtyDispose && rng.bool(0.6)) {
      const mRoll = rng.int(0, 9);
      if (mRoll < 5) {
        mode = "throw";
        thrownValue = pickThrownValue(rng, hookId, telemetry);
      } else if (mRoll < 8) {
        mode = "thenable";
      } else {
        mode = "revoked_ctx";
        bumpCounter(
          telemetry.adversarialFeatures,
          "revoked_mount_ctx_in_dispose",
        );
      }
    }

    const doProbe =
      Boolean(options.probeInDispose) && i === hookCount - 1 && rng.bool(0.75);

    const fn = (): void => {
      oracle.recordHookExecuted(hookId);
      if (doProbe) {
        const probeType =
          oracle.phase === "shutting_down"
            ? "shutdown_phase1"
            : options.isBatchRollback
              ? "mountAll_rollback"
              : options.failMode !== "none"
                ? "mount_rollback"
                : "unmount_dispose";
        const expectedSnap =
          oracle.phase === "shutting_down"
            ? oracle.mounted
                .slice(0, oracle.findMountedIndex(plugin))
                .map((m) => m.plugin)
            : options.expectedMountedDuringDispose?.();
        runHostMatrixProbe(
          host,
          oracle,
          telemetry,
          probeType,
          dummyDyn,
          pool.publicServices[0]!,
          expectedSnap,
        );
      }
      if (mode === "throw") {
        throw thrownValue;
      }
      if (mode === "revoked_ctx") {
        // Attempt to reuse revoked MountContext inside its own dispose/rollback hook!
        if (rng.bool(0.5)) {
          capturedMountCtx!.onDispose(() => {});
        } else {
          capturedMountCtx!.use(pool.publicServices[0]!);
        }
      }
      if (mode === "thenable") {
        return makeThenableReturn(rng, telemetry, () => {
          oracle.fail(
            "ERROR_AGGREGATION_CONTRACT",
            `Custom thenable.then() was invoked during dynamic onDispose ${hookId}`,
          );
        }) as unknown as void;
      }
    };

    const expectedError: ExpectedErrorMatcher | undefined =
      mode === "throw"
        ? { kind: "exact", value: thrownValue }
        : mode === "thenable"
          ? { kind: "zeroCode", code: "ASYNC_NOT_SUPPORTED" }
          : mode === "revoked_ctx"
            ? { kind: "zeroCode", code: "CONTEXT_REVOKED" }
            : undefined;

    hookPlans.push({ hookId, fn, expectedError, duplicateCount });
  }

  // Ensure dirtyDispose actually injects at least one error when requested and hooks exist.
  if (
    options.dirtyDispose &&
    hookPlans.length > 0 &&
    hookPlans.every((h) => h.expectedError === undefined)
  ) {
    const forcedErr = pickThrownValue(rng, `forced:${id}`, telemetry);
    const base = hookPlans[0]!;
    const wrappedFn = (): void => {
      base.fn();
      throw forcedErr;
    };
    hookPlans[0] = {
      ...base,
      fn: wrappedFn,
      expectedError: { kind: "exact", value: forcedErr },
    };
  }

  // Compute LIFO dispose errors for this plugin.
  for (let i = hookPlans.length - 1; i >= 0; i--) {
    const plan = hookPlans[i]!;
    if (plan.expectedError) {
      for (let d = 0; d < plan.duplicateCount; d++) {
        expectedDisposeErrorsLifo.push(plan.expectedError);
      }
    }
  }

  let primaryFailure: ExpectedErrorMatcher | undefined;
  let primaryThrowVal: unknown;
  if (options.failMode === "throw") {
    primaryThrowVal = pickThrownValue(rng, `mount:${id}`, telemetry);
    primaryFailure = { kind: "exact", value: primaryThrowVal };
  } else if (options.failMode === "thenable") {
    primaryFailure = { kind: "zeroCode", code: "ASYNC_NOT_SUPPORTED" };
  } else if (options.failMode === "then_getter_throws") {
    primaryThrowVal = new Error(`then-getter-boom:${id}`);
    primaryFailure = { kind: "exact", value: primaryThrowVal };
    bumpCounter(telemetry.adversarialFeatures, "throwing_then_getter");
  } else if (options.failMode === "bad_hook") {
    primaryFailure = { kind: "zeroCode", code: "INVALID_ARGUMENT" };
  } else if (options.failMode === "use_missing") {
    primaryFailure = { kind: "zeroCode", code: "SERVICE_NOT_FOUND" };
    bumpCounter(telemetry.adversarialFeatures, "mount_use_missing_rollback");
  } else if (options.failMode === "use_invalid") {
    primaryFailure = { kind: "zeroCode", code: "INVALID_ARGUMENT" };
    bumpCounter(telemetry.adversarialFeatures, "mount_use_invalid_rollback");
  } else if (options.failMode === "scoped_key_conflict") {
    primaryFailure = undefined; // checked via instanceof Error / message
  }

  const mountFn = (ctx: MountContext): void => {
    capturedMountCtx = ctx;
    if (!Object.isFrozen(ctx)) {
      oracle.fail("MOUNT_ATOMICITY", `MountContext for "${id}" is not frozen`);
    }
    if (ctx.id !== id) {
      oracle.fail(
        "MOUNT_ATOMICITY",
        `MountContext.id mismatch: expected "${id}", got "${ctx.id}"`,
      );
    }
    oracle.revokedContexts.push({ kind: "mount", ctx });

    // Read bindings via ctx.use / ctx.tryUse and verify exact equality.
    for (const [svc, binding] of oracle.bindings) {
      const val = ctx.use(svc as ServiceDefinition<unknown>);
      if (!Object.is(val, binding.value)) {
        oracle.fail(
          "BINDINGS_EXACT_AND_GATED",
          `ctx.use("${binding.serviceId}") mismatch inside dynamic "${id}"`,
        );
      }
      break; // check at least one bound service
    }
    if (ctx.tryUse(pool.unprovidedService) !== undefined) {
      oracle.fail(
        "BINDINGS_EXACT_AND_GATED",
        `ctx.tryUse(unprovided) returned non-undefined`,
      );
    }
    // Private forged token must remain invisible.
    for (const forged of pool.forgedSameIdServices) {
      if (ctx.tryUse(forged) !== undefined) {
        oracle.fail(
          "BINDINGS_EXACT_AND_GATED",
          `ctx.tryUse(forged "${forged.id}") leaked another service`,
        );
      }
    }

    if (options.probeInMount) {
      runHostMatrixProbe(
        host,
        oracle,
        telemetry,
        "mount",
        dummyDyn,
        pool.publicServices[0]!,
        options.expectedMountedDuringMount?.(),
      );
    }

    // Register ScopedMap keys (must roll back cleanly on failure).
    if (oracle.registryService && registeredKeys.length > 0) {
      const reg = ctx.use(oracle.registryService);
      for (const k of registeredKeys) {
        reg.register(ctx, k, `val:${id}`);
      }
    }

    // Register tracked hooks (including duplicate function references for LIFO non-dedup check).
    for (const plan of hookPlans) {
      oracle.registerHook({
        hookId: plan.hookId,
        kind: "dynamic",
        ownerId: id,
        expectedRuns: plan.duplicateCount,
      });
      for (let d = 0; d < plan.duplicateCount; d++) {
        ctx.onDispose(plan.fn);
      }
    }

    if (options.failMode === "throw") {
      throw primaryThrowVal;
    }
    if (options.failMode === "bad_hook") {
      ctx.onDispose("not-a-fn" as unknown as () => void);
    }
    if (options.failMode === "use_missing") {
      ctx.use(
        rng.bool(0.5)
          ? pool.unprovidedService
          : rng.pick(pool.forgedSameIdServices),
      );
    }
    if (options.failMode === "use_invalid") {
      ctx.use(null as unknown as ServiceDefinition<unknown>);
    }
    if (options.failMode === "scoped_key_conflict" && options.conflictKey) {
      const reg = ctx.use(oracle.registryService!);
      reg.register(ctx, options.conflictKey, `hijack:${id}`);
    }
    if (options.failMode === "then_getter_throws") {
      // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing throwing .then getter
      return Object.defineProperty({}, "then", {
        get() {
          throw primaryThrowVal;
        },
      }) as unknown as void;
    }
    if (options.failMode === "thenable") {
      return makeThenableReturn(rng, telemetry, () => {
        oracle.fail(
          "ERROR_AGGREGATION_CONTRACT",
          `Custom thenable.then() was invoked on dynamic mount() return for "${id}"`,
        );
      }) as unknown as void;
    }
  };

  // Occasionally build an unfrozen mutable hand-crafted plugin descriptor with one-shot getter.
  const useMutable = Boolean(options.allowMutableDescriptor) && rng.bool(0.18);
  let plugin: DynamicPluginDefinition;
  if (useMutable) {
    bumpCounter(telemetry.adversarialFeatures, "mutable_dynamic_descriptor");
    let mountReads = 0;
    const obj: Record<string, unknown> = {
      id,
      kind: "dynamic",
      get mount() {
        mountReads += 1;
        return mountReads === 1 ? mountFn : null;
      },
    };
    plugin = obj as unknown as DynamicPluginDefinition;
  } else {
    plugin = defineDynamicPlugin(id, mountFn);
  }

  return {
    plugin,
    id,
    mutableRef: useMutable,
    hookPlans,
    primaryFailure,
    registeredKeys,
    expectedDisposeErrors: expectedDisposeErrorsLifo,
  };
}

/** Runs one full randomized state-machine episode for a single Host instance. */
export async function runStateMachineEpisode(
  seed: number,
  profile: StateMachineProfile,
  telemetry: RunTelemetry,
  maxSteps?: number,
): Promise<void> {
  telemetry.runs += 1;
  const rng = createRng(seed);
  const oracle = new HostOracle(seed);
  const pool = createServicePool(seed);
  const dummyDyn = defineDynamicPlugin(`dummy_${seed}`, () => {});
  const attachObserver = rng.bool(0.5);
  const chaoticObserver = attachObserver && rng.bool(0.4);
  let lastObservedEventRank = 0;

  const host = createHost(
    attachObserver
      ? {
          onEvent: (event) => {
            if (!Object.isFrozen(event)) {
              oracle.fail(
                "OBSERVER_CONTRACT",
                `Event "${event.type}" was not frozen`,
              );
            }
            const snap = host.inspect();
            if (!Object.isFrozen(snap) || snap.phase !== host.phase()) {
              oracle.fail(
                "OBSERVER_CONTRACT",
                `inspect() disagreed with phase() inside onEvent("${event.type}")`,
              );
            }
            if (event.type === "phase:change") {
              const fromRank = PHASE_RANK[event.from];
              const toRank = PHASE_RANK[event.to];
              if (toRank <= fromRank || toRank <= lastObservedEventRank) {
                oracle.fail(
                  "OBSERVER_CONTRACT",
                  `Non-monotonic phase:change event ${event.from} -> ${event.to}`,
                );
              }
              lastObservedEventRank = toRank;
            }
            if (rng.bool(0.15)) {
              // Inside onEvent, use/tryUse and mutations must always be rejected with REENTRANT_OPERATION.
              for (const op of [
                () => host.use(pool.publicServices[0]!),
                () => host.tryUse(pool.publicServices[0]!),
                () => host.mount(dummyDyn),
                () => host.mountAll([dummyDyn]),
                () => host.unmount(dummyDyn),
              ]) {
                try {
                  op();
                  oracle.fail(
                    "OBSERVER_CONTRACT",
                    `Disallowed call succeeded inside onEvent("${event.type}")`,
                  );
                } catch (err) {
                  assertZeroError(
                    err,
                    "REENTRANT_OPERATION",
                    oracle,
                    telemetry,
                    `onEvent:${event.type}`,
                  );
                }
              }
              for (const [label, asyncOp] of [
                ["boot()", () => host.boot([])],
                ["start()", () => host.start()],
                ["shutdown()", () => host.shutdown()],
              ] as const) {
                const asyncP = callAsyncNeverSyncThrow(
                  asyncOp,
                  `onEvent:${event.type}:${label}`,
                  oracle,
                );
                oracle.pendingProbeAssertions.push(
                  asyncP.then(
                    () => {
                      oracle.fail(
                        "OBSERVER_CONTRACT",
                        `${label} resolved inside onEvent("${event.type}")`,
                      );
                    },
                    (err) => {
                      assertZeroError(
                        err,
                        "REENTRANT_OPERATION",
                        oracle,
                        telemetry,
                        `onEvent:${event.type}:${label}`,
                      );
                    },
                  ),
                );
              }
            }
            if (chaoticObserver && rng.bool(0.3)) {
              throw new Error(`chaotic observer on ${event.type}`);
            }
          },
          ...(chaoticObserver && rng.bool(0.5)
            ? {
                onEventError: () => {
                  if (rng.bool(0.5)) {
                    throw new Error("chaotic onEventError");
                  }
                },
              }
            : {}),
        }
      : undefined,
  );

  let seq = 0;
  const nextId = () => ++seq;
  const stepBudget = maxSteps ?? rng.int(25, 45);

  const flushPendingProbes = async (): Promise<void> => {
    if (oracle.pendingProbeAssertions.length === 0) return;
    const batch = oracle.pendingProbeAssertions.splice(0);
    await Promise.all(batch);
  };

  // Helper to run BOOT_SUCCESS (with randomized DAG, async/sync mix, optional failure/rollback)
  const actionBoot = async (
    mode: "valid" | "preflight_fail" | "exec_fail",
  ): Promise<void> => {
    bumpCounter(telemetry.actionsExecuted, `boot_${mode}`);
    oracle.log(`ACTION boot_${mode} (phase=${oracle.phase})`);

    // If not in created phase, boot() must reject INVALID_PHASE without disturbing state!
    if (oracle.phase !== "created") {
      const p = callAsyncNeverSyncThrow(
        () => host.boot([]),
        "boot(non-created)",
        oracle,
      );
      try {
        await p;
        oracle.fail(
          "PHASE_MONOTONIC",
          `boot() resolved in phase "${oracle.phase}"`,
        );
      } catch (err) {
        assertZeroError(
          err,
          "INVALID_PHASE",
          oracle,
          telemetry,
          "boot(non-created)",
        );
      }
      return;
    }

    if (mode === "preflight_fail") {
      await executeBootPreflightFail(
        host,
        oracle,
        rng,
        telemetry,
        pool,
        dummyDyn,
        nextId,
      );
      await flushPendingProbes();
      return;
    }

    await executeBootGraph(
      host,
      oracle,
      rng,
      telemetry,
      pool,
      dummyDyn,
      mode === "exec_fail",
      nextId,
    );
    await flushPendingProbes();
  };

  // Helper: MOUNT_SINGLE
  const actionMountSingle = async (): Promise<void> => {
    bumpCounter(telemetry.actionsExecuted, "mount_single");
    oracle.log(`ACTION mount_single (phase=${oracle.phase})`);

    if (!isActiveQuiescentPhase(oracle.phase)) {
      try {
        host.mount(dummyDyn);
        oracle.fail(
          "PHASE_MONOTONIC",
          `mount() succeeded in phase "${oracle.phase}"`,
        );
      } catch (err) {
        assertZeroError(
          err,
          "INVALID_PHASE",
          oracle,
          telemetry,
          "mount(non-running)",
        );
      }
      return;
    }

    // Choose sub-case
    const subRoll = rng.int(0, 9);
    if (subRoll === 0) {
      // Invalid argument
      const bad = rng.pick<unknown>([
        null,
        undefined,
        defineStaticPlugin("not-dyn", () => {}),
        defineDynamicPlugin(" bad ", () => {}),
        defineDynamicPlugin("", () => {}),
      ]);
      try {
        host.mount(bad as DynamicPluginDefinition);
        oracle.fail("MOUNT_ATOMICITY", "mount(invalid) did not throw");
      } catch (err) {
        assertZeroError(
          err,
          "INVALID_ARGUMENT",
          oracle,
          telemetry,
          "mount(invalid)",
        );
      }
      return;
    }

    if (subRoll === 1 && oracle.mounted.length > 0) {
      // Duplicate object reference of mounted plugin
      const target = rng.pick(oracle.mounted);
      // If it was mutated to an invalid id, skip or expect INVALID_ARGUMENT; use non-mutated or restore
      if (!target.mutableRef) {
        try {
          host.mount(target.plugin);
          oracle.fail("ID_SPACE_CONSISTENCY", "mount(duplicate ref) succeeded");
        } catch (err) {
          assertZeroError(
            err,
            "DUPLICATE_PLUGIN",
            oracle,
            telemetry,
            "mount(dup-ref)",
          );
        }
        return;
      }
    }

    if (
      subRoll === 2 &&
      (oracle.mounted.length > 0 || oracle.staticPluginIds.size > 0)
    ) {
      // Duplicate plugin id (either active dynamic id or static plugin id)
      const activeIds = [
        ...oracle.staticPluginIds,
        ...oracle.mounted.map((m) => m.id),
      ];
      const dupId = rng.pick(activeIds);
      const dupPlugin = defineDynamicPlugin(dupId, () => {
        oracle.fail(
          "ID_SPACE_CONSISTENCY",
          `Duplicate-id plugin "${dupId}" mount() executed`,
        );
      });
      try {
        host.mount(dupPlugin);
        oracle.fail("ID_SPACE_CONSISTENCY", `mount(dup id "${dupId}") ok`);
      } catch (err) {
        assertZeroError(
          err,
          "DUPLICATE_PLUGIN",
          oracle,
          telemetry,
          "mount(dup-id)",
        );
      }
      return;
    }

    // Fresh id (or reusing a previously freed id!)
    const id = `dyn_${rng.int(0, 7)}`;
    if (oracle.hasActivePluginId(id)) {
      // Test collision on already-active id
      const p = defineDynamicPlugin(id, () => {
        oracle.fail("ID_SPACE_CONSISTENCY", "Colliding dynamic mount executed");
      });
      try {
        host.mount(p);
        oracle.fail("ID_SPACE_CONSISTENCY", "Colliding dynamic mount ok");
      } catch (err) {
        assertZeroError(err, "DUPLICATE_PLUGIN", oracle, telemetry, "mount");
      }
      return;
    }

    const existingRegKeys = oracle.registryInstance?.keys() ?? [];
    const failRoll = rng.int(0, 12);
    const failMode =
      failRoll === 0
        ? "throw"
        : failRoll === 1
          ? "thenable"
          : failRoll === 2
            ? "bad_hook"
            : failRoll === 3 && existingRegKeys.length > 0
              ? "scoped_key_conflict"
              : failRoll === 4
                ? "use_missing"
                : failRoll === 5
                  ? "use_invalid"
                  : failRoll === 6
                    ? "then_getter_throws"
                    : "none";
    const conflictKey =
      failMode === "scoped_key_conflict"
        ? rng.pick(existingRegKeys)
        : undefined;
    const dirtyDispose =
      profile === "adversarial_heavy" ? rng.bool(0.55) : rng.bool(0.25);

    const beforeReg = oracle.registryInstance?.snapshot();
    const expectedMountedNow = oracle.mounted.map((m) => m.plugin);
    const spec = buildDynamicPluginSpec(
      rng,
      id,
      host,
      oracle,
      telemetry,
      pool,
      dummyDyn,
      {
        failMode,
        conflictKey,
        allowMutableDescriptor: true,
        dirtyDispose,
        probeInMount: rng.bool(0.45),
        probeInDispose: rng.bool(0.45),
        expectedMountedDuringMount: () => expectedMountedNow,
        expectedMountedDuringDispose: () =>
          failMode !== "none"
            ? expectedMountedNow
            : oracle.mounted.map((m) => m.plugin),
      },
      nextId,
    );

    if (failMode === "none") {
      host.mount(spec.plugin);
      oracle.mounted.push({
        plugin: spec.plugin,
        id: spec.id,
        hookIds: spec.hookPlans.map((h) => h.hookId),
        expectedDisposeErrors: spec.expectedDisposeErrors,
        mutableRef: spec.mutableRef,
      });

      // Optionally mutate an unfrozen descriptor AFTER mounting to test snapshot isolation!
      if (spec.mutableRef && rng.bool(0.6)) {
        const rec = spec.plugin as unknown as Record<string, unknown>;
        rec.id = rng.bool(0.5) ? "" : `mutated_${nextId()}`;
        rec.kind = rng.bool(0.5) ? "corrupted" : "dynamic";
      }
      await flushPendingProbes();
      return;
    }

    // Failing mount: hooks registered before failure must roll back LIFO!
    const timelineBefore = oracle.disposeTimeline.length;
    try {
      host.mount(spec.plugin);
      oracle.fail(
        "MOUNT_ATOMICITY",
        `Expected failing mount("${id}") to throw`,
      );
    } catch (caught) {
      if (oracle.fatalErrors.length > 0) {
        throw oracle.fatalErrors[0]!;
      }
      oracle.markHooksExpectedDisposed(spec.hookPlans.map((h) => h.hookId));

      // Verify exact LIFO order of this plugin's own hooks.
      const expectedLifoSeq: string[] = [];
      for (let i = spec.hookPlans.length - 1; i >= 0; i--) {
        const h = spec.hookPlans[i]!;
        for (let d = 0; d < h.duplicateCount; d++) {
          expectedLifoSeq.push(h.hookId);
        }
      }
      const actualSlice = oracle.disposeTimeline.slice(timelineBefore);
      if (
        actualSlice.length !== expectedLifoSeq.length ||
        actualSlice.some((v, idx) => v !== expectedLifoSeq[idx])
      ) {
        oracle.fail(
          "DISPOSE_EXACT_ONCE_AND_ORDER",
          `mount("${id}") rollback LIFO mismatch: expected [${expectedLifoSeq.join(", ")}], got [${actualSlice.join(", ")}]`,
        );
      }

      if (failMode === "scoped_key_conflict") {
        if (spec.expectedDisposeErrors.length === 0) {
          if (
            !(caught instanceof Error) ||
            !caught.message.includes("already registered")
          ) {
            oracle.fail(
              "ERROR_AGGREGATION_CONTRACT",
              `Expected ScopedMap conflict Error, got ${String(caught)}`,
            );
          }
        } else {
          const z = assertZeroError(
            caught,
            "ROLLBACK_FAILED",
            oracle,
            telemetry,
            "mount(scoped_conflict)",
          );
          if (
            !(z.cause instanceof Error) ||
            !z.cause.message.includes("already registered")
          ) {
            oracle.fail(
              "ERROR_AGGREGATION_CONTRACT",
              `ROLLBACK_FAILED cause did not preserve ScopedMap Error`,
            );
          }
        }
      } else {
        assertRollbackErrorContract(
          caught,
          spec.primaryFailure!,
          spec.expectedDisposeErrors,
          oracle,
          telemetry,
          `mount("${id}")`,
        );
      }
    }

    // External ScopedMap atomicity check: must match pre-mount snapshot!
    if (beforeReg && oracle.registryInstance) {
      const afterReg = oracle.registryInstance.snapshot();
      if (!snapshotsEqual(beforeReg, afterReg)) {
        oracle.fail(
          "MOUNT_ATOMICITY",
          `mount("${id}") rollback left leaked keys in ScopedMap`,
        );
      }
    }

    await flushPendingProbes();
  };

  // Helper: MOUNT_ALL
  const actionMountAll = async (): Promise<void> => {
    bumpCounter(telemetry.actionsExecuted, "mount_all");
    oracle.log(`ACTION mount_all (phase=${oracle.phase})`);

    if (!isActiveQuiescentPhase(oracle.phase)) {
      try {
        host.mountAll([]);
        oracle.fail(
          "PHASE_MONOTONIC",
          `mountAll() succeeded in phase "${oracle.phase}"`,
        );
      } catch (err) {
        assertZeroError(
          err,
          "INVALID_PHASE",
          oracle,
          telemetry,
          "mountAll(non-running)",
        );
      }
      return;
    }

    const subRoll = rng.int(0, 7);
    if (subRoll === 0) {
      // Non-array or empty array
      if (rng.bool(0.5)) {
        try {
          host.mountAll("bad" as unknown as readonly DynamicPluginDefinition[]);
          oracle.fail("MOUNT_ATOMICITY", "mountAll(non-array) did not throw");
        } catch (err) {
          assertZeroError(
            err,
            "INVALID_ARGUMENT",
            oracle,
            telemetry,
            "mountAll(non-array)",
          );
        }
      } else {
        host.mountAll([]);
      }
      return;
    }

    if (subRoll === 1) {
      // Preflight duplicate inside batch (same ref OR same id) -> zero side effects!
      const freshId = `batch_dup_${nextId()}`;
      let ranFirst = false;
      const first = defineDynamicPlugin(freshId, () => {
        ranFirst = true;
      });
      const second = rng.bool(0.5)
        ? first
        : defineDynamicPlugin(freshId, () => {
            ranFirst = true;
          });
      try {
        host.mountAll([first, second]);
        oracle.fail("ID_SPACE_CONSISTENCY", "mountAll(dup) did not throw");
      } catch (err) {
        assertZeroError(
          err,
          "DUPLICATE_PLUGIN",
          oracle,
          telemetry,
          "mountAll(dup)",
        );
      }
      if (ranFirst) {
        oracle.fail(
          "MOUNT_ATOMICITY",
          "mountAll() preflight failure executed first plugin",
        );
      }
      return;
    }

    // Build a valid batch of 1..4 unique fresh plugins; optionally fail at index k
    const batchSize = rng.int(1, 4);
    const shouldFailMidBatch = rng.bool(0.45);
    const failIdx = shouldFailMidBatch ? rng.int(0, batchSize - 1) : -1;
    const dirtyDispose =
      profile === "adversarial_heavy" ? rng.bool(0.55) : rng.bool(0.25);

    const beforeReg = oracle.registryInstance?.snapshot();
    const baseMounted = oracle.mounted.map((m) => m.plugin);
    const specs: ReturnType<typeof buildDynamicPluginSpec>[] = [];
    const batchIds = new Set<string>();

    // Track dynamic mounted visibility during batch execution & rollback
    let liveBatchMountedCount = 0;

    for (let i = 0; i < batchSize; i++) {
      let id = `b_${nextId()}`;
      while (oracle.hasActivePluginId(id) || batchIds.has(id)) {
        id = `b_${nextId()}`;
      }
      batchIds.add(id);

      const isFail = i === failIdx;
      const failMode = !isFail
        ? "none"
        : rng.pick<
            | "throw"
            | "thenable"
            | "then_getter_throws"
            | "bad_hook"
            | "use_missing"
            | "use_invalid"
          >([
            "throw",
            "thenable",
            "then_getter_throws",
            "bad_hook",
            "use_missing",
            "use_invalid",
          ]);

      const idxInBatch = i;
      const spec = buildDynamicPluginSpec(
        rng,
        id,
        host,
        oracle,
        telemetry,
        pool,
        dummyDyn,
        {
          failMode,
          allowMutableDescriptor: false,
          dirtyDispose,
          probeInMount: rng.bool(0.35),
          probeInDispose: isFail || (shouldFailMidBatch && rng.bool(0.5)),
          isBatchRollback: shouldFailMidBatch,
          expectedMountedDuringMount: () => [
            ...baseMounted,
            ...specs.slice(0, idxInBatch).map((s) => s.plugin),
          ],
          expectedMountedDuringDispose: () => {
            if (!shouldFailMidBatch) {
              return oracle.mounted.map((m) => m.plugin);
            }
            // During rollback of failing plugin idx == failIdx, earlier 0..failIdx-1 are still mounted;
            // during rollback of earlier plugin idx < failIdx, detach() removes it first so 0..idx-1 remain!
            const count = isFail ? liveBatchMountedCount : idxInBatch;
            return [
              ...baseMounted,
              ...specs.slice(0, count).map((s) => s.plugin),
            ];
          },
        },
        nextId,
      );
      specs.push(spec);
    }

    const inputArray = specs.map((s) => s.plugin);
    // Also occasionally mutate caller's array inside the first plugin to test defensive copy!
    const wrappedArray = [...inputArray];

    if (!shouldFailMidBatch) {
      host.mountAll(wrappedArray);
      for (const s of specs) {
        oracle.mounted.push({
          plugin: s.plugin,
          id: s.id,
          hookIds: s.hookPlans.map((h) => h.hookId),
          expectedDisposeErrors: s.expectedDisposeErrors,
          mutableRef: s.mutableRef,
        });
      }
      await flushPendingProbes();
      return;
    }

    liveBatchMountedCount = failIdx;
    const timelineBefore = oracle.disposeTimeline.length;
    try {
      host.mountAll(wrappedArray);
      oracle.fail("MOUNT_ATOMICITY", "Expected failing mountAll() to throw");
    } catch (caught) {
      if (oracle.fatalErrors.length > 0) {
        throw oracle.fatalErrors[0]!;
      }
      // Expected rollback sequence: failing plugin's hooks LIFO, then specs[failIdx-1..0] hooks LIFO
      const expectedLifoSeq: string[] = [];
      const expectedRollbackErrors: ExpectedErrorMatcher[] = [];
      for (let i = failIdx; i >= 0; i--) {
        const s = specs[i]!;
        oracle.markHooksExpectedDisposed(s.hookPlans.map((h) => h.hookId));
        for (let hIdx = s.hookPlans.length - 1; hIdx >= 0; hIdx--) {
          const h = s.hookPlans[hIdx]!;
          for (let d = 0; d < h.duplicateCount; d++) {
            expectedLifoSeq.push(h.hookId);
          }
        }
        expectedRollbackErrors.push(...s.expectedDisposeErrors);
      }

      const actualSlice = oracle.disposeTimeline.slice(timelineBefore);
      if (
        actualSlice.length !== expectedLifoSeq.length ||
        actualSlice.some((v, idx) => v !== expectedLifoSeq[idx])
      ) {
        oracle.fail(
          "DISPOSE_EXACT_ONCE_AND_ORDER",
          `mountAll() rollback order mismatch: expected [${expectedLifoSeq.join(", ")}], got [${actualSlice.join(", ")}]`,
        );
      }

      assertRollbackErrorContract(
        caught,
        specs[failIdx]!.primaryFailure!,
        expectedRollbackErrors,
        oracle,
        telemetry,
        "mountAll()",
      );
    }

    if (beforeReg && oracle.registryInstance) {
      const afterReg = oracle.registryInstance.snapshot();
      if (!snapshotsEqual(beforeReg, afterReg)) {
        oracle.fail(
          "MOUNT_ATOMICITY",
          "mountAll() rollback left leaked keys in ScopedMap",
        );
      }
    }

    await flushPendingProbes();
  };

  // Helper: UNMOUNT
  const actionUnmount = async (): Promise<void> => {
    bumpCounter(telemetry.actionsExecuted, "unmount");
    oracle.log(`ACTION unmount (phase=${oracle.phase})`);

    if (!isActiveQuiescentPhase(oracle.phase)) {
      try {
        host.unmount(dummyDyn);
        oracle.fail(
          "PHASE_MONOTONIC",
          `unmount() succeeded in phase "${oracle.phase}"`,
        );
      } catch (err) {
        assertZeroError(
          err,
          "INVALID_PHASE",
          oracle,
          telemetry,
          "unmount(non-running)",
        );
      }
      return;
    }

    const roll = rng.int(0, 5);
    if (roll === 0) {
      // Invalid plugin passed to unmount (not mounted)
      try {
        host.unmount(null as unknown as DynamicPluginDefinition);
        oracle.fail("MOUNT_ATOMICITY", "unmount(null) did not throw");
      } catch (err) {
        assertZeroError(
          err,
          "INVALID_ARGUMENT",
          oracle,
          telemetry,
          "unmount(null)",
        );
      }
      return;
    }

    if (roll === 1 || oracle.mounted.length === 0) {
      // Unmount an unmounted plugin (including same-id different-ref if mounted exists)
      const target =
        oracle.mounted.length > 0 && rng.bool(0.6)
          ? defineDynamicPlugin(rng.pick(oracle.mounted).id, () => {})
          : defineDynamicPlugin(`unmounted_${nextId()}`, () => {});
      const res = host.unmount(target);
      if (res !== false) {
        oracle.fail(
          "MOUNT_ATOMICITY",
          `unmount(not-mounted) returned ${String(res)} instead of false`,
        );
      }
      return;
    }

    // Unmount an actually mounted plugin!
    const idx = rng.int(0, oracle.mounted.length - 1);
    const entry = oracle.mounted[idx]!;
    // Remove from oracle BEFORE calling host.unmount so expectedMountedDuringDispose inside hooks matches!
    oracle.mounted.splice(idx, 1);

    const timelineBefore = oracle.disposeTimeline.length;
    const expectedLifoSeq: string[] = [];
    for (let i = entry.hookIds.length - 1; i >= 0; i--) {
      const hId = entry.hookIds[i]!;
      const meta = oracle.hooksById.get(hId)!;
      for (let d = 0; d < meta.expectedRuns; d++) {
        expectedLifoSeq.push(hId);
      }
    }
    oracle.markHooksExpectedDisposed(entry.hookIds);

    let threw = false;
    try {
      const removed = host.unmount(entry.plugin);
      if (removed !== true) {
        oracle.fail(
          "MOUNT_ATOMICITY",
          `unmount("${entry.id}") returned ${String(removed)} instead of true`,
        );
      }
      if (entry.expectedDisposeErrors.length > 0) {
        oracle.fail(
          "ERROR_AGGREGATION_CONTRACT",
          `unmount("${entry.id}") resolved despite ${entry.expectedDisposeErrors.length} expected dispose error(s)`,
        );
      }
    } catch (err) {
      threw = true;
      if (oracle.fatalErrors.length > 0) {
        throw oracle.fatalErrors[0]!;
      }
      if (entry.expectedDisposeErrors.length === 0) {
        oracle.fail(
          "ERROR_AGGREGATION_CONTRACT",
          `unmount("${entry.id}") unexpectedly threw: ${String(err)}`,
        );
      }
      assertDisposeFailedContract(
        err,
        entry.expectedDisposeErrors,
        oracle,
        telemetry,
        `unmount("${entry.id}")`,
      );
    }

    const actualSlice = oracle.disposeTimeline.slice(timelineBefore);
    if (
      actualSlice.length !== expectedLifoSeq.length ||
      actualSlice.some((v, i) => v !== expectedLifoSeq[i])
    ) {
      oracle.fail(
        "DISPOSE_EXACT_ONCE_AND_ORDER",
        `unmount("${entry.id}") LIFO mismatch: expected [${expectedLifoSeq.join(", ")}], got [${actualSlice.join(", ")}]`,
      );
    }

    // Immediately verify second unmount returns false (or INVALID_ARGUMENT if mutable ref was corrupted!)
    if (!entry.mutableRef) {
      const second = host.unmount(entry.plugin);
      if (second !== false) {
        oracle.fail(
          "MOUNT_ATOMICITY",
          `Second unmount("${entry.id}") returned ${String(second)}`,
        );
      }
    } else {
      const rec = entry.plugin as unknown as Record<string, unknown>;
      const isCorrupted =
        rec.kind !== "dynamic" ||
        typeof rec.id !== "string" ||
        rec.id.trim() !== rec.id ||
        rec.id.length === 0;
      if (isCorrupted) {
        try {
          host.unmount(entry.plugin);
          oracle.fail(
            "MOUNT_ATOMICITY",
            "Second unmount of corrupted unmounted mutable plugin did not throw INVALID_ARGUMENT",
          );
        } catch (err) {
          assertZeroError(
            err,
            "INVALID_ARGUMENT",
            oracle,
            telemetry,
            "unmount(corrupted-after-detach)",
          );
        }
      }
      if (threw) {
        // Already detached even on DISPOSE_FAILED; checked by assertAllInvariants.
      }
    }

    await flushPendingProbes();
  };

  // Helper: READ_SERVICE (use / tryUse)
  const actionReadService = (): void => {
    bumpCounter(telemetry.actionsExecuted, "read_service");
    oracle.log(`ACTION read_service (phase=${oracle.phase})`);

    const svcChoice = rng.int(0, 4);
    if (svcChoice === 0) {
      // Invalid service argument
      const bad = rng.pick<unknown>([null, undefined, defineService(" bad ")]);
      const expectedCode: ZeroErrorCode = isActiveQuiescentPhase(oracle.phase)
        ? "INVALID_ARGUMENT"
        : "INVALID_PHASE";
      try {
        host.use(bad as ServiceDefinition<unknown>);
        oracle.fail("BINDINGS_EXACT_AND_GATED", "use(bad) did not throw");
      } catch (err) {
        assertZeroError(err, expectedCode, oracle, telemetry, "use(bad)");
      }
      return;
    }

    const svc =
      svcChoice === 1
        ? pool.unprovidedService
        : svcChoice === 2
          ? rng.pick(pool.forgedSameIdServices)
          : rng.pick(pool.allServices);

    if (!isActiveQuiescentPhase(oracle.phase)) {
      try {
        host.use(svc as ServiceDefinition<unknown>);
        oracle.fail("BINDINGS_EXACT_AND_GATED", "use() outside running ok");
      } catch (err) {
        assertZeroError(
          err,
          "INVALID_PHASE",
          oracle,
          telemetry,
          "use(non-running)",
        );
      }
      return;
    }

    const binding = oracle.bindings.get(svc);
    const tried = host.tryUse(svc as ServiceDefinition<unknown>);
    if (binding !== undefined) {
      const used = host.use(svc as ServiceDefinition<unknown>);
      if (!Object.is(used, binding.value) || !Object.is(tried, binding.value)) {
        oracle.fail("BINDINGS_EXACT_AND_GATED", `Service "${svc.id}" mismatch`);
      }
    } else {
      if (tried !== undefined) {
        oracle.fail(
          "BINDINGS_EXACT_AND_GATED",
          `Unprovided "${svc.id}" returned value from tryUse`,
        );
      }
      try {
        host.use(svc as ServiceDefinition<unknown>);
        oracle.fail(
          "BINDINGS_EXACT_AND_GATED",
          `use(unprovided "${svc.id}") did not throw`,
        );
      } catch (err) {
        assertZeroError(
          err,
          "SERVICE_NOT_FOUND",
          oracle,
          telemetry,
          `use("${svc.id}")`,
        );
      }
    }
  };

  // Helper: PROBE_REVOKED_CTX
  const actionProbeRevoked = (): void => {
    bumpCounter(telemetry.actionsExecuted, "probe_revoked_ctx");
    if (oracle.revokedContexts.length === 0) return;
    const entry = rng.pick(oracle.revokedContexts);
    oracle.log(`ACTION probe_revoked_ctx (${entry.kind})`);
    probeRevokedContext(entry, pool.publicServices[0]!, oracle, telemetry);
  };

  // Helper: START (booted -> starting -> running, or pre-aborted rollback to stopped, or INVALID_PHASE)
  const actionStart = async (): Promise<void> => {
    bumpCounter(telemetry.actionsExecuted, "start");
    oracle.log(`ACTION start (phase=${oracle.phase})`);

    if (oracle.phase !== "booted") {
      const p = callAsyncNeverSyncThrow(
        () => host.start(),
        `start(${oracle.phase})`,
        oracle,
      );
      try {
        await p;
        oracle.fail(
          "PHASE_MONOTONIC",
          `start() unexpectedly resolved in phase "${oracle.phase}"`,
        );
      } catch (err) {
        assertZeroError(
          err,
          "INVALID_PHASE",
          oracle,
          telemetry,
          `start(${oracle.phase})`,
        );
      }
      return;
    }

    const subRoll = rng.int(0, 9);
    if (subRoll === 0) {
      // Invalid start options must reject INVALID_ARGUMENT with zero side effects.
      const forged = Object.create(AbortSignal.prototype, {
        aborted: { value: false },
      });
      const badOpts = rng.pick<unknown>([
        null,
        [],
        "bad",
        { signal: 123 },
        { signal: forged },
      ]);
      const p = callAsyncNeverSyncThrow(
        () => host.start(badOpts as never),
        "start(invalid)",
        oracle,
      );
      try {
        await p;
        oracle.fail("PHASE_MONOTONIC", "start(invalid) unexpectedly resolved");
      } catch (err) {
        assertZeroError(
          err,
          "INVALID_ARGUMENT",
          oracle,
          telemetry,
          "start(invalid)",
        );
      }
      return;
    }

    if (subRoll === 1) {
      // Pre-aborted options.signal -> 0 onStop units entered, rolls back dynamic + static to stopped!
      const expectedHookOrder: string[] = [];
      const expectedRollbackErrors: ExpectedErrorMatcher[] = [];
      for (let i = oracle.mounted.length - 1; i >= 0; i--) {
        const m = oracle.mounted[i]!;
        oracle.markHooksExpectedDisposed(m.hookIds);
        expectedRollbackErrors.push(...m.expectedDisposeErrors);
        for (let h = m.hookIds.length - 1; h >= 0; h--) {
          const hId = m.hookIds[h]!;
          const meta = oracle.hooksById.get(hId)!;
          for (let d = 0; d < meta.expectedRuns; d++) {
            expectedHookOrder.push(hId);
          }
        }
      }
      oracle.markHooksExpectedDisposed(oracle.staticHookStack);
      for (let i = oracle.staticHookStack.length - 1; i >= 0; i--) {
        const hId = oracle.staticHookStack[i]!;
        const meta = oracle.hooksById.get(hId)!;
        for (let d = 0; d < meta.expectedRuns; d++) {
          expectedHookOrder.push(hId);
        }
      }
      for (
        let i = oracle.staticDisposeErrorsInRegOrder.length - 1;
        i >= 0;
        i--
      ) {
        expectedRollbackErrors.push(oracle.staticDisposeErrorsInRegOrder[i]!);
      }

      const timelineBefore = oracle.disposeTimeline.length;
      oracle.phase = "shutting_down";
      const p = callAsyncNeverSyncThrow(
        () => host.start({ signal: AbortSignal.abort(`abort-${seed}`) }),
        "start(pre-aborted)",
        oracle,
      );
      try {
        await p;
        oracle.fail(
          "PHASE_MONOTONIC",
          "start(pre-aborted) unexpectedly resolved",
        );
      } catch (caught) {
        if (oracle.fatalErrors.length > 0) {
          throw oracle.fatalErrors[0]!;
        }
        assertRollbackErrorContract(
          caught,
          { kind: "zeroCode", code: "START_ABORTED" },
          expectedRollbackErrors,
          oracle,
          telemetry,
          "start(pre-aborted)",
        );
      }
      oracle.clearStoppedState();
      const actualSlice = oracle.disposeTimeline.slice(timelineBefore);
      if (
        actualSlice.length !== expectedHookOrder.length ||
        actualSlice.some((v, idx) => v !== expectedHookOrder[idx])
      ) {
        oracle.fail(
          "DISPOSE_EXACT_ONCE_AND_ORDER",
          `start(pre-aborted) rollback order mismatch`,
        );
      }
      if (oracle.registryInstance && oracle.registryInstance.size !== 0) {
        oracle.fail(
          "DISPOSE_EXACT_ONCE_AND_ORDER",
          `ScopedMap still had ${oracle.registryInstance.size} entries after start(pre-aborted)`,
        );
      }
      await flushPendingProbes();
      return;
    }

    // Normal start() -> booted -> starting -> running
    const p = callAsyncNeverSyncThrow(() => host.start(), "start()", oracle);
    await p;
    if (oracle.fatalErrors.length > 0) {
      throw oracle.fatalErrors[0]!;
    }
    if (
      oracle.staticStartTimeline.length !==
        oracle.staticStartHookExpectedOrder.length ||
      oracle.staticStartTimeline.some(
        (v, idx) => v !== oracle.staticStartHookExpectedOrder[idx],
      )
    ) {
      oracle.fail(
        "PHASE_MONOTONIC",
        `onStart order mismatch: expected [${oracle.staticStartHookExpectedOrder.join(", ")}], got [${oracle.staticStartTimeline.join(", ")}]`,
      );
    }
    oracle.phase = "running";
    await flushPendingProbes();
  };

  // Helper: SHUTDOWN (including concurrent duplicate calls)
  const actionShutdown = async (): Promise<void> => {
    bumpCounter(telemetry.actionsExecuted, "shutdown");
    oracle.log(`ACTION shutdown (phase=${oracle.phase})`);

    if (oracle.phase === "created") {
      const p = callAsyncNeverSyncThrow(
        () => host.shutdown(),
        "shutdown(created)",
        oracle,
      );
      if (host.phase() !== "stopped") {
        oracle.fail(
          "PHASE_MONOTONIC",
          `shutdown() from created did not synchronously transition to stopped`,
        );
      }
      oracle.clearStoppedState();
      await p;
      return;
    }

    if (oracle.phase === "stopped") {
      const p = callAsyncNeverSyncThrow(
        () => host.shutdown(),
        "shutdown(stopped)",
        oracle,
      );
      await p;
      return;
    }

    // Booted (2-stage) or Running (3-stage) -> shutting_down -> stopped
    const fromRunning = oracle.phase === "running";
    const expectedHookOrder: string[] = [];
    const expectedShutdownErrors: ExpectedErrorMatcher[] = [];
    // Stage 1 (only when fromRunning): reverse static onStop stack
    if (fromRunning) {
      oracle.markHooksExpectedDisposed(oracle.staticStopHookStack);
      for (let i = oracle.staticStopHookStack.length - 1; i >= 0; i--) {
        const hId = oracle.staticStopHookStack[i]!;
        const meta = oracle.hooksById.get(hId)!;
        for (let d = 0; d < meta.expectedRuns; d++) {
          expectedHookOrder.push(hId);
        }
      }
      for (let i = oracle.staticStopErrorsInRegOrder.length - 1; i >= 0; i--) {
        expectedShutdownErrors.push(oracle.staticStopErrorsInRegOrder[i]!);
      }
    }
    // Stage 2: reverse mounted order, LIFO hooks per plugin
    for (let i = oracle.mounted.length - 1; i >= 0; i--) {
      const m = oracle.mounted[i]!;
      oracle.markHooksExpectedDisposed(m.hookIds);
      expectedShutdownErrors.push(...m.expectedDisposeErrors);
      for (let h = m.hookIds.length - 1; h >= 0; h--) {
        const hId = m.hookIds[h]!;
        const meta = oracle.hooksById.get(hId)!;
        for (let d = 0; d < meta.expectedRuns; d++) {
          expectedHookOrder.push(hId);
        }
      }
    }
    // Stage 3: reverse static registration stack (= reverse topo + per-unit LIFO)
    oracle.markHooksExpectedDisposed(oracle.staticHookStack);
    for (let i = oracle.staticHookStack.length - 1; i >= 0; i--) {
      const hId = oracle.staticHookStack[i]!;
      const meta = oracle.hooksById.get(hId)!;
      for (let d = 0; d < meta.expectedRuns; d++) {
        expectedHookOrder.push(hId);
      }
    }
    for (let i = oracle.staticDisposeErrorsInRegOrder.length - 1; i >= 0; i--) {
      expectedShutdownErrors.push(oracle.staticDisposeErrorsInRegOrder[i]!);
    }

    const expectedSyncMountedDuringShutdown = fromRunning
      ? oracle.mounted.map((m) => m.plugin)
      : [];
    const timelineBefore = oracle.disposeTimeline.length;
    oracle.phase = "shutting_down";
    const p1 = callAsyncNeverSyncThrow(
      () => host.shutdown(),
      "shutdown(active)#1",
      oracle,
    );
    oracle.inFlightShutdownPromise = p1;

    // Immediately verify synchronous transition to shutting_down & concurrent Promise sharing!
    if (host.phase() !== "shutting_down") {
      oracle.fail(
        "PHASE_MONOTONIC",
        `Expected shutting_down synchronously after shutdown(), got "${host.phase()}"`,
      );
    }
    const p2 = callAsyncNeverSyncThrow(
      () => host.shutdown(),
      "shutdown(active)#2",
      oracle,
    );
    if (p2 !== p1) {
      oracle.fail(
        "PHASE_MONOTONIC",
        "Concurrent shutdown() calls did not share exact Promise",
      );
    }

    // Also run external concurrent matrix probe during shutting_down!
    runHostMatrixProbe(
      host,
      oracle,
      telemetry,
      "concurrent_shutdown",
      dummyDyn,
      pool.publicServices[0]!,
      expectedSyncMountedDuringShutdown,
    );

    let err1: unknown = "NO_ERR";
    let err2: unknown = "NO_ERR";
    try {
      await p1;
    } catch (e) {
      err1 = e;
    }
    try {
      await p2;
    } catch (e) {
      err2 = e;
    }

    if (oracle.fatalErrors.length > 0) {
      throw oracle.fatalErrors[0]!;
    }
    if (!Object.is(err1, err2)) {
      oracle.fail(
        "ERROR_AGGREGATION_CONTRACT",
        "Shared shutdown Promises rejected with different error instances",
      );
    }
    if (expectedShutdownErrors.length === 0) {
      if (err1 !== "NO_ERR") {
        oracle.fail(
          "ERROR_AGGREGATION_CONTRACT",
          `shutdown() unexpectedly rejected: ${String(err1)}`,
        );
      }
    } else {
      if (err1 === "NO_ERR") {
        oracle.fail(
          "ERROR_AGGREGATION_CONTRACT",
          `shutdown() resolved despite ${expectedShutdownErrors.length} expected dispose error(s)`,
        );
      }
      assertDisposeFailedContract(
        err1,
        expectedShutdownErrors,
        oracle,
        telemetry,
        "shutdown()",
      );
    }

    oracle.clearStoppedState();

    const actualSlice = oracle.disposeTimeline.slice(timelineBefore);
    if (
      actualSlice.length !== expectedHookOrder.length ||
      actualSlice.some((v, idx) => v !== expectedHookOrder[idx])
    ) {
      oracle.fail(
        "DISPOSE_EXACT_ONCE_AND_ORDER",
        `shutdown() two-phase order mismatch:\nexpected: [${expectedHookOrder.join(", ")}]\nactual:   [${actualSlice.join(", ")}]`,
      );
    }

    // External ScopedMap must be completely empty after shutdown!
    if (oracle.registryInstance && oracle.registryInstance.size !== 0) {
      oracle.fail(
        "DISPOSE_EXACT_ONCE_AND_ORDER",
        `ScopedMap still had ${oracle.registryInstance.size} entries after shutdown()`,
      );
    }

    await flushPendingProbes();
  };

  // Initial invariant check in created phase
  assertAllInvariants(host, oracle, telemetry, pool.allServices);

  // Main random action loop
  for (let step = 0; step < stepBudget; step++) {
    telemetry.steps += 1;

    if (oracle.phase === "created") {
      const r = rng.next();
      if (profile === "boot_heavy") {
        if (r < 0.35) await actionBoot("valid");
        else if (r < 0.65) await actionBoot("preflight_fail");
        else if (r < 0.9) await actionBoot("exec_fail");
        else if (r < 0.95) await actionShutdown();
        else actionReadService();
      } else if (profile === "dynamic_heavy") {
        if (r < 0.85) await actionBoot("valid");
        else if (r < 0.92) await actionMountSingle();
        else await actionShutdown();
      } else {
        if (r < 0.52) await actionBoot("valid");
        else if (r < 0.67) await actionBoot("preflight_fail");
        else if (r < 0.79) await actionBoot("exec_fail");
        else if (r < 0.83) await actionStart();
        else if (r < 0.87) await actionMountSingle();
        else if (r < 0.91) await actionMountAll();
        else if (r < 0.94) await actionUnmount();
        else if (r < 0.97) actionReadService();
        else await actionShutdown();
      }
    } else if (oracle.phase === "booted") {
      const r = rng.next();
      if (r < 0.24) await actionStart();
      else if (r < 0.44) await actionMountSingle();
      else if (r < 0.6) await actionMountAll();
      else if (r < 0.74) await actionUnmount();
      else if (r < 0.84) actionReadService();
      else if (r < 0.9) actionProbeRevoked();
      else if (r < 0.94) await actionBoot("valid");
      else await actionShutdown();
    } else if (oracle.phase === "running") {
      const r = rng.next();
      if (r < 0.26) await actionMountSingle();
      else if (r < 0.44) await actionMountAll();
      else if (r < 0.62) await actionUnmount();
      else if (r < 0.74) actionReadService();
      else if (r < 0.82) actionProbeRevoked();
      else if (r < 0.87) await actionBoot("valid");
      else if (r < 0.92) await actionStart();
      else await actionShutdown();
    } else {
      // stopped: verify idempotency and phase rejection across remaining actions
      const r = rng.next();
      if (r < 0.2) await actionShutdown();
      else if (r < 0.36) await actionBoot("valid");
      else if (r < 0.5) await actionStart();
      else if (r < 0.62) await actionMountSingle();
      else if (r < 0.74) await actionMountAll();
      else if (r < 0.84) await actionUnmount();
      else if (r < 0.92) actionReadService();
      else actionProbeRevoked();
    }

    assertAllInvariants(host, oracle, telemetry, pool.allServices);

    // Stop early occasionally after spending a few post-stopped verification steps
    if (oracle.phase === "stopped" && step > 10 && rng.bool(0.35)) {
      break;
    }
  }

  // Always cleanly shut down remaining booted/running hosts at end of episode so full teardown is exercised!
  if (isActiveQuiescentPhase(oracle.phase)) {
    await actionShutdown();
    assertAllInvariants(host, oracle, telemetry, pool.allServices);
  }
}

/** Exercises all preflight boot failure classes and asserts zero factory side effects + stopped transition. */
async function executeBootPreflightFail(
  host: Host,
  oracle: HostOracle,
  rng: Rng,
  telemetry: RunTelemetry,
  pool: ServicePool,
  dummyDyn: DynamicPluginDefinition,
  nextId: () => number,
): Promise<void> {
  let factoryRan = false;
  const markFactory = () => {
    factoryRan = true;
  };

  const kind = rng.int(0, 10);
  let plugins: unknown;
  let expectedCode: ZeroErrorCode;

  switch (kind) {
    case 0:
      plugins = rng.pick([null, undefined, 123, "bad", {}]);
      expectedCode = "INVALID_ARGUMENT";
      break;
    case 1:
      plugins = [
        rng.pick([
          null,
          defineDynamicPlugin("dyn-in-boot", () => {}),
          defineStaticPlugin(" bad ", () => {}),
          defineStaticPlugin("", () => {}),
          defineStaticPlugin("bad-fn", null as unknown as () => void),
        ]),
      ];
      expectedCode = "INVALID_ARGUMENT";
      break;
    case 2: {
      const p = defineStaticPlugin("dup-ref", () => {});
      plugins = [p, p];
      expectedCode = "DUPLICATE_PLUGIN";
      break;
    }
    case 3:
      plugins = [
        defineStaticPlugin("dup-id", () => {}),
        defineStaticPlugin("dup-id", () => {}),
      ];
      expectedCode = "DUPLICATE_PLUGIN";
      break;
    case 4: {
      const svc = pool.publicServices[0]!;
      const sameId = pool.forgedSameIdServices[0]!;
      plugins = [
        defineStaticPlugin("p1", (boot) => {
          oracle.revokedContexts.push({ kind: "boot_register", ctx: boot });
          boot.provide(svc, { create: () => (markFactory(), 1) });
        }),
        defineStaticPlugin("p2", (boot) => {
          oracle.revokedContexts.push({ kind: "boot_register", ctx: boot });
          boot.provide(rng.bool(0.5) ? svc : sameId, {
            create: () => (markFactory(), 2),
          });
        }),
      ];
      expectedCode = "DUPLICATE_SERVICE";
      break;
    }
    case 5: {
      // Missing required dependency (either plain missing or same-id forged ref)
      const s0 = pool.publicServices[0]!;
      const missingDep = rng.bool(0.5)
        ? pool.unprovidedService
        : pool.forgedSameIdServices[0]!;
      const graphSpecs: GraphUnitSpec[] = [
        {
          unitId: "u0",
          kind: "provide",
          pluginId: "p1",
          service: s0,
          serviceId: s0.id,
          reqDeps: [],
          optDeps: [],
        },
        {
          unitId: "u1",
          kind: "run",
          pluginId: "p1",
          reqDeps: [missingDep],
          optDeps: [],
        },
      ];
      const kahn = verifyGraphWithKahn(graphSpecs);
      if (kahn.ok || kahn.code !== "MISSING_DEPENDENCY") {
        oracle.fail("PLANNER", "Kahn oracle disagreed on MISSING_DEPENDENCY");
      }
      plugins = [
        defineStaticPlugin("p1", (boot) => {
          oracle.revokedContexts.push({ kind: "boot_register", ctx: boot });
          boot.provide(s0, { create: () => (markFactory(), 1) });
          boot.run("missing-dep-run", {
            deps: { m: missingDep },
            execute: markFactory,
          });
        }),
      ];
      expectedCode = "MISSING_DEPENDENCY";
      break;
    }
    case 6: {
      // Cycle (self or 2-3 node cycle via deps/optDeps, optionally with non-cycle run prefix)
      const s0 = pool.publicServices[0]!;
      const s1 = pool.publicServices[1]!;
      const s2 = pool.publicServices[2]!;
      const cycleKind = rng.int(0, 2);
      let graphSpecs: GraphUnitSpec[];
      if (cycleKind === 0) {
        graphSpecs = [
          {
            unitId: "u0",
            kind: "provide",
            pluginId: "cyc",
            service: s0,
            serviceId: s0.id,
            reqDeps: [s0],
            optDeps: [],
          },
        ];
        plugins = [
          defineStaticPlugin("cyc", (boot) => {
            boot.provide(s0, {
              deps: { self: s0 },
              create: () => (markFactory(), 1),
            });
          }),
        ];
      } else if (cycleKind === 1) {
        graphSpecs = [
          {
            unitId: "u0",
            kind: "provide",
            pluginId: "cyc",
            service: s0,
            serviceId: s0.id,
            reqDeps: [],
            optDeps: [s0],
          },
        ];
        plugins = [
          defineStaticPlugin("cyc", (boot) => {
            boot.provide(s0, {
              optDeps: { self: s0 },
              create: () => (markFactory(), 1),
            });
          }),
        ];
      } else {
        graphSpecs = [
          {
            unitId: "run0",
            kind: "run",
            pluginId: "cyc",
            reqDeps: [s0],
            optDeps: [],
          },
          {
            unitId: "u0",
            kind: "provide",
            pluginId: "cyc",
            service: s0,
            serviceId: s0.id,
            reqDeps: [s1],
            optDeps: [],
          },
          {
            unitId: "u1",
            kind: "provide",
            pluginId: "cyc",
            service: s1,
            serviceId: s1.id,
            reqDeps: [],
            optDeps: [s2],
          },
          {
            unitId: "u2",
            kind: "provide",
            pluginId: "cyc",
            service: s2,
            serviceId: s2.id,
            reqDeps: [s0],
            optDeps: [],
          },
        ];
        plugins = [
          defineStaticPlugin("cyc", (boot) => {
            boot.run("cycle-entry", {
              deps: { entry: s0 },
              execute: markFactory,
            });
            boot.provide(s0, {
              deps: { b: s1 },
              create: () => (markFactory(), 1),
            });
            boot.provide(s1, {
              optDeps: { c: s2 },
              create: () => (markFactory(), 2),
            });
            boot.provide(s2, {
              deps: { a: s0 },
              create: () => (markFactory(), 3),
            });
          }),
        ];
      }
      const kahn = verifyGraphWithKahn(graphSpecs);
      if (kahn.ok || kahn.code !== "DEPENDENCY_CYCLE") {
        oracle.fail("PLANNER", "Kahn oracle disagreed on DEPENDENCY_CYCLE");
      }
      expectedCode = "DEPENDENCY_CYCLE";
      break;
    }
    case 7: {
      // Async / thenable register()
      plugins = [
        defineStaticPlugin(`async-reg-${nextId()}`, ((
          boot: BootRegisterContext,
        ) => {
          oracle.revokedContexts.push({ kind: "boot_register", ctx: boot });
          if (rng.bool(0.5)) {
            runHostMatrixProbe(
              host,
              oracle,
              telemetry,
              "boot_register",
              dummyDyn,
              pool.publicServices[0]!,
              [],
            );
          }
          boot.provide(pool.publicServices[0]!, {
            create: () => (markFactory(), 1),
          });
          return makeThenableReturn(rng, telemetry, () => {
            oracle.fail(
              "ERROR_AGGREGATION_CONTRACT",
              "Custom thenable.then() invoked on register() return",
            );
          });
        }) as unknown as (boot: BootRegisterContext) => void),
      ];
      expectedCode = "ASYNC_NOT_SUPPORTED";
      break;
    }
    case 8: {
      // Invalid provide/run spec inside register
      plugins = [
        defineStaticPlugin("bad-spec", (boot) => {
          oracle.revokedContexts.push({ kind: "boot_register", ctx: boot });
          const badSpecKind = rng.int(0, 3);
          if (badSpecKind === 0) {
            boot.provide(pool.publicServices[0]!, {
              deps: null as never,
              create: () => (markFactory(), 1),
            });
          } else if (badSpecKind === 1) {
            boot.provide(pool.publicServices[0]!, {
              optDeps: new Map() as never,
              create: () => (markFactory(), 1),
            });
          } else if (badSpecKind === 2) {
            boot.run("bad-spec-run", {} as never);
          } else {
            boot.provide(defineService("  bad "), {
              create: () => (markFactory(), 1),
            });
          }
        }),
      ];
      expectedCode = "INVALID_ARGUMENT";
      break;
    }
    case 9: {
      // Duplicate run name within the same static plugin
      plugins = [
        defineStaticPlugin("dup-run-plugin", (boot) => {
          oracle.revokedContexts.push({ kind: "boot_register", ctx: boot });
          boot.run("same-task", { execute: markFactory });
          boot.run("same-task", { execute: markFactory });
        }),
      ];
      expectedCode = "DUPLICATE_RUN";
      break;
    }
    default: {
      // Register throws raw custom error (preserved unwrapped!)
      const customErr = pickThrownValue(rng, "reg-throw", telemetry);
      const p = callAsyncNeverSyncThrow(
        () =>
          host.boot([
            defineStaticPlugin("reg-throws", (boot) => {
              oracle.revokedContexts.push({ kind: "boot_register", ctx: boot });
              boot.provide(pool.publicServices[0]!, {
                create: () => (markFactory(), 1),
              });
              throw customErr;
            }),
          ]),
        "boot(reg-throws)",
        oracle,
      );
      try {
        await p;
        oracle.fail("PHASE_MONOTONIC", "boot(reg-throws) resolved");
      } catch (err) {
        if (!Object.is(err, customErr)) {
          oracle.fail(
            "ERROR_AGGREGATION_CONTRACT",
            "boot(reg-throws) did not preserve exact thrown error",
          );
        }
      }
      if (factoryRan) {
        oracle.fail(
          "PHASE_MONOTONIC",
          "Preflight register failure executed factory",
        );
      }
      oracle.clearStoppedState();
      return;
    }
  }

  const bootP = callAsyncNeverSyncThrow(
    () => host.boot(plugins as readonly StaticPluginDefinition[]),
    `boot(preflight:${expectedCode})`,
    oracle,
  );
  try {
    await bootP;
    oracle.fail(
      "PHASE_MONOTONIC",
      `boot(preflight:${expectedCode}) unexpectedly resolved`,
    );
  } catch (err) {
    assertZeroError(
      err,
      expectedCode,
      oracle,
      telemetry,
      `boot(preflight:${expectedCode})`,
    );
  }
  if (factoryRan) {
    oracle.fail(
      "PHASE_MONOTONIC",
      `Preflight failure (${expectedCode}) still executed a factory`,
    );
  }
  oracle.clearStoppedState();
}

/** Generates a random acyclic static plugin graph and boots it (either clean or with mid-boot failure + rollback). */
async function executeBootGraph(
  host: Host,
  oracle: HostOracle,
  rng: Rng,
  telemetry: RunTelemetry,
  pool: ServicePool,
  dummyDyn: DynamicPluginDefinition,
  injectExecFailure: boolean,
  nextId: () => number,
): Promise<void> {
  // Occasionally boot empty static plugin list (when not injecting execution failure).
  if (!injectExecFailure && rng.bool(0.12)) {
    const p = callAsyncNeverSyncThrow(() => host.boot([]), "boot([])", oracle);
    await p;
    oracle.phase = "booted";
    return;
  }

  // Always include registryService as unit 0 (so dynamic tests have an external ScopedMap to verify atomicity).
  // Erase ScopedMap typing to ServiceDefinition<unknown> only inside the generic DAG builder.
  const registrySvcUnknown =
    pool.registrySvc as unknown as ServiceDefinition<unknown>;
  const provideCandidates: readonly ServiceDefinition<unknown>[] = [
    registrySvcUnknown,
    ...pool.publicServices.slice(0, rng.int(1, 5)),
    ...pool.privateServices.slice(0, rng.int(0, 2)),
  ];
  const runCount = rng.int(1, 3);
  const pluginCount = rng.int(1, 4);
  const pluginIds = Array.from({ length: pluginCount }, (_, i) => `st_${i}`);
  // Optionally add an empty static plugin to verify empty plugin id reservation!
  const includeEmptyStatic = rng.bool(0.35);
  if (includeEmptyStatic) {
    pluginIds.push("st_empty");
  }

  // Assign each unit a topological rank to guarantee a DAG, then shuffle registration order!
  interface BuiltUnit {
    readonly unitId: string;
    readonly kind: "provide" | "run";
    readonly pluginId: string;
    readonly service?: ServiceDefinition<unknown>;
    readonly reqEntries: readonly (readonly [
      string,
      ServiceDefinition<unknown>,
    ])[];
    readonly optEntries: readonly (readonly [
      string,
      ServiceDefinition<unknown>,
    ])[];
    readonly isAsync: boolean;
    readonly value: unknown;
    readonly hookCount: number;
    readonly dirtyDispose: boolean;
    readonly useNullProtoDeps: boolean;
  }

  const registryInstance = new ScopedMap<string, string>();
  const builtUnits: BuiltUnit[] = [];
  const priorProviders: ServiceDefinition<unknown>[] = [];

  for (let i = 0; i < provideCandidates.length; i++) {
    const svc = provideCandidates[i]!;
    const pluginId =
      i === 0 ? pluginIds[0]! : pluginIds[rng.int(0, pluginCount - 1)]!;
    const reqEntries: [string, ServiceDefinition<unknown>][] = [];
    const optEntries: [string, ServiceDefinition<unknown>][] = [];

    for (const prev of priorProviders) {
      if (rng.bool(0.35)) {
        const key =
          reqEntries.length === 0 && rng.bool(0.12)
            ? "__proto__"
            : `d_${reqEntries.length}`;
        if (key === "__proto__") {
          bumpCounter(telemetry.adversarialFeatures, "proto_dep_key");
        }
        reqEntries.push([key, prev]);
        // Occasionally add a duplicate alias edge + overlapping key across optDeps!
        if (rng.bool(0.18)) {
          bumpCounter(telemetry.adversarialFeatures, "duplicate_edge_alias");
          reqEntries.push([`alias_${reqEntries.length}`, prev]);
          optEntries.push([key, prev]);
        }
      } else if (rng.bool(0.25)) {
        optEntries.push([`o_${optEntries.length}`, prev]);
      }
    }
    // Inject unregistered & forged-same-id optDeps to verify private isolation!
    if (rng.bool(0.4)) {
      optEntries.push(["unprov", pool.unprovidedService]);
    }
    if (rng.bool(0.35)) {
      optEntries.push(["forged", rng.pick(pool.forgedSameIdServices)]);
    }

    const value =
      svc === registrySvcUnknown
        ? registryInstance
        : pickServiceValue(rng, svc.id, telemetry);

    const useNullProtoDeps = rng.bool(0.15);
    if (useNullProtoDeps) {
      bumpCounter(telemetry.adversarialFeatures, "null_proto_deps");
    }

    builtUnits.push({
      unitId: `P:${svc.id}`,
      kind: "provide",
      pluginId,
      service: svc,
      reqEntries,
      optEntries,
      isAsync: rng.bool(0.45),
      value,
      hookCount: rng.int(0, 2),
      dirtyDispose: rng.bool(0.2),
      useNullProtoDeps,
    });
    priorProviders.push(svc);
  }

  for (let r = 0; r < runCount; r++) {
    const pluginId = pluginIds[rng.int(0, pluginCount - 1)]!;
    const reqEntries: [string, ServiceDefinition<unknown>][] = [];
    const optEntries: [string, ServiceDefinition<unknown>][] = [];
    // First boot.run registers a static key into registryService to test static+dynamic shared DisposeScope!
    if (r === 0) {
      reqEntries.push(["registry", registrySvcUnknown]);
    }
    for (const prev of priorProviders) {
      if (prev === registrySvcUnknown && r === 0) continue;
      if (rng.bool(0.3)) reqEntries.push([`d_${reqEntries.length}`, prev]);
      else if (rng.bool(0.2)) optEntries.push([`o_${optEntries.length}`, prev]);
    }
    builtUnits.push({
      unitId: `R:${pluginId}:${r}`,
      kind: "run",
      pluginId,
      reqEntries,
      optEntries,
      isAsync: rng.bool(0.45),
      value: undefined,
      hookCount: rng.int(0, 2),
      dirtyDispose: rng.bool(0.2),
      useNullProtoDeps: false,
    });
  }

  // Independently verify our generated graph is a valid DAG using Kahn's algorithm!
  const graphSpecs: GraphUnitSpec[] = builtUnits.map((u) => ({
    unitId: u.unitId,
    kind: u.kind,
    pluginId: u.pluginId,
    service: u.service,
    serviceId: u.service?.id,
    reqDeps: u.reqEntries.map(([, s]) => s),
    optDeps: u.optEntries.map(([, s]) => s),
  }));
  const kahnRes = verifyGraphWithKahn(graphSpecs);
  if (!kahnRes.ok) {
    oracle.fail(
      "PLANNER",
      `Generated DAG failed Kahn check unexpectedly: ${kahnRes.code}`,
    );
  }

  // Record dependency graph edges in oracle for independent reverse-topo disposal check!
  const providerUnitByService = new Map<AnyServiceDefinition, string>();
  for (const u of builtUnits) {
    if (u.kind === "provide" && u.service) {
      providerUnitByService.set(u.service, u.unitId);
    }
  }
  for (const u of builtUnits) {
    const upSet = new Set<string>();
    for (const [, s] of [...u.reqEntries, ...u.optEntries]) {
      const upId = providerUnitByService.get(s);
      if (upId) {
        upSet.add(upId);
        let depSet = oracle.staticUnitDependents.get(upId);
        if (!depSet) {
          depSet = new Set();
          oracle.staticUnitDependents.set(upId, depSet);
        }
        depSet.add(u.unitId);
      }
    }
    oracle.staticUnitDeps.set(u.unitId, upSet);
  }

  // Decide failure injection at execution index k (in runtime topological order!)
  const failAtExecIndex = injectExecFailure
    ? rng.int(0, builtUnits.length - 1)
    : -1;
  const failKind = injectExecFailure
    ? rng.pick<"throw" | "undef_provide" | "bad_hook">([
        "throw",
        "undef_provide",
        "bad_hook",
      ])
    : "none";
  let actualPrimaryFailure: ExpectedErrorMatcher | undefined;
  const expectedRollbackErrorsInRegOrder: ExpectedErrorMatcher[] = [];

  let activeUnitId: string | null = null;
  let executedCount = 0;
  const producedValues = new Map<AnyServiceDefinition, unknown>();
  const microtaskRevokeChecks: Promise<void>[] = [];

  // Group shuffled units into plugins
  const shuffledUnits = rng.shuffle(builtUnits);
  const unitsByPlugin = new Map<string, BuiltUnit[]>();
  for (const id of pluginIds) unitsByPlugin.set(id, []);
  for (const u of shuffledUnits) unitsByPlugin.get(u.pluginId)!.push(u);

  const makeDepsBag = (
    entries: readonly (readonly [string, ServiceDefinition<unknown>])[],
    useNullProto: boolean,
  ): Record<string, ServiceDefinition<unknown>> | undefined => {
    if (entries.length === 0) {
      // Occasionally pass explicit empty {} to cover empty plain object snapshot branch!
      return rng.bool(0.35) ? {} : undefined;
    }
    const bag: Record<string, ServiceDefinition<unknown>> = useNullProto
      ? (Object.create(null) as Record<string, ServiceDefinition<unknown>>)
      : {};
    for (const [k, s] of entries) {
      Object.defineProperty(bag, k, {
        value: s,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return bag;
  };

  const staticPlugins: StaticPluginDefinition[] = pluginIds.map((pluginId) =>
    defineStaticPlugin(pluginId, (boot) => {
      if (!Object.isFrozen(boot)) {
        oracle.fail("PHASE_MONOTONIC", "BootRegisterContext is not frozen");
      }
      oracle.revokedContexts.push({ kind: "boot_register", ctx: boot });
      if (rng.bool(0.25)) {
        runHostMatrixProbe(
          host,
          oracle,
          telemetry,
          "boot_register",
          dummyDyn,
          pool.publicServices[0]!,
          [],
        );
      }

      for (const u of unitsByPlugin.get(pluginId)!) {
        const depsBag = makeDepsBag(u.reqEntries, u.useNullProtoDeps);
        const optDepsBag = makeDepsBag(u.optEntries, u.useNullProtoDeps);

        const runUnitBody = (ctx: BootContext<unknown, unknown>): unknown => {
          // Strict serial execution invariant!
          if (activeUnitId !== null) {
            oracle.fail(
              "PHASE_MONOTONIC",
              `Static unit "${u.unitId}" overlapped with still-running "${activeUnitId}"`,
            );
          }
          activeUnitId = u.unitId;
          const myExecIndex = executedCount++;
          oracle.staticUnitStarted.add(u.unitId);
          oracle.revokedContexts.push({ kind: "boot_unit", ctx });

          if (
            !Object.isFrozen(ctx) ||
            !Object.isFrozen(ctx.deps) ||
            !Object.isFrozen(ctx.optDeps)
          ) {
            oracle.fail(
              "BINDINGS_EXACT_AND_GATED",
              `BootContext or deps/optDeps not frozen for "${u.unitId}"`,
            );
          }

          // Topological execution & exact value check!
          const depsRecord = ctx.deps as Record<string, unknown>;
          for (const [k, s] of u.reqEntries) {
            if (!producedValues.has(s)) {
              oracle.fail(
                "PLANNER",
                `Unit "${u.unitId}" started BEFORE required upstream "${s.id}"`,
              );
            }
            const actualVal = Object.getOwnPropertyDescriptor(
              depsRecord,
              k,
            )?.value;
            if (!Object.is(actualVal, producedValues.get(s))) {
              oracle.fail(
                "BINDINGS_EXACT_AND_GATED",
                `Unit "${u.unitId}" ctx.deps.${k} value mismatch`,
              );
            }
          }
          const optRecord = ctx.optDeps as Record<string, unknown>;
          for (const [k, s] of u.optEntries) {
            if (!Object.hasOwn(optRecord, k)) {
              oracle.fail(
                "BINDINGS_EXACT_AND_GATED",
                `Unit "${u.unitId}" ctx.optDeps missing own key "${k}"`,
              );
            }
            const actualVal = Object.getOwnPropertyDescriptor(
              optRecord,
              k,
            )?.value;
            if (providerUnitByService.has(s)) {
              if (!producedValues.has(s)) {
                oracle.fail(
                  "PLANNER",
                  `Unit "${u.unitId}" started BEFORE registered optDep "${s.id}"`,
                );
              }
              if (!Object.is(actualVal, producedValues.get(s))) {
                oracle.fail(
                  "BINDINGS_EXACT_AND_GATED",
                  `Unit "${u.unitId}" ctx.optDeps.${k} value mismatch`,
                );
              }
            } else if (actualVal !== undefined) {
              oracle.fail(
                "BINDINGS_EXACT_AND_GATED",
                `Unregistered/forged optDep "${k}" leaked value in "${u.unitId}"`,
              );
            }
          }

          // Optional in-unit matrix probe
          if (rng.bool(0.2)) {
            runHostMatrixProbe(
              host,
              oracle,
              telemetry,
              "boot_unit",
              dummyDyn,
              pool.publicServices[0]!,
              [],
            );
          }

          // Static boot.run[0] registers a static key into registryService via DisposeScope
          if (u.kind === "run" && u.reqEntries[0]?.[0] === "registry") {
            const reg = (ctx.deps as { registry: ScopedMap<string, string> })
              .registry;
            reg.register(ctx, `static_key_${u.unitId}`, "static");
          }

          // Register tracked static onDispose hooks (including duplicate refs and revoked-ctx attacks)
          const willFailHere = myExecIndex === failAtExecIndex;
          for (let h = 0; h < u.hookCount; h++) {
            const hookId = `st:${u.unitId}:h${nextId()}`;
            const duplicateCount = rng.bool(0.18) ? 2 : 1;
            if (duplicateCount > 1) {
              bumpCounter(
                telemetry.adversarialFeatures,
                "duplicate_static_hook_ref",
              );
            }
            const hookIsAsync = rng.bool(0.45);
            const dirtyMode =
              u.dirtyDispose && (injectExecFailure || rng.bool(0.5))
                ? rng.bool(0.8)
                  ? "throw"
                  : "revoked_ctx"
                : "ok";
            if (dirtyMode === "revoked_ctx") {
              bumpCounter(
                telemetry.adversarialFeatures,
                "revoked_boot_ctx_in_dispose",
              );
            }
            const hookErrVal =
              dirtyMode === "throw"
                ? pickThrownValue(rng, hookId, telemetry)
                : undefined;
            const probeInHook = rng.bool(0.25);

            oracle.registerHook({
              hookId,
              kind: "static",
              ownerId: u.pluginId,
              unitId: u.unitId,
              expectedRuns: duplicateCount,
            });
            for (let d = 0; d < duplicateCount; d++) {
              if (dirtyMode === "throw") {
                const matcher: ExpectedErrorMatcher = {
                  kind: "exact",
                  value: hookErrVal,
                };
                expectedRollbackErrorsInRegOrder.push(matcher);
                oracle.staticDisposeErrorsInRegOrder.push(matcher);
              } else if (dirtyMode === "revoked_ctx") {
                const matcher: ExpectedErrorMatcher = {
                  kind: "zeroCode",
                  code: "CONTEXT_REVOKED",
                };
                expectedRollbackErrorsInRegOrder.push(matcher);
                oracle.staticDisposeErrorsInRegOrder.push(matcher);
              }
            }

            const staticHookFn = () => {
              oracle.recordHookExecuted(hookId);
              if (probeInHook) {
                runHostMatrixProbe(
                  host,
                  oracle,
                  telemetry,
                  oracle.phase === "shutting_down"
                    ? "shutdown_phase2"
                    : "boot_rollback",
                  dummyDyn,
                  pool.publicServices[0]!,
                  [],
                );
              }
              if (dirtyMode === "revoked_ctx") {
                ctx.onDispose(() => {});
              }
              if (hookIsAsync) {
                return Promise.resolve().then(() => {
                  if (dirtyMode === "throw") throw hookErrVal;
                });
              }
              if (dirtyMode === "throw") throw hookErrVal;
            };

            for (let d = 0; d < duplicateCount; d++) {
              ctx.onDispose(staticHookFn);
            }
          }

          // Register random onStart and onStop hooks (including passive drain units with 0 onStart) on clean boot graphs.
          if (!injectExecFailure) {
            const startCount = rng.bool(0.45) ? rng.int(1, 2) : 0;
            for (let s = 0; s < startCount; s++) {
              const sId = `st-start:${u.unitId}:h${s}:${nextId()}`;
              const sAsync = rng.bool(0.35);
              oracle.staticStartHookExpectedOrder.push(sId);
              ctx.onStart(async () => {
                if (sAsync) await Promise.resolve();
                oracle.staticStartTimeline.push(sId);
              });
            }
            const stopCount = rng.bool(0.45) ? rng.int(1, 2) : 0;
            for (let s = 0; s < stopCount; s++) {
              const stopId = `st-stop:${u.unitId}:h${s}:${nextId()}`;
              const stopAsync = rng.bool(0.35);
              const stopThrows = rng.bool(0.15);
              const stopErrVal = stopThrows
                ? pickThrownValue(rng, `stop:${u.unitId}`, telemetry)
                : undefined;
              oracle.registerHook({
                hookId: stopId,
                kind: "stop",
                ownerId: u.pluginId,
                unitId: u.unitId,
                expectedRuns: 1,
              });
              if (stopThrows) {
                oracle.staticStopErrorsInRegOrder.push({
                  kind: "exact",
                  value: stopErrVal,
                });
              }
              ctx.onStop(async () => {
                oracle.recordHookExecuted(stopId);
                if (stopAsync) await Promise.resolve();
                if (stopThrows) throw stopErrVal;
              });
            }
          }

          // Sync microtask revocation check (verifies commit a8f97a3 permanently!)
          if (!u.isAsync && rng.bool(0.35)) {
            bumpCounter(telemetry.adversarialFeatures, "sync_microtask_revoke");
            const check = new Promise<void>((resolve, reject) => {
              queueMicrotask(() => {
                try {
                  ctx.onDispose(() => {});
                  reject(
                    new Error(
                      `[Seed ${oracle.seed}] Sync unit "${u.unitId}" escaped BootContext revocation in microtask!`,
                    ),
                  );
                } catch (err) {
                  try {
                    assertZeroError(
                      err,
                      "CONTEXT_REVOKED",
                      oracle,
                      telemetry,
                      "sync_microtask_revoke",
                    );
                    resolve();
                  } catch (e) {
                    reject(e);
                  }
                }
              });
            });
            microtaskRevokeChecks.push(check);
          }

          const finish = (): unknown => {
            activeUnitId = null;
            if (willFailHere) {
              if (failKind === "undef_provide" && u.kind === "provide") {
                actualPrimaryFailure = {
                  kind: "zeroCode",
                  code: "INVALID_SERVICE_VALUE",
                };
                return undefined;
              }
              if (failKind === "bad_hook") {
                actualPrimaryFailure = {
                  kind: "zeroCode",
                  code: "INVALID_ARGUMENT",
                };
                ctx.onDispose(123 as unknown as () => void);
              }
              const boom = pickThrownValue(rng, `boot:${u.unitId}`, telemetry);
              actualPrimaryFailure = { kind: "exact", value: boom };
              throw boom;
            }
            if (u.kind === "provide" && u.service) {
              producedValues.set(u.service, u.value);
              return u.value;
            }
            return rng.bool(0.5) ? undefined : 42; // boot.run ignores return value
          };

          if (u.isAsync) {
            if (rng.bool(0.2)) {
              // Return a custom thenable instead of a native Promise!
              bumpCounter(
                telemetry.adversarialFeatures,
                "static_custom_thenable",
              );
              return {
                // oxlint-disable-next-line unicorn/no-thenable -- testing custom thenable in static create/execute
                then(
                  resolve: (v: unknown) => void,
                  reject: (e: unknown) => void,
                ) {
                  queueMicrotask(() => {
                    try {
                      resolve(finish());
                    } catch (e) {
                      reject(e);
                    }
                  });
                },
              };
            }
            return Promise.resolve().then(() => finish());
          }
          return finish();
        };

        if (u.kind === "provide") {
          boot.provide(u.service!, {
            ...(depsBag !== undefined ? { deps: depsBag } : {}),
            ...(optDepsBag !== undefined ? { optDeps: optDepsBag } : {}),
            create: runUnitBody,
          });
          // Occasionally test caught-and-recovered duplicate/invalid boot.provide without corrupting state!
          if (rng.bool(0.15)) {
            bumpCounter(
              telemetry.adversarialFeatures,
              "caught_dup_provide_recovery",
            );
            try {
              boot.provide(u.service!, { create: () => "hijack" });
              oracle.fail(
                "ID_SPACE_CONSISTENCY",
                "Duplicate boot.provide did not throw",
              );
            } catch (err) {
              assertZeroError(
                err,
                "DUPLICATE_SERVICE",
                oracle,
                telemetry,
                "caught_dup_provide",
              );
            }
            try {
              boot.run("bad-run-spec", {} as never);
              oracle.fail("PLANNER", "Invalid boot.run did not throw");
            } catch (err) {
              assertZeroError(
                err,
                "INVALID_ARGUMENT",
                oracle,
                telemetry,
                "caught_bad_run",
              );
            }
          }
        } else {
          boot.run(u.unitId, {
            ...(depsBag !== undefined ? { deps: depsBag } : {}),
            ...(optDepsBag !== undefined ? { optDeps: optDepsBag } : {}),
            execute: runUnitBody as (
              ctx: BootContext<unknown, unknown>,
            ) => void | Promise<void>,
          });
        }

        // Mutate original deps bags after registration to verify snapshotting!
        if (depsBag && u.reqEntries.length > 0 && rng.bool(0.4)) {
          bumpCounter(telemetry.adversarialFeatures, "post_reg_deps_mutation");
          depsBag[u.reqEntries[0]![0]] = pool.unprovidedService;
        }
      }
    }),
  );

  // Also test caller-array mutation resilience!
  const bootInput = [...staticPlugins];
  const timelineBefore = oracle.disposeTimeline.length;
  oracle.phase = "booting";
  const bootP = callAsyncNeverSyncThrow(
    () => host.boot(bootInput),
    "boot(graph)",
    oracle,
  );
  bootInput.length = 0;

  if (!injectExecFailure) {
    await bootP;
    await Promise.all(microtaskRevokeChecks);
    for (const id of pluginIds) oracle.staticPluginIds.add(id);
    for (const u of builtUnits) {
      if (u.kind === "provide" && u.service) {
        oracle.bindings.set(u.service, {
          service: u.service,
          serviceId: u.service.id,
          pluginId: u.pluginId,
          value: u.value,
        });
      }
    }
    oracle.registryService = pool.registrySvc;
    oracle.registryInstance = registryInstance;
    oracle.phase = "booted";
    return;
  }

  // Expect failure + strict reverse-topo LIFO rollback!
  try {
    await bootP;
    oracle.fail("PHASE_MONOTONIC", "Expected failing boot() to reject");
  } catch (caught) {
    if (oracle.fatalErrors.length > 0) {
      throw oracle.fatalErrors[0]!;
    }
    const expectedOrder: string[] = [];
    for (let i = oracle.staticHookStack.length - 1; i >= 0; i--) {
      const hId = oracle.staticHookStack[i]!;
      const meta = oracle.hooksById.get(hId)!;
      for (let d = 0; d < meta.expectedRuns; d++) {
        expectedOrder.push(hId);
      }
    }
    oracle.markHooksExpectedDisposed(oracle.staticHookStack);

    const actualSlice = oracle.disposeTimeline.slice(timelineBefore);
    if (
      actualSlice.length !== expectedOrder.length ||
      actualSlice.some((v, idx) => v !== expectedOrder[idx])
    ) {
      oracle.fail(
        "DISPOSE_EXACT_ONCE_AND_ORDER",
        `boot() rollback order mismatch:\nexpected: [${expectedOrder.join(", ")}]\nactual:   [${actualSlice.join(", ")}]`,
      );
    }

    const expectedRollbackErrorsLifo = [
      ...expectedRollbackErrorsInRegOrder,
    ].reverse();
    assertRollbackErrorContract(
      caught,
      actualPrimaryFailure!,
      expectedRollbackErrorsLifo,
      oracle,
      telemetry,
      "boot()",
    );
  }

  await Promise.all(microtaskRevokeChecks);

  // ScopedMap must be completely empty after failed boot rollback!
  if (registryInstance.size !== 0) {
    oracle.fail(
      "DISPOSE_EXACT_ONCE_AND_ORDER",
      `ScopedMap retained ${registryInstance.size} entries after failed boot() rollback`,
    );
  }
  oracle.clearStoppedState();
}

/**
 * Deterministic concurrent async state-machine scenario:
 * Suspends boot(), boot() rollback, and shutdown() on Deferred gates while hammering
 * all 9 Host methods from outside in randomized orders.
 */
export async function runConcurrentAsyncEpisode(
  seed: number,
  telemetry: RunTelemetry,
): Promise<void> {
  telemetry.runs += 1;
  const rng = createRng(seed);
  const host = createHost();
  const oracle = new HostOracle(seed);
  const pool = createServicePool(seed);
  const dummyDyn = defineDynamicPlugin(`conc_dummy_${seed}`, () => {});

  const failBoot = rng.bool(0.35);
  const interruptStart = !failBoot && rng.bool(0.5);
  const gate1: Deferred = createDeferred();
  const gate2: Deferred = createDeferred();
  const startGate: Deferred = createDeferred();
  const stopGate: Deferred = createDeferred();
  const rollbackGate: Deferred = createDeferred();
  const shutdownGate: Deferred = createDeferred();

  const svcA = pool.publicServices[0]!;
  const svcB = pool.publicServices[1]!;

  let rollbackHookStarted = false;
  let startHookEntered = false;
  let stopHookEntered = false;
  let shutdownHookStarted = false;
  const bootFailErr = pickThrownValue(rng, "conc-boot-fail", telemetry);
  const disposeErr = rng.bool(0.4)
    ? pickThrownValue(rng, "conc-dispose-fail", telemetry)
    : undefined;

  const p = defineStaticPlugin("conc_static", (boot) => {
    boot.provide(svcA, {
      create: async (ctx) => {
        oracle.revokedContexts.push({ kind: "boot_unit", ctx });
        oracle.registerHook({
          hookId: "conc:a:stop",
          kind: "stop",
          ownerId: "conc_static",
          unitId: "A",
          expectedRuns: 1,
        });
        oracle.registerHook({
          hookId: "conc:a:h0",
          kind: "static",
          ownerId: "conc_static",
          unitId: "A",
          expectedRuns: 1,
        });
        ctx.onStart(async () => {
          startHookEntered = true;
          await startGate.promise;
        });
        ctx.onStop(async () => {
          stopHookEntered = true;
          oracle.recordHookExecuted("conc:a:stop");
          runHostMatrixProbe(
            host,
            oracle,
            telemetry,
            "shutdown_stop",
            dummyDyn,
            svcA,
            oracle.mounted.map((m) => m.plugin),
          );
          await stopGate.promise;
        });
        ctx.onDispose(async () => {
          oracle.recordHookExecuted("conc:a:h0");
          if (failBoot) {
            rollbackHookStarted = true;
            await rollbackGate.promise;
          } else {
            shutdownHookStarted = true;
            await shutdownGate.promise;
            if (disposeErr !== undefined) throw disposeErr;
          }
        });
        await gate1.promise;
        return "valA";
      },
    });
    boot.provide(svcB, {
      deps: { a: svcA },
      create: async (ctx) => {
        oracle.revokedContexts.push({ kind: "boot_unit", ctx });
        await gate2.promise;
        if (failBoot) {
          throw bootFailErr;
        }
        return "valB";
      },
    });
  });

  // 1. Start boot -> suspended on gate1
  oracle.phase = "booting";
  const bootPromise = callAsyncNeverSyncThrow(
    () => host.boot([p]),
    "conc:boot()",
    oracle,
  );
  await flushMicrotasks();

  // Hammer all 9 methods from outside while booting!
  runHostMatrixProbe(
    host,
    oracle,
    telemetry,
    "concurrent_boot",
    dummyDyn,
    svcA,
    [],
  );

  // Release gate1 -> now suspended on gate2
  gate1.resolve();
  await flushMicrotasks();
  runHostMatrixProbe(
    host,
    oracle,
    telemetry,
    "concurrent_boot",
    dummyDyn,
    svcA,
    [],
  );

  // Release gate2
  gate2.resolve();

  if (failBoot) {
    await flushMicrotasks();
    if (!rollbackHookStarted) {
      oracle.fail("PHASE_MONOTONIC", "Expected async boot rollback to start");
    }
    // Hammer all 9 methods from outside while suspended inside boot() async rollback!
    runHostMatrixProbe(
      host,
      oracle,
      telemetry,
      "concurrent_boot_rollback",
      dummyDyn,
      svcA,
      [],
    );
    rollbackGate.resolve();
    try {
      await bootPromise;
      oracle.fail("PHASE_MONOTONIC", "Expected failing concurrent boot reject");
    } catch (err) {
      if (!Object.is(err, bootFailErr)) {
        oracle.fail(
          "ERROR_AGGREGATION_CONTRACT",
          "Concurrent boot failure did not preserve primary error",
        );
      }
    }
    oracle.markHooksExpectedDisposed(["conc:a:h0"]);
    oracle.clearStoppedState();
    await Promise.all(oracle.pendingProbeAssertions.splice(0));
    assertAllInvariants(host, oracle, telemetry, pool.allServices);
    return;
  }

  // Boot succeeds -> mount dynamic plugin -> enter start() suspended on startGate!
  await bootPromise;
  await Promise.all(oracle.pendingProbeAssertions.splice(0));
  oracle.phase = "booted";
  oracle.staticPluginIds.add("conc_static");
  oracle.bindings.set(svcA, {
    service: svcA,
    serviceId: svcA.id,
    pluginId: "conc_static",
    value: "valA",
  });
  oracle.bindings.set(svcB, {
    service: svcB,
    serviceId: svcB.id,
    pluginId: "conc_static",
    value: "valB",
  });
  assertAllInvariants(host, oracle, telemetry, pool.allServices);

  // Mount a dynamic plugin that also probes shutdown inside Stage 2 (dynamic unmount)
  const d1 = defineDynamicPlugin("conc_d1", (ctx) => {
    oracle.registerHook({
      hookId: "conc:d1:h0",
      kind: "dynamic",
      ownerId: "conc_d1",
      expectedRuns: 1,
    });
    ctx.onDispose(() => {
      oracle.recordHookExecuted("conc:d1:h0");
      runHostMatrixProbe(
        host,
        oracle,
        telemetry,
        "shutdown_phase1",
        dummyDyn,
        svcA,
        [],
      );
    });
  });
  host.mount(d1);
  oracle.mounted.push({
    plugin: d1,
    id: "conc_d1",
    hookIds: ["conc:d1:h0"],
    expectedDisposeErrors: [],
    mutableRef: false,
  });

  // Start host -> suspended on startGate in "starting"
  oracle.phase = "starting";
  const startP = callAsyncNeverSyncThrow(
    () => host.start(),
    "conc:start()",
    oracle,
  );
  await flushMicrotasks();
  if (!startHookEntered) {
    oracle.fail("PHASE_MONOTONIC", "Expected async onStart hook to enter");
  }
  runHostMatrixProbe(
    host,
    oracle,
    telemetry,
    "concurrent_start",
    dummyDyn,
    svcA,
    [d1],
  );

  let s1: Promise<void>;
  let s2: Promise<void>;
  if (interruptStart) {
    // Interrupt starting with host.shutdown()!
    oracle.phase = "shutting_down";
    s1 = callAsyncNeverSyncThrow(
      () => host.shutdown(),
      "conc:shutdown(starting)#1",
      oracle,
    );
    oracle.inFlightShutdownPromise = s1;
    s2 = host.shutdown();
    if (s2 !== s1) {
      oracle.fail(
        "PHASE_MONOTONIC",
        "Concurrent shutdown() during starting interruption did not share Promise",
      );
    }
    startGate.resolve();
  } else {
    startGate.resolve();
    await startP;
    await Promise.all(oracle.pendingProbeAssertions.splice(0));
    oracle.phase = "running";
    assertAllInvariants(host, oracle, telemetry, pool.allServices);

    oracle.phase = "shutting_down";
    s1 = callAsyncNeverSyncThrow(
      () => host.shutdown(),
      "conc:shutdown(running)#1",
      oracle,
    );
    oracle.inFlightShutdownPromise = s1;
    s2 = host.shutdown();
    if (s2 !== s1) {
      oracle.fail(
        "PHASE_MONOTONIC",
        "Concurrent external shutdown() during running did not share Promise",
      );
    }
  }

  // Wait for Stage 1 (onStop) to enter and suspend on stopGate
  await flushMicrotasks(6);
  if (!stopHookEntered) {
    oracle.fail("PHASE_MONOTONIC", "Expected static onStop hook to enter");
  }
  stopGate.resolve();

  await flushMicrotasks(6);
  if (!shutdownHookStarted) {
    oracle.fail("PHASE_MONOTONIC", "Expected static shutdown hook to start");
  }

  // External concurrent probes while Stage 3 is suspended!
  runHostMatrixProbe(
    host,
    oracle,
    telemetry,
    "concurrent_shutdown",
    dummyDyn,
    svcA,
    [],
  );
  const s3 = host.shutdown();
  if (s3 !== s1) {
    oracle.fail(
      "PHASE_MONOTONIC",
      "Concurrent external shutdown() during Stage 3 did not share Promise",
    );
  }

  // Release shutdownGate -> verify all Promises settle identically
  const startCheck = interruptStart
    ? startP.then(
        () => {
          oracle.fail(
            "PHASE_MONOTONIC",
            "Interrupted start() unexpectedly resolved",
          );
        },
        (err) => {
          assertZeroError(
            err,
            "START_ABORTED",
            oracle,
            telemetry,
            "conc:start(interrupted)",
          );
        },
      )
    : Promise.resolve();
  shutdownGate.resolve();
  if (disposeErr !== undefined) {
    const caught = await Promise.all([
      s1.catch((e: unknown) => e),
      s2.catch((e: unknown) => e),
      s3.catch((e: unknown) => e),
    ]);
    const [e1, e2, e3] = caught;
    if (!Object.is(e1, e2) || !Object.is(e1, e3)) {
      oracle.fail(
        "ERROR_AGGREGATION_CONTRACT",
        "Concurrent shutdown rejections diverged",
      );
    }
    assertDisposeFailedContract(
      e1,
      [{ kind: "exact", value: disposeErr }],
      oracle,
      telemetry,
      "conc:shutdown()",
    );
  } else {
    await Promise.all([s1, s2, s3]);
  }
  await startCheck;

  oracle.markHooksExpectedDisposed(["conc:a:stop", "conc:d1:h0", "conc:a:h0"]);
  oracle.clearStoppedState();
  await Promise.all(oracle.pendingProbeAssertions.splice(0));
  assertAllInvariants(host, oracle, telemetry, pool.allServices);

  // Post-stopped idempotent shutdown resolves even after previous DISPOSE_FAILED!
  await host.shutdown();
  assertAllInvariants(host, oracle, telemetry, pool.allServices);
}

/**
 * Targeted state-machine edge timing & hostile lifecycle transitions:
 * - Concurrent double-boot (async & pure-sync)
 * - All-sync-throwing static onDispose hooks in shutdown()
 * - Empty staticHooks concurrent shutdown()
 * - Static create() returning an object whose `.then` getter throws
 * - Full mutable unfrozen dynamic plugin id-mutation & corruption attack lifecycle
 */
export async function runEdgeTimingEpisode(
  seed: number,
  telemetry: RunTelemetry,
): Promise<void> {
  telemetry.runs += 1;
  const rng = createRng(seed);
  const oracle = new HostOracle(seed);
  const scenario = seed % 8;

  if (scenario === 0) {
    // 1. Concurrent double-boot on pure-sync & async hosts without corrupting first boot
    const host = createHost();
    const svc = defineService<string>(`edge${seed}:s`);
    const isAsync = rng.bool(0.5);
    const gate = createDeferred();
    const p1 = callAsyncNeverSyncThrow(
      () =>
        host.boot([
          defineStaticPlugin("p1", (boot) => {
            boot.provide(svc, {
              create: isAsync
                ? async () => {
                    await gate.promise;
                    return "ok";
                  }
                : () => "ok",
            });
          }),
        ]),
      "edge:boot#1",
      oracle,
    );
    const p2 = callAsyncNeverSyncThrow(
      () => host.boot([defineStaticPlugin("p2", () => {})]),
      "edge:boot#2",
      oracle,
    );
    try {
      await p2;
      oracle.fail("PHASE_MONOTONIC", "Second concurrent boot() resolved");
    } catch (err) {
      assertZeroError(err, "INVALID_PHASE", oracle, telemetry, "edge:boot#2");
    }
    if (isAsync) {
      gate.resolve();
    }
    await p1;
    if (host.phase() !== "booted" || host.use(svc) !== "ok") {
      oracle.fail(
        "PHASE_MONOTONIC",
        "First boot corrupted by rejected second boot",
      );
    }
    await host.shutdown();
    return;
  }

  if (scenario === 1) {
    // 2. All-sync-throwing static onDispose hooks in shutdown() -> still synchronously shutting_down
    const host = createHost();
    const err1 = pickThrownValue(rng, "all-sync-1", telemetry);
    const err2 = pickThrownValue(rng, "all-sync-2", telemetry);
    await host.boot([
      defineStaticPlugin("sync-throwers", (boot) => {
        boot.run("sync-throwers-run", {
          execute: (ctx) => {
            ctx.onDispose(() => {
              throw err1;
            });
            ctx.onDispose(() => {
              throw err2;
            });
          },
        });
      }),
    ]);
    const s1 = callAsyncNeverSyncThrow(
      () => host.shutdown(),
      "edge:all-sync-shutdown#1",
      oracle,
    );
    if (host.phase() !== "shutting_down") {
      oracle.fail(
        "PHASE_MONOTONIC",
        `Expected shutting_down synchronously even when all static hooks throw synchronously, got "${host.phase()}"`,
      );
    }
    const s2 = host.shutdown();
    if (s2 !== s1) {
      oracle.fail(
        "PHASE_MONOTONIC",
        "All-sync-throwing shutdown did not share inFlightShutdown",
      );
    }
    try {
      await s1;
      oracle.fail("ERROR_AGGREGATION_CONTRACT", "Expected DISPOSE_FAILED");
    } catch (caught) {
      assertDisposeFailedContract(
        caught,
        [
          { kind: "exact", value: err2 },
          { kind: "exact", value: err1 },
        ],
        oracle,
        telemetry,
        "edge:all-sync-shutdown",
      );
    }
    if (host.phase() !== "stopped") {
      oracle.fail(
        "PHASE_MONOTONIC",
        "Expected stopped after all-sync shutdown",
      );
    }
    await host.shutdown();
    return;
  }

  if (scenario === 2) {
    // 3. Empty staticHooks concurrent shutdown()
    const host = createHost();
    await host.boot([]);
    const s1 = host.shutdown();
    const s2 = host.shutdown();
    if (host.phase() !== "shutting_down") {
      oracle.fail(
        "PHASE_MONOTONIC",
        `Expected shutting_down synchronously on zero-hook shutdown, got "${host.phase()}"`,
      );
    }
    if (s1 !== s2) {
      oracle.fail(
        "PHASE_MONOTONIC",
        "Zero-hook concurrent shutdown did not share Promise",
      );
    }
    await Promise.all([s1, s2]);
    if (host.phase() !== "stopped") {
      oracle.fail(
        "PHASE_MONOTONIC",
        "Expected stopped after zero-hook shutdown",
      );
    }
    return;
  }

  if (scenario === 3) {
    // 4. Static create() returning an object whose `.then` getter throws
    const host = createHost();
    const svc = defineService<unknown>(`edge${seed}:badthen`);
    const boom = new Error(`static-then-getter-${seed}`);
    let rolledBack = false;
    let leakedCtx: BootContext<unknown, unknown> | undefined;
    const bootP = host.boot([
      defineStaticPlugin("bad-then", (boot) => {
        boot.provide(svc, {
          create: (ctx) => {
            leakedCtx = ctx;
            ctx.onDispose(() => {
              rolledBack = true;
            });
            // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing throwing .then getter
            return Object.defineProperty({}, "then", {
              get() {
                throw boom;
              },
            });
          },
        });
      }),
    ]);
    try {
      await bootP;
      oracle.fail("ERROR_AGGREGATION_CONTRACT", "Expected throwing .then fail");
    } catch (err) {
      if (!Object.is(err, boom)) {
        oracle.fail(
          "ERROR_AGGREGATION_CONTRACT",
          "Throwing .then getter error was not preserved",
        );
      }
    }
    if (!rolledBack || host.phase() !== "stopped") {
      oracle.fail("PHASE_MONOTONIC", "Throwing .then getter did not roll back");
    }
    try {
      leakedCtx!.onDispose(() => {});
      oracle.fail(
        "CONTEXT_REVOKED",
        "BootContext not revoked after throwing .then getter",
      );
    } catch (err) {
      assertZeroError(err, "CONTEXT_REVOKED", oracle, telemetry, "bad-then");
    }
    return;
  }

  if (scenario === 4) {
    // 5. Full mutable unfrozen dynamic plugin id-mutation & corruption lifecycle
    const host = createHost();
    await host.boot([]);
    let disposed = 0;
    const mut: Record<string, unknown> = {
      id: "alpha",
      kind: "dynamic",
      mount(ctx: MountContext) {
        ctx.onDispose(() => {
          disposed += 1;
        });
      },
    };
    const mutPlugin = mut as unknown as DynamicPluginDefinition;
    host.mount(mutPlugin);

    // Mutate id from "alpha" -> "beta"
    mut.id = "beta";
    // Same object ref still rejected as DUPLICATE_PLUGIN
    try {
      host.mount(mutPlugin);
      oracle.fail("ID_SPACE_CONSISTENCY", "Re-mounting mutated ref succeeded");
    } catch (err) {
      assertZeroError(err, "DUPLICATE_PLUGIN", oracle, telemetry, "mut-ref");
    }
    // Original snapshotted id "alpha" is still reserved
    try {
      host.mount(defineDynamicPlugin("alpha", () => {}));
      oracle.fail(
        "ID_SPACE_CONSISTENCY",
        "Snapshotted id alpha was not reserved",
      );
    } catch (err) {
      assertZeroError(err, "DUPLICATE_PLUGIN", oracle, telemetry, "mut-alpha");
    }
    // New id "beta" IS free and mounts cleanly!
    const beta = defineDynamicPlugin("beta", () => {});
    host.mount(beta);

    // Corrupt mut completely -> unmount(mutPlugin) must still succeed by object ref & free "alpha"
    mut.id = "";
    mut.kind = "broken";
    mut.mount = null;
    if (host.unmount(mutPlugin) !== true || disposed !== 1) {
      oracle.fail(
        "MOUNT_ATOMICITY",
        "Corrupted mounted plugin failed to unmount",
      );
    }
    // "beta" must remain mounted untouched!
    const remaining = host.mountedPlugins();
    if (remaining.length !== 1 || remaining[0] !== beta) {
      oracle.fail("MOUNTED_EXACT_SNAPSHOT", "Unmounting mut affected beta");
    }
    // Original id "alpha" is now freed!
    const alpha2 = defineDynamicPlugin("alpha", () => {});
    host.mount(alpha2);
    // Second unmount of now-unmounted corrupted mutPlugin rejects with INVALID_ARGUMENT
    try {
      host.unmount(mutPlugin);
      oracle.fail(
        "MOUNT_ATOMICITY",
        "Second unmount of corrupted unmounted plugin did not reject",
      );
    } catch (err) {
      assertZeroError(err, "INVALID_ARGUMENT", oracle, telemetry, "mut-2nd");
    }
    await host.shutdown();
    return;
  }

  if (scenario === 5) {
    // 6. Re-entrant getter during mountAll / mount / unmount / use preflight validation
    bumpCounter(telemetry.adversarialFeatures, "preflight_getter_reentrancy");
    const host = createHost();
    let svcArmed = false;
    const hostileSvc = {
      get id() {
        if (svcArmed) {
          // Attempt to trigger shutdown during host.use() validation!
          void host.shutdown().catch(() => {});
        }
        return `edge${seed}:hostile_svc`;
      },
    } as unknown as ServiceDefinition<string>;

    await host.boot([
      defineStaticPlugin("core", (boot) => {
        boot.provide(hostileSvc, { create: () => "safe-val" });
      }),
    ]);

    // Attack A: mountAll([p1, hostileP2]) where hostileP2.id getter tries to mount(p1) or shutdown()!
    let p1MountCalls = 0;
    const p1 = defineDynamicPlugin("p1", () => {
      p1MountCalls += 1;
    });
    const attackMode = rng.int(0, 2);
    let getterReentryRejected = false;
    const hostileP2 = {
      kind: "dynamic",
      mount() {},
      get id() {
        if (attackMode === 0) {
          try {
            host.mount(p1);
          } catch (err) {
            assertZeroError(
              err,
              "REENTRANT_OPERATION",
              oracle,
              telemetry,
              "preflight-getter-mount",
            );
            getterReentryRejected = true;
          }
        } else if (attackMode === 1) {
          const p = host.shutdown();
          oracle.pendingProbeAssertions.push(
            p.then(
              () => {
                oracle.fail(
                  "PHASE_MONOTONIC",
                  "shutdown() inside mountAll preflight getter resolved!",
                );
              },
              (err) => {
                assertZeroError(
                  err,
                  "REENTRANT_OPERATION",
                  oracle,
                  telemetry,
                  "preflight-getter-shutdown",
                );
                getterReentryRejected = true;
              },
            ),
          );
        } else {
          try {
            host.unmount(p1);
          } catch (err) {
            assertZeroError(
              err,
              "REENTRANT_OPERATION",
              oracle,
              telemetry,
              "preflight-getter-unmount",
            );
            getterReentryRejected = true;
          }
        }
        return "p2";
      },
    } as unknown as DynamicPluginDefinition;

    host.mountAll([p1, hostileP2]);
    await Promise.all(oracle.pendingProbeAssertions.splice(0));
    if (!getterReentryRejected) {
      oracle.fail(
        "PHASE_MONOTONIC",
        `Preflight getter re-entrancy (mode=${attackMode}) was NOT rejected with REENTRANT_OPERATION!`,
      );
    }
    if (p1MountCalls !== 1 || host.phase() !== "booted") {
      oracle.fail(
        "ID_SPACE_CONSISTENCY",
        `Preflight getter corrupted mountAll: p1MountCalls=${p1MountCalls}, phase=${host.phase()}`,
      );
    }

    // Attack B: unmount(notMountedHostile) where validation getter tries to mount/shutdown!
    let unmountGetterRejected = false;
    const notMountedHostile = {
      kind: "dynamic",
      mount() {},
      get id() {
        try {
          host.mount(defineDynamicPlugin("sneak", () => {}));
        } catch (err) {
          assertZeroError(
            err,
            "REENTRANT_OPERATION",
            oracle,
            telemetry,
            "unmount-getter-mount",
          );
          unmountGetterRejected = true;
        }
        return "not-mounted";
      },
    } as unknown as DynamicPluginDefinition;
    if (host.unmount(notMountedHostile) !== false) {
      oracle.fail("MOUNT_ATOMICITY", "unmount(notMountedHostile) != false");
    }
    if (!unmountGetterRejected) {
      oracle.fail(
        "PHASE_MONOTONIC",
        "unmount() preflight getter re-entrancy was NOT rejected!",
      );
    }

    // Attack C: host.use(hostileSvc) getter tries to shutdown() mid-use!
    svcArmed = true;
    const val = host.use(hostileSvc);
    svcArmed = false;
    if (val !== "safe-val" || host.phase() !== "booted") {
      oracle.fail(
        "PHASE_MONOTONIC",
        `host.use() getter triggered shutdown! phase=${host.phase()}`,
      );
    }

    // Attack D: mountAll(hostileArray) where array element getter tries to call host.shutdown()!
    let arrayGetterRejected = false;
    const p3 = defineDynamicPlugin("p3", () => {});
    const hostileArray: DynamicPluginDefinition[] = [];
    Object.defineProperty(hostileArray, 0, {
      enumerable: true,
      get() {
        const p = host.shutdown();
        oracle.pendingProbeAssertions.push(
          p.then(
            () => {
              oracle.fail(
                "PHASE_MONOTONIC",
                "shutdown() inside mountAll array element getter resolved!",
              );
            },
            (err) => {
              assertZeroError(
                err,
                "REENTRANT_OPERATION",
                oracle,
                telemetry,
                "array-getter-shutdown",
              );
              arrayGetterRejected = true;
            },
          ),
        );
        return p3;
      },
    });
    host.mountAll(hostileArray);
    await Promise.all(oracle.pendingProbeAssertions.splice(0));
    if (!arrayGetterRejected || host.phase() !== "booted") {
      oracle.fail(
        "PHASE_MONOTONIC",
        "mountAll array element getter re-entrancy was not blocked!",
      );
    }

    await host.shutdown();
    return;
  }

  if (scenario === 6) {
    // 7. Rejected Promise with overridden throwing `.catch` returned from sync callback
    bumpCounter(telemetry.adversarialFeatures, "hostile_promise_catch");
    const host = createHost();
    await host.boot([]);
    const makeEvilRejectedPromise = (): Promise<never> => {
      const mode = rng.int(0, 2);
      if (mode === 2) {
        // Subclass whose Symbol.species getter throws when Promise.prototype.then runs!
        class HostileSpeciesPromise<T> extends Promise<T> {
          static get [Symbol.species](): never {
            throw new Error("evil Symbol.species");
          }
        }
        // Attach a rejection handler via plain catch-bypass on resolved/settled subclass
        // so creating it never leaks an unhandled rejection; test assertNotThenable directly!
        return new HostileSpeciesPromise<never>((resolve) => {
          resolve(undefined as never);
        });
      }
      const p = Promise.reject(new Error(`evil-promise-${seed}`));
      Object.defineProperty(p, "catch", {
        value() {
          throw new Error("evil .catch override");
        },
      });
      if (mode === 1) {
        // oxlint-disable-next-line unicorn/no-thenable -- testing overridden .then on native rejected Promise
        Object.defineProperty(p, "then", {
          value() {
            throw new Error("evil .then override");
          },
        });
      }
      return p;
    };

    // Mount returning evil rejected Promise -> must still throw ASYNC_NOT_SUPPORTED & no unhandledRejection!
    let rolledBack = false;
    try {
      host.mount(
        defineDynamicPlugin("evil-p-mount", ((ctx: MountContext) => {
          ctx.onDispose(() => {
            rolledBack = true;
          });
          return makeEvilRejectedPromise();
        }) as unknown as (ctx: MountContext) => void),
      );
      oracle.fail("ERROR_AGGREGATION_CONTRACT", "evil-p-mount did not throw");
    } catch (err) {
      assertZeroError(
        err,
        "ASYNC_NOT_SUPPORTED",
        oracle,
        telemetry,
        "evil-promise-mount",
      );
    }
    if (!rolledBack) {
      oracle.fail("MOUNT_ATOMICITY", "evil-p-mount did not roll back");
    }

    // Dynamic onDispose returning evil rejected Promise -> DISPOSE_FAILED containing ASYNC_NOT_SUPPORTED!
    const dyn = defineDynamicPlugin("evil-p-dispose", (ctx) => {
      ctx.onDispose((() => makeEvilRejectedPromise()) as unknown as () => void);
    });
    host.mount(dyn);
    try {
      host.unmount(dyn);
      oracle.fail("ERROR_AGGREGATION_CONTRACT", "evil-p-dispose did not throw");
    } catch (err) {
      assertDisposeFailedContract(
        err,
        [{ kind: "zeroCode", code: "ASYNC_NOT_SUPPORTED" }],
        oracle,
        telemetry,
        "evil-promise-dispose",
      );
    }
    await host.shutdown();
    return;
  }

  // 8. Custom thenable with one-shot `.then` getter returned from static create()
  bumpCounter(telemetry.adversarialFeatures, "oneshot_then_getter");
  const host = createHost();
  const svc = defineService<string>(`edge${seed}:oneshot`);
  let thenReads = 0;
  let thenCalled = false;
  await host.boot([
    defineStaticPlugin("oneshot", (boot) => {
      boot.provide(svc, {
        create: () => {
          // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing single-read .then TOCTOU
          return Object.defineProperty({}, "then", {
            get() {
              thenReads += 1;
              if (thenReads > 1) {
                return undefined;
              }
              return (resolve: (v: string) => void) => {
                thenCalled = true;
                queueMicrotask(() => resolve("resolved-once"));
              };
            },
          }) as unknown as Promise<string>;
        },
      });
    }),
  ]);
  if (thenReads !== 1 || !thenCalled || host.use(svc) !== "resolved-once") {
    oracle.fail(
      "ERROR_AGGREGATION_CONTRACT",
      `One-shot custom thenable read .then ${thenReads} time(s), thenCalled=${thenCalled}, value=${String(host.use(svc))}`,
    );
  }
  await host.shutdown();
}
