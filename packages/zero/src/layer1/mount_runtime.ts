import type { ExtHook } from "./collector.ts";
import type { MountFailure } from "./errors.ts";
import type { HostEventEmitter } from "./observer.ts";
import type { ReadonlyServiceRegistry } from "./registry.ts";
import {
  createMountScope,
  runSyncDisposeHooks,
  type SyncDisposeHook,
} from "./scope.ts";
import { assertNotThenable } from "./validate.ts";

/** One cleanup stack per plugin, shared by its otherwise isolated callbacks. */
export interface MountRecord {
  readonly pluginId: string;
  readonly hooks: readonly SyncDisposeHook[];
}

type MountResult =
  | { readonly ok: true; readonly record: MountRecord }
  | {
      readonly ok: false;
      readonly record: MountRecord;
      readonly extIndex: number;
      readonly error: unknown;
    };

/** Always return the current stack, including hooks registered by a failing callback. */
export function mount(
  pluginId: string,
  callbacks: readonly ExtHook[],
  registry: ReadonlyServiceRegistry,
  batch: boolean,
  emit?: HostEventEmitter,
): MountResult {
  const hooks: SyncDisposeHook[] = [];
  const record = { pluginId, hooks };
  emit?.({ type: "mount:start", pluginId, batch });
  for (const [extIndex, callback] of callbacks.entries()) {
    const scope = createMountScope(pluginId, registry, hooks);
    try {
      let result: unknown;
      try {
        result = callback(scope.ctx);
      } finally {
        scope.revoke();
      }
      assertNotThenable(result, `Plugin "${pluginId}" ext[${extIndex}]`, {
        pluginId,
      });
    } catch (error) {
      emit?.({
        type: "mount:end",
        pluginId,
        batch,
        ok: false,
        extIndex,
        error,
      });
      return { ok: false, record, extIndex, error };
    }
  }
  emit?.({
    type: "mount:end",
    pluginId,
    batch,
    ok: true,
    disposeHookCount: hooks.length,
  });
  return { ok: true, record };
}

/** The caller removes the record from its owning batch or registry before cleanup. */
export function unmount(
  { pluginId, hooks }: MountRecord,
  reason: "rollback" | "shutdown" | "unmount",
  emit?: HostEventEmitter,
): readonly MountFailure[] {
  emit?.({ type: "unmount:start", pluginId, reason, hookCount: hooks.length });
  const failures = runSyncDisposeHooks(hooks, pluginId);
  emit?.({ type: "unmount:end", pluginId, reason, failures });
  return failures;
}
