import type { LanguagePreset } from "../preset.ts";
import { emitPresetFromDefinition } from "../../../preset-definition.ts";
import { bloodDefinition } from "../../../preset-definitions.ts";

/** Blood target preset (anomalyco/blood) — derived from the
 *  canonical bloodDefinition (src/preset-definitions.ts); the emit
 *  table lives there, this is only the derivation shim. No bespoke
 *  Blood emitter exists; the derived object is the whole target. */
export const bloodPreset: LanguagePreset =
  emitPresetFromDefinition(bloodDefinition);
