import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension, type PluginRegister } from "@escyezi/zero";
import * as v from "valibot";
import {
  configService,
  createHalfApp,
  defineConfig,
  directorySource,
  type Environment,
  environmentService,
  type Logger,
  loggerService,
  type PluginCandidate,
  requestStopService,
  supervisorService,
} from "@escyezi/half";

let root: string;
let logger: Logger;
let errors: unknown[];
let warnings: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "half-"));
  errors = [];
  warnings = [];
  logger = {
    debug() {},
    info() {},
    warn(message) {
      warnings.push(message);
    },
    error(_message, error) {
      errors.push(error);
    },
  };
});

afterEach(() => rm(root, { recursive: true, force: true }));

function fixture(register: PluginRegister): PluginCandidate {
  return { id: "fixture", origin: "in memory", load: () => register };
}

function appWith(register: PluginRegister) {
  return createHalfApp({
    root,
    logger,
    configLoader: () => ({}),
    pluginSources: [() => [fixture(register)]],
  });
}

test("one environment, logger and immutable typed snapshot per run", async () => {
  const config = defineConfig(
    "bot.greeting",
    v.object({
      users: v.array(v.object({ name: v.string() })),
      prefix: v.optional(v.string(), "Hi"),
    }),
  );
  const users = [{ name: "Ada" }];
  const order: string[] = [];
  let environment: Environment;
  let lifetime: AbortSignal | undefined;
  const plugin = fixture((r) => {
    r.task("consumer", {
      deps: {
        settings: config.service,
        log: loggerService,
        supervisor: supervisorService,
      },
      execute(ctx) {
        lifetime = ctx.deps.supervisor.signal;
        expect(ctx.deps.log).toBe(logger);
        expect(ctx.deps.settings.prefix).toBe("Hi");
        expect(Object.isFrozen(ctx.deps.settings.users)).toBe(true);
        expect(Object.isFrozen(ctx.deps.settings.users[0])).toBe(true);
        ctx.onStart(() => {
          order.push("start");
        });
        ctx.onStop(async () => {
          await Promise.resolve();
          expect(lifetime?.aborted).toBe(false);
          order.push("stop");
        });
      },
    });
    r.ext((ctx) => {
      expect(ctx.use(environmentService)).toBe(environment);
      const settings = ctx.use(config.service);
      expect(ctx.use(configService)).toEqual({ "bot.greeting": settings });
      expect(ctx.use(configService)["bot.greeting"]).toBe(settings);
      users[0].name = "changed";
      expect(settings.users[0].name).toBe("Ada");
      order.push("mount");
      const stop = ctx.use(requestStopService);
      setImmediate(stop);
      ctx.onDispose(() => {
        order.push("unmount");
      });
    });
  });
  const app = createHalfApp({
    root,
    logger,
    configLoader: async (env) => {
      order.push("config");
      environment = env;
      expect(env.root).toBe(root);
      expect(env.dataDir).toBe(join(root, "data"));
      expect((await stat(env.dataDir)).isDirectory()).toBe(true);
      expect(Object.isFrozen(env.env)).toBe(true);
      return { bot: { greeting: { users } }, secret: "unrelated" };
    },
    pluginSources: [
      (env) => {
        expect(env).toBe(environment);
        order.push("first");
        return [{ ...plugin, loadConfig: () => config }];
      },
      async () => {
        order.push("second");
        return [];
      },
    ],
  });
  await app.run();
  expect(order).toEqual([
    "config",
    "first",
    "second",
    "mount",
    "start",
    "stop",
    "unmount",
  ]);
  expect(lifetime?.aborted).toBe(true);
  expect(errors).toEqual([]);
  await expect(app.run()).rejects.toThrow("already run");
});

test("disabled manifest ID skips both modules even when folder names differ", async () => {
  const dir = join(root, "extra", "unrelated-name");
  await Bun.write(join(dir, "manifest.json"), '{"id":"off"}');
  for (const file of ["config.ts", "plugin.ts"]) {
    await Bun.write(join(dir, file), 'throw new Error("should not load")');
  }
  await createHalfApp({
    root,
    logger,
    configLoader: () => ({ plugins: { off: false, absent: true } }),
    pluginSources: [
      directorySource("extra"),
      () => [
        fixture(
          defineExtension((ctx) => {
            setImmediate(ctx.use(requestStopService));
          }),
        ),
      ],
    ],
  }).run();
  expect(warnings).toHaveLength(1);
});

test("IDs are unique across sources before filtering or importing any module", async () => {
  const loads: string[] = [];
  const source = (origin: string) => () => [
    {
      id: "same",
      origin,
      load() {
        loads.push(origin);
        return defineExtension(() => {});
      },
      loadConfig(): never {
        throw new Error("unexpected import");
      },
    },
  ];
  const app = createHalfApp({
    root,
    logger,
    configLoader: () => ({ plugins: { same: false } }),
    pluginSources: [source("folder-a"), source("folder-b")],
  });
  await expect(app.run()).rejects.toThrow(/same.*folder-a.*folder-b/);
  expect(loads).toEqual([]);
});

