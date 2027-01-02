// Language preset = data + lift/emit. Semantics block is mandatory:
// undeclared overflow/division/truthiness/null/string/async/memory = invalid preset.
import type {ViewModule as Module} from "./ir";
import { Losses } from "./loss";

export type Semantics = {
  intOverflow: "wrap" | "panic" | "bigint" | "float53";
  division: "trunc" | "floor" | "float";
  truthiness: "c-like" | "python" | "strict-bool";
  null: "null" | "none" | "option" | "nil";
  string: "utf8" | "utf16" | "bytes";
  async: "promise" | "coroutine" | "future" | "goroutine" | "none";
  memory: "gc" | "rc" | "manual" | "ownership";
};

export type LiftResult = { module: Module; losses: Losses };
export type EmitResult = { code: string; losses: Losses };

export type LanguagePreset = {
  schema: "slop.preset/1";
  id: string;              // "lang/typescript"
  name: string;
  extensions: string[];
  semantics: Semantics;
  /** stdlib call renames INTO ir-neutral names, e.g. console.log -> print */
  liftCalls?: Record<string, string>;
  /** ir-neutral -> this language, e.g. print -> console.log */
  emitCalls?: Record<string, string>;
  lift(source: string): LiftResult;
  emit(module: Module): EmitResult;
};

const registry = new Map<string, LanguagePreset>();

/** Preset ids redefined by a later module (merge overlap); replacement is
 * atomic — no stale name/extension key may keep the old preset alive. */
export const presetReplacements: string[] = [];

export function definePreset(p: LanguagePreset): LanguagePreset {
  const required: (keyof Semantics)[] =
    ["intOverflow", "division", "truthiness", "null", "string", "async", "memory"];
  for (const k of required)
    if (!p.semantics?.[k]) throw new Error(`SLOP-PRESET-001 ${p.id}: semantics.${k} undeclared`);
  if (!/^[a-z][a-z0-9_-]*\/[a-z][a-z0-9_-]*$/.test(p.id))
    throw new Error(`SLOP-PRESET-001 bad preset id ${p.id}`);
  const prev = registry.get(p.id);
  if (prev && prev !== p) {
    presetReplacements.push(p.id);
    for (const [k, v] of registry) if (v === prev) registry.delete(k);
  }
  registry.set(p.id, p);
  registry.set(p.name.toLowerCase(), p);
  for (const e of p.extensions) {
    const key = e.replace(/^\./, "");
    const clash = registry.get(key);
    // An extension must never steal another preset's name/id key
    // (e.g. K Framework's .k vs the K language): name/id wins, the
    // shared extension stays with its namesake (taxonomy reports it).
    if (clash && clash !== p &&
        (clash.name.toLowerCase() === key || clash.id === `lang/${key}`))
      continue;
    registry.set(key, p);
  }
  return p;
}

export function getPreset(idOrNameOrExt: string): LanguagePreset {
  const p = registry.get(idOrNameOrExt.toLowerCase()) ??
    registry.get(`lang/${idOrNameOrExt.toLowerCase()}`);
  if (!p) throw new Error(
    `unknown language "${idOrNameOrExt}" — known: ${listPresets().map((x) => x.name).join(", ")}. ` +
    `Add one with definePreset() (see .agents/PRD.md §6).`);
  return p;
}

export function listPresets(): LanguagePreset[] {
  return [...new Set(registry.values())].sort((a, b) => a.id.localeCompare(b.id));
}

/** Semantics delta between two presets = automatic T1 entries (never assumed). */
export function semanticsDelta(a: LanguagePreset, b: LanguagePreset, losses: Losses) {
  const notes: Partial<Record<keyof Semantics, string>> = {
    intOverflow: "integer overflow behaviour differs",
    division: "integer division rounding differs",
    truthiness: "truthiness rules differ; conditions may need explicit comparison",
    null: "null representation differs",
    string: "string encoding/indexing differs",
    async: "async model differs",
    memory: "memory model differs",
  };
  for (const k of Object.keys(notes) as (keyof Semantics)[])
    if (a.semantics[k] !== b.semantics[k])
      losses.t1(`semantics/${k}`, `${notes[k]}: ${a.name}=${a.semantics[k]} -> ${b.name}=${b.semantics[k]}`);
}
