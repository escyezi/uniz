import { describe, expect, test } from "bun:test";
import {
  defineService,
  type MountContext,
  type HostEvent,
  ZeroError,
} from "../../src/index.ts";
import { mount, unmount } from "../../src/layer1/mount_runtime.ts";
import { createServiceRegistry } from "../../src/layer1/registry.ts";
import { expectZeroError } from "./test_helpers.ts";

describe("extension execution", () => {
  test("uses a revoked scope per callback and hands the incomplete stack back to its caller", () => {
    const service = defineService<number>("greeting");
    const registry = createServiceRegistry();
    registry.bind({
      pluginId: "example",
      service,
      serviceId: service.id,
      value: 1,
    });
    registry.freeze();
    let first!: MountContext;
    const log: string[] = [];
    const events: HostEvent[] = [];
    const result = mount(
      "example",
      [
        (ctx) => {
          first = ctx;
          expect(ctx.id).toBe("example");
          expect(ctx.use(service)).toBe(1);
          ctx.onDispose(() => log.push("a"));
          ctx.onDispose(() => log.push("b"));
        },
        (ctx) => {
          expect(ctx).not.toBe(first);
          expectZeroError(() => first.tryUse(service), "CONTEXT_REVOKED");
          ctx.onDispose(() => log.push("c"));
          throw undefined;
        },
        () => log.push("skipped"),
      ],
      registry,
      false,
      (event) => events.push(event),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw Error("expected failure");
    expect(result.extIndex).toBe(1);
    expect(result.error).toBeUndefined();
    expect(log).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      type: "mount:end",
      ok: false,
      extIndex: 1,
    });
    expect(unmount(result.record, "rollback")).toEqual([]);
    expect(log).toEqual(["c", "b", "a"]);
  });

  test("checks the return value only after revocation and never invokes custom thenables", () => {
    const registry = createServiceRegistry();
    registry.freeze();
    let reads = 0;
    const result = mount(
      "p",
      [
        (ctx) =>
          // oxlint-disable-next-line unicorn/no-thenable -- exercise the return value getter
          Object.defineProperty({}, "then", {
            get() {
              reads++;
              expectZeroError(() => ctx.onDispose(() => {}), "CONTEXT_REVOKED");
              return () => {
                throw Error("should never invoke");
              };
            },
          }),
      ],
      registry,
      false,
    );
    expect(reads).toBe(1);
    expect(result).toMatchObject({
      ok: false,
      extIndex: 0,
      error: { code: "ASYNC_NOT_SUPPORTED" },
    });
  });

  test("unmount reports every failure in LIFO order with stack-wide indices", () => {
    const registry = createServiceRegistry();
    registry.freeze();
    const error = new Error("cleanup");
    const trace: number[] = [];
    const result = mount(
      "p",
      [
        (ctx) => {
          ctx.onDispose(() => trace.push(0));
          ctx.onDispose(async () => {});
        },
        (ctx) =>
          ctx.onDispose(() => {
            throw error;
          }),
      ],
      registry,
      false,
    );
    expect(result.ok).toBe(true);
    const failures = unmount(result.record, "shutdown");
    expect(failures.map((f) => [f.stage, f.pluginId, f.hookIndex])).toEqual([
      ["unmount", "p", 2],
      ["unmount", "p", 1],
    ]);
    expect(failures[0]!.error).toBe(error);
    expect(failures[1]!.error).toBeInstanceOf(ZeroError);
    expect((failures[1]!.error as ZeroError).code).toBe("ASYNC_NOT_SUPPORTED");
    expect(trace).toEqual([0]);
  });

  test("zero-hook scopes are still mounts and have paired events", () => {
    const registry = createServiceRegistry();
    registry.freeze();
    const trace: string[] = [];
    const emit = (event: HostEvent) => trace.push(event.type);
    const result = mount("p", [() => {}], registry, true, emit);
    expect(result).toEqual({ ok: true, record: { pluginId: "p", hooks: [] } });
    expect(unmount(result.record, "unmount", emit)).toEqual([]);
    expect(trace).toEqual([
      "mount:start",
      "mount:end",
      "unmount:start",
      "unmount:end",
    ]);
  });
});
