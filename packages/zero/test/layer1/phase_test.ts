import { describe, expect, test } from "bun:test";
import {
  createHostPhaseController,
  type HostPhase,
} from "../../src/layer1/phase.ts";
import { expectZeroError } from "./test_helpers.ts";

const ALL_PHASES: readonly HostPhase[] = [
  "created",
  "booting",
  "booted",
  "starting",
  "running",
  "shutting_down",
  "stopped",
];

const ALLOWED_TRANSITIONS: Readonly<Record<HostPhase, readonly HostPhase[]>> = {
  created: ["booting", "stopped"],
  booting: ["booted", "stopped"],
  booted: ["starting", "shutting_down"],
  starting: ["running", "shutting_down"],
  running: ["shutting_down"],
  shutting_down: ["stopped"],
  stopped: [],
};

function reachPhase(target: HostPhase) {
  const transitions: [HostPhase, HostPhase][] = [];
  const ctrl = createHostPhaseController({
    onPhaseChange: (from, to) => {
      expect(ctrl.phase()).toBe(to);
      transitions.push([from, to]);
    },
  });
  const paths: Readonly<Record<HostPhase, readonly HostPhase[]>> = {
    created: [],
    booting: ["booting"],
    booted: ["booting", "booted"],
    starting: ["booting", "booted", "starting"],
    running: ["booting", "booted", "starting", "running"],
    shutting_down: ["booting", "booted", "shutting_down"],
    stopped: ["stopped"],
  };
  for (const step of paths[target]) {
    ctrl.transitionTo(step);
  }
  return { ctrl, transitions };
}

