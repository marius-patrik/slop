// Dart preset — thin config over the shared Dart/Scala core (dart-scala.ts).
// Semantics: native int is signed 64-bit and wraps; integer division ~/
// truncates (/ is float division, reported T1 on emit); strict-bool
// conditions; null; UTF-16 strings; Future async; GC.
import { makePreset } from "./dart-scala";

export const dart = makePreset({
  lang: "dart", id: "lang/dart", name: "Dart", extensions: ["dart"],
  semantics: {
    intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf16", async: "future", memory: "gc",
  },
});
