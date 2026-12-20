import { describe, expect, test } from "bun:test";
import {
  type BootContext,
  createHost,
  defineService,
  defineStaticPlugin,
  type ServiceDefinition,
  type StaticPluginDefinition,
} from "../../../src/index.ts";
import { type BootUnit, planStaticBoot } from "../../../src/layer1/planner.ts";
import type { DepSnapshot } from "../../../src/layer1/validate.ts";
import {
  expectRejectCode,
  expectZeroError,
} from "../../layer1/test_helpers.ts";

type Service = ServiceDefinition<unknown>;
type DepEntry = readonly [string, Service];
type GraphShape =
  "sparse" | "medium" | "dense" | "full" | "star" | "diamond" | "chain";

interface GraphNode {
  readonly id: string;
  readonly kind: "provide" | "run";
  readonly pluginId: string;
  readonly service?: Service;
  deps: DepEntry[];
  optDeps: DepEntry[];
}

interface Rng {
  int(minInclusive: number, maxInclusive: number): number;
  bool(probability?: number): boolean;
  pick<T>(items: readonly T[]): T;
  shuffle<T>(items: readonly T[]): T[];
}

const NODE_SIZES = [0, 1, 2, 3, 5, 10, 25, 60, 120] as const;
const GRAPH_SHAPES: readonly GraphShape[] = [
  "sparse",
  "medium",
  "dense",
  "full",
  "star",
  "diamond",
  "chain",
];

function readPositiveIntEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

const BASE_SEED = readPositiveIntEnv("ZERO_GRAPH_SEED") ?? 0x51a7_0001;
const SAMPLE_OVERRIDE = readPositiveIntEnv("ZERO_GRAPH_SAMPLES");

function sampleCount(fallback: number): number {
  return SAMPLE_OVERRIDE ?? fallback;
}

function createRng(seed: number): Rng {
  let state = seed >>> 0 || 0x6d2b_79f5;
  const next = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
  return {
    int(minInclusive, maxInclusive) {
      return (
        minInclusive + Math.floor(next() * (maxInclusive - minInclusive + 1))
      );
    },
    bool(probability = 0.5) {
      return next() < probability;
    },
    pick(items) {
      if (items.length === 0) throw new Error("Cannot pick from an empty list");
      return items[Math.floor(next() * items.length)]!;
    },
    shuffle(items) {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      }
      return copy;
    },
  };
}

function sampleSeed(group: number, index: number): number {
  return (BASE_SEED + group * 0x1000_0000 + index * 0x9e37_79b9) >>> 0;
}

function context(seed: number, index: number): string {
  return `seed=${seed}, sample=${index}`;
}

function unitLabel(node: GraphNode): string {
  return node.kind === "provide"
    ? `service "${node.service!.id}" (plugin "${node.pluginId}")`
    : `boot.run "run_${node.id}" (plugin "${node.pluginId}")`;
}

function cycleLabel(node: GraphNode): string {
  return node.kind === "provide" ? node.service!.id : unitLabel(node);
}

function depSnapshot(entries: readonly DepEntry[]): DepSnapshot {
  return entries.map(([key, ref]) => [key, { ref, id: ref.id }] as const);
}

function toBootUnit(node: GraphNode): BootUnit {
  const common = {
    pluginId: node.pluginId,
    label: unitLabel(node),
    deps: depSnapshot(node.deps),
    optDeps: depSnapshot(node.optDeps),
  };
  return node.kind === "provide"
    ? {
        ...common,
        kind: "provide",
        service: node.service!,
        serviceId: node.service!.id,
        create: () => node.id,
      }
    : {
        ...common,
        kind: "run",
        runName: `run_${node.id}`,
        execute: () => {},
      };
}

function providerMap(nodes: readonly GraphNode[]): Map<Service, GraphNode> {
  const providers = new Map<Service, GraphNode>();
  for (const node of nodes) {
    if (node.kind === "provide") providers.set(node.service!, node);
  }
  return providers;
}

