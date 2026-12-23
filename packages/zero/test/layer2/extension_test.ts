import { describe, expect, test } from "bun:test";
import {
  createHost,
  defineExtension,
  defineListRegistry,
  type PluginRegister,
} from "../../src/index.ts";

describe("layer2/defineExtension", () => {
  test("shares a plugin entry while keeping each mount's contributions independent", async () => {
    const owners = defineListRegistry<string>("owners");
    const register: PluginRegister = defineExtension((ctx) => {
      owners.add(ctx, ctx.id);
    });
    const host = createHost();
    await host.boot([
      { id: "first", register },
      { id: "core", register: (r) => owners.attach(r) },
    ]);
    await host.start();
    const list = host.use(owners.service);
    host.mount({ id: "second", register });
    expect(list.values()).toEqual(["first", "second"]);
    expect(host.unmount("first")).toBe(true);
    expect(list.values()).toEqual(["second"]);
    await host.shutdown();
    expect(list.values()).toEqual([]);
  });

  test("preserves the Host's synchronous setup check and rollback", async () => {
    let disposed = false;
    const register = defineExtension((ctx) => {
      ctx.onDispose(() => {
        disposed = true;
      });
      return Promise.resolve();
    });
    const host = createHost();
    await expect(host.boot([{ id: "async", register }])).rejects.toMatchObject({
      code: "ASYNC_NOT_SUPPORTED",
    });
    expect(disposed).toBe(true);
  });

  test("rejects a non-function at definition time", () => {
    expect(() => defineExtension(null as never)).toThrow(TypeError);
  });
});
