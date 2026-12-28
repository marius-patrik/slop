import "./typescript";
import "./python";
import "./rust";
import "./go";
import "./java";
import "./csharp";
import "./php";
import "./ruby";
import "./haskell";
import "./elixir";
import "./lua";
import "./sql";
import "./c";
import "./cpp";
import "./zig";
import "./dart";
import "./scala";
import "./r";
import "./perl";
import "./julia";
import "./ocaml";
import "./systems";
import "./proof";
import "./markup";
import "./functional";
import "./hardware";
import "./misc";
// Megacook B (#31): imported early, mainline wins duplicates; its 34 new
// languages survive registration.
import "./megacook-b";
// Megacook A (#30) parallel templates/query/esoteric: imported first so
// mainline implementations win duplicates (atomic replacement, recorded in
// presetReplacements); only its new presets survive registration
// (mongodb-aggregation, elasticsearch-dsl, malbolge, piet).
import "./megacook-templates";
import "./megacook-query";
import "./megacook-esoteric";
import "./esoteric";
import "./query";
import "./formats";
import "./more-langs";
import "./templates";
import "./markup-data";
