import { describe, expect, test } from "bun:test";
import {
  type BootContext,
  createHost,
  defineDynamicPlugin,
  defineService,
  defineStaticPlugin,
  type ServiceDefinition,
  type StaticPluginDefinition,
} from "../../../src/index.ts";
import { type BootUnit, planStaticBoot } from "../../../src/layer1/planner.ts";
import type { DepSnapshot } from "../../../src/layer1/validate.ts";

type Service = ServiceDefinition<number>;
type DepEntry = readonly [string, Service];

interface ScaleNode {
  readonly index: number;
  readonly kind: "provide" | "run";
  readonly pluginId: string;
  readonly service?: Service;
  readonly deps: DepEntry[];
  readonly optDeps: DepEntry[];
}

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

function makeWideDag(size: number): ScaleNode[] {
  const random = createRandom(0x5ca1e001);
  const nodes: ScaleNode[] = [];
  const providers: ScaleNode[] = [];
  for (let index = 0; index < size; index++) {
    const kind = index === 0 || random() < 0.65 ? "provide" : "run";
    const node: ScaleNode = {
      index,
      kind,
      pluginId: `scale:plugin:${index % 20}`,
      ...(kind === "provide"
        ? { service: defineService<number>(`scale:service:${index}`) }
        : {}),
      deps: [],
      optDeps: [],
    };

    if (providers.length > 0) {
      const required = providers[Math.floor(random() * providers.length)]!;
      node.deps.push(["required", required.service!]);
      if (index % 10 === 0) {
        const wide = shuffled(providers, random).slice(0, 8);
        for (const [wideIndex, upstream] of wide.entries()) {
          if (upstream !== required) {
            node.deps.push([`wide_${wideIndex}`, upstream.service!]);
          }
        }
      }
      if (random() < 0.6) {
        const optional = providers[Math.floor(random() * providers.length)]!;
        node.optDeps.push(["optional", optional.service!]);
      }
    }
    if (index % 11 === 0) {
      node.optDeps.push([
        "absent",
        defineService<number>(`scale:absent:${index}`),
      ]);
    }

    nodes.push(node);
    if (kind === "provide") providers.push(node);
  }
  return shuffled(nodes, random);
}

function effectiveUpstreams(
  node: ScaleNode,
  providers: ReadonlyMap<Service, ScaleNode>,
): ScaleNode[] {
  const upstreams = new Set<ScaleNode>();
  for (const [, service] of [...node.deps, ...node.optDeps]) {
    const upstream = providers.get(service);
    if (upstream) upstreams.add(upstream);
  }
  return [...upstreams];
}

function toScalePlugins(
  nodes: readonly ScaleNode[],
  startOrder: number[],
  disposeOrder: number[],
): StaticPluginDefinition[] {
  const providers = new Map(
    nodes.flatMap((node) =>
      node.kind === "provide" ? [[node.service!, node] as const] : [],
    ),
  );
  const dependents = new Map<number, Set<number>>();
  for (const node of nodes) {
    for (const upstream of effectiveUpstreams(node, providers)) {
      let downstreams = dependents.get(upstream.index);
      if (!downstreams) {
        downstreams = new Set<number>();
        dependents.set(upstream.index, downstreams);
      }
      downstreams.add(node.index);
    }
  }

  const alive = new Set<number>();
  const started = new Set<number>();
  const disposed = new Set<number>();
  const execute = (
    node: ScaleNode,
    ctx: BootContext<unknown, unknown>,
  ): void => {
    startOrder.push(node.index);
    started.add(node.index);
    for (const upstream of effectiveUpstreams(node, providers)) {
      expect(alive.has(upstream.index)).toBe(true);
    }
    ctx.onDispose(() => {
      disposeOrder.push(node.index);
      for (const upstream of effectiveUpstreams(node, providers)) {
        expect(alive.has(upstream.index)).toBe(true);
      }
      for (const downstream of dependents.get(node.index) ?? []) {
        if (started.has(downstream))
          expect(disposed.has(downstream)).toBe(true);
      }
      disposed.add(node.index);
      alive.delete(node.index);
    });
    if (node.kind === "provide") alive.add(node.index);
  };

  const pluginIds = [...new Set(nodes.map((node) => node.pluginId))];
  return pluginIds.map((pluginId) =>
    defineStaticPlugin(pluginId, (boot) => {
      for (const node of nodes.filter((item) => item.pluginId === pluginId)) {
        const spec = {
          deps: Object.fromEntries(node.deps),
          optDeps: Object.fromEntries(node.optDeps),
        };
        if (node.kind === "provide") {
          boot.provide(node.service!, {
            ...spec,
            create: (ctx) => {
              execute(node, ctx);
              return node.index;
            },
          });
        } else {
          boot.run(`run_${node.index}`, {
            ...spec,
            execute: (ctx) => {
              execute(node, ctx);
            },
          });
        }
      }
    }),
  );
}

