import { describe, expect, test } from "bun:test";
import {
  createHostPhaseController,
  type HostPhase,
} from "../../src/layer1/phase.ts";
import {
  createDeferred,
  expectRejectZeroErrorNoSyncThrow,
  expectZeroError,
} from "./test_helpers.ts";

describe("layer1 phase controller", () => {
  test("transitions created -> booting -> booted -> starting -> running and rejects boot in all non-created phases without sync throw", async () => {
    const transitions: [HostPhase, HostPhase][] = [];
    const controller = createHostPhaseController({
      onPhaseChange: (from, to) => {
        transitions.push([from, to]);
      },
    });
    expect(controller.phase()).toBe("created");

    const bootGate = createDeferred();
    let bootStarted = false;
    let secondaryCalls = 0;
    let onSuccessPhase: HostPhase | undefined;

    const bootPromise = controller.runBoot({
      execute: async () => {
        bootStarted = true;
        expect(controller.phase()).toBe("booting");
        await expectRejectZeroErrorNoSyncThrow(
          () =>
            controller.runBoot({
              execute: async () => {
                secondaryCalls += 1;
              },
            }),
          "INVALID_PHASE",
        );
        await bootGate.promise;
      },
      onSuccess: () => {
        onSuccessPhase = controller.phase();
      },
    });

    expect(bootStarted).toBe(true);
    expect(controller.phase()).toBe("booting");

    bootGate.resolve();
    await bootPromise;
    expect(controller.phase()).toBe("booted");
    expect(onSuccessPhase).toBe("booted");

    const bootedErr = await expectRejectZeroErrorNoSyncThrow(
      () =>
        controller.runBoot({
          execute: async () => {
            secondaryCalls += 1;
          },
        }),
      "INVALID_PHASE",
    );
    expect(bootedErr.details).toEqual({
      operation: "boot()",
      phase: "booted",
    });
    expect(controller.phase()).toBe("booted");

    const startGate = createDeferred();
    let onStartSuccessPhase: HostPhase | undefined;
    const startPromise = controller.runStart({
      execute: async () => {
        expect(controller.phase()).toBe("starting");
        await startGate.promise;
        return { ok: true };
      },
      onSuccess: () => {
        onStartSuccessPhase = controller.phase();
      },
      rollback: async (primaryError) => ({
        startError: primaryError,
        hasShutdownError: false,
      }),
      resolveShutdownAbortError: () => new Error("aborted"),
    });
    expect(controller.phase()).toBe("starting");
    startGate.resolve();
    await startPromise;
    expect(controller.phase()).toBe("running");
    expect(onStartSuccessPhase).toBe("running");

    const runningErr = await expectRejectZeroErrorNoSyncThrow(
      () =>
        controller.runBoot({
          execute: async () => {
            secondaryCalls += 1;
          },
        }),
      "INVALID_PHASE",
    );
    expect(runningErr.details).toEqual({
      operation: "boot()",
      phase: "running",
    });
    expect(controller.phase()).toBe("running");

    const shutdownGate = createDeferred();
    let onStoppedPhase: HostPhase | undefined;
    const shutdownPromise = controller.runShutdown({
      teardown: async () => {
        await expectRejectZeroErrorNoSyncThrow(
          () =>
            controller.runBoot({
              execute: async () => {
                secondaryCalls += 1;
              },
            }),
          "INVALID_PHASE",
        );
        await shutdownGate.promise;
      },
      onStopped: () => {
        onStoppedPhase = controller.phase();
      },
    });
    expect(controller.phase()).toBe("shutting_down");

    shutdownGate.resolve();
    await shutdownPromise;
    expect(controller.phase()).toBe("stopped");
    expect(onStoppedPhase).toBe("stopped");

    await expectRejectZeroErrorNoSyncThrow(
      () =>
        controller.runBoot({
          execute: async () => {
            secondaryCalls += 1;
          },
        }),
      "INVALID_PHASE",
    );
    expect(secondaryCalls).toBe(0);
    expect(controller.phase()).toBe("stopped");
    expect(transitions).toEqual([
      ["created", "booting"],
      ["booting", "booted"],
      ["booted", "starting"],
      ["starting", "running"],
      ["running", "shutting_down"],
      ["shutting_down", "stopped"],
    ]);
  });

  test("transitions booting -> stopped on sync throw or async rejection in runBoot without sync throw", async () => {
    const syncBoom = new Error("sync boot fail");
    const syncCtrl = createHostPhaseController();
    let syncPromise!: Promise<void>;
    let observedFailure: unknown;
    let failurePhase: HostPhase | undefined;
    expect(() => {
      syncPromise = syncCtrl.runBoot({
        execute: () => {
          throw syncBoom;
        },
        onFailure: (error) => {
          observedFailure = error;
          failurePhase = syncCtrl.phase();
        },
      });
    }).not.toThrow();
    expect(syncPromise).toBeInstanceOf(Promise);
    await expect(syncPromise).rejects.toBe(syncBoom);
    expect(syncCtrl.phase()).toBe("stopped");
    expect(observedFailure).toBe(syncBoom);
    expect(failurePhase).toBe("stopped");

    const asyncBoom = new Error("async boot fail");
    const asyncCtrl = createHostPhaseController();
    const gate = createDeferred();
    const asyncPromise = asyncCtrl.runBoot({
      execute: async () => {
        await gate.promise;
        throw asyncBoom;
      },
    });
    expect(asyncCtrl.phase()).toBe("booting");
    gate.resolve();
    await expect(asyncPromise).rejects.toBe(asyncBoom);
    expect(asyncCtrl.phase()).toBe("stopped");
  });

  test("enforces phase and non-reentrancy guards for runSyncMutation and resets busy on throw", async () => {
    const controller = createHostPhaseController();
    let ran = 0;

    // Blocked in created.
    expectZeroError(
      () =>
        controller.runSyncMutation("mount()", () => {
          ran += 1;
        }),
      "INVALID_PHASE",
    );

    // Blocked in booting.
    const bootGate = createDeferred();
    const bootPromise = controller.runBoot({
      execute: async () => {
        expectZeroError(
          () =>
            controller.runSyncMutation("mount()", () => {
              ran += 1;
            }),
          "INVALID_PHASE",
        );
        await bootGate.promise;
      },
    });
    bootGate.resolve();
    await bootPromise;

    // Allowed in booted; blocks nested mutation, start, and shutdown; resets busy after throw.
    const result = controller.runSyncMutation("mount()", () => {
      const reentrant = expectZeroError(
        () => controller.runSyncMutation("unmount()", () => {}),
        "REENTRANT_OPERATION",
      );
      expect(reentrant.details).toEqual({
        operation: "unmount()",
        phase: "booted",
      });
      return "mounted";
    });
    expect(result).toBe("mounted");

    let shutdownCheckDuringMutation!: Promise<unknown>;
    let startCheckDuringMutation!: Promise<unknown>;
    const boom = new Error("mutation boom");
    expect(() =>
      controller.runSyncMutation("mount()", () => {
        shutdownCheckDuringMutation = expectRejectZeroErrorNoSyncThrow(
          () => controller.runShutdown({ teardown: async () => {} }),
          "REENTRANT_OPERATION",
        );
        startCheckDuringMutation = expectRejectZeroErrorNoSyncThrow(
          () =>
            controller.runStart({
              execute: async () => ({ ok: true }),
              rollback: async (e) => ({
                startError: e,
                hasShutdownError: false,
              }),
              resolveShutdownAbortError: () => new Error("aborted"),
            }),
          "REENTRANT_OPERATION",
        );
        throw boom;
      }),
    ).toThrow(boom);
    const shutdownReentrant = await shutdownCheckDuringMutation;
    expect((shutdownReentrant as { details?: unknown }).details).toEqual({
      operation: "shutdown()",
      phase: "booted",
    });
    const startReentrant = await startCheckDuringMutation;
    expect((startReentrant as { details?: unknown }).details).toEqual({
      operation: "start()",
      phase: "booted",
    });

    // After throw, busy guard is released so subsequent mutations succeed.
    expect(controller.runSyncMutation("unmount()", () => true)).toBe(true);

    // Blocked in shutting_down and stopped.
    const shutdownGate = createDeferred();
    const shutdownPromise = controller.runShutdown({
      teardown: async () => {
        expectZeroError(
          () =>
            controller.runSyncMutation("mount()", () => {
              ran += 1;
            }),
          "INVALID_PHASE",
        );
        await shutdownGate.promise;
      },
    });
    shutdownGate.resolve();
    await shutdownPromise;

    expectZeroError(
      () =>
        controller.runSyncMutation("mount()", () => {
          ran += 1;
        }),
      "INVALID_PHASE",
    );
    expect(ran).toBe(0);
  });

  test("runSyncRead allows nested reads, blocks mutations/shutdown, and preserves outer prevBusy", async () => {
    const controller = createHostPhaseController();

    expectZeroError(
      () => controller.runSyncRead("use()", () => "nope"),
      "INVALID_PHASE",
    );

    await controller.runBoot({ execute: async () => {} });

    // Top-level read allows nested read while blocking mutation/shutdown (e.g. hostile getters).
    let shutdownCheckDuringRead!: Promise<unknown>;
    const val = controller.runSyncRead("use()", () => {
      expectZeroError(
        () => controller.runSyncMutation("mount()", () => {}),
        "REENTRANT_OPERATION",
      );
      shutdownCheckDuringRead = expectRejectZeroErrorNoSyncThrow(
        () => controller.runShutdown({ teardown: async () => {} }),
        "REENTRANT_OPERATION",
      );
      return controller.runSyncRead("tryUse()", () => "nested-ok");
    });
    expect(val).toBe("nested-ok");
    await shutdownCheckDuringRead;

    // Throwing top-level read restores busy = false.
    expect(() =>
      controller.runSyncRead("use()", () => {
        throw new Error("read boom");
      }),
    ).toThrow("read boom");
    expect(controller.runSyncMutation("mount()", () => "still-free")).toBe(
      "still-free",
    );

    // Read nested inside runSyncMutation must preserve outer prevBusy === true
    // on both normal return and thrown error.
    let shutdownCheckAfterNormalRead!: Promise<unknown>;
    let shutdownCheckAfterThrowingRead!: Promise<unknown>;
    controller.runSyncMutation("mount()", () => {
      expect(controller.runSyncRead("use()", () => "inside-mutation")).toBe(
        "inside-mutation",
      );
      expectZeroError(
        () => controller.runSyncMutation("mount()", () => {}),
        "REENTRANT_OPERATION",
      );
      shutdownCheckAfterNormalRead = expectRejectZeroErrorNoSyncThrow(
        () => controller.runShutdown({ teardown: async () => {} }),
        "REENTRANT_OPERATION",
      );

      expect(() =>
        controller.runSyncRead("use()", () => {
          throw new Error("inner read fail");
        }),
      ).toThrow("inner read fail");
      expectZeroError(
        () => controller.runSyncMutation("unmount()", () => {}),
        "REENTRANT_OPERATION",
      );
      shutdownCheckAfterThrowingRead = expectRejectZeroErrorNoSyncThrow(
        () => controller.runShutdown({ teardown: async () => {} }),
        "REENTRANT_OPERATION",
      );
    });

    await shutdownCheckAfterNormalRead;
    await shutdownCheckAfterThrowingRead;

    // Blocked in shutting_down and stopped.
    await controller.runShutdown({
      teardown: async () => {
        expectZeroError(
          () => controller.runSyncRead("use()", () => "nope"),
          "INVALID_PHASE",
        );
      },
    });
    expectZeroError(
      () => controller.runSyncRead("tryUse()", () => "nope"),
      "INVALID_PHASE",
    );
  });

  test("runObserver blocks boot, mount/unmount, use/tryUse, and shutdown across phases and restores depth on throw", async () => {
    const controller = createHostPhaseController();
    await controller.runBoot({ execute: async () => {} });

    const pendingChecks: Promise<unknown>[] = [];
    controller.runObserver(() => {
      // Pure inspection phase() remains allowed.
      expect(controller.phase()).toBe("booted");

      const useErr = expectZeroError(
        () => controller.runSyncRead("use()", () => "nope"),
        "REENTRANT_OPERATION",
      );
      expect(useErr.details).toEqual({ operation: "use()", phase: "booted" });

      const mountErr = expectZeroError(
        () => controller.runSyncMutation("mount()", () => {}),
        "REENTRANT_OPERATION",
      );
      expect(mountErr.details).toEqual({
        operation: "mount()",
        phase: "booted",
      });

      pendingChecks.push(
        expectRejectZeroErrorNoSyncThrow(
          () => controller.runBoot({ execute: async () => {} }),
          "REENTRANT_OPERATION",
        ),
        expectRejectZeroErrorNoSyncThrow(
          () =>
            controller.runStart({
              execute: async () => ({ ok: true }),
              rollback: async (e) => ({
                startError: e,
                hasShutdownError: false,
              }),
              resolveShutdownAbortError: () => new Error("aborted"),
            }),
          "REENTRANT_OPERATION",
        ),
        expectRejectZeroErrorNoSyncThrow(
          () => controller.runShutdown({ teardown: async () => {} }),
          "REENTRANT_OPERATION",
        ),
      );

      // Nested observer error still restores depth cleanly.
      expect(() =>
        controller.runObserver(() => {
          throw new Error("inner observer fail");
        }),
      ).toThrow("inner observer fail");

      // Outer observer guard is still active after inner throw.
      expectZeroError(
        () => controller.runSyncRead("tryUse()", () => "nope"),
        "REENTRANT_OPERATION",
      );
    });

    await Promise.all(pendingChecks);
    // After runObserver completes, normal reads/mutations work again.
    expect(controller.runSyncRead("use()", () => "ok")).toBe("ok");

    // Even in stopped phase, observer callbacks cannot invoke shutdown or boot.
    await controller.runShutdown({ teardown: async () => {} });
    let stoppedShutdownCheck!: Promise<unknown>;
    controller.runObserver(() => {
      expect(controller.phase()).toBe("stopped");
      stoppedShutdownCheck = expectRejectZeroErrorNoSyncThrow(
        () => controller.runShutdown({ teardown: async () => {} }),
        "REENTRANT_OPERATION",
      );
    });
    await stoppedShutdownCheck;
  });

  test("runShutdown handles created (clean and throwing onCreated), booting, and stopped idempotently", async () => {
    // Clean shutdown from created without onCreated.
    const bare = createHostPhaseController();
    const barePromise = bare.runShutdown({
      teardown: async () => {
        throw new Error("teardown must not run from created");
      },
    });
    expect(bare.phase()).toBe("stopped");
    await barePromise;
    await bare.runShutdown({
      teardown: async () => {
        throw new Error("teardown must not run in stopped");
      },
    });

    // Shutdown from created with throwing onCreated transitions synchronously to stopped
    // and rejects asynchronously without throwing synchronously.
    const failingCreated = createHostPhaseController();
    const onCreatedBoom = new Error("onCreated boom");
    let onCreatedCalls = 0;
    let shutdownPromise!: Promise<void>;
    expect(() => {
      shutdownPromise = failingCreated.runShutdown({
        onCreated: () => {
          onCreatedCalls += 1;
          throw onCreatedBoom;
        },
        teardown: async () => {
          throw new Error("teardown must not run");
        },
      });
    }).not.toThrow();

    expect(failingCreated.phase()).toBe("stopped");
    expect(onCreatedCalls).toBe(1);
    await expect(shutdownPromise).rejects.toBe(onCreatedBoom);

    // Subsequent shutdown in stopped resolves idempotently without re-running onCreated.
    await failingCreated.runShutdown({
      onCreated: () => {
        onCreatedCalls += 1;
      },
      teardown: async () => {
        throw new Error("teardown must not run");
      },
    });
    expect(onCreatedCalls).toBe(1);

    // Shutdown during booting rejects with INVALID_PHASE without sync throw or phase change.
    const bootingCtrl = createHostPhaseController();
    const bootGate = createDeferred();
    const bootPromise = bootingCtrl.runBoot({
      execute: async () => {
        await bootGate.promise;
      },
    });
    let teardownCalls = 0;
    await expectRejectZeroErrorNoSyncThrow(
      () =>
        bootingCtrl.runShutdown({
          teardown: async () => {
            teardownCalls += 1;
          },
        }),
      "INVALID_PHASE",
    );
    expect(bootingCtrl.phase()).toBe("booting");
    expect(teardownCalls).toBe(0);
    bootGate.resolve();
    await bootPromise;
    await bootingCtrl.runShutdown({ teardown: async () => {} });
  });

  test("runShutdown establishes shared inFlightShutdown before teardown and transitions to stopped before settling", async () => {
    const controller = createHostPhaseController();
    await controller.runBoot({ execute: async () => {} });

    const gate = createDeferred();
    const teardownBoom = new Error("teardown boom");
    let teardownCalls = 0;
    let nestedPromise: Promise<void> | undefined;
    let phaseInsideTeardown: string | undefined;

    const p1 = controller.runShutdown({
      teardown: async () => {
        teardownCalls += 1;
        phaseInsideTeardown = controller.phase();
        // Called synchronously in the first tick of teardown(): must reuse same in-flight Promise.
        nestedPromise = controller.runShutdown({
          teardown: async () => {
            teardownCalls += 1;
          },
        });
        await gate.promise;
        throw teardownBoom;
      },
    });
    const p2 = controller.runShutdown({
      teardown: async () => {
        teardownCalls += 1;
      },
    });

    expect(controller.phase()).toBe("shutting_down");
    expect(phaseInsideTeardown).toBe("shutting_down");
    expect(nestedPromise).toBe(p1);
    expect(p2).toBe(p1);
    expect(teardownCalls).toBe(1);

    let phaseWhenRejected: string | undefined;
    const observed = p1.catch((error: unknown) => {
      phaseWhenRejected = controller.phase();
      return error;
    });

    gate.resolve();
    expect(await observed).toBe(teardownBoom);
    expect(phaseWhenRejected).toBe("stopped");
    expect(controller.phase()).toBe("stopped");

    // Idempotent resolve after failed shutdown.
    await controller.runShutdown({
      teardown: async () => {
        teardownCalls += 1;
      },
    });
    expect(teardownCalls).toBe(1);

    // Teardown throwing synchronously never throws synchronously from runShutdown.
    const syncThrowCtrl = createHostPhaseController();
    await syncThrowCtrl.runBoot({ execute: async () => {} });
    const syncErr = new Error("sync teardown boom");
    let syncShutdown!: Promise<void>;
    expect(() => {
      syncShutdown = syncThrowCtrl.runShutdown({
        teardown: () => {
          throw syncErr;
        },
      });
    }).not.toThrow();
    await expect(syncShutdown).rejects.toBe(syncErr);
    expect(syncThrowCtrl.phase()).toBe("stopped");
  });

  test("settles Promises cleanly without sync throw or hanging when standalone onPhaseChange or onStopped throws", async () => {
    // 1. onPhaseChange throwing on created -> booting still transitions to stopped.
    const bootHookErr = new Error("phase hook boot boom");
    const bootCtrl = createHostPhaseController({
      onPhaseChange: (_from, to) => {
        if (to === "booting") {
          throw bootHookErr;
        }
      },
    });
    let bootExecuted = false;
    await expect(
      bootCtrl.runBoot({
        execute: async () => {
          bootExecuted = true;
        },
      }),
    ).rejects.toBe(bootHookErr);
    expect(bootExecuted).toBe(false);
    expect(bootCtrl.phase()).toBe("stopped");

    // 2. onPhaseChange throwing on created -> stopped rejects without sync throw.
    const createdPhaseErr = new Error("created phase boom");
    const createdCtrl = createHostPhaseController({
      onPhaseChange: () => {
        throw createdPhaseErr;
      },
    });
    let createdShutdown!: Promise<void>;
    expect(() => {
      createdShutdown = createdCtrl.runShutdown({ teardown: async () => {} });
    }).not.toThrow();
    await expect(createdShutdown).rejects.toBe(createdPhaseErr);
    expect(createdCtrl.phase()).toBe("stopped");

    // 3. onPhaseChange throwing on running -> shutting_down rejects without sync throw or hanging.
    const shuttingDownErr = new Error("shutting_down phase boom");
    const sdCtrl = createHostPhaseController({
      onPhaseChange: (_from, to) => {
        if (to === "shutting_down") {
          throw shuttingDownErr;
        }
      },
    });
    await sdCtrl.runBoot({ execute: async () => {} });
    let sdTeardownRan = false;
    let sdStoppedRan = false;
    let sdPromise!: Promise<void>;
    expect(() => {
      sdPromise = sdCtrl.runShutdown({
        teardown: async () => {
          sdTeardownRan = true;
        },
        onStopped: () => {
          sdStoppedRan = true;
        },
      });
    }).not.toThrow();
    await expect(sdPromise).rejects.toBe(shuttingDownErr);
    expect(sdTeardownRan).toBe(false);
    expect(sdStoppedRan).toBe(true);
    expect(sdCtrl.phase()).toBe("stopped");

    // 4. onPhaseChange("stopped") and onStopped throwing settle shutdownPromise cleanly without hanging.
    const stoppedPhaseErr = new Error("stopped phase boom");
    const onStoppedErr = new Error("onStopped boom");
    const stopCtrl = createHostPhaseController({
      onPhaseChange: (_from, to) => {
        if (to === "stopped") {
          throw stoppedPhaseErr;
        }
      },
    });
    await stopCtrl.runBoot({ execute: async () => {} });
    let onStoppedCalled = false;
    await expect(
      stopCtrl.runShutdown({
        teardown: async () => {},
        onStopped: () => {
          onStoppedCalled = true;
          throw onStoppedErr;
        },
      }),
    ).rejects.toBe(stoppedPhaseErr);
    expect(onStoppedCalled).toBe(true);
    expect(stopCtrl.phase()).toBe("stopped");

    // 5. Primary teardown error takes precedence if onStopped also throws.
    const primaryTeardownErr = new Error("primary teardown boom");
    const bothFailCtrl = createHostPhaseController();
    await bothFailCtrl.runBoot({ execute: async () => {} });
    await expect(
      bothFailCtrl.runShutdown({
        teardown: async () => {
          throw primaryTeardownErr;
        },
        onStopped: () => {
          throw onStoppedErr;
        },
      }),
    ).rejects.toBe(primaryTeardownErr);
    expect(bothFailCtrl.phase()).toBe("stopped");
  });

  test("runStart coordinates options validation under syncBusy, rollback lazy shutdown, and starting interruption", async () => {
    // 1. created shutdown validation guards against re-entrant boot() and shutdown().
    const createdCtrl = createHostPhaseController();
    let nestedBootCheck!: Promise<unknown>;
    let nestedShutdownCheck!: Promise<unknown>;
    await createdCtrl.runShutdown({
      validateOptions: () => {
        nestedBootCheck = expectRejectZeroErrorNoSyncThrow(
          () => createdCtrl.runBoot({ execute: async () => {} }),
          "REENTRANT_OPERATION",
        );
        nestedShutdownCheck = expectRejectZeroErrorNoSyncThrow(
          () => createdCtrl.runShutdown({ teardown: async () => {} }),
          "REENTRANT_OPERATION",
        );
      },
      teardown: async () => {},
    });
    await Promise.all([nestedBootCheck, nestedShutdownCheck]);
    expect(createdCtrl.phase()).toBe("stopped");

    // 2. start() validation error leaves phase in "booted" with zero side effects.
    const rbCtrl = createHostPhaseController();
    await rbCtrl.runBoot({ execute: async () => {} });
    const badOptErr = new Error("bad start option");
    await expect(
      rbCtrl.runStart({
        validateOptions: () => {
          throw badOptErr;
        },
        execute: async () => ({ ok: true }),
        rollback: async (e) => ({ startError: e, hasShutdownError: false }),
        resolveShutdownAbortError: () => new Error("aborted"),
      }),
    ).rejects.toBe(badOptErr);
    expect(rbCtrl.phase()).toBe("booted");

    // 3. start() failure rollback lazily materializes shared inFlightShutdown for concurrent shutdown().
    const rbGate = createDeferred();
    const startFail = new Error("start boom");
    const rbStartErr = new Error("rollback wrapped");
    const rbShutdownErr = new Error("dispose failed");
    const startP = rbCtrl.runStart({
      execute: async () => ({ ok: false, primaryError: startFail }),
      rollback: async (primary) => {
        expect(primary).toBe(startFail);
        expect(rbCtrl.phase()).toBe("shutting_down");
        await rbGate.promise;
        return {
          startError: rbStartErr,
          hasShutdownError: true,
          shutdownError: rbShutdownErr,
        };
      },
      resolveShutdownAbortError: () => new Error("aborted"),
    });
    await Promise.resolve();
    expect(rbCtrl.phase()).toBe("shutting_down");
    const joined1 = rbCtrl.runShutdown({ teardown: async () => {} });
    const joined2 = rbCtrl.runShutdown({ teardown: async () => {} });
    expect(joined1).toBe(joined2);
    const startCaught = startP.catch((e: unknown) => e);
    const joinedCaught = joined1.catch((e: unknown) => e);
    rbGate.resolve();
    expect(await startCaught).toBe(rbStartErr);
    expect(await joinedCaught).toBe(rbShutdownErr);
    expect(rbCtrl.phase()).toBe("stopped");

    // 4. shutdown() during "starting" triggers interrupt outside observer guard and completes in single flow.
    const intCtrl = createHostPhaseController();
    await intCtrl.runBoot({ execute: async () => {} });
    const hookGate = createDeferred();
    const order: string[] = [];
    const abortErr = new Error("start aborted");
    const intStart = intCtrl.runStart({
      execute: async (_opts, controls) => {
        controls.setInterrupt(() => {
          order.push("interrupted");
        });
        expect(intCtrl.runSyncRead("use()", () => "ok")).toBe("ok");
        expectZeroError(
          () => intCtrl.runSyncMutation("mount()", () => {}),
          "INVALID_PHASE",
        );
        await hookGate.promise;
        return { ok: true };
      },
      rollback: async (e) => ({ startError: e, hasShutdownError: false }),
      resolveShutdownAbortError: () => abortErr,
      onShutdownInterruptedStopped: () => {
        order.push(`start:stopped:${intCtrl.phase()}`);
      },
    });
    expect(intCtrl.phase()).toBe("starting");

    const intShutdown = intCtrl.runShutdown({
      teardown: async (fromPhase) => {
        order.push(`teardown:${fromPhase}`);
      },
      onStopped: () => {
        order.push(`shutdown:stopped:${intCtrl.phase()}`);
      },
    });
    expect(intCtrl.phase()).toBe("shutting_down");
    expect(order).toEqual(["interrupted"]);

    hookGate.resolve();
    await expect(intStart).rejects.toBe(abortErr);
    await intShutdown;
    expect(order).toEqual([
      "interrupted",
      "teardown:starting",
      "start:stopped:stopped",
      "shutdown:stopped:stopped",
    ]);

    // 5. finalizeExecute runs synchronously before transitioning to "running" and can divert to rollback,
    //    and also runs with canCommit=false when interrupted by shutdown().
    const divertErr = new Error("aborted before commit");
    const divertTransitions: [HostPhase, HostPhase][] = [];
    const divertCtrl = createHostPhaseController({
      onPhaseChange: (from, to) => divertTransitions.push([from, to]),
    });
    await divertCtrl.runBoot({ execute: async () => {} });
    let finalizeFlag: boolean | undefined;
    await expect(
      divertCtrl.runStart({
        execute: async () => ({ ok: true }),
        finalizeExecute: (canCommit) => {
          finalizeFlag = canCommit;
          return { ok: false, primaryError: divertErr };
        },
        rollback: async (primary) => ({
          startError: primary,
          hasShutdownError: false,
        }),
        resolveShutdownAbortError: () => new Error("unused"),
      }),
    ).rejects.toBe(divertErr);
    expect(finalizeFlag).toBe(true);
    expect(divertCtrl.phase()).toBe("stopped");
    expect(divertTransitions).toEqual([
      ["created", "booting"],
      ["booting", "booted"],
      ["booted", "starting"],
      ["starting", "shutting_down"],
      ["shutting_down", "stopped"],
    ]);

    // Throwing finalizeExecute(true) also diverts cleanly to rollback without leaving phase stuck in "starting".
    const finalizeThrowErr = new Error("finalize boom");
    const throwCtrl = createHostPhaseController();
    await throwCtrl.runBoot({ execute: async () => {} });
    await expect(
      throwCtrl.runStart({
        execute: async () => ({ ok: true }),
        finalizeExecute: () => {
          throw finalizeThrowErr;
        },
        rollback: async (primary) => ({
          startError: primary,
          hasShutdownError: false,
        }),
        resolveShutdownAbortError: () => new Error("unused"),
      }),
    ).rejects.toBe(finalizeThrowErr);
    expect(throwCtrl.phase()).toBe("stopped");

    // shutdown()-interrupted runStart still invokes finalizeExecute(false) before teardown.
    const intFinCtrl = createHostPhaseController();
    await intFinCtrl.runBoot({ execute: async () => {} });
    const intFinLog: string[] = [];
    const intFinGate = createDeferred();
    const intFinAbort = new Error("shutdown abort");
    const intFinStart = intFinCtrl.runStart({
      execute: async () => {
        await intFinGate.promise;
        return { ok: true };
      },
      finalizeExecute: (canCommit) => {
        intFinLog.push(`finalize:${canCommit}`);
        return undefined;
      },
      rollback: async (e) => ({ startError: e, hasShutdownError: false }),
      resolveShutdownAbortError: () => intFinAbort,
    });
    const intFinShutdown = intFinCtrl.runShutdown({
      teardown: async () => {
        intFinLog.push("teardown");
      },
    });
    intFinGate.resolve();
    await expect(intFinStart).rejects.toBe(intFinAbort);
    await intFinShutdown;
    expect(intFinLog).toEqual(["finalize:false", "teardown"]);
  });
});
