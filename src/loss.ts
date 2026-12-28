// Loss / refusal — INV-1: exact, bridged-with-loss-entry, or refused. No fourth.
// T0 exact · T1 bridged (shim/idiom change, semantics kept, reported) · T2 native-only (refuse)
import type { Span } from "./ir";

export type Tier = "T0" | "T1" | "T2";

export type LossEntry = {
  code: string;            // SLOP-LOSS-xxx
  tier: Tier;
  construct: string;       // e.g. "python/eval", "rust/borrow"
  message: string;
  span?: Span;
};

export type LossReport = {
  schema: "slop.loss/1";
  source: string; target: string;
  tier: Tier;              // worst entry
  refused: boolean;
  entries: LossEntry[];
};

export class Losses {
  entries: LossEntry[] = [];
  add(tier: Tier, construct: string, message: string, span?: Span) {
    const code = tier === "T2" ? "SLOP-LOSS-002" : "SLOP-LOSS-001";
    this.entries.push({ code, tier, construct, message, span });
  }
  t1(construct: string, message: string, span?: Span) { this.add("T1", construct, message, span); }
  t2(construct: string, message: string, span?: Span) { this.add("T2", construct, message, span); }
  merge(other: Losses) { this.entries.push(...other.entries); }
  get tier(): Tier {
    return this.entries.some((e) => e.tier === "T2") ? "T2"
      : this.entries.some((e) => e.tier === "T1") ? "T1" : "T0";
  }
  report(source: string, target: string, refused: boolean): LossReport {
    return { schema: "slop.loss/1", source, target, tier: this.tier, refused, entries: this.entries };
  }
}

export class Refusal extends Error {
  constructor(public report: LossReport) {
    super(`refused (${report.source} -> ${report.target}): ` +
      report.entries.filter((e) => e.tier === "T2").map((e) => e.construct).join(", "));
  }
}
