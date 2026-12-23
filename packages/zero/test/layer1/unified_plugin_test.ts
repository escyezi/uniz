import { describe, expect, test } from "bun:test";
import { commands as exampleCommands } from "../../example/commands.ts";
import coreManifest from "../../example/core/manifest.json" with { type: "json" };
import registerCore from "../../example/core/plugin.ts";
import counterManifest from "../../example/counter/manifest.json" with { type: "json" };
import registerCounter from "../../example/counter/plugin.ts";
import {
  createEventBus,
  createHost,
  createPipeline,
  defineKeyedRegistry,
  defineService,
  type HostEvent,
  type HostSnapshot,
  type MountContext,
  passthrough,
  type PluginDefinition,
  type PluginRegister,
  type Registrar,
} from "../../src/index.ts";
import { testExtension, testPlugin } from "../fixtures.ts";
import { expectRejectCode, expectZeroError } from "./test_helpers.ts";

describe("one registration per plugin", () => {
  test("uses the manifest identity for the registrar, contexts, registry, events and unmount", async () => {
    const commands = exampleCommands;
    const registrations: string[] = [];
    const mounts: string[] = [];
    const events: HostEvent[] = [];
    const teardown: HostSnapshot[] = [];
    const host = createHost({
      onEvent(event) {
        events.push(event);
        if (event.type === "unmount:end" && event.pluginId === "core") {
          teardown.push(host.inspect());
        }
      },
    });
    const core: PluginDefinition = {
      id: coreManifest.id,
      register(r) {
        registrations.push(r.id);
        registerCore(r);
        r.ext((ctx) => {
          expect(host.inspect()).toEqual({
            phase: "booting",
            plugins: [],
            services: [],
          });
          expectZeroError(() => host.use(commands.service), "INVALID_PHASE");
          expect(ctx.use(commands.service).require("hello")()).toBe("你好");
        });
      },
    };
    const counter: PluginDefinition = {
      id: counterManifest.id,
      register(r) {
        registrations.push(r.id);
        registerCounter(r);
        r.ext((ctx) => {
          mounts.push(ctx.id);
        });
      },
    };
    const boot: Promise<void> = host.boot([core, counter]);
    expect(await boot).toBeUndefined();
    await host.start();
    const registry = host.use(commands.service);
    expect(registrations).toEqual(["core", "counter"]);
    expect(host.inspect().plugins).toEqual([
      {
        pluginId: "core",
        removable: false,
        mounted: true,
        disposeHookCount: 1,
      },
      {
        pluginId: "counter",
        removable: true,
        mounted: true,
        disposeHookCount: 1,
      },
    ]);
    const plan = events.find((e) => e.type === "boot:plan")!;
    expect(plan.pluginIds).toEqual(["core", "counter"]);
    expect(plan.units.map((u) => u.kind)).toEqual([
      "service",
      "service",
      "task",
    ]);
    expect(registry.require("help")()).toBe("help,hello,ping");
    expect(registry.require("hello")()).toBe("你好");
    expect(registry.ownerOf("ping")).toBe("counter");
    expect(registry.require("ping")()).toBe("1");
    expect(registry.require("ping")()).toBe("2");
    expect(host.unmount(counterManifest.id)).toBe(true);
    expect(registry.require("help")()).toBe("help,hello");
    expect(host.unmount(counterManifest.id)).toBe(false);
    const mounted: void = host.mount(counter);
    expect(mounted).toBeUndefined();
    expect(registry.require("ping")()).toBe("1");
    expect(host.unmount(counterManifest.id)).toBe(true);
    host.mount({ ...counter, id: "new-id" });
    expect(registry.ownerOf("ping")).toBe("new-id");
    expect(host.inspect().plugins.at(-1)?.pluginId).toBe("new-id");
    expect(mounts).toEqual(["counter", "counter", "new-id"]);
    expect(registrations).toEqual(["core", ...mounts]);
    expect(events.at(-1)).toMatchObject({
      type: "mount:end",
      pluginId: "new-id",
      ok: true,
    });
    await host.shutdown();
    expect(teardown[0]?.plugins).toEqual([
      {
        pluginId: "core",
        removable: false,
        mounted: false,
        disposeHookCount: 0,
      },
    ]);
    expect(registry.keys()).toEqual([]);
    expect(host.inspect()).toEqual({
      phase: "stopped",
      plugins: [],
      services: [],
    });
  });

  test("snapshots the entire batch once and detects duplicate references before reading them again", async () => {
    const host = createHost();
    const seen: string[] = [];
    const register: PluginRegister = (r) => {
      seen.push(r.id);
      r.ext(() => {});
    };
    const next = { id: "next", register };
    let mutableId = "original";
    let reads = 0;
    const first: PluginDefinition = {
      get id() {
        reads++;
        return mutableId;
      },
      get register() {
        reads++;
        return (r: Registrar) => {
          next.id = "mutated";
          next.register = () => {
            throw Error("entry was already snapshotted");
          };
          register(r);
        };
      },
    };
    await host.boot([first, next]);
    expect(seen).toEqual(["original", "next"]);
    expect(host.inspect().plugins.map((p) => p.pluginId)).toEqual(seen);
    mutableId = "renamed";
    const fresh = { id: "fresh", register };
    for (const [input, sameReference] of [
      [first, true],
      [{ id: "original", register }, false],
    ] as const) {
      const error = expectZeroError(
        () => host.mountAll([fresh, input]),
        "DUPLICATE_PLUGIN",
      );
      expect(error.details).toEqual({
        operation: "mountAll",
        pluginId: "original",
        sameReference,
      });
    }
    expect(reads).toBe(2);
    expectZeroError(() => host.mountAll([fresh, fresh]), "DUPLICATE_PLUGIN");
    expectZeroError(
      () => host.mountAll([fresh, { ...fresh }]),
      "DUPLICATE_PLUGIN",
    );
    expectZeroError(
      () => host.mountAll([fresh, { register } as PluginDefinition]),
      "INVALID_ARGUMENT",
    );
    expect(seen).toEqual(["original", "next"]);
    expect(host.unmount("renamed")).toBe(false);
    expect(host.unmount("original")).toBe(true);
    expect(reads).toBe(2);
    host.mount({ id: "original", register });
    host.mount(first);
    expect(host.inspect().plugins.at(-1)?.pluginId).toBe("renamed");
    expect(reads).toBe(4);
    await host.shutdown();
  });

  test("checks an entire hot batch before executing extensions, even if the last plugin is mixed", async () => {
    const events: HostEvent[] = [];
    const host = createHost({ onEvent: (e) => events.push(e) });
    expect(await host.boot([])).toBeUndefined();
    expect(host.mountAll([])).toBeUndefined();
    const trace: string[] = [];
    const first = testPlugin("one", (r) => {
      trace.push("one");
      r.ext(() => trace.push("ext"));
    });
    const mixed = testPlugin("two", (r) => {
      trace.push("two");
      r.ext(() => trace.push("ext"));
      r.task("job", {
        execute() {
          trace.push("job");
        },
      });
    });
    expect(
      expectZeroError(
        () => host.mountAll([first, mixed]),
        "PLUGIN_REQUIRES_BOOT",
      ).details,
    ).toEqual({ operation: "mountAll", pluginId: "two" });
    expect(trace).toEqual(["one", "two"]);
    expectZeroError(
      () =>
        host.mount(
          testPlugin("two", (r) =>
            r.service(defineService<string>("s"), { create: () => "value" }),
          ),
        ),
      "PLUGIN_REQUIRES_BOOT",
    );
    expectZeroError(
      () => host.mount(testPlugin("empty", () => {})),
      "INVALID_ARGUMENT",
    );
    expect(events.at(-1)).toMatchObject({
      type: "plugin:register:error",
      operation: "mount",
      pluginId: "empty",
    });
    expect(host.inspect().plugins).toEqual([]);
    expect(events.some((e) => e.type === "mount:start")).toBe(false);
    await host.shutdown();
  });

  test("revokes register before checking a then getter and never runs collected callbacks on failure", async () => {
    const host = createHost();
    let getterReads = 0;
    let mounted = false;
    const bad = testPlugin("bad", (r) => {
      r.ext(() => {
        mounted = true;
      });
      // oxlint-disable-next-line unicorn/no-thenable -- intentional plugin return value
      return Object.defineProperty({}, "then", {
        get() {
          getterReads++;
          expectZeroError(() => r.ext(() => {}), "CONTEXT_REVOKED");
          return () => {};
        },
      });
    });
    await expectRejectCode(host.boot([bad]), "ASYNC_NOT_SUPPORTED");
    expect(getterReads).toBe(1);
    expect(mounted).toBe(false);
    expect(host.phase()).toBe("stopped");
  });

  test("rejects independent removal of service, task and mixed plugins before cleanup or events", async () => {
    const events: HostEvent[] = [];
    const host = createHost({ onEvent: (event) => events.push(event) });
    const service = defineService<Set<string>>("commands");
    const disposed: string[] = [];
    await host.boot([
      testPlugin("service", (r) =>
        r.service(service, {
          create(ctx) {
            ctx.onDispose(() => {
              disposed.push("service");
            });
            return new Set<string>();
          },
        }),
      ),
      testPlugin("task", (r) =>
        r.task("setup", {
          deps: { service },
          execute(ctx) {
            ctx.onDispose(() => {
              disposed.push("task");
            });
          },
        }),
      ),
      testPlugin("mixed", (r) => {
        r.task("run", {
          deps: { service },
          execute(ctx) {
            ctx.onDispose(() => {
              disposed.push("mixed");
            });
          },
        });
        r.ext((ctx) => {
          const commands = ctx.use(service);
          commands.add("hello");
          ctx.onDispose(() => {
            commands.delete("hello");
            disposed.push("ext");
          });
        });
      }),
    ]);
    const commands = host.use(service);
    for (const phase of ["booted", "running"] as const) {
      if (phase === "running") await host.start();
      const before = host.inspect();
      expect(before.phase).toBe(phase);
      const count = events.length;
      for (const pluginId of ["service", "task", "mixed"]) {
        const error = expectZeroError(
          () => host.unmount(pluginId),
          "PLUGIN_NOT_REMOVABLE",
        );
        expect(error.details).toEqual({ pluginId, operation: "unmount" });
      }
      expect(host.unmount("absent")).toBe(false);
      expect(host.inspect()).toEqual(before);
      expect(host.use(service)).toBe(commands);
      expect(commands.has("hello")).toBe(true);
      expect(disposed).toEqual([]);
      expect(events.length).toBe(count);
    }
    await host.shutdown();
    expect(commands.size).toBe(0);
    expect(disposed).toEqual(["ext", "mixed", "task", "service"]);
  });

  test("unmount addresses the current registration in just one Host even after a cleanup failure", async () => {
    const a = createHost(),
      b = createHost();
    let disposals = 0;
    const shared = testExtension("shared", (ctx) =>
      ctx.onDispose(() => {
        if (++disposals === 1) throw Error("first fails");
      }),
    );
    await a.boot([shared]);
    await b.boot([shared]);
    expectZeroError(() => a.unmount(shared.id), "DISPOSE_FAILED");
    expect(a.unmount(shared.id)).toBe(false);
    expect(b.inspect().plugins).toHaveLength(1);
    a.mount({ ...shared });
    expect(a.unmount(shared.id)).toBe(true);
    expect(a.unmount(shared.id)).toBe(false);
    expect(b.unmount(shared.id)).toBe(true);
    await a.shutdown();
    await b.shutdown();
    expect(disposals).toBe(3);
  });
});

