// Parser adapter — the one place the concrete parser is named.
//
// Chosen: oxc-parser 0.165.1 (native, ESTree AST).
// Evidence (2027-01-01, this VM): parses all 17,361 tracked DockFlow
// .ts/.tsx files (70 MB) in ~13 s single-threaded with 0 parse errors,
// including the 971-line App.tsx that hangs the old hand-written parser.
// Rejected: typescript@7.1.2 — the native port no longer exposes the JS
// compiler API (`import ts` yields only {version, versionMajorMinor}), so
// createSourceFile does not exist. Pinning typescript@5 would work but is
// a large pure-JS dependency for a worse AST for this purpose.
// Everything downstream consumes the ESTree-shaped nodes returned here;
// swapping parsers means rewriting this file only.
import { parseSync } from "oxc-parser";

export type AstNode = { type: string; start: number; end: number; [k: string]: any };

export type ParseResult = {
  program: AstNode;
  errors: { message: string; line: number }[];
};

export function parseModule(filename: string, source: string): ParseResult {
  const r: any = parseSync(filename, source);
  const errors = (r.errors ?? []).map((e: any) => ({
    message: String(e.message ?? e),
    line: typeof e.labels?.[0]?.start === "number"
      ? source.slice(0, e.labels[0].start).split("\n").length
      : 1,
  }));
  return { program: r.program as AstNode, errors };
}
