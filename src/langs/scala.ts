// Scala preset — thin config over the shared Dart/Scala core (dart-scala.ts).
// Semantics: JVM Int/Long wrap; Int division truncates; strict-bool
// conditions; null (Option is the idiomatic absence, bridged T1);
// UTF-16 strings; Future async; GC. Emit targets Scala 3 top-level defs.
import { makePreset } from "./dart-scala";

export const scala = makePreset({
  lang: "scala", id: "lang/scala", name: "Scala", extensions: ["scala", "sc"],
  semantics: {
    intOverflow: "wrap", division: "trunc", truthiness: "strict-bool",
    null: "null", string: "utf16", async: "future", memory: "gc",
  },
});
