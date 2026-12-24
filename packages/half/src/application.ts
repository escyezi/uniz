import { createHost, ZeroError } from "@escyezi/zero";
import { type ApplicationOptions, bootstrap } from "./bootstrap.ts";

/** Single-use application owning one Zero host. */
export interface Application {
  /**
   * Runs through shutdown, listening for SIGINT and SIGTERM.
   * @throws {Error} On reuse, bootstrap, plugin lifecycle or cleanup failure.
   */
  run(): Promise<void>;
  /** Requests shutdown. Await run() to observe completion or cleanup errors. */
  requestStop(): void;
}

/** Creates an isolated application. No imports or process listeners until run(). */
export function createHalfApp(options: ApplicationOptions = {}): Application {
  const controller = new AbortController();
  const { signal } = controller;
  const stopRequested = Promise.withResolvers<void>();
  const requestStop = () => {
    controller.abort();
    stopRequested.resolve();
  };
  let started = false;

  return {
    requestStop,
    async run() {
      if (started) throw new Error("This application has already run");
      started = true;
      if (signal.aborted) return;

      const logger = options.logger ?? console;
      const host = createHost();
      process.on("SIGINT", requestStop);
      process.on("SIGTERM", requestStop);
      // Bun can exit with an unsettled top-level await if no plugin holds an IO handle.
      const keepAlive = setInterval(() => {}, 2 ** 30);
      try {
        const definitions = await bootstrap(options, logger, requestStop);
        if (signal.aborted) return;
        await host.boot(definitions);
        try {
          if (signal.aborted) return;
          await host.start({ signal });
          await stopRequested.promise;
        } finally {
          await host.shutdown();
        }
      } catch (error) {
        // Zero also wraps a hook that failed independently while cancelling.
        if (
          signal.aborted &&
          error instanceof ZeroError &&
          error.code === "START_ABORTED" &&
          error.cause === signal.reason
        ) {
          return;
        }
        logger.error("Half application failed", error);
        throw error;
      } finally {
        clearInterval(keepAlive);
        process.off("SIGTERM", requestStop);
        process.off("SIGINT", requestStop);
      }
    },
  };
}
