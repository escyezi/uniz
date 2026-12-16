import { expect } from "bun:test";
import { type DisposeScope, ZeroError } from "../../src/index.ts";

export interface ManualScope {
  readonly scope: DisposeScope;
  readonly hookCount: () => number;
  readonly hooks: () => readonly (() => void)[];
  dispose(): void;
  revoke(): void;
}

/**
 * Manual `DisposeScope` test double that intentionally retains registered hooks after `dispose()`
 * so GC reclamation tests also verify that container cleanup closures release captured references.
 */
export function createManualScope(id: string): ManualScope {
  const registeredHooks: (() => void)[] = [];
  let revoked = false;
  const scope: DisposeScope = {
    id,
    onDispose(hook: () => void): void {
      if (revoked) {
        throw new ZeroError("CONTEXT_REVOKED", `Scope "${id}" is revoked.`);
      }
      registeredHooks.push(hook);
    },
  };
  return {
    scope,
    hookCount: () => registeredHooks.length,
    hooks: () => [...registeredHooks],
    dispose() {
      revoked = true;
      for (let i = registeredHooks.length - 1; i >= 0; i--) {
        registeredHooks[i]!();
      }
    },
    revoke() {
      revoked = true;
    },
  };
}

export interface TrackedRef {
  readonly label: string;
  readonly ref: WeakRef<object>;
}

export function trackRef(label: string, value: object): TrackedRef {
  return { label, ref: new WeakRef(value) };
}

function aliveRefLabels(refs: readonly TrackedRef[]): string[] {
  return refs
    .filter(({ ref }) => ref.deref() !== undefined)
    .map(({ label }) => label);
}

async function collectGarbage(): Promise<void> {
  Bun.gc(true);
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

export async function expectCollected(
  refs: readonly TrackedRef[],
): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt++) {
    await collectGarbage();
    if (aliveRefLabels(refs).length === 0) {
      return;
    }
  }
  expect(aliveRefLabels(refs)).toEqual([]);
}