function effectiveUpstreams(
  node: GraphNode,
  nodes: readonly GraphNode[],
): GraphNode[] {
  const providers = providerMap(nodes);
  const upstreams = new Set<GraphNode>();
  for (const [, service] of node.deps) {
    const provider = providers.get(service);
    if (provider) upstreams.add(provider);
  }
  for (const [, service] of node.optDeps) {
    const provider = providers.get(service);
    if (provider) upstreams.add(provider);
  }
  return [...upstreams];
}

function makeDag(
  seed: number,
  size: number,
  shape?: GraphShape,
  provideOnly = false,
): GraphNode[] {
  const rng = createRng(seed);
  const selectedShape = shape ?? GRAPH_SHAPES[seed % GRAPH_SHAPES.length]!;
  const probability =
    selectedShape === "sparse" ? 0.05 : selectedShape === "medium" ? 0.2 : 0.5;
  const pluginCount = Math.max(1, Math.min(4, Math.ceil(size / 3)));
  const nodes: GraphNode[] = [];
  const providers: GraphNode[] = [];

  for (let i = 0; i < size; i++) {
    const kind = provideOnly || i === 0 || rng.bool(0.65) ? "provide" : "run";
    const node: GraphNode = {
      id: `u${i}`,
      kind,
      pluginId: `p${rng.int(0, pluginCount - 1)}`,
      ...(kind === "provide"
        ? { service: defineService<unknown>(`g${seed}:s${i}`) }
        : {}),
      deps: [],
      optDeps: [],
    };

    let selected: GraphNode[] = [];
    if (selectedShape === "full") {
      selected = [...providers];
    } else if (selectedShape === "star") {
      selected = providers.length > 0 && i > 0 ? [providers[0]!] : [];
    } else if (selectedShape === "chain") {
      selected = providers.length > 0 ? [providers.at(-1)!] : [];
    } else if (selectedShape === "diamond") {
      if (i % 4 === 1 || i % 4 === 2) {
        selected = providers.length > 0 ? [providers[0]!] : [];
      } else if (i % 4 === 3) {
        const previous = [nodes[i - 2], nodes[i - 1]].filter(
          (candidate): candidate is GraphNode => candidate?.kind === "provide",
        );
        selected = previous.length > 0 ? previous : providers.slice(0, 1);
      }
    } else {
      selected = providers.filter(() => rng.bool(probability));
      if (selected.length === 0 && providers.length > 0 && rng.bool(0.25)) {
        selected = [rng.pick(providers)];
      }
    }

    for (const upstream of new Set(selected)) {
      const target = rng.bool(0.7) ? node.deps : node.optDeps;
      target.push([
        `${target.length === 0 ? "primary" : "alias"}_${target.length}`,
        upstream.service!,
      ]);
      if (rng.bool(0.15)) {
        node.optDeps.push([
          `duplicate_${node.optDeps.length}`,
          upstream.service!,
        ]);
      }
    }
    if (rng.bool(0.2)) {
      node.optDeps.push([
        `absent_${node.optDeps.length}`,
        defineService<unknown>(`g${seed}:absent${i}`),
      ]);
    }
    if (providers.length > 0 && rng.bool(0.15)) {
      const real = rng.pick(providers);
      node.optDeps.push([
        `forged_${node.optDeps.length}`,
        defineService<unknown>(real.service!.id),
      ]);
    }

    nodes.push(node);
    if (node.kind === "provide") providers.push(node);
  }

  return rng.shuffle(nodes);
}

