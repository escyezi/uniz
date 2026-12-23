import type { Registrar } from "./context.ts";

/** Synchronous plugin entry. The caller supplies the identity separately. */
export type PluginRegister = (r: Registrar) => void;
