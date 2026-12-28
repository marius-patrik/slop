// C# preset: thin config over the shared brace-language core in java.ts
// (class wrapper unwrapped on lift, `class Program` rebuilt on emit,
// Console.WriteLine <-> print, $"..." interpolation, foreach, Dictionary).
import { defineBracePreset } from "./java";

export const csharp = defineBracePreset({
  id: "lang/csharp", name: "CSharp", extensions: ["cs"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "null", string: "utf16", async: "promise", memory: "gc" },
  csharp: true, className: "Program", printCall: "Console.WriteLine",
});