function assertPermutationAndTopology(
  nodes: readonly GraphNode[],
  units: readonly BootUnit[],
  order: readonly BootUnit[],
  label: string,
): void {
  expect(order.length, label).toBe(units.length);
  expect(new Set(order).size, label).toBe(units.length);
  for (const unit of units) expect(order, label).toContain(unit);

  const nodeByUnit = new Map(units.map((unit, i) => [unit, nodes[i]!]));
  const positions = new Map(order.map((unit, i) => [unit, i]));
  for (const unit of order) {
    const node = nodeByUnit.get(unit)!;
    const currentPosition = positions.get(unit)!;
    for (const upstream of effectiveUpstreams(node, nodes)) {
      const upstreamUnit = units[nodes.indexOf(upstream)]!;
      expect(positions.get(upstreamUnit)!, label).toBeLessThan(currentPosition);
    }
  }
}

function collectedNodes(nodes: readonly GraphNode[]): GraphNode[] {
  const pluginIds = [...new Set(nodes.map((node) => node.pluginId))];
  return pluginIds.flatMap((pluginId) =>
    nodes.filter((node) => node.pluginId === pluginId),
  );
}

type UnitCallback = (
  node: GraphNode,
  ctx: BootContext<unknown, unknown>,
) => unknown;

function toStaticPlugins(
  nodes: readonly GraphNode[],
  callback: UnitCallback = (node) => node.id,
): StaticPluginDefinition[] {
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
            create: (ctx) => callback(node, ctx),
          });
        } else {
          boot.run(`run_${node.id}`, {
            ...spec,
            execute: ((ctx: BootContext<unknown, unknown>) =>
              callback(node, ctx)) as (
              ctx: BootContext<unknown, unknown>,
            ) => void | Promise<void>,
          });
        }
      }
    }),
  );
}

function expectedHookOrder(nodes: readonly GraphNode[]): string[] {
  const result: string[] = [];
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    const hookCount = 1 + (Number.parseInt(node.id.slice(1), 10) % 3);
    for (let hookIndex = hookCount - 1; hookIndex >= 0; hookIndex--) {
      result.push(`${node.id}:h${hookIndex}`);
    }
  }
  return result;
}

