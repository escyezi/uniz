import { defineService, type PluginDefinition } from "@escyezi/zero";

/** MVP placeholder. The signal marks final disposal, not per-extension cancellation. */
export interface Supervisor {
  readonly signal: AbortSignal;
}

/** Per-host lifetime only. Task tracking and drain policies are still open. */
export const supervisorService = defineService<Supervisor>("half:supervisor");

export const supervisorPlugin: PluginDefinition = {
  id: "half:supervisor",
  register(r) {
    r.service(supervisorService, {
      create(ctx) {
        const lifetime = new AbortController();
        ctx.onDispose(() => lifetime.abort());
        return { signal: lifetime.signal };
      },
    });
  },
};
