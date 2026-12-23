import { testPlugin, testExtension } from "../fixtures.ts";
import { expect, test } from "bun:test";
import { createHost, defineService } from "../../src/index.ts";

test("static callbacks cannot access runtime records or truncate the start queue via this", async () => {
  const host = createHost();
  const service = defineService<number>("value");
  const receivers: Record<string, unknown> = {};
  await host.boot([
    testPlugin("core", function (this: unknown, boot) {
      receivers.register = this;
      boot.service(service, {
        create(this: unknown) {
          receivers.create = this;
          return 1;
        },
      });
      boot.task("worker", {
        execute(this: unknown, ctx) {
          receivers.execute = this;
          ctx.onStart(function (this: unknown) {
            receivers.first = this;
            if (Array.isArray(this)) this.length = 0;
          });
          ctx.onStart(function (this: unknown) {
            receivers.second = this;
          });
          ctx.onStop(function (this: unknown) {
            receivers.stop = this;
          });
          ctx.onDispose(function (this: unknown) {
            receivers.dispose = this;
          });
        },
      });
    }),
  ]);
  await host.start();
  await host.shutdown();
  expect(receivers).toStrictEqual({
    register: undefined,
    create: undefined,
    execute: undefined,
    first: undefined,
    second: undefined,
    stop: undefined,
    dispose: undefined,
  });
});

test("dynamic callbacks cannot rewrite the mounted id or access the cleanup stack via this", async () => {
  const host = createHost();
  const receivers: unknown[] = [];
  const plugin = testExtension("original", function (this: unknown, ctx) {
    receivers.push(this);
    if (this && typeof this === "object") Reflect.set(this, "id", "changed");
    ctx.onDispose(function (this: unknown) {
      receivers.push(this);
    });
  });
  await host.boot([]);
  host.mount(plugin);
  const mounted = host.inspect().plugins;
  host.unmount(plugin.id);
  await host.shutdown();
  expect(mounted).toEqual([
    {
      pluginId: "original",
      removable: true,
      mounted: true,
      disposeHookCount: 1,
    },
  ]);
  expect(receivers).toStrictEqual([undefined, undefined]);
});