async function verifyEndToEnd(
  sourceNodes: readonly GraphNode[],
  seed: number,
  sample: number,
  injectFailure: boolean,
): Promise<void> {
  const label = context(seed, sample);
  const nodes = collectedNodes(sourceNodes);
  const planned = planStaticBoot(nodes.map(toBootUnit));
  const plannedNodes = planned.map((unit) =>
    nodes.find((node) => unitLabel(node) === unit.label)!,
  );
  const dependents = new Map<string, Set<string>>();
  for (const node of nodes) {
    for (const upstream of effectiveUpstreams(node, nodes)) {
      let downstreams = dependents.get(upstream.id);
      if (!downstreams) {
        downstreams = new Set<string>();
        dependents.set(upstream.id, downstreams);
      }
      downstreams.add(node.id);
    }
  }

  const failureMode = injectFailure ? sample % 3 : -1;
  let failureIndex = injectFailure ? seed % plannedNodes.length : -1;
  if (failureMode === 2) {
    const provideIndexes = plannedNodes.flatMap((node, index) =>
      node.kind === "provide" ? [index] : [],
    );
    failureIndex = provideIndexes[seed % provideIndexes.length]!;
  }
  const failureNode = injectFailure ? plannedNodes[failureIndex]! : undefined;
  const primary = new Error(`failure:${seed}:${sample}`);
  const started = new Set<string>();
  const disposed = new Set<string>();
  const alive = new Set<string>();
  const startOrder: string[] = [];
  const lifecycleStartOrder: string[] = [];
  const lifecycleStopOrder: string[] = [];
  const disposeOrder: string[] = [];
  let active = false;

  const callback: UnitCallback = (node, ctx) => {
    expect(active, `${label}: overlapping ${node.id}`).toBe(false);
    active = true;
    started.add(node.id);
    startOrder.push(node.id);
    for (const upstream of effectiveUpstreams(node, nodes)) {
      expect(alive.has(upstream.id), `${label}: early ${node.id}`).toBe(true);
    }

    const hookCount = 1 + (Number.parseInt(node.id.slice(1), 10) % 3);
    for (let hookIndex = 0; hookIndex < hookCount; hookIndex++) {
      ctx.onStart(() => {
        lifecycleStartOrder.push(`${node.id}:h${hookIndex}`);
      });
      ctx.onStop(() => {
        // Every onStop must complete strictly before any static onDispose runs.
        expect(
          disposeOrder.length,
          `${label}: onStop ran after onDispose for ${node.id}`,
        ).toBe(0);
        lifecycleStopOrder.push(`${node.id}:h${hookIndex}`);
      });
      ctx.onDispose(() => {
        disposeOrder.push(`${node.id}:h${hookIndex}`);
        for (const upstream of effectiveUpstreams(node, nodes)) {
          expect(
            alive.has(upstream.id),
            `${label}: upstream ${upstream.id} disposed before ${node.id}`,
          ).toBe(true);
        }
        for (const downstream of dependents.get(node.id) ?? []) {
          if (started.has(downstream)) {
            expect(
              disposed.has(downstream),
              `${label}: downstream ${downstream} disposed after ${node.id}`,
            ).toBe(true);
          }
        }
        if (hookIndex === 0) {
          disposed.add(node.id);
          if (node.kind === "provide") alive.delete(node.id);
        }
      });
    }

    const finish = (): unknown => {
      active = false;
      if (node === failureNode) {
        if (failureMode === 2) return undefined;
        throw primary;
      }
      if (node.kind === "provide") {
        alive.add(node.id);
        return { value: node.id };
      }
      return undefined;
    };

    const nodeIndex = Number.parseInt(node.id.slice(1), 10);
    const isAsync =
      node === failureNode ? failureMode === 1 : (seed + nodeIndex) % 4 === 0;
    if (isAsync) {
      return Promise.resolve().then(finish);
    }
    return finish();
  };

  const host = createHost();
  const plugins = toStaticPlugins(nodes, callback);
  if (!injectFailure) {
    await host.boot(plugins);
    expect(startOrder, label).toEqual(plannedNodes.map((node) => node.id));
    expect(host.phase(), label).toBe("booted");
    expect(lifecycleStartOrder, label).toEqual([]);

    const expectedStartHookOrder = plannedNodes.flatMap((node) => {
      const count = 1 + (Number.parseInt(node.id.slice(1), 10) % 3);
      return Array.from({ length: count }, (_, i) => `${node.id}:h${i}`);
    });
    await host.start();
    expect(host.phase(), label).toBe("running");
    expect(lifecycleStartOrder, label).toEqual(expectedStartHookOrder);

    await host.shutdown();
    expect(lifecycleStopOrder, label).toEqual(expectedHookOrder(plannedNodes));
    expect(disposeOrder, label).toEqual(expectedHookOrder(plannedNodes));
    expect(disposed, label).toEqual(new Set(nodes.map((node) => node.id)));
    expect(alive.size, label).toBe(0);
    expect(host.phase(), label).toBe("stopped");
    return;
  }

  let bootError: unknown;
  try {
    await host.boot(plugins);
  } catch (error) {
    bootError = error;
  }
  expect(startOrder, label).toEqual(
    plannedNodes.slice(0, failureIndex + 1).map((node) => node.id),
  );
  expect(lifecycleStartOrder, label).toEqual([]);
  expect(lifecycleStopOrder, label).toEqual([]);
  if (failureMode === 2) {
    expect(bootError, label).toMatchObject({ code: "INVALID_SERVICE_VALUE" });
  } else {
    expect(bootError, label).toBe(primary);
  }
  expect(disposeOrder, label).toEqual(
    expectedHookOrder(plannedNodes.slice(0, failureIndex + 1)),
  );
  expect(disposed, label).toEqual(started);
  expect(alive.size, label).toBe(0);
  expect(host.phase(), label).toBe("stopped");
}

