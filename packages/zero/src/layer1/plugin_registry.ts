import { ZeroError } from "./errors.ts";
import type { MountRecord } from "./mount_runtime.ts";
import type { PluginSnapshot } from "./observer.ts";
import {
  type PluginDefinition,
  type ValidatedPlugin,
  validatePlugin,
} from "./validate.ts";

interface Identity {
  readonly pluginId: string;
}

/** A removable registration always has a mount, even if no hooks were registered. */
export type PendingPlugin = {
  readonly ref: PluginDefinition;
  readonly pluginId: string;
} & (
  | { readonly removable: true; readonly mount: MountRecord }
  | { readonly removable: false; readonly mount: MountRecord | undefined }
);

interface ActivePlugin {
  readonly identity: Identity;
  readonly removable: boolean;
  mount: MountRecord | undefined;
}

/** Owns only committed records. No operation on this table invokes a plugin callback. */
export function createPluginRegistry() {
  const active = new Map<string, ActivePlugin>();
  // Never store a record as the weak value: a retained input would pin its cleanup stack.
  let identities = new WeakMap<PluginDefinition, Identity>();

  function validateBatch(
    inputs: readonly PluginDefinition[],
    operation: "boot" | "mount" | "mountAll",
  ): readonly ValidatedPlugin[] {
    const refs = new Map<PluginDefinition, string>();
    const ids = new Set<string>();
    return inputs.map((input) => {
      const known = identities.get(input);
      const repeated =
        refs.get(input) ??
        (known && active.get(known.pluginId)?.identity === known
          ? known.pluginId
          : undefined);
      // Repeated objects can have getters or have changed their ID since commit.
      if (repeated !== undefined) {
        throw new ZeroError(
          "DUPLICATE_PLUGIN",
          `Plugin "${repeated}" cannot be registered twice.`,
          {
            details: { pluginId: repeated, operation, sameReference: true },
          },
        );
      }
      const plugin = validatePlugin(input);
      const { id } = plugin;
      if (ids.has(id) || active.has(id)) {
        throw new ZeroError(
          "DUPLICATE_PLUGIN",
          `Plugin id "${id}" is already registered.`,
          {
            details: { pluginId: id, operation, sameReference: false },
          },
        );
      }
      refs.set(input, id);
      ids.add(id);
      return plugin;
    });
  }

  function commit(batch: readonly PendingPlugin[]): void {
    for (const { pluginId, ref, removable, mount } of batch) {
      const identity = { pluginId };
      identities.set(ref, identity);
      active.set(pluginId, { identity, removable, mount });
    }
  }

  function detach(pluginId: string): MountRecord | undefined {
    const entry = active.get(pluginId);
    if (!entry) return undefined;
    if (!entry.removable) {
      throw new ZeroError(
        "PLUGIN_NOT_REMOVABLE",
        `Plugin "${pluginId}" declares a service or task and cannot be unmounted independently.`,
        { details: { pluginId, operation: "unmount" } },
      );
    }
    active.delete(pluginId);
    return entry.mount;
  }

  // Detach lazily so observers see exactly the records still awaiting teardown.
  function* detachMounts(): Generator<MountRecord> {
    for (const entry of [...active.values()].reverse()) {
      if (!entry.mount) continue;
      const mount = entry.mount;
      if (entry.removable) active.delete(entry.identity.pluginId);
      else entry.mount = undefined;
      yield mount;
    }
  }

  function snapshots(): readonly PluginSnapshot[] {
    return Object.freeze(
      Array.from(active.values(), (entry) =>
        Object.freeze({
          pluginId: entry.identity.pluginId,
          removable: entry.removable,
          mounted: entry.mount !== undefined,
          disposeHookCount: entry.mount?.hooks.length ?? 0,
        }),
      ),
    );
  }

  function mountedCount(): number {
    let count = 0;
    for (const entry of active.values()) if (entry.mount) count++;
    return count;
  }

  function clear(): void {
    active.clear();
    identities = new WeakMap();
  }

  return {
    validateBatch,
    commit,
    detach,
    detachMounts,
    snapshots,
    mountedCount,
    clear,
  };
}