function makeDeepChain(size: number): {
  readonly units: readonly BootUnit[];
  readonly expectedOrder: readonly BootUnit[];
} {
  const services = Array.from({ length: size }, (_, index) =>
    defineService<number>(`depth:service:${index}`),
  );
  const expectedOrder = services.map((service, index): BootUnit => {
    const previous = services[index - 1];
    const deps: DepSnapshot =
      previous === undefined
        ? []
        : [["previous", { ref: previous, id: previous.id }]];
    return {
      kind: "provide",
      pluginId: "depth",
      service,
      serviceId: service.id,
      label: `service "${service.id}" (plugin "depth")`,
      deps,
      optDeps: [],
      create: () => index,
    };
  });
  return { units: [...expectedOrder].reverse(), expectedOrder };
}

describe("layer1 scale and dependency-depth verification", () => {
  test("runs 500 static units and 500 dynamic plugins within budget", async () => {
    const nodes = makeWideDag(500);
    const staticStartOrder: number[] = [];
    const staticDisposeOrder: number[] = [];
    const dynamicDisposeOrder: number[] = [];
    const plugins = toScalePlugins(nodes, staticStartOrder, staticDisposeOrder);
    const dynamics = Array.from({ length: 500 }, (_, index) =>
      defineDynamicPlugin(`scale:dynamic:${index}`, (ctx) => {
        ctx.onDispose(() => {
          dynamicDisposeOrder.push(index);
        });
      }),
    );
    const host = createHost();

    const startedAt = performance.now();
    await host.boot(plugins);
    host.mountAll(dynamics);
    expect(host.mountedPlugins()).toEqual(dynamics);
    await host.shutdown();
    const elapsed = performance.now() - startedAt;

    expect(staticStartOrder.length).toBe(500);
    expect(new Set(staticStartOrder).size).toBe(500);
    expect(staticDisposeOrder).toEqual([...staticStartOrder].reverse());
    expect(dynamicDisposeOrder).toEqual(
      Array.from({ length: 500 }, (_, index) => 499 - index),
    );
    expect(staticDisposeOrder.length + dynamicDisposeOrder.length).toBe(1000);
    expect(host.phase()).toBe("stopped");
    expect(elapsed, `wide lifecycle took ${elapsed.toFixed(1)}ms`).toBeLessThan(
      500,
    );
  });

  test("plans reversed linear chains up to 10000 nodes without stack overflow", () => {
    for (const size of [200, 1000, 3000, 8000, 10_000]) {
      const { units, expectedOrder } = makeDeepChain(size);
      const planned = planStaticBoot(units);
      expect(planned.length, `depth ${size}`).toBe(size);
      for (let index = 0; index < size; index++) {
        const expected = expectedOrder[index]!;
        const actual = planned[index]!;
        expect(actual.unit, `depth ${size}, index ${index}`).toBe(expected);
        expect(actual.descriptor).toMatchObject({
          kind: "provide",
          pluginId: "depth",
          serviceId: `depth:service:${index}`,
        });
      }
    }
  });
});