function makeCycleGraph(seed: number, variant: number): GraphNode[] {
  const rng = createRng(seed);
  const nodes: GraphNode[] = [];
  let nextId = 0;

  const addIndependent = (): GraphNode => {
    const id = `u${nextId++}`;
    const node: GraphNode = {
      id,
      kind: "provide",
      pluginId: `p${nextId % 3}`,
      service: defineService<unknown>(`c${seed}:s${id}`),
      deps: [],
      optDeps: [],
    };
    nodes.push(node);
    return node;
  };

  const addCycle = (
    length: number,
    mode: "deps" | "optDeps" | "mixed",
  ): void => {
    const cycle = Array.from({ length }, addIndependent);
    for (let i = 0; i < cycle.length; i++) {
      const node = cycle[i]!;
      const upstream = cycle[(i + 1) % cycle.length]!;
      const selectedMode =
        mode === "mixed" ? (i % 2 === 0 ? "deps" : "optDeps") : mode;
      node[selectedMode].push([`cycle_${i}`, upstream.service!]);
    }
  };

  if (variant === 0) addCycle(1, "deps");
  else if (variant === 1) addCycle(1, "optDeps");
  else if (variant === 2) addCycle(rng.int(2, 12), "deps");
  else if (variant === 3) addCycle(rng.int(2, 12), "optDeps");
  else if (variant === 4) {
    addCycle(rng.int(2, 12), "mixed");
    const entry: GraphNode = {
      id: `u${nextId++}`,
      kind: "run",
      pluginId: "entry",
      deps: [["entry", nodes[0]!.service!]],
      optDeps: [],
    };
    nodes.push(entry);
  } else {
    addCycle(rng.int(2, 8), "mixed");
    addCycle(rng.int(2, 8), rng.bool() ? "deps" : "optDeps");
    for (let i = 0; i < 3; i++) addIndependent();
  }

  return rng.shuffle(nodes);
}

function makeMissingDependencyGraph(
  seed: number,
  sample: number,
): { nodes: GraphNode[]; sameId: boolean } {
  const rng = createRng(seed);
  const nodes = makeDag(seed, 12 + (sample % 4), undefined, true);
  const consumer: GraphNode = {
    id: "missing_consumer",
    kind: "run",
    pluginId: "missing_consumer",
    deps: nodes
      .slice(0, 3)
      .map((node, index) => [`required_${index}`, node.service!]),
    optDeps: [],
  };
  nodes.push(consumer);
  const referencedProviders = nodes.filter(
    (provider) =>
      provider.kind === "provide" &&
      nodes.some((node) =>
        node.deps.some(([, service]) => service === provider.service),
      ),
  );
  const removalCount = Math.min(1 + (sample % 3), referencedProviders.length);
  const removed = new Set(
    rng.shuffle(referencedProviders).slice(0, removalCount),
  );
  const sameId = sample % 2 === 1;
  const result = nodes.filter((node) => !removed.has(node));

  if (sameId) {
    for (const original of removed) {
      result.push({
        id: `forged_${original.id}`,
        kind: "provide",
        pluginId: `forged_plugin_${original.id}`,
        service: defineService<unknown>(original.service!.id),
        deps: [],
        optDeps: [],
      });
    }
  }
  if (sample % 3 === 0) {
    const cyclic: GraphNode = {
      id: "cycle_with_missing",
      kind: "provide",
      pluginId: "cycle_with_missing",
      service: defineService<unknown>(`m${seed}:cycle`),
      deps: [],
      optDeps: [],
    };
    cyclic.deps.push(["self", cyclic.service!]);
    result.push(cyclic);
  }
  return { nodes: rng.shuffle(result), sameId };
}

