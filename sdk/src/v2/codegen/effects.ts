// Effects / capabilities declaration for codegen metadata.
//
// An action may declare the host capabilities its Rust implementation
// needs, either on the action itself (`effects: [...]`) or via the
// codegen options map (which wins for host effects). Absence is
// reported as "undeclared" in metadata — never silently upgraded
// to "pure".
//
// Merge note (core.ts effects landed in parallel): core action
// `effects` are open-ended surface/auth scopes ("write", "clock",
// "network", custom names) — the Rust logic stays pure JSON in/out
// (e.g. Timer receives `now` as input), so those are NOT wasm host
// imports and must not refuse codegen. They are carried in metadata
// as `scopes`. Only the closed host vocabulary below (fs.*, net,
// env, random, process, stdio, pure) declared on an action, or any
// entry in the options map, is a host-effect declaration subject to
// wasm refusal. In particular an on-action "clock" is the core
// scope; a Rust fn that truly reads a host clock declares "clock"
// via the options map.
//
// The wasm host instantiates the generated crate with no imports
// (hosts.ts: WebAssembly.instantiate(wasm, {})), so every host
// capability is wasm-unsupported today. Declaring one for a wasm (or
// all-targets, which includes the wasm export) build is a named
// refusal at codegen time, not a runtime trap in the browser.
import type { ComponentDef } from "../core.ts";

/** Canonical declaration order; metadata always emits this order. */
export const EFFECTS = [
  "pure", "fs.read", "fs.write", "net", "env", "clock", "random", "process", "stdio",
] as const;
export type Effect = (typeof EFFECTS)[number];

/** Effects the current wasm ABI can actually provide (no imports). */
export const WASM_SUPPORTED_EFFECTS: readonly Effect[] = ["pure"];

export type CodegenTarget = "wasm" | "native" | "all";

/** Per-action declarations, keyed by action name. */
export type EffectDeclarations = Readonly<Record<string, readonly string[]>>;

export interface CodegenOptions {
  /** Default "all": the generated crate ships the wasm export too. */
  target?: CodegenTarget;
  /** Overrides any `effects` declared on the actions themselves. */
  effects?: EffectDeclarations;
}

export interface EffectRefusal {
  action: string;
  effect: Effect;
  code: "codegen/wasm-unsupported-effect";
  reason: string;
}

const REASONS: Record<string, string> = {
  "fs.read": "wasm host provides no filesystem imports",
  "fs.write": "wasm host provides no filesystem imports",
  net: "wasm host provides no network imports",
  env: "wasm host provides no environment imports",
  clock: "wasm host provides no clock import (dispatch ABI is pure JSON in/out)",
  random: "wasm host provides no randomness import (dispatch ABI is pure JSON in/out)",
  process: "wasm host cannot spawn processes",
  stdio: "wasm host provides no stdio imports",
};

/** Named refusal: a declared effect cannot run on the wasm target. */
export class WasmUnsupportedEffectError extends Error {
  readonly code = "codegen/wasm-unsupported-effect" as const;
  constructor(readonly component: string, readonly refusals: EffectRefusal[]) {
    super(
      `codegen/wasm-unsupported-effect: ${component} declares effect(s) the wasm target cannot provide: ` +
      refusals.map((r) => `${r.action} -> ${r.effect} (${r.reason})`).join("; ") +
      `. Build with target "native", or remove the declaration if the implementation does not need it.`,
    );
    this.name = "WasmUnsupportedEffectError";
  }
}

export interface ResolvedEffects {
  action: string;
  rust: string;
  /** False = no host effects declared; effects is [] but purity is NOT claimed. */
  declared: boolean;
  effects: Effect[];
  /** Core surface/auth scopes from the action (not host imports). */
  scopes: string[];
  wasm: "supported" | "unsupported" | "undeclared";
  refusals: EffectRefusal[];
}

/** Core scope names that are never host imports, even on an action. */
const SCOPE_NAMES = new Set(["write", "read", "clock", "network"]);
const isHostEffect = (e: string): boolean =>
  (EFFECTS as readonly string[]).includes(e) && !SCOPE_NAMES.has(e);

function normalize(component: string, action: string, raw: readonly string[]): Effect[] {
  const seen = new Set<Effect>();
  for (const e of raw) {
    if (!(EFFECTS as readonly string[]).includes(e))
      throw new Error(
        `codegen/unknown-effect: ${component}.${action} declares ${JSON.stringify(e)}; ` +
        `known effects: ${EFFECTS.join(", ")}`);
    seen.add(e as Effect);
  }
  if (seen.has("pure") && seen.size > 1)
    throw new Error(
      `codegen/contradictory-effects: ${component}.${action} declares "pure" together with ` +
      `${[...seen].filter((e) => e !== "pure").join(", ")}`);
  return EFFECTS.filter((e) => seen.has(e));
}

/**
 * Resolve declarations for every action, sorted by action name so the
 * output is deterministic regardless of declaration/insertion order.
 */
export function resolveEffects(def: ComponentDef, opts: CodegenOptions = {}): ResolvedEffects[] {
  const declaredNames = Object.keys(opts.effects ?? {});
  for (const name of declaredNames)
    if (!(name in def.actions))
      throw new Error(`codegen/unknown-action: effects declared for ${def.name}.${name}, which is not an action`);
  return Object.entries(def.actions)
    .map(([action, a]) => {
      const onAction = (a as { effects?: readonly string[]; capabilities?: readonly string[] });
      const declaredOnAction = onAction.effects ?? onAction.capabilities ?? [];
      const scopes = [...new Set(declaredOnAction.filter((e) => !isHostEffect(e)))].sort();
      const fromOpts = opts.effects?.[action];
      const raw = fromOpts ?? declaredOnAction.filter(isHostEffect);
      const effects = raw.length === 0 ? [] : normalize(def.name, action, raw);
      const refusals: EffectRefusal[] = effects
        .filter((e) => !WASM_SUPPORTED_EFFECTS.includes(e))
        .map((effect) => ({
          action, effect, code: "codegen/wasm-unsupported-effect" as const,
          reason: REASONS[effect]!,
        }));
      return {
        action, rust: (a as { rust: string }).rust,
        declared: fromOpts !== undefined || raw.length > 0, effects, scopes,
        wasm: fromOpts === undefined && raw.length === 0 ? "undeclared" as const
          : refusals.length ? "unsupported" as const : "supported" as const,
        refusals,
      };
    })
    .sort((x, y) => (x.action < y.action ? -1 : x.action > y.action ? 1 : 0));
}

/**
 * Fail closed: a wasm-including target refuses declared host effects
 * by name. Undeclared actions do not refuse (back-compat) — metadata
 * marks them "undeclared" instead of claiming purity.
 */
export function assertEffectsSupported(
  def: ComponentDef, resolved: ResolvedEffects[], target: CodegenTarget = "all",
): void {
  if (target === "native") return;
  const refusals = resolved.flatMap((r) => r.refusals);
  if (refusals.length) throw new WasmUnsupportedEffectError(def.name, refusals);
}
