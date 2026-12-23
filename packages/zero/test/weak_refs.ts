import { expect } from "bun:test";

export interface TrackedRef {
  readonly label: string;
  readonly ref: WeakRef<object>;
}

export function trackRef(label: string, value: object): TrackedRef {
  return { label, ref: new WeakRef(value) };
}

function aliveLabels(refs: readonly TrackedRef[]): string[] {
  return refs
    .filter(({ ref }) => ref.deref() !== undefined)
    .map(({ label }) => label);
}

// A dereference may keep the target alive until the end of this job. Collect in a
// fresh event-loop turn so neither that probe nor the setup stack participates.
export function collectGarbage(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(() => {
      Bun.gc(true);
      setImmediate(resolve);
    });
  });
}

export async function expectCollected(
  refs: readonly TrackedRef[],
  retainedControl?: object,
): Promise<void> {
  const controlRef = retainedControl && new WeakRef(retainedControl);
  let remaining: string[] = [];
  for (let attempt = 0; attempt < 12; attempt++) {
    await collectGarbage();
    remaining = aliveLabels(refs);
    if (remaining.length === 0) break;
  }
  if (controlRef) expect(controlRef.deref()).toBe(retainedControl);
  expect(remaining).toEqual([]);
}
