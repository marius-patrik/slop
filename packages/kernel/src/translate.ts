import type { Module as CanonicalModule, ViewModule as Module } from "./ir";
import { canonicalModuleToView, irHash, viewModuleToCanonical } from "./ir";
import { Losses, Refusal, type LossReport } from "./loss";
import { getPreset, semanticsDelta, type LanguagePreset } from "./preset";
import { lowerModule } from "./emit";
import "./langs/index";

export type TranslateResult = {
  code: string;
  /** preset projection of the one canonical IR (see ir.ts) */
  ir: Module;
  /** the one canonical IR module every frontend/emitter derives from */
  canonicalIr: CanonicalModule;
  irHash: string;
  report: LossReport;
};

export type TranslateOptions = {
  /** emit T2 constructs as native blocks instead of refusing (still reported) */
  allowLossy?: boolean;
  /** suppress automatic semantics-delta T1 entries */
  quietSemantics?: boolean;
};

export function translate(
  source: string, from: string | LanguagePreset, to: string | LanguagePreset,
  opts: TranslateOptions = {},
): TranslateResult {
  const src = typeof from === "string" ? getPreset(from) : from;
  const dst = typeof to === "string" ? getPreset(to) : to;
  const losses = new Losses();

  let lifted;
  try { lifted = src.lift(source); }
  catch (e) {
    losses.t2(`${src.name}/parse`, `could not lift: ${(e as Error).message}`);
    throw new Refusal(losses.report(src.id, dst.id, true));
  }
  losses.merge(lifted.losses);
  if (!opts.quietSemantics && src.id !== dst.id) semanticsDelta(src, dst, losses);

  // Presets with native class/try/throw/new/generics emit; all others get
  // the shared lowering (reported T1/T2) instead of crashing/dropping.
  // Template presets are native since megacook5: their code-embed lowering
  // (src/langs/templates.ts) handles fn/class/try/... per engine and T2s
  // the rest by name — lowerModule would pre-empt it (try catch dropped
  // T2, class flattened) before the template emitter ever sees the decls.
  const NATIVE = new Set(["lang/typescript", "lang/javascript", "lang/python",
    "lang/rust", "lang/go", "lang/java", "lang/csharp", "lang/php", "lang/ruby",
    "lang/kotlin", "lang/swift", "lang/c", "lang/cpp", "lang/perl",
    "lang/jinja", "lang/twig", "lang/nunjucks", "lang/liquid",
    "lang/mustache", "lang/handlebars", "lang/ejs", "lang/erb",
    "lang/blade", "lang/smarty", "lang/velocity", "lang/freemarker",
    // Expect emitter natively handles try/throw/ternary/foreach-key/
    // block lambdas (catch/try/error, expect pattern-action blocks);
    // lowerModule would drop catch (T2) and foreach keys before it runs.
    "lang/expect", "lang/oil", // oil emitter natively handles try/ternary/func
    "lang/razor", "lang/thymeleaf", "lang/xslt", "lang/pug", "lang/haml",
    "lang/slim", "lang/astro", "lang/svelte", "lang/vue"]);
  // One IR: lift crosses into the canonical IR and emitters consume
  // its preset projection. Crossing losses are named in the report.
  const canonical = viewModuleToCanonical(lifted.module, lifted.module.name ?? "");
  const projected = canonicalModuleToView(canonical.module);
  for (const l of [...canonical.losses, ...projected.losses])
    losses.add(l.tier, l.construct, l.message);
  const module = NATIVE.has(dst.id) ? projected.module
    : lowerModule(projected.module, losses, dst.name.toLowerCase());
  const emitted = dst.emit(module);
  losses.merge(emitted.losses);

  const refused = losses.tier === "T2" && !opts.allowLossy;
  const report = losses.report(src.id, dst.id, refused);
  if (refused) throw new Refusal(report);
  return { code: emitted.code, ir: lifted.module, canonicalIr: canonical.module, irHash: irHash(lifted.module), report };
}

/** Non-throwing variant for UIs: refusal comes back as data. */
export function tryTranslate(
  source: string, from: string, to: string, opts: TranslateOptions = {},
): TranslateResult | { refused: true; report: LossReport } {
  try { return translate(source, from, to, opts); }
  catch (e) {
    if (e instanceof Refusal) return { refused: true, report: e.report };
    throw e;
  }
}
