import { describe, expect, test } from "bun:test";
import {
  createHost,
  defineDynamicPlugin,
  defineStaticPlugin,
  type HostEvent,
  type HostShutdownOptions,
} from "../../src/index.ts";
import {
  createDeferred,
  expectRejectCode,
  expectRejectZeroErrorNoSyncThrow,
  withUnhandledRejectionGuard,
} from "./test_helpers.ts";

describe("layer1 host start failure rollback", () => {
  test("rolls back 3 stages with reason='rollback' on throw undefined without running unentered units", async () => {
    await withUnhandledRejectionGuard(async () => {
      const events: HostEvent[] = [];
      const log: string[] = [];
      const host = createHost({ onEvent: (e) => events.push(e) });
      await host.boot([
        defineStaticPlugin("core", (boot) => {
          boot.run("u1-passive", {
            execute: (ctx) => {
              ctx.onStop((sig) => {
                expect(sig.aborted).toBe(false);
                log.push("stop:u1-passive");
              });
              ctx.onDispose(() => {
                log.push("dispose:u1-passive");
              });
            },
          });
          boot.run("u2-fail", {
            execute: (ctx) => {
              ctx.onStart(() => {
                log.push("start:u2:0");
              });
              ctx.onStart(() => {
                log.push("start:u2:1-throw");
                throw undefined;
              });
              ctx.onStop(() => {
                log.push("stop:u2-half-started");
              });
              ctx.onDispose(() => {
                log.push("dispose:u2");
              });
            },
          });
          boot.run("u3-unentered", {
            execute: (ctx) => {
              ctx.onStart(() => {
                log.push("start:u3");
              });
              ctx.onStop(() => {
                log.push("stop:u3");
              });
              ctx.onDispose(() => {
                log.push("dispose:u3");
              });
            },
          });
        }),
      ]);
      host.mount(
        defineDynamicPlugin("d1", (ctx) => {
          ctx.onDispose(() => {
            log.push("unmount:d1");
          });
        }),
      );

      let caught: unknown = Symbol("sentinel");
      try {
        await host.start();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeUndefined();
      expect(host.phase()).toBe("stopped");
      expect(log).toEqual([
        "start:u2:0",
        "start:u2:1-throw",
        "stop:u2-half-started",
        "stop:u1-passive",
        "unmount:d1",
        "dispose:u3",
        "dispose:u2",
        "dispose:u1-passive",
      ]);

      // All 3 cleanup stages carry reason="rollback".
      const stopEvents = events.filter((e) => e.type === "static:stop:start");
      const unmountEvents = events.filter(
        (e) => e.type === "dynamic:unmount:start",
      );
      const disposeEvents = events.filter(
        (e) => e.type === "static:dispose:start",
      );
      expect(stopEvents.every((e) => e.reason === "rollback")).toBe(true);
      expect(unmountEvents.every((e) => e.reason === "rollback")).toBe(true);
      expect(disposeEvents.every((e) => e.reason === "rollback")).toBe(true);
      expect(events.find((e) => e.type === "start:rollback:start")).toEqual({
        type: "start:rollback:start",
        primaryError: undefined,
        staticStopUnitCount: 2,
        dynamicCount: 1,
        staticDisposeUnitCount: 3,
      });
      expect(events.at(-1)).toEqual({
        type: "start:end",
        ok: false,
        error: undefined,
      });
    });
  });

  test("aggregates dirty rollback failures into ROLLBACK_FAILED without unhandledRejection or orphaned shutdown", async () => {
    await withUnhandledRejectionGuard(async () => {
      const primary = new Error("start boom");
      const stopErr = new Error("stop boom");
      const dynErr = new Error("dyn boom");
      const dispErr = new Error("dispose boom");
      const dirtyEvents: HostEvent[] = [];
      const dirtyHost = createHost({ onEvent: (e) => dirtyEvents.push(e) });
      const rbEntered = createDeferred();
      const rbGate = createDeferred();

      await dirtyHost.boot([
        defineStaticPlugin("dirty", (boot) => {
          boot.run("worker", {
            execute: (ctx) => {
              ctx.onStart(async () => {
                await Promise.resolve();
                throw primary;
              });
              ctx.onStop(async () => {
                rbEntered.resolve();
                await rbGate.promise;
                throw stopErr;
              });
              ctx.onDispose(() => {
                throw dispErr;
              });
            },
          });
        }),
      ]);
      dirtyHost.mount(
        defineDynamicPlugin("dyn", (ctx) => {
          ctx.onDispose(() => {
            throw dynErr;
          });
        }),
      );

      const dirtyStartP = dirtyHost.start();
      await rbEntered.promise;
      expect(dirtyHost.phase()).toBe("shutting_down");

      // Invalid shutdown(options) during dirty rollback rejects INVALID_ARGUMENT
      // WITHOUT materializing an orphaned inFlightShutdown Promise!
      await expectRejectZeroErrorNoSyncThrow(
        () =>
          dirtyHost.shutdown("bad-options" as unknown as HostShutdownOptions),
        "INVALID_ARGUMENT",
      );

      rbGate.resolve();
      const rbErr = await expectRejectCode(dirtyStartP, "ROLLBACK_FAILED");
      expect(rbErr.cause).toBe(primary);
      expect(rbErr.details?.operation).toBe("start()");
      expect(rbErr.details?.failures.map((f) => [f.stage, f.error])).toEqual([
        ["stop", stopErr],
        ["dynamic", dynErr],
        ["static", dispErr],
      ]);
      expect(dirtyEvents.at(-1)).toEqual({
        type: "start:end",
        ok: false,
        error: rbErr,
      });
      expect(dirtyHost.phase()).toBe("stopped");
    });
  });
});
