# uniz

This Bun workspace contains [`@escyezi/half`](packages/half/README.md), a Bun-first application framework, and [`@escyezi/zero`](packages/zero/src/layer1/README.md), its in-memory plugin framework with zero runtime dependencies.

## Half application

Run the [interactive example](apps/example/README.md) from the repository root. Try `help`, `aliases`, `hi Half`, `ping`, `stats` and `exit`.

```bash
bun install --frozen-lockfile
bun run example
```

The [entry point](apps/example/main.ts) starts Half. Its eight plugins provide the command line, dispatch, middleware and commands. Edit [config.toml](apps/example/config.toml) and restart to change the enabled plugins or settings.

## Zero host

Each plugin has an ID and one synchronous [`register(r)` function](packages/zero/src/layer0/README.md). It can declare services, tasks and extensions together. The host starts services and tasks in dependency order. For plugins that only contribute extensions, you can call `host.mount(definition)` and `host.unmount(id)` while the host runs.

The [example](packages/zero/example/main.ts) uses a [scoped registry](packages/zero/src/layer2/README.md) to add, remove and remount a counter command.

```bash
bun packages/zero/example/main.ts
```

## Workspace checks

```bash
bun install --frozen-lockfile
bun run lint
bun run test
```

`bun run lint` checks formatting, types, Sheriff layer boundaries, import cycles and unused code. Use `bun run fmt` to format TypeScript. The [verification guide](packages/zero/test/verification/PLAN.md) covers focused tests and the [standalone Bun and Node.js smoke test](packages/zero/test/verification/gc/PLAN.md).

The [migration plan](doc/plan/zero-unified-plugin/PLAN.md) and [verification report](doc/plan/zero-unified-plugin/REPORT.md) document the switch from separate static and dynamic plugins to a single registration function.
