import { expect, test } from "bun:test";
import {
  createHost,
  defineService,
  type PluginDefinition,
} from "../../../src/index.ts";
import { createRng } from "./oracle.ts";

test("shuffled boot batches keep input order for extensions, graph order for units and reverse both on failure", async () => {
  const rng = createRng(0xd1ce);
  for (let iteration = 0; iteration < 100; iteration++) {
    const host = createHost();
    const token = defineService<string>("ready");
    const entries = rng.shuffle([
      { id: "provider", units: true, count: rng.int(0, 3) },
      { id: "consumer", units: true, count: rng.int(1, 3) },
      { id: "passive", units: true, count: 0 },
      { id: "first", units: false, count: rng.int(1, 3) },
      { id: "second", units: false, count: rng.int(1, 3) },
    ]);
    const expected = entries.flatMap(({ id, count }) =>
      Array.from({ length: count }, (_, i) => id + "-" + i),
    );
    const failed =
      iteration % 2 === 0 ? rng.int(0, expected.length - 1) : undefined;
    const primary = Error("abort-" + iteration);
    const trace: string[] = [];
    const registrations: string[] = [];
    const inputs: PluginDefinition[] = entries.map(({ id, count, units }) => ({
      id,
      register(r) {
        registrations.push(r.id);
        for (let i = 0; i < count; i++)
          r.ext((ctx) => {
            expect(ctx.use(token)).toBe("ready");
            const label = ctx.id + "-" + i;
            trace.push(label);
            ctx.onDispose(() => trace.push("-" + label));
            if (label === expected[failed ?? -1]) throw primary;
          });
        if (!units) return;
        if (id === "provider") {
          r.service(token, {
            create(ctx) {
              trace.push("create");
              ctx.onDispose(() => {
                trace.push("-create");
              });
              return "ready";
            },
          });
        } else {
          r.task("job", {
            deps: { token },
            execute(ctx) {
              trace.push(ctx.id);
              ctx.onDispose(() => {
                trace.push("-" + ctx.id);
              });
            },
          });
        }
      },
    }));
    const mounted = expected.slice(
      0,
      failed === undefined ? expected.length : failed + 1,
    );
    const boot = host.boot(inputs);
    if (failed === undefined) {
      expect(await boot).toBeUndefined();
      expect(host.inspect().plugins).toEqual(
        entries.map(({ id, units, count }) => ({
          pluginId: id,
          mounted: count > 0,
          removable: !units,
          disposeHookCount: count,
        })),
      );
      if (rng.bool()) await host.start();
      await host.shutdown();
    } else {
      await expect(boot).rejects.toBe(primary);
    }
    expect(registrations).toEqual(entries.map((p) => p.id));
    const tasks = entries
      .filter((p) => p.units && p.id !== "provider")
      .map((p) => p.id);
    const forward = ["create", ...tasks, ...mounted];
    expect(trace).toEqual([
      ...forward,
      ...forward.toReversed().map((label) => "-" + label),
    ]);
    expect(host.inspect()).toEqual({
      phase: "stopped",
      plugins: [],
      services: [],
    });
  }
});
