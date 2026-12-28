import type { Module } from "./ir";
import { irHash } from "./ir";
import { Losses, Refusal, type LossReport } from "./loss";
import { getPreset, semanticsDelta, type LanguagePreset } from "./preset";
import "./langs/index";

export type TranslateResult = {
  code: string;
  ir: Module;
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

  const emitted = dst.emit(lifted.module);
  losses.merge(emitted.losses);

  const refused = losses.tier === "T2" && !opts.allowLossy;
  const report = losses.report(src.id, dst.id, refused);
  if (refused) throw new Refusal(report);
  return { code: emitted.code, ir: lifted.module, irHash: irHash(lifted.module), report };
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
