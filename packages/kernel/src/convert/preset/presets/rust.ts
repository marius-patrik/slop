import type { LanguagePreset } from "../preset.ts";
import { emitPresetFromDefinition } from "../../../preset-definition.ts";
import { rustDefinition } from "../../../preset-definitions.ts";

/** Rust target preset — derived from the canonical rustDefinition
 *  (src/preset-definitions.ts); the emit table lives there, this is
 *  only the derivation shim. */
export const rustPreset: LanguagePreset =
  emitPresetFromDefinition(rustDefinition);
