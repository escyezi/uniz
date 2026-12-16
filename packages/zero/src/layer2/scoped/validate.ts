import type { DisposeScope } from "../../layer0/index.ts";

/** Single-read validated snapshot of a `DisposeScope`. */
export interface ValidatedScope {
  readonly owner: string;
  readonly registerDispose: (hook: () => void) => void;
}

/**
 * Validates a non-empty trimmed string identifier or label.
 *
 * @throws {TypeError} When `value` is not a non-empty trimmed string.
 */
export function validateTrimmedString(
  value: unknown,
  field: string,
  context: string,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value
  ) {
    throw new TypeError(
      `${context}: ${field} must be a non-empty string without leading or trailing whitespace.`,
    );
  }
  return value;
}

/**
 * Validates an optional container label.
 *
 * @throws {TypeError} When `label` is provided and is not a non-empty trimmed string.
 */
export function validateOptionalLabel(
  label: unknown,
  context: string,
): string | undefined {
  if (label === undefined) {
    return undefined;
  }
  return validateTrimmedString(label, "label", context);
}

/**
 * Validates an optional options object.
 *
 * @throws {TypeError} When `options` is provided and is not a non-null non-array object.
 */
export function validateOptionalOptions(
  options: unknown,
  context: string,
): Record<string, unknown> | undefined {
  if (options === undefined) {
    return undefined;
  }
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    throw new TypeError(`${context}: options must be an object.`);
  }
  return options as Record<string, unknown>;
}

/**
 * Validates a `DisposeScope` in a single property read per field to defend against getter drift.
 *
 * @throws {TypeError} When `scope` is not an object with a valid `id` and `onDispose` function.
 */
export function validateScope(scope: unknown, context: string): ValidatedScope {
  if (typeof scope !== "object" || scope === null) {
    throw new TypeError(`${context}: scope must be a non-null object.`);
  }
  const record = scope as Record<string, unknown>;
  const owner = validateTrimmedString(record["id"], "scope.id", context);
  const onDispose = record["onDispose"];
  if (typeof onDispose !== "function") {
    throw new TypeError(`${context}: scope.onDispose must be a function.`);
  }
  const registerFn = onDispose as (hook: () => void) => void;
  return {
    owner,
    registerDispose: (hook: () => void): void => {
      registerFn.call(scope as DisposeScope, hook);
    },
  };
}

/**
 * Rejects `undefined` values so `get()` returning `undefined` is unambiguously "not present".
 *
 * @throws {TypeError} When `value` is `undefined`.
 */
export function assertDefinedValue(value: unknown, context: string): void {
  if (value === undefined) {
    throw new TypeError(`${context}: value cannot be undefined.`);
  }
}

/**
 * Validates that a callback argument is a function.
 *
 * @throws {TypeError} When `value` is not a function.
 */
export function assertFunction<F extends (...args: never[]) => unknown>(
  value: unknown,
  field: string,
  context: string,
): F {
  if (typeof value !== "function") {
    throw new TypeError(`${context}: ${field} must be a function.`);
  }
  return value as F;
}
