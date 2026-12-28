// C++ preset: thin config over the shared C-family core in c.ts
// (classes/namespaces/templates/smart pointers/std:: containers,
// std::cout <-> print; templates/inheritance/new/delete: T2).
import { defineCFamilyPreset } from "./c";

export const cpp = defineCFamilyPreset({
  id: "lang/cpp", name: "C++", extensions: ["cpp", "cc", "cxx", "hpp", "hh"],
  semantics: { intOverflow: "wrap", division: "trunc", truthiness: "c-like",
    null: "null", string: "bytes", async: "future", memory: "manual" },
  cpp: true,
});
