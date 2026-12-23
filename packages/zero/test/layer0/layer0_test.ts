import { testPlugin, testExtension } from "../fixtures.ts";
import type { PluginDefinition } from "../../src/index.ts";
import { describe, expect, test } from "bun:test";
import type {
  BootContext,
  Registrar,
  DisposeScope,
  LifecycleHook,
  MountContext,
} from "../../src/layer0/context.ts";
import { type PluginRegister } from "../../src/layer0/plugin.ts";
import {
  type AnyServiceDefinition,
  defineService,
  type ServiceDefinition,
  type ServiceImplementation,
} from "../../src/layer0/service.ts";

interface Animal {
  name: string;
}

interface Dog extends Animal {
  bark(): string;
}

interface AppConfig {
  dsn: string;
}

interface MetricsService {
  inc(name: string): void;
}

interface DbPool {
  close(): Promise<void>;
}

interface DbService {
  query(sql: string): string;
}

interface Command {
  name: string;
  run(args: string[]): void;
}

interface CommandService {
  register(scope: DisposeScope, cmd: Command): void;
  list(): readonly Command[];
}

describe("layer0 service and plugin definitions", () => {
  test("defines frozen services with distinct object identity and separate plugin identities", () => {
    const dbService = defineService<DbService>("core:db");
    const dbServiceDuplicateId = defineService<DbService>("core:db");
    const dbServiceV2 = defineService<DbService>("core:db@2");
    const cmdService = defineService<CommandService>("cli:commands");

    expect(dbService.id).toBe("core:db");
    expect(dbServiceDuplicateId.id).toBe("core:db");
    expect(dbService).not.toBe(dbServiceDuplicateId);
    expect(dbServiceV2.id).toBe("core:db@2");
    expect(cmdService.id).toBe("cli:commands");
    expect(Object.isFrozen(dbService)).toBe(true);
    expect(Object.isFrozen(dbServiceDuplicateId)).toBe(true);
    expect(Object.isFrozen(dbServiceV2)).toBe(true);
    expect(Object.isFrozen(cmdService)).toBe(true);

    const services: readonly AnyServiceDefinition[] = [
      dbService,
      dbServiceV2,
      cmdService,
    ];
    expect(services.map((s) => s.id)).toEqual([
      "core:db",
      "core:db@2",
      "cli:commands",
    ]);

    const register: PluginRegister = (r) => r.ext(() => {});
    const definition: PluginDefinition = { id: "example", register };
    expect(definition.register).toBe(register);
    const checkReadOnly = (): void => {
      // @ts-expect-error Plugin identity is read-only.
      definition.id = "other";
      // @ts-expect-error Identity is required on the Host definition.
      const missing: PluginDefinition = { register };
      void missing;
    };
    expect(typeof checkReadOnly).toBe("function");
  });
  test("enforces compile-time invariance, service and task dependency inference, and extension lookups", () => {
    const dogService = defineService<Dog>("typed:dog");
    const animalService = defineService<Animal>("typed:animal");
    const configService = defineService<AppConfig>("app:config");
    const metricsService = defineService<MetricsService>("app:metrics");
    const dbService = defineService<DbService>("app:db");
    const cmdService = defineService<CommandService>("app:commands");

    type DogImpl = ServiceImplementation<typeof dogService>;
    const dog: DogImpl = { name: "fido", bark: () => "woof" };
    const animal: Animal = { name: "generic" };
    expect(dog.bark()).toBe("woof");
    expect(animal.name).toBe("generic");

    // @ts-expect-error ServiceDefinition<T> must not be covariant
    const _noCovar: ServiceDefinition<Animal> = dogService;
    expect(_noCovar.id).toBe("typed:dog");

    // @ts-expect-error ServiceDefinition<T> must not be contravariant
    const _noContra: ServiceDefinition<Dog> = animalService;
    expect(_noContra.id).toBe("typed:animal");

    const erasedService: AnyServiceDefinition = dogService;
    // @ts-expect-error AnyServiceDefinition must not assign back to ServiceDefinition<T>
    const _noFromAny: ServiceDefinition<Dog> = erasedService;
    expect(_noFromAny.id).toBe("typed:dog");

    // @ts-expect-error Plain object literal must not satisfy ServiceDefinition<T>
    const _noLiteral: ServiceDefinition<Dog> = { id: "typed:dog" };
    expect(_noLiteral.id).toBe("typed:dog");

    const acceptScope = (scope: DisposeScope): string => scope.id;
    const acceptBoot = (ctx: BootContext): string => ctx.id;
    const acceptPoolBoot = (
      ctx: BootContext<{ readonly pool: DbPool }>,
    ): void => void ctx.deps.pool;

    const poolService = defineService<DbPool>("db:_pool");
    const dbPlugin = testPlugin("db", (boot) => {
      // Subtype implementation returned for ServiceDefinition<Animal>.
      boot.service(animalService, {
        create: () => dog,
      });

      // Required + optional dependencies with async factory and async onDispose.
      boot.service(poolService, {
        deps: { config: configService },
        optDeps: { metrics: metricsService },
        create: async (ctx) => {
          const cfg: AppConfig = ctx.deps.config;
          const opt: MetricsService | undefined = ctx.optDeps.metrics;
          acceptScope(ctx);
          acceptBoot(ctx);
          const pool: DbPool = {
            close: async () => {
              opt?.inc(`${ctx.id}:${cfg.dsn}`);
            },
          };
          ctx.onDispose(() => pool.close());
          return pool;
        },
      });

      // Required dependency with destructured ctx and both sync/async onDispose.
      boot.service(dbService, {
        deps: { pool: poolService },
        create: (ctx) => {
          acceptPoolBoot(ctx);
          const {
            deps: { pool },
            id,
            onStart,
            onStop,
            onDispose,
          } = ctx;
          const startHook: LifecycleHook = (signal) => {
            void signal.aborted;
          };
          const stopHook: LifecycleHook = async (signal) => {
            void signal.aborted;
          };
          onStart(startHook);
          onStart(() => {});
          onStop(stopHook);
          onStop(() => {});
          onDispose(() => {});
          onDispose(async () => {});
          return {
            query: (sql) => `${id}:${typeof pool.close}:${sql}`,
          };
        },
      });

      // No dependencies, sync factory without parameters.
      boot.service(cmdService, {
        create: () => {
          const map = new Map<
            string,
            { readonly owner: string; readonly cmd: Command }
          >();
          return {
            register(scope: DisposeScope, cmd: Command): void {
              const existing = map.get(cmd.name);
              if (existing) {
                throw new Error(
                  `Duplicate command: ${cmd.name} (${existing.owner})`,
                );
              }
              const entry = { owner: scope.id, cmd };
              scope.onDispose(() => {
                if (map.get(cmd.name) === entry) {
                  map.delete(cmd.name);
                }
              });
              map.set(cmd.name, entry);
            },
            list(): readonly Command[] {
              return [...map.values()].map((entry) => entry.cmd);
            },
          };
        },
      });

      // No dependencies, using BootContext teardown handle directly without placeholder param.
      boot.task("noop-teardown", {
        execute: (ctx) => {
          ctx.onDispose(() => {});
        },
      });

      // Shared keys across deps and optDeps do not collide on separate namespaces.
      boot.task("shared-key-namespaces", {
        deps: { shared: configService },
        optDeps: { shared: metricsService },
        execute: (ctx) => {
          const cfg: AppConfig = ctx.deps.shared;
          const opt: MetricsService | undefined = ctx.optDeps.shared;
          opt?.inc(cfg.dsn);
        },
      });

      // Pure-consumer static boot task with required + optional deps and DisposeScope usage.
      boot.task("register-ping", {
        deps: { commands: cmdService, db: dbService },
        optDeps: { metrics: metricsService },
        execute: async (ctx) => {
          const opt: MetricsService | undefined = ctx.optDeps.metrics;
          ctx.deps.commands.register(ctx, {
            name: "ping",
            run: (args) => {
              opt?.inc("ping");
              ctx.deps.db.query(args.join(" "));
            },
          });
          ctx.onDispose(async () => {});
        },
      });
    });

    const featurePlugin = testExtension("feature", (ctx) => {
      const db: DbService = ctx.use(dbService);
      const opt: AppConfig | undefined = ctx.tryUse(configService);
      const commands: CommandService = ctx.use(cmdService);

      commands.register(ctx, {
        name: `${ctx.id}:${opt?.dsn ?? ""}`,
        run: (args) => {
          db.query(`${commands.list().length}:${args.join(" ")}`);
        },
      });
      ctx.onDispose(() => {});
    });

    expect(dbPlugin.id).toBe("db");
    expect(featurePlugin.id).toBe("feature");

    const checkRejections = (
      boot: Registrar,
      ctx: BootContext,
      mount: MountContext,
      scope: DisposeScope,
    ): void => {
      acceptScope(ctx);
      acceptScope(mount);

      // @ts-expect-error Bare BootContext does not satisfy typed BootContext requiring deps
      acceptPoolBoot(ctx);
      // @ts-expect-error Registrar is not assignable to DisposeScope
      acceptScope(boot);
      // @ts-expect-error Registrar has no service lookup.
      boot.use(dogService);
      // @ts-expect-error Registrar does not own a cleanup scope.
      boot.onDispose(() => {});
      // @ts-expect-error MountContext cannot declare extensions.
      mount.ext(() => {});
      // @ts-expect-error Registrar does not expose onStart
      boot.onStart(() => {});
      // @ts-expect-error Registrar.service requires an object spec, not a raw factory
      boot.service(dogService, () => dog);
      boot.service(dogService, {
        // @ts-expect-error create return type is checked against ServiceDefinition<T> via NoInfer<T>
        create: () => animal,
      });
      boot.service(dogService, {
        // @ts-expect-error async create return type is checked against ServiceDefinition<T>
        create: async () => animal,
      });
      // @ts-expect-error Registrar.service rejects plain object literal as service
      boot.service({ id: "typed:dog" }, { create: () => dog });
      // @ts-expect-error Registrar.service rejects AnyServiceDefinition as service
      boot.service(erasedService, { create: () => dog });
      boot.service(dogService, {
        // @ts-expect-error deps rejects plain object literal
        deps: { bad: { id: "typed:dog" } },
        create: () => dog,
      });
      boot.service(dogService, {
        // @ts-expect-error deps rejects AnyServiceDefinition
        deps: { bad: erasedService },
        create: () => dog,
      });
      boot.service(dogService, {
        // @ts-expect-error optDeps rejects plain object literal
        optDeps: { bad: { id: "typed:dog" } },
        create: () => dog,
      });
      boot.service(dogService, {
        // @ts-expect-error optDeps rejects AnyServiceDefinition
        optDeps: { bad: erasedService },
        create: () => dog,
      });
      boot.service(dogService, {
        optDeps: { config: configService },
        create: (bootCtx) => {
          // @ts-expect-error optDeps value may be undefined
          const dsn: string = bootCtx.optDeps.config.dsn;
          void dsn;
          return dog;
        },
      });
      boot.service(dogService, {
        deps: { config: configService },
        optDeps: { metrics: metricsService },
        create: (bootCtx) => {
          // @ts-expect-error resolved deps bag is readonly
          bootCtx.deps.config = { dsn: "override" };
          // @ts-expect-error ctx.deps property itself is readonly
          bootCtx.deps = { config: { dsn: "override" } };
          // @ts-expect-error resolved optDeps bag is readonly
          bootCtx.optDeps.metrics = undefined;
          // @ts-expect-error ctx.optDeps property itself is readonly
          bootCtx.optDeps = { metrics: undefined };
          return dog;
        },
      });
      boot.service(dogService, {
        create: (bootCtx) => {
          // @ts-expect-error cannot access undeclared dependency key on ctx.deps
          const missing = bootCtx.deps.missing;
          // @ts-expect-error cannot access undeclared dependency key on ctx.optDeps
          const optMissing = bootCtx.optDeps.missing;
          void missing;
          void optMissing;
          return dog;
        },
      });

      // @ts-expect-error boot.task requires a name as its first argument
      boot.task({ execute: () => {} });
      boot.task("bad-deps", {
        // @ts-expect-error boot.task deps rejects plain object literal
        deps: { bad: { id: "typed:dog" } },
        execute: () => {},
      });
      boot.task("bad-opt-deps", {
        // @ts-expect-error boot.task optDeps rejects plain object literal
        optDeps: { bad: { id: "typed:dog" } },
        execute: () => {},
      });
      boot.task("bad-return", {
        // @ts-expect-error boot.task async execute must resolve to void
        execute: async () => 123,
      });

      // @ts-expect-error BootContext no longer exposes use
      ctx.use(dogService);
      // @ts-expect-error BootContext no longer exposes tryUse
      ctx.tryUse(dogService);

      // @ts-expect-error MountContext.use rejects plain object literal
      mount.use({ id: "typed:dog" });
      // @ts-expect-error MountContext.use rejects AnyServiceDefinition
      mount.use(erasedService);
      // @ts-expect-error MountContext no longer exposes useN
      mount.useN(dogService);
      // @ts-expect-error MountContext no longer exposes service
      mount.service(dogService, dog);
      // @ts-expect-error MountContext.onUnmount was unified into onDispose
      mount.onUnmount(() => {});
      // @ts-expect-error MountContext must not expose onStart
      mount.onStart(() => {});
      // @ts-expect-error MountContext must not expose onStop
      mount.onStop(() => {});
      // @ts-expect-error DisposeScope does not expose use
      scope.use(dogService);
      // @ts-expect-error DisposeScope does not expose tryUse
      scope.tryUse(dogService);
      // @ts-expect-error DisposeScope must not expose onStart
      scope.onStart(() => {});
      // @ts-expect-error DisposeScope must not expose onStop
      scope.onStop(() => {});
      // @ts-expect-error Registrar does not expose onStop
      boot.onStop(() => {});
      // @ts-expect-error BootContext.onStart hook signal parameter must be AbortSignal
      ctx.onStart((bad: number) => void bad);
      // @ts-expect-error BootContext.onStop hook signal parameter must be AbortSignal
      ctx.onStop((bad: number) => void bad);
    };
    expect(typeof checkRejections).toBe("function");
  });
});