describe("layer1 phase controller", () => {
  test("enforces the complete 7-phase monotonic transition table and invokes onPhaseChange synchronously", () => {
    // Works cleanly with omitted options.
    const bare = createHostPhaseController();
    expect(bare.phase()).toBe("created");
    bare.transitionTo("stopped");
    expect(bare.phase()).toBe("stopped");

    // Verify all legal paths fire onPhaseChange with exact (from, to) pairs.
    const full = reachPhase("running");
    full.ctrl.transitionTo("shutting_down");
    full.ctrl.transitionTo("stopped");
    expect(full.transitions).toEqual([
      ["created", "booting"],
      ["booting", "booted"],
      ["booted", "starting"],
      ["starting", "running"],
      ["running", "shutting_down"],
      ["shutting_down", "stopped"],
    ]);

    const bootFail = reachPhase("booting");
    bootFail.ctrl.transitionTo("stopped");
    expect(bootFail.ctrl.phase()).toBe("stopped");

    const startInterrupt = reachPhase("starting");
    startInterrupt.ctrl.transitionTo("shutting_down");
    startInterrupt.ctrl.transitionTo("stopped");
    expect(startInterrupt.ctrl.phase()).toBe("stopped");

    // Exhaustively check every disallowed (from -> to) edge across all 7 phases.
    for (const from of ALL_PHASES) {
      for (const to of ALL_PHASES) {
        if (ALLOWED_TRANSITIONS[from].includes(to)) {
          continue;
        }
        const { ctrl, transitions } = reachPhase(from);
        const beforeCount = transitions.length;
        const err = expectZeroError(
          () => ctrl.transitionTo(to),
          "INVALID_PHASE",
        );
        expect(err.details).toEqual({
          operation: `transitionTo("${to}")`,
          phase: from,
        });
        expect(ctrl.phase()).toBe(from);
        expect(transitions.length).toBe(beforeCount);
      }
    }
  });

  test("runPreflight enforces observer > phase > syncBusy priority and runs validate under syncBusy", () => {
    const { ctrl } = reachPhase("booted");

    // 1. Disallowed phase -> INVALID_PHASE without calling validate.
    let validated = 0;
    const phaseErr = expectZeroError(
      () =>
        ctrl.runPreflight(
          "boot()",
          (p) => p === "created",
          () => {
            validated += 1;
          },
        ),
      "INVALID_PHASE",
    );
    expect(phaseErr.details).toEqual({ operation: "boot()", phase: "booted" });
    expect(validated).toBe(0);

    // 2. Observer re-entrancy takes precedence over disallowed phase and syncBusy without calling validate.
    ctrl.runObserver(() => {
      const err = expectZeroError(
        () =>
          ctrl.runPreflight(
            "boot()",
            (p) => p === "created",
            () => {
              validated += 1;
            },
          ),
        "REENTRANT_OPERATION",
      );
      expect(err.details).toEqual({ operation: "boot()", phase: "booted" });
    });
    expect(validated).toBe(0);

    // 3. Allowed phase without validator returns undefined cleanly.
    expect(ctrl.runPreflight("start()", (p) => p === "booted")).toBeUndefined();

    // 4. Validator executes under syncBusy: blocks re-entrant preflight & mutation without running inner validate,
    //    allows sync read, and restores syncBusy on both normal return and thrown error.
    let nestedValidated = 0;
    const result = ctrl.runPreflight(
      "start()",
      (p) => p === "booted",
      () => {
        expectZeroError(
          () =>
            ctrl.runPreflight(
              "start()",
              (p) => p === "booted",
              () => {
                nestedValidated += 1;
              },
            ),
          "REENTRANT_OPERATION",
        );
        expectZeroError(
          () =>
            ctrl.runPreflight(
              "shutdown()",
              (p) => p !== "booting",
              () => {
                nestedValidated += 1;
              },
            ),
          "REENTRANT_OPERATION",
        );
        // Disallowed phase still beats syncBusy during validation.
        expectZeroError(
          () => ctrl.runPreflight("boot()", (p) => p === "created"),
          "INVALID_PHASE",
        );
        expectZeroError(
          () => ctrl.runSyncMutation("mount()", () => {}),
          "REENTRANT_OPERATION",
        );
        expect(ctrl.runSyncRead("use()", () => "read-ok")).toBe("read-ok");
        return "validated-value";
      },
    );
    expect(result).toBe("validated-value");
    expect(nestedValidated).toBe(0);

    // Throwing validator restores syncBusy so subsequent calls succeed.
    const boom = new Error("validator boom");
    expect(() =>
      ctrl.runPreflight(
        "start()",
        (p) => p === "booted",
        () => {
          throw boom;
        },
      ),
    ).toThrow(boom);
    expect(ctrl.runSyncMutation("mount()", () => "free-again")).toBe(
      "free-again",
    );
  });

  test("runSyncMutation enforces booted/running phase guard, blocks nested re-entrancy, and resets busy on throw", () => {
    for (const disallowed of [
      "created",
      "booting",
      "starting",
      "shutting_down",
      "stopped",
    ] as const) {
      const { ctrl } = reachPhase(disallowed);
      let ran = 0;
      const err = expectZeroError(
        () =>
          ctrl.runSyncMutation("mount()", () => {
            ran += 1;
          }),
        "INVALID_PHASE",
      );
      expect(err.details).toEqual({
        operation: "mount()",
        phase: disallowed,
      });
      expect(ran).toBe(0);
    }

    for (const allowed of ["booted", "running"] as const) {
      const { ctrl } = reachPhase(allowed);
      const val = ctrl.runSyncMutation("mount()", () => {
        const nestedMut = expectZeroError(
          () => ctrl.runSyncMutation("unmount()", () => {}),
          "REENTRANT_OPERATION",
        );
        expect(nestedMut.details).toEqual({
          operation: "unmount()",
          phase: allowed,
        });
        const nestedShutdown = expectZeroError(
          () => ctrl.runPreflight("shutdown()", (p) => p !== "booting"),
          "REENTRANT_OPERATION",
        );
        expect(nestedShutdown.details).toEqual({
          operation: "shutdown()",
          phase: allowed,
        });
        return "mounted";
      });
      expect(val).toBe("mounted");

      // Busy guard resets on throw.
      const boom = new Error("mutation boom");
      expect(() =>
        ctrl.runSyncMutation("mount()", () => {
          throw boom;
        }),
      ).toThrow(boom);
      expect(ctrl.runSyncMutation("unmount()", () => true)).toBe(true);
    }
  });

  test("runSyncRead allows nested reads in booted/starting/running, blocks mutations/preflight, and preserves outer prevBusy", () => {
    for (const disallowed of [
      "created",
      "booting",
      "shutting_down",
      "stopped",
    ] as const) {
      const { ctrl } = reachPhase(disallowed);
      expectZeroError(
        () => ctrl.runSyncRead("use()", () => "nope"),
        "INVALID_PHASE",
      );
    }

    // Starting allows sync read while blocking shutdown preflight inside hostile getters.
    const { ctrl: startingCtrl } = reachPhase("starting");
    const startingVal = startingCtrl.runSyncRead("use()", () => {
      expectZeroError(
        () => startingCtrl.runPreflight("shutdown()", (p) => p !== "booting"),
        "REENTRANT_OPERATION",
      );
      return startingCtrl.runSyncRead("tryUse()", () => "starting-ok");
    });
    expect(startingVal).toBe("starting-ok");

    // Top-level read in both booted and running allows nested reads while blocking mutations & shutdown,
    // and restores busy = false on throw.
    for (const allowed of ["booted", "running"] as const) {
      const { ctrl: readCtrl } = reachPhase(allowed);
      const val = readCtrl.runSyncRead("use()", () => {
        expectZeroError(
          () => readCtrl.runSyncMutation("mount()", () => {}),
          "REENTRANT_OPERATION",
        );
        expectZeroError(
          () => readCtrl.runPreflight("shutdown()", (p) => p !== "booting"),
          "REENTRANT_OPERATION",
        );
        return readCtrl.runSyncRead("tryUse()", () => `${allowed}-ok`);
      });
      expect(val).toBe(`${allowed}-ok`);

      expect(() =>
        readCtrl.runSyncRead("use()", () => {
          throw new Error("read boom");
        }),
      ).toThrow("read boom");
      expect(readCtrl.runSyncMutation("mount()", () => "still-free")).toBe(
        "still-free",
      );
    }

    // Read nested inside runSyncMutation preserves outer prevBusy === true on return and throw.
    const { ctrl } = reachPhase("booted");
    ctrl.runSyncMutation("mount()", () => {
      expect(ctrl.runSyncRead("use()", () => "inside-mutation")).toBe(
        "inside-mutation",
      );
      expectZeroError(
        () => ctrl.runSyncMutation("mount()", () => {}),
        "REENTRANT_OPERATION",
      );
      expectZeroError(
        () => ctrl.runPreflight("shutdown()", (p) => p !== "booting"),
        "REENTRANT_OPERATION",
      );

      expect(() =>
        ctrl.runSyncRead("use()", () => {
          throw new Error("inner read fail");
        }),
      ).toThrow("inner read fail");
      expectZeroError(
        () => ctrl.runSyncMutation("unmount()", () => {}),
        "REENTRANT_OPERATION",
      );
      expectZeroError(
        () => ctrl.runPreflight("shutdown()", (p) => p !== "booting"),
        "REENTRANT_OPERATION",
      );
    });
  });

  test("runObserver blocks preflight, mutations, and reads across phases and restores nested depth on throw", () => {
    const { ctrl } = reachPhase("booted");

    ctrl.runObserver(() => {
      expect(ctrl.phase()).toBe("booted");

      expectZeroError(
        () => ctrl.runSyncRead("use()", () => "nope"),
        "REENTRANT_OPERATION",
      );
      expectZeroError(
        () => ctrl.runSyncMutation("mount()", () => {}),
        "REENTRANT_OPERATION",
      );
      expectZeroError(
        () => ctrl.runPreflight("boot()", (p) => p === "created"),
        "REENTRANT_OPERATION",
      );
      expectZeroError(
        () => ctrl.runPreflight("start()", (p) => p === "booted"),
        "REENTRANT_OPERATION",
      );
      expectZeroError(
        () => ctrl.runPreflight("shutdown()", (p) => p !== "booting"),
        "REENTRANT_OPERATION",
      );

      // Nested observer throw decrements only inner depth; outer guard remains active.
      expect(() =>
        ctrl.runObserver(() => {
          throw new Error("inner observer fail");
        }),
      ).toThrow("inner observer fail");
      expectZeroError(
        () => ctrl.runSyncRead("tryUse()", () => "nope"),
        "REENTRANT_OPERATION",
      );
    });

    // After outer observer exits, reads and mutations work again.
    expect(ctrl.runSyncRead("use()", () => "ok")).toBe("ok");

    // Even in stopped phase, observer blocks shutdown preflight with REENTRANT_OPERATION.
    const { ctrl: stoppedCtrl } = reachPhase("stopped");
    stoppedCtrl.runObserver(() => {
      expect(stoppedCtrl.phase()).toBe("stopped");
      expectZeroError(
        () => stoppedCtrl.runPreflight("shutdown()", (p) => p !== "booting"),
        "REENTRANT_OPERATION",
      );
    });
  });
});
