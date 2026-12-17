import { validateTrimmedString } from "../_internal/index.ts";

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
