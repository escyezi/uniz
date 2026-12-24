import { defineService } from "@escyezi/zero";

/** Paths are absolute. Environment variables are captured once per run. */
export interface Environment {
  readonly root: string;
  readonly dataDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Structured metadata for a log entry. */
export type LogFields = Readonly<Record<string, unknown>>;

/** Shared by the bootstrap code and plugins in one application. */
export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, error?: unknown, fields?: LogFields): void;
}

/** The environment used by the loader and plugin sources. */
export const environmentService =
  defineService<Environment>("half:environment");

/** The application logger, defaulting to the console. */
export const loggerService = defineService<Logger>("half:logger");

/** Requests graceful shutdown without waiting for the caller's own hooks. */
export const requestStopService = defineService<() => void>("half:requestStop");
