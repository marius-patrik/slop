export { emitModule, type EmitResult } from "./engine.ts";
export type { LanguagePreset } from "./preset.ts";
export {
  expandHostPreset, hostLossMessage, hostTierOf, unprovidedHostBindings,
  type HostPackage, type HostPreset, type HostPresetRow, type HostTier,
} from "./preset.ts";
export { rustPreset } from "./presets/rust.ts";
export { bloodPreset } from "./presets/blood.ts";

import type { LanguagePreset } from "./preset.ts";
import { rustPreset } from "./presets/rust.ts";
import { bloodPreset } from "./presets/blood.ts";

/** Preset registry: name -> declarative preset data. LSP bootstrap adds
 *  entries here by deriving the same shape; no emitter code per language. */
export const PRESETS: Record<string, LanguagePreset> = {
  rust: rustPreset,
  blood: bloodPreset,
};