describe("extension batches and teardown", () => {
  test("unmount preserves in-flight pipeline and event snapshots and detaches future work", async () => {
    const host = createHost();
    const pipeline = createPipeline<string>();
    const bus = createEventBus<{ msg: string }>();
    const gate = Promise.withResolvers<void>();
    const messages: string[] = [];
    await host.boot([
      testPlugin("base", (r) => {
        r.task("install", {
          execute(ctx) {
            pipeline.add(ctx, async (input, next) => {
              await gate.promise;
              return next(input);
            });
            bus.on(ctx, "msg", () => gate.promise);
          },
        });
      }),
      testExtension("ext", (ctx) => {
        pipeline.add(ctx, (input, next) => next(input + "!"));
        bus.on(ctx, "msg", (value) => messages.push(value));
      }),
    ]);

    const pending = pipeline.execute("before", passthrough);
    const pendingEvent = bus.emit("msg", "before");
    expect(host.unmount("ext")).toBe(true);
    gate.resolve();
    expect(await pending).toBe("before!");
    await pendingEvent;
    expect(await pipeline.execute("after", passthrough)).toBe("after");
    await bus.emit("msg", "after");
    expect(messages).toEqual(["before"]);

    await host.shutdown();
    expect(pipeline.size).toBe(0);
    expect(bus.size).toBe(0);
  });

  test("publishes a hot batch together while service writes are immediately observable and reversible", async () => {
    const commands = defineKeyedRegistry<string, string>("commands");
    const host = createHost();
    await host.boot([
      testPlugin("core", commands.attach),
      testExtension("existing", () => {}),
    ]);
    await host.start();
    const before = host.inspect();
    const registry = host.use(commands.service);
    const primary = Error("fail B");
    let fail = true;
    const batch = [
      testExtension("a", (ctx) => commands.register(ctx, "a", "hello")),
      testExtension("b", (ctx) => {
        expect(host.inspect()).toEqual(before);
        expect(ctx.use(commands.service).require("a")).toBe("hello");
        commands.register(ctx, "b", "world");
        if (fail) throw primary;
      }),
    ];
    expect(() => host.mountAll(batch)).toThrow(primary);
    expect(host.inspect()).toEqual(before);
    expect(registry.keys()).toEqual([]);
    fail = false;
    const mounted: void = host.mountAll(batch);
    expect(mounted).toBeUndefined();
    expect(host.inspect().plugins.map((p) => p.pluginId)).toEqual([
      "core",
      "existing",
      "a",
      "b",
    ]);
    expect(registry.keys()).toEqual(["a", "b"]);
    await host.shutdown();
  });

  test("rolls back the partial mount, previous mounts and units once in a single failure envelope", async () => {
    const events: HostEvent[] = [];
    const host = createHost({ onEvent: (e) => events.push(e) });
    const log: string[] = [];
    const primary = Error("primary");
    function cleanup(name: string) {
      return () => {
        log.push(name);
        throw Error(name);
      };
    }
    const core = testPlugin("core", (r) => {
      r.ext((ctx) => ctx.onDispose(cleanup("core")));
      r.task("job", {
        execute(ctx) {
          ctx.onStop(cleanup("stop"));
          ctx.onDispose(cleanup("job"));
        },
      });
    });
    const bad = testPlugin("bad", (r) => {
      let first: MountContext;
      r.ext((ctx) => {
        first = ctx;
        ctx.onDispose(cleanup("A"));
        ctx.onDispose(cleanup("B"));
      });
      r.ext((ctx) => {
        expectZeroError(() => first.onDispose(() => {}), "CONTEXT_REVOKED");
        ctx.onDispose(cleanup("C"));
        throw primary;
      });
      r.ext(() => log.push("unexpected"));
    });
    const err = await expectRejectCode(
      host.boot([core, bad]),
      "ROLLBACK_FAILED",
    );
    expect(err.cause).toBe(primary);
    expect(
      err.details?.failures.map((f) => [f.stage, f.pluginId, f.hookIndex]),
    ).toEqual([
      ["unmount", "bad", 2],
      ["unmount", "bad", 1],
      ["unmount", "bad", 0],
      ["unmount", "core", 0],
      ["dispose", "core", 0],
    ]);
    expect(events.find((e) => e.type === "mount:end" && !e.ok)).toMatchObject({
      extIndex: 1,
      error: primary,
    });
    expect(events.find((e) => e.type === "boot:rollback:start")).toMatchObject({
      mountCount: 2,
      unitCount: 1,
    });
    expect(
      events
        .filter(
          (e) =>
            e.type.includes("rollback") ||
            e.type.startsWith("unmount:") ||
            e.type.startsWith("dispose:") ||
            e.type === "boot:end",
        )
        .map((e) => e.type),
    ).toEqual([
      "boot:rollback:start",
      "unmount:start",
      "unmount:end",
      "unmount:start",
      "unmount:end",
      "dispose:unit:start",
      "dispose:unit:end",
      "boot:rollback:end",
      "boot:end",
    ]);
    expect(host.inspect()).toEqual({
      phase: "stopped",
      services: [],
      plugins: [],
    });
    await host.shutdown();
    expect(log).toEqual(["C", "B", "A", "core", "job"]);
  });

  test("preserves throw undefined and rolls back a failed first extension even with no units", async () => {
    const events: HostEvent[] = [];
    const host = createHost({ onEvent: (e) => events.push(e) });
    let cleaned = 0;
    await expect(
      host.boot([
        testExtension("only", (ctx) => {
          ctx.onDispose(() => {
            cleaned++;
          });
          throw undefined;
        }),
      ]),
    ).rejects.toBeUndefined();
    expect(cleaned).toBe(1);
    expect(events.filter((e) => e.type.startsWith("boot:rollback"))).toEqual([
      {
        type: "boot:rollback:start",
        primaryError: undefined,
        mountCount: 1,
        unitCount: 0,
      },
      { type: "boot:rollback:end", failures: [] },
    ]);
    expect(host.phase()).toBe("stopped");
  });

  test("skips all extensions on failed service creation or binding and releases both units", async () => {
    for (const mode of ["throw", "invalid"]) {
      const host = createHost();
      const trace: string[] = [];
      const primary = Error("bad factory");
      const first = defineService<number>("first");
      const second = defineService<number>("second");
      const result = host.boot([
        testPlugin("core", (r) => {
          r.ext(() => trace.push("ext"));
          r.service(second, {
            deps: { first },
            create(ctx) {
              ctx.onDispose(() => {
                trace.push("second");
              });
              if (mode === "throw") throw primary;
              return undefined as unknown as number;
            },
          });
          r.service(first, {
            create(ctx) {
              ctx.onDispose(() => {
                trace.push("first");
              });
              return 1;
            },
          });
        }),
      ]);
      if (mode === "throw") await expect(result).rejects.toBe(primary);
      else await expectRejectCode(result, "INVALID_SERVICE_VALUE");
      expect(trace).toEqual(["second", "first"]);
      expect(host.inspect()).toEqual({
        phase: "stopped",
        services: [],
        plugins: [],
      });
    }
  });

  test("drains both dependent tasks before the shared service while extensions are present", async () => {
    for (const start of [false, true])
      for (const reverse of [false, true]) {
        const host = createHost();
        const trace: string[] = [];
        const service = defineService<Set<string>>("connections");
        const shared = testPlugin("provider", (r) => {
          r.service(service, {
            create(ctx) {
              const entries = new Set<string>();
              ctx.onStop(() => {
                trace.push("drain:" + entries.size);
              });
              ctx.onDispose(() => {
                trace.push("dispose:" + entries.size);
              });
              return entries;
            },
          });
          r.ext((ctx) => {
            const entries = ctx.use(service);
            entries.add("active");
            ctx.onDispose(() => {
              entries.clear();
              trace.push("unmount");
            });
          });
        });
        const tasks = ["A", "B"].map((id) =>
          testPlugin(id, (r) => {
            r.task("ingress", {
              deps: { service },
              execute(ctx) {
                ctx.onStop(() => {
                  trace.push(ctx.id);
                });
              },
            });
          }),
        );
        const inputs = [...tasks, shared];
        await host.boot(reverse ? inputs.reverse() : inputs);
        if (start) await host.start();
        await host.shutdown();
        if (start) expect(trace.splice(0, 2).sort()).toEqual(["A", "B"]);
        expect(trace).toEqual([
          ...(start ? ["drain:1"] : []),
          "unmount",
          "dispose:0",
        ]);
      }
  });
});
