import { describe, expect, test } from "bun:test";
import {
  ALL_ZERO_ERROR_CODES,
  createEmptyTelemetry,
  type RunTelemetry,
} from "./oracle.ts";
import {
  runConcurrentAsyncEpisode,
  runEdgeTimingEpisode,
  runStateMachineEpisode,
  type StateMachineProfile,
} from "./runner.ts";

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function withUnhandledRejectionGuard(
  fn: () => Promise<void>,
): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await fn();
    // Flush multiple microtask turns so any delayed unhandled rejections surface.
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

const PROFILES: readonly StateMachineProfile[] = [
  "balanced",
  "boot_heavy",
  "dynamic_heavy",
  "adversarial_heavy",
];

describe("layer1 black-box state machine model verification", () => {
  test("verifies all 8 invariants across randomized multi-profile action sequences", async () => {
    const singleSeed = process.env.ZERO_SM_SEED
      ? Number.parseInt(process.env.ZERO_SM_SEED, 10)
      : undefined;
    const totalRuns = readPositiveIntEnv("ZERO_SM_RUNS", 500);
    const telemetry: RunTelemetry = createEmptyTelemetry();

    await withUnhandledRejectionGuard(async () => {
      if (singleSeed !== undefined && Number.isFinite(singleSeed)) {
        const profile =
          (process.env.ZERO_SM_PROFILE as StateMachineProfile | undefined) ??
          "balanced";
        await runStateMachineEpisode(singleSeed, profile, telemetry);
        return;
      }

      for (let i = 0; i < totalRuns; i++) {
        const seed = 0x1000_0001 + i;
        const profile = PROFILES[i % PROFILES.length]!;
        await runStateMachineEpisode(seed, profile, telemetry);
      }
    });

    if (singleSeed === undefined) {
      // Self-audit: ensure the randomized campaign genuinely covered every phase,
      // every action category, and all 13 ZeroErrorCode variants!
      expect(telemetry.runs).toBe(totalRuns);
      expect(telemetry.steps).toBeGreaterThan(totalRuns * 8);
      expect(telemetry.invariantChecks).toBeGreaterThan(totalRuns * 8);

      expect(telemetry.phasesObserved.created).toBeGreaterThan(0);
      expect(telemetry.phasesObserved.booted).toBeGreaterThan(0);
      expect(telemetry.phasesObserved.running).toBeGreaterThan(0);
      expect(telemetry.phasesObserved.stopped).toBeGreaterThan(0);

      for (const action of [
        "boot_valid",
        "boot_preflight_fail",
        "boot_exec_fail",
        "start",
        "mount_single",
        "mount_all",
        "unmount",
        "read_service",
        "probe_revoked_ctx",
        "shutdown",
      ]) {
        expect(telemetry.actionsExecuted[action] ?? 0).toBeGreaterThan(0);
      }

      for (const code of ALL_ZERO_ERROR_CODES) {
        expect(telemetry.errorCodesObserved[code]).toBeGreaterThan(0);
      }

      for (const kind of ["boot_register", "boot_unit", "mount"] as const) {
        expect(telemetry.revokedProbes[kind]).toBeGreaterThan(0);
      }
    }
  });

  test("verifies concurrent external probes during suspended async boot, boot rollback, and shutdown", async () => {
    const totalRuns = readPositiveIntEnv("ZERO_SM_CONCURRENT_RUNS", 120);
    const telemetry: RunTelemetry = createEmptyTelemetry();

    await withUnhandledRejectionGuard(async () => {
      for (let i = 0; i < totalRuns; i++) {
        await runConcurrentAsyncEpisode(0x5000_0001 + i, telemetry);
      }
    });

    expect(telemetry.runs).toBe(totalRuns);
    expect(telemetry.phasesObserved.starting).toBeGreaterThan(0);
    expect(telemetry.inCallbackProbes.concurrent_boot ?? 0).toBeGreaterThan(0);
    expect(
      telemetry.inCallbackProbes.concurrent_boot_rollback ?? 0,
    ).toBeGreaterThan(0);
    expect(telemetry.inCallbackProbes.concurrent_start ?? 0).toBeGreaterThan(0);
    expect(telemetry.inCallbackProbes.shutdown_stop ?? 0).toBeGreaterThan(0);
    expect(telemetry.inCallbackProbes.concurrent_shutdown ?? 0).toBeGreaterThan(
      0,
    );
    expect(telemetry.inCallbackProbes.shutdown_phase1 ?? 0).toBeGreaterThan(0);
  });

  test("verifies edge timing transitions (double-boot, all-sync-throw shutdown, throwing .then, mutable lifecycle)", async () => {
    const totalRuns = readPositiveIntEnv("ZERO_SM_EDGE_RUNS", 100);
    const telemetry: RunTelemetry = createEmptyTelemetry();

    await withUnhandledRejectionGuard(async () => {
      for (let i = 0; i < totalRuns; i++) {
        await runEdgeTimingEpisode(0x7000_0001 + i, telemetry);
      }
    });

    expect(telemetry.runs).toBe(totalRuns);
  });
});