describe("layer1 static graph property verification", () => {
  test("random DAGs preserve every unit and all effective topological edges", () => {
    const count = sampleCount(300);
    for (let i = 0; i < count; i++) {
      const seed = sampleSeed(1, i);
      const nodes = makeDag(seed, NODE_SIZES[i % NODE_SIZES.length]!);
      const units = nodes.map(toBootUnit);
      const planned = planStaticBoot(units);
      assertPermutationAndTopology(nodes, units, planned, context(seed, i));
    }
  });

  test("planning is deterministic and stable for independent units and components", () => {
    const count = sampleCount(100);
    for (let i = 0; i < count; i++) {
      const seed = sampleSeed(2, i);
      const independent = makeDag(seed, NODE_SIZES[i % NODE_SIZES.length]!).map(
        (node, nodeIndex) => ({
          ...node,
          deps: [],
          optDeps: [
            [
              `absent_${nodeIndex}`,
              defineService<unknown>(`i${seed}:${nodeIndex}`),
            ] as const,
          ],
        }),
      );
      const units = independent.map(toBootUnit);
      const first = planStaticBoot(units);
      const second = planStaticBoot(units);
      expect(first, context(seed, i)).toEqual(second);
      expect(first, context(seed, i)).toEqual(units);

      const componentA = makeDag(seed ^ 0x1111_1111, 5, "medium").map(
        (node) => ({
          ...node,
          pluginId: `a_${node.pluginId}`,
        }),
      );
      const componentB = makeDag(seed ^ 0x2222_2222, 5, "dense").map(
        (node) => ({
          ...node,
          id: `b_${node.id}`,
          pluginId: `b_${node.pluginId}`,
        }),
      );
      const componentC = makeDag(seed ^ 0x3333_3333, 4, "chain").map(
        (node) => ({
          ...node,
          id: `c_${node.id}`,
          pluginId: `c_${node.pluginId}`,
        }),
      );
      const components = [componentA, componentB, componentC];
      const componentByNode = new Map<GraphNode, number>();
      components.forEach((component, componentIndex) => {
        for (const node of component) componentByNode.set(node, componentIndex);
      });
      const merged = createRng(seed).shuffle(components.flat());
      const mergedUnits = merged.map(toBootUnit);
      const nodeByUnit = new Map(
        mergedUnits.map((unit, index) => [unit, merged[index]!]),
      );
      const order = planStaticBoot(mergedUnits);
      const componentSequence = order.map((unit) =>
        componentByNode.get(nodeByUnit.get(unit)!)!,
      );
      const firstAppearance = [
        ...new Set(merged.map((node) => componentByNode.get(node)!)),
      ];
      expect([...new Set(componentSequence)], context(seed, i)).toEqual(
        firstAppearance,
      );
      assertPermutationAndTopology(
        merged,
        mergedUnits,
        planStaticBoot(mergedUnits),
        context(seed, i),
      );
    }
  });

  test("same-id forged optional dependencies never alter order or resolve private services", async () => {
    const count = sampleCount(200);
    for (let i = 0; i < count; i++) {
      const seed = sampleSeed(3, i);
      const original = makeDag(seed, NODE_SIZES[(i + 2) % NODE_SIZES.length]!);
      const baseline = planStaticBoot(original.map(toBootUnit)).map(
        (unit) => unit.label,
      );
      const forged = new Map(
        original
          .filter((node) => node.kind === "provide")
          .map(
            (node) =>
              [node.id, defineService<unknown>(node.service!.id)] as const,
          ),
      );
      const rng = createRng(seed ^ 0xaaaa_5555);
      const mutated = original.map((node) => ({
        ...node,
        optDeps: [...node.optDeps],
      }));
      for (const [nodeId, service] of forged) {
        const target = rng.pick(mutated);
        target.optDeps.push([`injected_${nodeId}`, service]);
      }
      const planned = planStaticBoot(mutated.map(toBootUnit));
      expect(
        planned.map((unit) => unit.label),
        context(seed, i),
      ).toEqual(baseline);

      if (i % 20 === 0 && mutated.length > 0) {
        const forgedServices = new Set(forged.values());
        const host = createHost();
        await host.boot(
          toStaticPlugins(mutated, (node, ctx) => {
            const optional = ctx.optDeps as Record<string, unknown>;
            for (const [key, service] of node.optDeps) {
              if (forgedServices.has(service)) {
                expect(optional[key], context(seed, i)).toBeUndefined();
              }
            }
            return node.id;
          }),
        );
        await host.shutdown();
      }
    }
  });

  test("random DAG execution is serial and teardown or rollback is reverse-topological LIFO", async () => {
    const count = sampleCount(100);
    for (let i = 0; i < count; i++) {
      const seed = sampleSeed(4, i);
      const nodes = makeDag(seed, NODE_SIZES[(i + 1) % NODE_SIZES.length]!);
      if (nodes.length === 0) continue;
      await verifyEndToEnd(nodes, seed, i, false);
      await verifyEndToEnd(nodes, seed, i, true);
    }
  });

  test("random cycles report a real simple closed path and fail before execution", async () => {
    const count = sampleCount(200);
    for (let i = 0; i < count; i++) {
      const seed = sampleSeed(5, i);
      const nodes = makeCycleGraph(seed, i % 6);
      const error = expectZeroError(
        () => planStaticBoot(nodes.map(toBootUnit)),
        "DEPENDENCY_CYCLE",
      );
      const cycle = error.details?.cycle;
      expect(cycle, context(seed, i)).toBeDefined();
      expect(cycle!.length, context(seed, i)).toBeGreaterThanOrEqual(2);
      expect(cycle![0]!, context(seed, i)).toBe(cycle![cycle!.length - 1]!);
      const path = cycle!.slice(0, -1);
      expect(new Set(path).size, context(seed, i)).toBe(path.length);

      const byLabel = new Map(nodes.map((node) => [cycleLabel(node), node]));
      for (let edge = 0; edge < path.length; edge++) {
        const from = byLabel.get(path[edge]!);
        const to = path[(edge + 1) % path.length]!;
        expect(from, context(seed, i)).toBeDefined();
        expect(
          effectiveUpstreams(from!, nodes).some(
            (node) => cycleLabel(node) === to,
          ),
          `${context(seed, i)}: invalid hop ${path[edge]} -> ${to}`,
        ).toBe(true);
      }
      expect(error.message, context(seed, i)).toBe(
        `Static dependency cycle detected: ${cycle!.join(" -> ")}.`,
      );

      if (i % 20 === 0) {
        let executions = 0;
        const host = createHost();
        await expectRejectCode(
          host.boot(
            toStaticPlugins(nodes, (node) => {
              executions++;
              return node.id;
            }),
          ),
          "DEPENDENCY_CYCLE",
        );
        expect(executions, context(seed, i)).toBe(0);
        expect(host.phase(), context(seed, i)).toBe("stopped");
      }
    }
  });

  test("missing dependencies retain reference diagnostics and precede cycle detection", async () => {
    const count = sampleCount(200);
    for (let i = 0; i < count; i++) {
      const seed = sampleSeed(6, i);
      const { nodes, sameId } = makeMissingDependencyGraph(seed, i);
      const error = expectZeroError(
        () => planStaticBoot(nodes.map(toBootUnit)),
        "MISSING_DEPENDENCY",
      );
      expect(error.message, context(seed, i)).toContain("service");
      if (sameId) {
        expect(error.message, context(seed, i)).toContain(
          "another ServiceDefinition with the same id",
        );
        expect(
          error.details?.sameIdProviderPluginId,
          context(seed, i),
        ).toBeDefined();
      } else {
        expect(error.message, context(seed, i)).toContain("no static provider");
      }

      if (i % 20 === 0) {
        let executions = 0;
        const host = createHost();
        await expectRejectCode(
          host.boot(
            toStaticPlugins(nodes, (node) => {
              executions++;
              return node.id;
            }),
          ),
          "MISSING_DEPENDENCY",
        );
        expect(executions, context(seed, i)).toBe(0);
        expect(host.phase(), context(seed, i)).toBe("stopped");
      }
    }
  });
});
