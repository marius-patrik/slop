// Drop-in TSX -> Rune IR / Rust transpiler.
//
//   import { transpileTsx } from "slop"; // or "slop/src/tsx-rune"
//   const { ir, rust, report } = transpileTsx(source);
//
// The TSX source stays as written: function components with hooks state
// (useState/useRef/useMemo/useCallback), Tailwind className, and plain
// TypeScript pure functions in the same file. Components lift
// to Rune IR (schema "slop.rune/1", plain JSON) and emit to
// self-contained Rust (no crates). Pure functions emit through the same
// typed emitter, so number is f64 and string is String throughout.
// Anything outside the subset is a
// named T2 refusal in the loss report — never a silent rewrite.
// Exact subset: .agents/PRD.md §5.
import { Losses, Refusal, type LossReport } from "../loss";
import {
  defaultRustFnRegistry, RustFnRegistry,
  type RuneModule, type RustFnBinding,
} from "./ir";
import { parseTsx } from "./parse";
import { emitRust } from "./emit-rust";

export * from "./ir";
export { parseTsx, type ParsedTsx } from "./parse";
export { emitRust, snake as runeSnakeCase } from "./emit-rust";

export type TranspileTsxOptions = {
  /** Rust bindings for imported helpers / globals. A registry instance,
   *  or extra bindings merged over the defaults (Math.*, parseFloat). */
  registry?: RustFnRegistry | RustFnBinding[];
  /** emit best-effort Rust with unsupported placeholders instead of
   *  refusing on T2 (the report still names every T2 construct) */
  allowLossy?: boolean;
  /** name used in the loss report source field */
  sourceName?: string;
};

export type TranspileTsxResult = {
  ir: RuneModule;
  rust: string;
  report: LossReport;
};

export function transpileTsx(
  source: string, opts: TranspileTsxOptions = {},
): TranspileTsxResult {
  const parsed = parseTsx(source);
  const losses = parsed.losses;

  const registry = opts.registry instanceof RustFnRegistry
    ? opts.registry
    : (() => {
        const r = defaultRustFnRegistry();
        for (const b of opts.registry ?? []) r.register(b);
        return r;
      })();

  const rust = emitRust({
    components: parsed.components,
    interfaces: parsed.interfaces,
    pureFunctions: parsed.pureFunctions,
    moduleConsts: parsed.moduleConsts,
    imports: parsed.imports,
    registry,
    losses,
  });

  const ir: RuneModule = {
    schema: "slop.rune/1",
    components: parsed.components,
    interfaces: parsed.interfaces,
    pureFunctions: parsed.pureFunctions,
    moduleConsts: parsed.moduleConsts,
  };

  const refused = losses.tier === "T2" && !opts.allowLossy;
  const report = losses.report(opts.sourceName ?? "tsx", "rune/rust", refused);
  if (refused) throw new Refusal(report);
  return { ir, rust, report };
}

/** Non-throwing variant: refusal comes back as data. */
export function tryTranspileTsx(
  source: string, opts: TranspileTsxOptions = {},
): TranspileTsxResult | { refused: true; report: LossReport } {
  try {
    return transpileTsx(source, opts);
  } catch (e) {
    if (e instanceof Refusal) return { refused: true, report: e.report };
    throw e;
  }
}

export { Losses };
