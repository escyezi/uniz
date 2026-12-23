import { expect, test } from "bun:test";
import {
  createHost,
  type PluginDefinition,
  type Registrar,
  type MountContext,
} from "../../../src/index.ts";
import {
  expectZeroError,
  expectRejectCode,
} from "../../layer1/test_helpers.ts";

test("guards array iteration, identity access, registration and cleanup against reentrant mutation", async () => {
  const host = createHost();
  await host.boot([]);
  const seen: string[] = [];
  const probe = (step: string) => {
    seen.push(step);
    expectZeroError(() => host.mountAll([]), "REENTRANT_OPERATION");
  };
  const definitions: PluginDefinition[] = [
    {
      get id() {
        probe("id");
        return "plugin";
      },
      get register() {
        probe("getter");
        return function (this: unknown, r: Registrar) {
          expect(this).toBeUndefined();
          probe("register");
          r.ext(function (this: unknown, ctx: MountContext) {
            expect(this).toBeUndefined();
            probe("ext");
            ctx.onDispose(() => probe("cleanup"));
          });
        };
      },
    },
  ];
  const input = new Proxy(definitions, {
    get(target, key, receiver) {
      if (key === Symbol.iterator) probe("iterator");
      return Reflect.get(target, key, receiver);
    },
  });
  host.mountAll(input);
  expect(host.unmount("plugin")).toBe(true);
  expect(seen).toEqual([
    "iterator",
    "id",
    "getter",
    "register",
    "ext",
    "cleanup",
  ]);
  await host.shutdown();
});

test("duplicate IDs, repeated objects and throwing getters reject boot before the first registration", async () => {
  let calls = 0;
  const first: PluginDefinition = {
    id: "first",
    register(r) {
      calls++;
      r.ext(() => {});
    },
  };
  const sentinel = Error("getter");
  for (const duplicate of [first, { ...first }]) {
    const host = createHost();
    const error = await expectRejectCode(
      host.boot([first, duplicate]),
      "DUPLICATE_PLUGIN",
    );
    expect(error.details).toEqual({
      pluginId: first.id,
      sameReference: duplicate === first,
      operation: "boot",
    });
    expect(host.phase()).toBe("stopped");
  }
  const host = createHost();
  await expect(
    host.boot([
      first,
      {
        id: "last",
        get register(): never {
          throw sentinel;
        },
      },
    ]),
  ).rejects.toBe(sentinel);
  expect(calls).toBe(0);
  expect(host.phase()).toBe("stopped");
});

test("a changed entry is collected again after detach and a failed admission reserves no identity", async () => {
  const host = createHost();
  let reserved = false;
  const plugin = {
    id: "switch",
    register(r: Registrar) {
      if (reserved) r.task("job", { execute() {} });
      r.ext(() => {});
    },
  };
  await host.boot([plugin]);
  expect(host.unmount(plugin.id)).toBe(true);
  reserved = true;
  expectZeroError(() => host.mount(plugin), "PLUGIN_REQUIRES_BOOT");
  expect(host.inspect().plugins).toEqual([]);
  reserved = false;
  host.mount(plugin);
  expect(host.unmount(plugin.id)).toBe(true);
  await host.shutdown();
});

test("unmount validates the exact ID without coercing objects or accessing their properties", async () => {
  const host = createHost();
  const plugin = {
    id: "live",
    register(r: Registrar) {
      r.ext(() => {});
    },
  };
  await host.boot([plugin]);
  const hostile = new Proxy(
    {},
    {
      get() {
        throw Error("do not read");
      },
    },
  );
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const id of [
    null,
    undefined,
    1,
    false,
    Symbol(),
    ["live"],
    hostile,
    revoked.proxy,
    "",
    " ",
    " live",
    "live\n",
  ]) {
    const err = expectZeroError(
      () => host.unmount(id as string),
      "INVALID_ARGUMENT",
    );
    expect(err.details).toEqual({ context: "unmount()", field: "pluginId" });
  }
  // @ts-expect-error Unmount requires a plugin ID.
  expectZeroError(() => host.unmount(plugin), "INVALID_ARGUMENT");
  const snapshot = host.inspect().plugins[0]!;
  // @ts-expect-error A snapshot is not an ID.
  expectZeroError(() => host.unmount(snapshot), "INVALID_ARGUMENT");
  expect(host.unmount("LIVE")).toBe(false);
  expect(host.unmount("live")).toBe(true);
  await host.shutdown();
});