test("invalid configuration fails before importing entries and redacts values", async () => {
  const config = defineConfig("auth", v.object({ key: v.number() }));
  let imported = false;
  const app = createHalfApp({
    root,
    logger,
    configLoader: () => ({ auth: { key: "secret-value" } }),
    pluginSources: [
      () => [
        {
          id: "auth",
          origin: "local",
          loadConfig: () => config,
          load() {
            imported = true;
            return defineExtension(() => {});
          },
        },
      ],
    ],
  });
  await expect(app.run()).rejects.toThrow("auth.key expected number");
  expect(imported).toBe(false);
  expect(errors).toHaveLength(1);
  expect(Bun.inspect(errors)).not.toContain("secret-value");
});

test("a throwing schema transform cannot leak configuration through the logger", async () => {
  const config = defineConfig(
    "auth",
    v.object({
      key: v.pipe(
        v.string(),
        v.transform((value) => {
          throw new Error(value);
        }),
      ),
    }),
  );
  const app = createHalfApp({
    root,
    logger,
    configLoader: () => ({ auth: { key: "private-marker" } }),
    pluginSources: [() => [{ ...fixture(() => {}), loadConfig: () => config }]],
  });
  await expect(app.run()).rejects.toThrow("schema threw while validating auth");
  expect(Bun.inspect(errors)).not.toContain("private-marker");
});

test("invalid switches fail with the field path and an empty source list bypasses scanning", async () => {
  await expect(
    createHalfApp({
      root,
      logger,
      configLoader: () => ({ plugins: { bad: "false" } }),
      pluginSources: [],
    }).run(),
  ).rejects.toThrow("plugins.bad must be a boolean");
  const app = createHalfApp({
    root,
    logger,
    pluginSources: [],
    configLoader() {
      setImmediate(app.requestStop);
      return {};
    },
  });
  await app.run();
});

test("bootstrap failures reach the chosen logger and remove signal handlers", async () => {
  const before = ["SIGINT", "SIGTERM"].map((s) => process.listenerCount(s));
  const failure = new Error("read failure");
  const app = createHalfApp({
    root,
    logger,
    configLoader: () => {
      throw failure;
    },
  });
  await expect(app.run()).rejects.toBe(failure);
  expect(errors).toEqual([failure]);
  expect(["SIGINT", "SIGTERM"].map((s) => process.listenerCount(s))).toEqual(
    before,
  );
});

test("a stop requested during boot skips start and releases boot resources", async () => {
  const order: string[] = [];
  await appWith((r) => {
    r.task("cancel", {
      deps: { stop: requestStopService },
      execute(ctx) {
        ctx.onStart(() => {
          order.push("start");
        });
        ctx.onDispose(() => {
          order.push("dispose");
        });
        ctx.deps.stop();
      },
    });
  }).run();
  expect(order).toEqual(["dispose"]);
  expect(errors).toEqual([]);
});

test("stopping during start cancels the active hook and waits for rollback", async () => {
  const order: string[] = [];
  const app = appWith((r) => {
    r.task("cancel", {
      execute(ctx) {
        ctx.onStart(async (signal) => {
          app.requestStop();
          expect(signal.aborted).toBe(true);
          order.push("start");
        });
        ctx.onStop(() => {
          order.push("stop");
        });
        ctx.onDispose(() => {
          order.push("dispose");
        });
      },
    });
  });
  await app.run();
  expect(order).toEqual(["start", "stop", "dispose"]);
  expect(errors).toEqual([]);
});

test("an independent start failure during cancellation still reaches the caller", async () => {
  const failure = new Error("connection failed");
  const app = appWith((r) => {
    r.task("connect", {
      execute(ctx) {
        ctx.onStart(() => {
          app.requestStop();
          throw failure;
        });
      },
    });
  });
  await expect(app.run()).rejects.toMatchObject({ cause: failure });
  expect(errors).toHaveLength(1);
});

test("start failure is logged after Zero rolls back while cleanup failures remain visible", async () => {
  const order: string[] = [];
  const app = appWith((r) => {
    r.task("fail", {
      execute(ctx) {
        ctx.onStart(() => {
          throw new Error("start failed");
        });
        ctx.onStop(() => {
          order.push("stop");
        });
        ctx.onDispose(() => {
          expect(errors).toEqual([]);
          order.push("dispose");
          throw new Error("dispose failed");
        });
      },
    });
  });
  await expect(app.run()).rejects.toMatchObject({ code: "ROLLBACK_FAILED" });
  expect(order).toEqual(["stop", "dispose"]);
  expect(errors).toHaveLength(1);
});
