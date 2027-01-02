// Proof languages: Lean4, Coq, Agda, Idris2, Isabelle, F*, Dafny.
// Shared subset engine (pure fns/consts/structs/enums/aliases/imports/main-print,
// Dafny imperative stmts, Lean/Idris/Agda do-main) + per-language syntax tables.
// Pattern equations/match arms lower to if-chains for literal, wildcard,
// variable, Nat (zero/suc/S/Suc/n+1), list (nil/cons/::) and option
// (none/some) patterns — exact over the IR int/array/option lowering,
// bindings become lets. Other constructor patterns stay named T2.
// INVARIANT: proof terms, tactics, theorems/lemmas, spec clauses
// (requires/ensures/invariant/decreases), dependent/refinement types, axioms,
// sorry/admit/holes are native T2 — never silently dropped or approximated.
// See .agents/PRD.md §6 for the exact subset per language.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { definePreset, type LanguagePreset, type Semantics } from "../preset";

export type ProofLang = "lean" | "coq" | "agda" | "idris" | "isabelle" | "fstar" | "dafny";

const SEM: Record<ProofLang, Semantics> = {
  // Int/Nat arbitrary precision; Int / truncates toward zero; RC runtime.
  lean: { intOverflow: "bigint", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "rc" },
  // Z arbitrary; Z.div floors (Euclidean); string is byte list.
  coq: { intOverflow: "bigint", division: "floor", truthiness: "strict-bool", null: "option", string: "bytes", async: "none", memory: "gc" },
  // Data.Integer Int arbitrary; _div_ floors.
  agda: { intOverflow: "bigint", division: "floor", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" },
  // Idris2 Int is machine int (wraps); div truncates. Integer would be bigint.
  idris: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" },
  // HOL int arbitrary; div floors; string = char list.
  isabelle: { intOverflow: "bigint", division: "floor", truthiness: "strict-bool", null: "option", string: "bytes", async: "none", memory: "gc" },
  // F* int is mathematical; SMT-backed / floors.
  fstar: { intOverflow: "bigint", division: "floor", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "gc" },
  // Dafny int arbitrary; / is Euclidean (floors); references may be null.
  dafny: { intOverflow: "bigint", division: "floor", truthiness: "strict-bool", null: "null", string: "utf8", async: "none", memory: "gc" },
};
const META: Record<ProofLang, { id: string; name: string; ext: string[]; comment: string }> = {
  lean: { id: "lang/lean4", name: "Lean4", ext: ["lean"], comment: "--" },
  coq: { id: "lang/coq", name: "Coq", ext: ["v"], comment: "(*" },
  agda: { id: "lang/agda", name: "Agda", ext: ["agda"], comment: "--" },
  idris: { id: "lang/idris2", name: "Idris2", ext: ["idr", "idris"], comment: "--" },
  isabelle: { id: "lang/isabelle", name: "Isabelle", ext: ["thy"], comment: "(*" },
  fstar: { id: "lang/fstar", name: "F*", ext: ["fst", "fstar"], comment: "(*" },
  dafny: { id: "lang/dafny", name: "Dafny", ext: ["dfy"], comment: "//" },
};
const PRINT_LIFT: Record<string, string[]> = {
  lean: ["IO.println", "IO.print", "println!"], coq: [],
  agda: ["putStrLn", "putStr"], idris: ["putStrLn", "printLn", "putStr"],
  isabelle: ["writeln"], fstar: ["FStar.IO.print_string", "print_string", "FStar.IO.print_any"],
  dafny: ["print"],
};

// ---------- comment stripping (strings preserved, newlines preserved) ----------
function stripComments(src: string, lang: ProofLang): string {
  const block: [string, string][] =
    lang === "lean" ? [["/-", "-/"]] :
    lang === "agda" || lang === "idris" ? [["{-", "-}"]] :
    lang === "dafny" ? [["/*", "*/"]] : [["(*", "*)"]];
  const line = lang === "dafny" ? ["//"] : lang === "isabelle" || lang === "coq" || lang === "fstar" ? [] : ["--"];
  let out = "", i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"') { // string verbatim
      let j = i + 1;
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\") j++; j++; }
      out += src.slice(i, Math.min(j + 1, src.length)); i = j + 1; continue;
    }
    const b = block.find(([o]) => src.startsWith(o, i));
    if (b) {
      let depth = 1; i += b[0].length;
      while (i < src.length && depth > 0) {
        if (src.startsWith(b[0], i)) { depth++; i += b[0].length; }
        else if (src.startsWith(b[1], i)) { depth--; i += b[1].length; }
        else { if (src[i] === "\n") out += "\n"; i++; }
      }
      out += " "; continue;
    }
    if (line.some((p) => src.startsWith(p, i)) && !(lang === "idris" && src.startsWith("-->", i))) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    out += c; i++;
  }
  return out;
}
/** Unicode operator spellings -> ascii the shared parser understands. */
function normalizeOps(src: string): string {
  return src
    .replace(/→|⇒/g, "->").replace(/←/g, "<-").replace(/∀/g, "forall ")
    .replace(/∃/g, "exists ").replace(/λ/g, "lambda ").replace(/∧/g, " && ")
    .replace(/∨/g, " || ").replace(/¬/g, " ! ").replace(/≠/g, " != ")
    .replace(/≤/g, " <= ").replace(/≥/g, " >= ").replace(/∷/g, " :: ")
    .replace(/⊤/g, "Unit").replace(/ℤ/g, "Int").replace(/ℕ/g, "Nat")
    .replace(/⟨/g, "(").replace(/⟩/g, ")").replace(/∘/g, " . ");
}
const noStrings = (s: string) => s.replace(/"(?:\\.|[^"\\])*"/g, '""');
const trim = (s: string) => s.trim();
const splitTop = (s: string, sep: string): string[] => {
  const parts: string[] = []; let depth = 0, cur = "", inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) { cur += c; if (c === "\\") cur += s[++i] ?? ""; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; cur += c; continue; }
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (depth === 0 && s.startsWith(sep, i)) { parts.push(cur); cur = ""; i += sep.length - 1; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts.map(trim).filter((p) => p.length > 0);
};
/** Index of top-level `sep`, or -1. */
function topIndex(s: string, sep: string): number {
  let depth = 0, inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (depth === 0 && s.startsWith(sep, i)) return i;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
  }
  return -1;
}
/** Named tactic vocabulary per proof language. A theorem is not just
 * "a theorem": the report names every tactic/method it uses (all T2),
 * so a reader can see exactly which proof machinery would have to move. */
export const TACTICS: Record<ProofLang, string[]> = {
  lean: ["simp_all", "simp", "omega", "induction", "cases", "rcases", "obtain", "intro",
    "intros", "apply", "exact", "refine", "rw", "rewrite", "ring", "linarith", "nlinarith",
    "aesop", "decide", "rfl", "constructor", "contradiction", "subst", "funext", "ext",
    "norm_num", "positivity", "gcongr", "field_simp", "tauto", "trivial", "assumption",
    "have", "show", "calc", "suffices", "by_cases", "match", "termination_by"],
  coq: ["intros", "intro", "induction", "destruct", "rewrite", "reflexivity", "simpl",
    "apply", "exact", "auto", "eauto", "lia", "ring", "field", "congruence", "inversion",
    "subst", "unfold", "fold", "assert", "pose", "remember", "generalize", "revert",
    "clear", "rename", "split", "left", "right", "exists", "constructor", "discriminate",
    "injection", "now", "try", "repeat", "firstorder", "tauto", "omega", "nia", "psatz"],
  agda: ["rewrite", "with", "absurd", "cong", "sym", "trans", "subst", "inspect",
    "decEq", "refl", "pattern", "copattern", "sized", "irrelevant", "erased"],
  idris: ["rewrite", "induction", "auto", "exact", "intro", "apply", "refine", "compute",
    "decide", "absurd", "cong", "sym", "trans", "replace", "search", "Refl", "impossible"],
  isabelle: ["simp", "auto", "blast", "arith", "induct", "rule", "erule", "drule", "frule",
    "intro", "elim", "cases", "unfold", "metis", "meson", "fastforce", "clarsimp", "force",
    "sledgehammer", "nitpick", "have", "show", "obtain", "proof", "qed", "using", "apply",
    "prefer", "defer", "back", "done", "sorry"],
  fstar: ["assert", "normalize", "norm", "trefl", "squash", "calc", "smt", "pattern",
    "fuel", "ifuel", "z3rlimit", "admit", "get_proof", "tac", "by"],
  dafny: ["calc", "forall", "induction", "fuel", "opaque", "reveal", "assert", "expect",
    "assume", "invariant", "decreases", "ensures", "requires", "modifies", "reads",
    "fresh", "unchanged", "allocated"],
};
export function scanTactics(lang: ProofLang, text: string, losses: Losses): string[] {
  const clean = noStrings(text);
  const found: string[] = [];
  for (const t of TACTICS[lang]) {
    // word-boundary match; tactic names are identifiers (rw, by, ...)
    if (new RegExp(`(?<![\\w'])${t}(?![\\w'])`).test(clean)) {
      found.push(t);
      losses.t2(`${lang}/tactic-${t}`, `${lang} tactic/method "${t}" is proof machinery, native-only`);
    }
  }
  return found;
}
const PROOF_CONSTRUCTS = new Set(["theorem", "tactic", "lemma", "lemma-type", "proof-def",
  "predicate", "copredicate", "ghost", "signature-only", "postulate", "axiom"]);
const nativeDecl = (losses: Losses, lang: ProofLang, construct: string, source: string, msg: string): Decl => {
  losses.t2(`${lang}/${construct}`, msg);
  if (PROOF_CONSTRUCTS.has(construct)) scanTactics(lang, source, losses);
  return { kind: "native", source: trim(source), lang };
};
/** Proof/spec/dependent constructs that must never pass silently, wherever they appear. */
function scanProof(lang: ProofLang, text: string, losses: Losses): boolean {
  const s = noStrings(text);
  const hits: [RegExp, string, string][] = [
    [/\b(sorry|admit|Admitted|sorryAx)\b|\{\?|\?[_a-zA-Z]/, "hole", "sorry/admit/hole is an unfinished proof, native-only"],
    [/\b(axiom|postulate|assume|Axiom|Parameter|Hypothesis|Conjecture)\b/, "axiom", "axiom/postulate is native-only"],
    [/\b(forall|exists)\b/, "quantifier", "quantified proposition is a proof type, native-only"],
    [/\b(requires|ensures|invariant|decreases|modifies|reads)\b/, "spec", "spec clause (requires/ensures/invariant/decreases) is proof, native-only"],
    [/\bassert\b|\bexpect\b/, "assert", "assert/expect is a proof obligation, native-only"],
  ];
  let found = false;
  for (const [re, c, m] of hits) if (re.test(s)) { losses.t2(`${lang}/${c}`, m); found = true; }
  return found;
}
const isProofType = (t: string) =>
  /≡|==|<=|>=|</.test(t) && !/->/.test(t.split("==")[0] ?? "") && /\b(Eq|Prop|proof|Lemma)\b/.test(t) ||
  /\b(Prop|Sort)\b/.test(t) || /^\s*\(?\s*[\w.]+\s*(=|≡)\s*[\w.]+\s*\)?\s*$/.test(t);

// ---------- expression parser (shared subset) ----------
type Tok = { v: string; kind: "num" | "str" | "id" | "op" };
function lexExpr(src: string): Tok[] {
  const toks: Tok[] = []; let i = 0;
  const ops = [":=", "==", "!=", "<>", "<=", ">=", "&&", "||", "++", "->", "=>", "::",
    "/\\", "\\/", "=?", "<?", ">?", "<=?", ">=?", "<-", "|>", "**", "..",
    "(", ")", "[", "]", "{", "}", ",", ";", ":", ".", "|", "+", "-", "*", "/", "%",
    "<", ">", "=", "!", "?", "#", "@", "^", "~", "$"];
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"') {
      let j = i + 1, val = "";
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\") { const n = src[j + 1]; val += n === "n" ? "\n" : n === "t" ? "\t" : n ?? ""; j += 2; }
        else val += src[j++];
      }
      toks.push({ v: val, kind: "str" }); i = j + 1; continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i; while (j < src.length && /[0-9_]/.test(src[j]!)) j++;
      if (src[j] === "." && /[0-9]/.test(src[j + 1] ?? "")) { j++; while (/[0-9]/.test(src[j] ?? "")) j++; }
      toks.push({ v: src.slice(i, j).replace(/_/g, ""), kind: "num" }); i = j; continue;
    }
    if (/[A-Za-z_']/.test(c) || c.charCodeAt(0) > 127) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_']/.test(src[j]!)) j++;
      // qualified name a.b.C (not trailing dot / float)
      while (src[j] === "." && /[A-Za-z_]/.test(src[j + 1] ?? "")) {
        j++; while (j < src.length && /[A-Za-z0-9_']/.test(src[j]!)) j++;
      }
      toks.push({ v: src.slice(i, j), kind: "id" }); i = j; continue;
    }
    if (c === "\\" && /[A-Za-z_(\s]/.test(src[i + 1] ?? "")) {
      // Agda/Idris lambda: \x -> body / \x => body
      toks.push({ v: "lambda", kind: "id" }); i++; continue;
    }
    const op = ops.find((o) => src.startsWith(o, i));
    if (op) { toks.push({ v: op, kind: "op" }); i += op.length; continue; }
    i++; // skip unknown char; caller-level scans flag exotic constructs
  }
  return toks;
}
const BIN: Record<string, number> = {
  "||": 1, "&&": 2, "==": 3, "=": 3, "!=": 3, "<>": 3, "<": 3, ">": 3, "<=": 3, ">=": 3,
  "=?": 3, "<?": 3, ">?": 3, "<=?": 3, "> =?": 3, ">=?": 3,
  "++": 4, "::": 4, "@": 4, "+": 5, "-": 5, "*": 6, "/": 6, "%": 6, "^": 7, "**": 7,
};
const OP_NORM: Record<string, string> = {
  "<>": "!=", "=?": "==", "<?": "<", ">?": ">", "<=?": "<=", ">=?": ">=",
  "/\\": "&&", "\\/": "||", "@": "+", "++": "+", "**": "^",
};
class EP {
  pos = 0;
  constructor(public toks: Tok[], public lang: ProofLang, public losses: Losses, public src: string) {}
  peek(): Tok | undefined { return this.toks[this.pos]; }
  next(): Tok | undefined { return this.toks[this.pos++]; }
  is(v: string) { return this.peek()?.v === v; }
  eat(v: string) { if (this.is(v)) { this.pos++; return true; } return false; }
  native(construct: string, msg: string): Expr {
    this.losses.t2(`${this.lang}/${construct}`, msg);
    return { kind: "native", source: trim(this.src), lang: this.lang };
  }
  parse(): Expr { const e = this.expr(0); return e; }
  expr(minPrec: number): Expr {
    let left = this.unary();
    for (;;) {
      const t = this.peek(); if (!t) break;
      // word operators
      const wordOp = t.kind === "id" && ["mod", "div", "rem"].includes(t.v) ? "%" :
        t.kind === "id" && t.v === "and" ? "&&" : t.kind === "id" && t.v === "or" ? "||" : null;
      const op = wordOp ?? t.v;
      const prec = BIN[op];
      if (prec === undefined || prec < minPrec) break;
      this.next();
      if (op === "::") { // cons chain -> array literal when tail is []/nil
        const items = [left];
        let cur = this.expr(prec + 1);
        while (cur.kind === "binary" && cur.op === "::") { items.push(cur.left); cur = cur.right; }
        if (cur.kind === "array" && cur.items.length === 0 || cur.kind === "name" && (cur.name === "nil" || cur.name === "Nil"))
          { left = { kind: "array", items }; continue; }
        left = { kind: "binary", op: "+",
          left: { kind: "array", items }, right: cur };
        continue;
      }
      const right = this.expr(op === "^" ? prec : prec + 1);
      left = { kind: "binary", op: OP_NORM[op] ?? (op === "=" ? "==" : op), left, right };
    }
    return left;
  }
  unary(): Expr {
    const t = this.peek();
    if (t && (t.v === "-" || t.v === "!" || t.v === "~" || (t.kind === "id" && (t.v === "not" || t.v === "negb")))) {
      this.next();
      const e = this.unary();
      if (t.v === "-" && e.kind === "int") return { kind: "int", value: -e.value };
      if (t.v === "-" && e.kind === "float") return { kind: "float", value: -e.value };
      return { kind: "unary", op: t.v === "-" ? "-" : "!", expr: e };
    }
    return this.application();
  }
  atomStart(t?: Tok): boolean {
    if (!t) return false;
    if (t.kind === "num" || t.kind === "str") return true;
    if (t.v === "(" || t.v === "[") return true;
    if (t.kind === "id" && !["then", "else", "in", "where", "of", "with", "end", "do",
      "mod", "div", "and", "or"].includes(t.v)) return true;
    return false;
  }
  application(): Expr {
    let e = this.atom();
    for (;;) {
      const before = this.pos;
      const t = this.peek();
      if (t?.v === "(" && e.kind !== "native") { // f(a, b) paren call
        // only if paren group looks like arg list (comma or single) — always call here
        this.next();
        const args: Expr[] = [];
        if (!this.is(")")) for (;;) {
          const before = this.pos;
          args.push(this.expr(0));
          if (!this.eat(",")) break;
          if (this.pos === before) break;
        }
        this.eat(")");
        e = this.call(e, args); continue;
      }
      if (t?.v === "[") { this.next(); const idx = this.expr(0); this.eat("]"); e = { kind: "index", object: e, index: idx }; continue; }
      if (t?.v === "." && this.toks[this.pos + 1]?.kind === "id") {
        this.next(); const name = this.next()!.v;
        e = e.kind === "name" ? { kind: "name", name: `${e.name}.${name}` } : { kind: "member", object: e, name };
        continue;
      }
      if (this.atomStart(t) && ["name", "member", "call", "lambda", "index", "ternary"].includes(e.kind)) {
        const arg = this.atom();
        e = this.call(e, [arg]); continue;
      }
      if (this.pos === before && t && e.kind === "native" &&
          (t.v === "(" || this.atomStart(t))) {
        // progress guarantee: a construct atom() refused (native) with a
        // following argument group must never be re-parsed forever by
        // the paren-call loop above; consume the group, stay refused
        this.losses.t2(`${this.lang}/parse`, `argument to refused construct skipped: ${t.v}`);
        if (t.v === "(") {
          let depth = 0;
          while (this.peek()) {
            const v = this.next()!.v;
            if (v === "(") depth++;
            else if (v === ")" && --depth <= 0) break;
          }
        } else this.next();
      }
      break;
    }
    return e;
  }
  call(callee: Expr, args: Expr[]): Expr {
    // flatten curried application f a b into one call
    if (callee.kind === "call") return { kind: "call", callee: callee.callee, args: [...callee.args, ...args] };
    const flat = callee.kind === "name" ? callee.name : null;
    if (flat && (PRINT_LIFT[this.lang] ?? []).includes(flat))
      return { kind: "call", callee: { kind: "name", name: "print" }, args };
    if (flat === "length" || flat === "List.length" || flat === "Seq.length")
      return { kind: "call", callee: { kind: "name", name: "len" }, args };
    if (flat === "Z.div" || flat === "Nat.div" || flat === "Int.ediv")
      return args.length === 2 ? { kind: "binary", op: "/", left: args[0]!, right: args[1]! } : { kind: "call", callee, args };
    if (flat === "Z.modulo" || flat === "Nat.modulo")
      return args.length === 2 ? { kind: "binary", op: "%", left: args[0]!, right: args[1]! } : { kind: "call", callee, args };
    if (flat && ["suc", "succ", "S", "Nat.succ"].includes(flat) && args.length === 1)
      return { kind: "binary", op: "+", left: args[0]!, right: { kind: "int", value: 1 } };
    if (flat && ["some", "Some", "just", "Just"].includes(flat) && args.length === 1)
      return args[0]!; // option representation: value itself, none = null
    return { kind: "call", callee, args };
  }
  /** fun x y => body | fun (x : Int) => body | lambda x. body | fun x -> body */
  lambdaExpr(): Expr {
    const params: Param[] = [];
    for (;;) {
      const t = this.peek();
      if (!t || ["=>", "->", "."].includes(t.v)) break;
      if (t.v === "(" || t.v === "{" || t.v === "[") {
        const close = t.v === "(" ? ")" : t.v === "{" ? "}" : "]";
        if (t.v !== "(")
          this.losses.t2(`${this.lang}/${t.v === "{" ? "implicit" : "instance"}-binder`,
            `${t.v === "{" ? "implicit" : "instance-implicit"} lambda binder is native-only`);
        this.next();
        const inner: Tok[] = [];
        let depth = 1;
        while (this.peek() && depth > 0) {
          const tk = this.next()!;
          if (tk.v === t.v) depth++;
          else if (tk.v === close) { depth--; if (!depth) break; }
          inner.push(tk);
        }
        const colon = inner.findIndex((x) => x.v === ":");
        const names = (colon >= 0 ? inner.slice(0, colon) : inner)
          .filter((x) => x.kind === "id").map((x) => x.v);
        const type = colon >= 0
          ? parseType(this.lang, inner.slice(colon + 1).map((x) => x.v).join(" "), this.losses)
          : undefined;
        for (const n of names) params.push({ name: n, type });
        continue;
      }
      if (t.kind === "id") { params.push({ name: t.v }); this.next(); continue; }
      break;
    }
    if (!(this.eat("=>") || this.eat("->") || this.eat(".")))
      return this.native("lambda", "lambda without =>/->/. separator is native-only");
    if (!params.length)
      return this.native("lambda", "lambda without binders is native-only");
    return { kind: "lambda", params, body: this.expr(0) };
  }
  /** let x := v in body -> (fun x => body) v (exact for pure bodies) */
  letExpr(): Expr {
    const nameTok = this.peek();
    if (!nameTok || nameTok.kind !== "id") {
      let depth = 0;
      while (this.peek()) {
        const v = this.peek()!.v;
        if (depth === 0 && [")", "]", ",", ";"].includes(v)) break;
        if (["(", "[", "{"].includes(v)) depth++;
        if ([")", "]", "}"].includes(v)) depth--;
        this.next();
      }
      return this.native("let-pattern", "let with a pattern binder is native-only");
    }
    this.next();
    if (this.eat(":")) { // type ascription up to := / =
      let depth = 0;
      while (this.peek()) {
        const v = this.peek()!.v;
        if (depth === 0 && (v === ":=" || v === "=")) break;
        if (["(", "[", "{"].includes(v)) depth++;
        if ([")", "]", "}"].includes(v)) depth--;
        this.next();
      }
    }
    if (!(this.eat(":=") || this.eat("=")))
      return this.native("let", "let without :=/= is native-only");
    const value = this.expr(0);
    if (!this.eat("in"))
      return this.native("let", "let without `in` in expression position is native-only");
    const body = this.expr(0);
    return { kind: "call",
      callee: { kind: "lambda", params: [{ name: nameTok.v }], body },
      args: [value] };
  }
  atom(): Expr {
    const t = this.next();
    if (!t) return this.native("parse", "empty expression");
    if (t.kind === "num") return t.v.includes(".")
      ? { kind: "float", value: parseFloat(t.v) } : { kind: "int", value: parseInt(t.v, 10) };
    if (t.kind === "str") return { kind: "string", value: t.v };
    if (t.v === "(") {
      if (this.eat(")")) return { kind: "null" }; // unit
      const first = this.expr(0);
      if (this.eat(",")) { // tuple -> array + T1 (IR has no tuple)
        const items = [first];
        for (;;) { items.push(this.expr(0)); if (!this.eat(",")) break; }
        this.eat(")");
        this.losses.t1(`${this.lang}/tuple`, "tuple lowered to array literal");
        return { kind: "array", items };
      }
      if (this.eat(":")) { // (e : Type) ascription: drop type, T1
        while (this.peek() && !this.is(")")) this.next();
        this.eat(")");
        this.losses.t1(`${this.lang}/ascription`, "type ascription dropped");
        return first;
      }
      this.eat(")");
      return first;
    }
    if (t.v === "[") {
      const items: Expr[] = [];
      if (!this.is("]")) for (;;) {
        const before = this.pos;
        items.push(this.expr(0));
        if (this.eat(",") || this.eat(";")) { if (this.pos === before) break; continue; }
        break;
      }
      this.eat("]");
      return { kind: "array", items };
    }
    if (t.v === "{") { // record literal / set / refinement in expr position
      return this.native("record-literal", "record/set literal {..} is native-only in this subset");
    }
    if (t.kind === "id") {
      if (["true", "True"].includes(t.v)) return { kind: "bool", value: true };
      if (["false", "False"].includes(t.v)) return { kind: "bool", value: false };
      if ((t.v === "zero" || t.v === "Z") && !this.atomStart(this.peek()))
        return { kind: "int", value: 0 };
      if (["none", "None", "nothing", "Nothing", "null", "nil", "Nil"].includes(t.v) && !this.atomStart(this.peek()))
        return t.v === "nil" || t.v === "Nil" ? { kind: "array", items: [] } : { kind: "null" };
      if (t.v === "fun" || t.v === "lambda") return this.lambdaExpr();
      if (t.v === "if") {
        const cond = this.expr(0);
        if (!this.eat("then")) return this.native("if", "if without then is native-only");
        const then = this.expr(0);
        if (!this.eat("else")) {
          this.losses.t2(`${this.lang}/if`, "if without else has no pure-expression form");
          return then;
        }
        return { kind: "ternary", cond, then, else: this.expr(0) };
      }
      if (t.v === "let") return this.letExpr();
      if (["match", "case", "forall", "exists", "by", "do", "begin"].includes(t.v)) {
        // consume the construct (balanced) so callers make progress;
        // it stays native T2, never re-parsed or silently dropped
        let depth = 0;
        while (this.peek()) {
          const v = this.peek()!.v;
          if (depth === 0 && [")", "]", ",", ";"].includes(v)) break;
          if (["(", "[", "{"].includes(v)) depth++;
          if ([")", "]", "}"].includes(v)) depth--;
          this.next();
        }
        return this.native(t.v === "by" ? "tactic" : t.v,
          `nested ${t.v} expression is native-only in this subset`);
      }
      if (t.v === "sorry" || t.v === "admit") return this.native("hole", "sorry/admit is an unfinished proof");
      return { kind: "name", name: t.v };
    }
    return this.native("parse", `unexpected token ${t.v}`);
  }
}
function parseExprStr(lang: ProofLang, src: string, losses: Losses): Expr {
  const p = new EP(lexExpr(src), lang, losses, src);
  const e = p.parse();
  if (p.pos < p.toks.length)
    losses.t2(`${lang}/parse`, `unparsed expression tail: ${p.toks.slice(p.pos).map((t) => t.v).join(" ")}`);
  return e;
}
/** Split a pattern list on top-level whitespace: `(suc n) (x :: xs)` -> 2. */
function splitPats(s: string): string[] {
  const out: string[] = []; let depth = 0, cur = "", inStr = false;
  for (const c of trim(s)) {
    if (inStr) { cur += c; if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; cur += c; continue; }
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (depth === 0 && /\s/.test(c)) { if (cur) out.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  // `n + 1` is one Nat pattern, not three
  const merged: string[] = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i] === "::" && merged.length && i + 1 < out.length)
      merged[merged.length - 1] += ` :: ${out[++i]}`;
    else if (/^(Nat\.succ|succ|suc|S|Suc|some|Some|just|Just)$/.test(out[i]!) &&
             i + 1 < out.length && /^[a-z_][\w']*$/.test(out[i + 1]!))
      merged.push(`${out[i]} ${out[++i]}`);
    else if (out[i] === "cons" && i + 2 < out.length)
      merged.push(`cons ${out[++i]} ${out[++i]}`);
    else if (out[i] === "+" && merged.length && i + 1 < out.length) {
      merged[merged.length - 1] += ` + ${out[++i]}`;
    } else merged.push(out[i]!);
  }
  return merged;
}
/** Pattern class for exhaustiveness: zero+succ / nil+cons / none+some
 * cover their type; var/wildcard cover everything. */
function patClass(pat: string): string {
  const p = trim(pat).replace(/^\((.*)\)$/s, "$1").trim();
  if (p === "_" || isVarPat(p)) return "any";
  if (["zero", "Z", "O", "Nat.zero", "0"].includes(p)) return "zero";
  if (/^(suc|S|Suc|Nat\.succ)\b/.test(p) || /^[A-Za-z_][\w']*\s*\+\s*1$/.test(p)) return "succ";
  if (["[]", "nil", "Nil", "List.nil"].includes(p)) return "nil";
  if (/::/.test(p) || /^cons\b/.test(p)) return "cons";
  if (["none", "None", "nothing", "Nothing"].includes(p)) return "none";
  if (/^(some|Some|just|Just)\b/.test(p)) return "some";
  return "literal";
}
const patsCover = (pats: string[]): boolean => {
  const classes = new Set(pats.map(patClass));
  return classes.has("any") ||
    (classes.has("zero") && classes.has("succ")) ||
    (classes.has("nil") && classes.has("cons")) ||
    (classes.has("none") && classes.has("some"));
};
const CTOR_WORDS = new Set(["zero", "suc", "nil", "none", "some", "just",
  "Z", "S", "Suc", "O", "Nil", "None", "Some", "Just", "Nothing", "cons"]);
const isVarPat = (p: string) => /^[a-z_][\w']*$/.test(p) && p !== "_" && !CTOR_WORDS.has(p);
type PatResult = { cond?: Expr; binds: { name: string; init: Expr }[] };
/** Pattern -> condition + bindings over scrutinee, or null (constructor
 * pattern outside the Nat/list/option subset: caller refuses T2). */
function patternCond(lang: ProofLang, rawPat: string, scrut: Expr,
  losses: Losses): PatResult | null {
  let pat = trim(rawPat);
  if (pat.startsWith("(") && pat.endsWith(")") &&
      topIndex(pat.slice(1, -1), ",") < 0)
    pat = trim(pat.slice(1, -1));
  const eq = (v: Expr): PatResult =>
    ({ cond: { kind: "binary", op: "==", left: scrut, right: v }, binds: [] });
  const int = (value: number): Expr => ({ kind: "int", value });
  const len = (e: Expr): Expr =>
    ({ kind: "call", callee: { kind: "name", name: "len" }, args: [e] });
  if (pat === "_") return { binds: [] };
  if (/^-?\d+(\.\d+)?$/.test(pat) || /^(true|false|True|False)$/.test(pat) ||
      /^"(?:\\.|[^"\\])*"$/.test(pat))
    return eq(parseExprStr(lang, pat, losses));
  if (isVarPat(pat))
    return { binds: scrut.kind === "name" && scrut.name === pat
      ? [] : [{ name: pat, init: scrut }] };
  // Nat zero
  if (["zero", "Z", "O", "Nat.zero"].includes(pat)) return eq(int(0));
  // Nat succ: suc n / S n / Suc n / Nat.succ n / n + 1 (recursive)
  const succM = pat.match(/^(?:suc|S|Suc|Nat\.succ)\s+(.+)$/s) ??
    pat.match(/^([A-Za-z_][\w']*|_)\s*\+\s*1$/);
  if (succM) {
    const inner: Expr = { kind: "binary", op: "-", left: scrut, right: int(1) };
    const sub = patternCond(lang, succM[1]!, inner, losses);
    if (!sub) return null;
    const cond: Expr = { kind: "binary", op: ">=", left: scrut, right: int(1) };
    return { cond: sub.cond
      ? { kind: "binary", op: "&&", left: cond, right: sub.cond } : cond,
      binds: sub.binds };
  }
  // list nil / cons
  if (["[]", "nil", "Nil", "List.nil"].includes(pat))
    return { cond: { kind: "binary", op: "==", left: len(scrut), right: int(0) }, binds: [] };
  const consM = pat.match(/^(.+?)\s*::\s*(.+)$/s) ??
    pat.match(/^cons\s+(\S+)\s+(.+)$/s);
  if (consM) {
    const head = patternCond(lang, consM[1]!,
      { kind: "index", object: scrut, index: int(0) }, losses);
    const tail = patternCond(lang, consM[2]!,
      { kind: "call", callee: { kind: "name", name: "slice" },
        args: [scrut, int(1), { kind: "null" }] }, losses);
    if (!head || !tail) return null;
    let cond: Expr = { kind: "binary", op: ">=", left: len(scrut), right: int(1) };
    for (const c of [head.cond, tail.cond])
      if (c) cond = { kind: "binary", op: "&&", left: cond, right: c };
    return { cond, binds: [...head.binds, ...tail.binds] };
  }
  // option none / some
  if (["none", "None", "nothing", "Nothing"].includes(pat))
    return eq({ kind: "null" });
  const someM = pat.match(/^(?:some|Some|just|Just)\s+(.+)$/s);
  if (someM) {
    const sub = patternCond(lang, someM[1]!, scrut, losses);
    if (!sub) return null;
    const cond: Expr = { kind: "binary", op: "!=", left: scrut, right: { kind: "null" } };
    return { cond: sub.cond
      ? { kind: "binary", op: "&&", left: cond, right: sub.cond } : cond,
      binds: sub.binds };
  }
  if (pat.includes(",")) { // tuple pattern (a, b) over the array lowering
    const parts = splitTop(pat.replace(/^\(|\)$/g, ""), ",").map(trim);
    if (parts.length >= 2 && parts.every((x) => isVarPat(x))) {
      losses.t1(`${lang}/tuple-pattern`,
        "tuple pattern lowered over array representation");
      return {
        cond: { kind: "binary", op: "==", left: len(scrut),
          right: int(parts.length) },
        binds: parts.map((name, i) => ({ name,
          init: { kind: "index", object: scrut, index: int(i) } as Expr })),
      };
    }
  }
  return null;
}

/** Is a set of pattern rows exhaustive over one column (other columns
 * all variable/wildcard)? Nat zero+succ, list nil+cons, option
 * none+some, bool true+false. The last row then needs no condition:
 * its body is the else branch (out-of-domain IR values are unreachable
 * in the source type, e.g. negative Nat lowered to int). */
function exhaustiveRows(patSets: string[][]): boolean {
  if (!patSets.length) return false;
  const cls = (pat: string): string => {
    const q = trim(pat).replace(/^\((.*)\)$/s, "$1").trim();
    if (/^(0|zero|Z|O|Nat\.zero)$/.test(q)) return "zero";
    if (/^(?:Nat\.succ|succ|suc|S)\s+/.test(q) || /^[a-z_][\w']*\s*\+\s*1$/.test(q)) return "succ";
    if (/^(nil|Nil|List\.nil|\[\])$/.test(q)) return "nil";
    if (/::/.test(q) || /^cons\b/.test(q)) return "cons";
    if (/^(none|None|nothing|Nothing)$/.test(q)) return "none";
    if (/^(?:some|Some|just|Just)\s+/.test(q)) return "some";
    if (/^(true|True)$/.test(q)) return "true";
    if (/^(false|False)$/.test(q)) return "false";
    if (q === "_" || /^[a-z_][\w']*$/.test(q)) return "var";
    return "other";
  };
  const width = Math.max(...patSets.map((r) => r.length));
  for (let j = 0; j < width; j++) {
    const col = patSets.map((r) => cls(r[j] ?? "_"));
    const othersVar = patSets.every((r) =>
      r.every((pat, k) => k === j || cls(pat) === "var"));
    if (!othersVar) continue;
    const set = new Set(col);
    for (const pair of [["zero", "succ"], ["nil", "cons"], ["none", "some"], ["true", "false"]])
      if (pair.every((x) => set.has(x)) && col.every((c) => pair.includes(c) || c === "var"))
        return true;
  }
  return false;
}
/** Literal/wildcard/variable match|case -> if-chain (T0 computational).
 * Constructor patterns, guards, or-patterns: null (caller refuses T2).
 * Forms: match x with | 0 => a | _ => b   (Lean/Coq/F* ->, Dafny case)
 *        case x of 0 => a; _ => b        (Idris, arms ;- or newline-sep) */
function lowerLiteralMatch(lang: ProofLang, s: string, losses: Losses): Stmt[] | null {
  const m = trim(s).match(/^(?:match|case)\s+([\s\S]+?)\s+(?:with|of)\s+([\s\S]+)$/);
  if (!m) return null;
  const scrutinee = trim(m[1]!);
  if (/\b(if|match|case|let|fun|lambda)\b/.test(noStrings(scrutinee))) return null;
  let armsSrc = trim(m[2]!).replace(/\bend\s*$/, "");
  const armStrs = armsSrc.includes("|")
    ? splitTop(armsSrc, "|")
    : armsSrc.split(/;|\n/).map(trim).filter(Boolean);
  if (armStrs.length === 0) return null;
  type Arm = { pat: string; body: string };
  const arms: Arm[] = [];
  for (const a of armStrs) {
    const ai = Math.max(topIndex(a, "=>"), -1);
    const ti = topIndex(a, "->");
    const cut = ai >= 0 ? ai : ti;
    if (cut < 0) return null;
    const pat = trim(a.slice(0, cut)).replace(/^case\s+/, "");
    const body = trim(a.slice(cut + 2));
    if (!pat || !body || /\bwhen\b|\bif\b/.test(noStrings(pat))) return null;
    arms.push({ pat, body });
  }
  const scrut = parseExprStr(lang, scrutinee, losses);
  // validate patterns first: one bad constructor pattern refuses the match
  const compiled: (PatResult | null)[] = arms.map((a) =>
    patternCond(lang, a.pat, scrut, losses));
  const bad = arms.findIndex((_, i) => compiled[i] === null);
  if (bad >= 0) {
    losses.t2(`${lang}/match-pattern`,
      `constructor pattern "${arms[bad]!.pat}" in match/case is native-only`);
    return null;
  }
  const build = (i: number): Stmt[] => {
    if (i >= arms.length) {
      if (patsCover(arms.map((a) => a.pat))) return [];
      losses.t2(`${lang}/match-nonexhaustive`,
        "match/case has no wildcard/variable arm; fallthrough has no IR equivalent");
      return [{ kind: "native", source: trim(s), lang }];
    }
    const { pat, body } = arms[i]!;
    const pc = compiled[i]!;
    const stmts: Stmt[] = [
      ...pc.binds.map((b): Stmt => ({ kind: "let", name: b.name, mutable: false, init: b.init })),
      ...parseBody(lang, body, losses)];
    if (i === arms.length - 1 && patsCover(arms.map((a) => a.pat)))
      return stmts; // exhaustive: last arm is the else branch
    if (!pc.cond) {
      if (i < arms.length - 1)
        losses.t1(`${lang}/match-unreachable`,
          `arms after wildcard/variable pattern "${pat}" are unreachable; dropped`);
      return stmts;
    }
    return [{ kind: "if", cond: pc.cond, then: stmts, else: build(i + 1) }];
  };
  return build(0);
}
/** Pure body -> stmts: let-in chains, if-then-else, else single return. */
function parseBody(lang: ProofLang, src: string, losses: Losses): Stmt[] {
  let s = trim(src).replace(/^\((.*)\)$/s, (m, inner) =>
    topIndex(inner, "then") >= 0 || /^\s*let\b/.test(inner) ? inner : m);
  const letM = s.match(/^let\s+(?:mut\s+)?([A-Za-z_][\w']*)\s*(?::\s*([^=;]+?))?\s*(?::=|=)\s*/);
  if (letM) {
    const rest = s.slice(letM[0].length);
    // split value / continuation at top-level `in` or `;`
    let cut = -1, cutLen = 0;
    const inIdx = (() => { let d = 0; for (let i = 0; i < rest.length; i++) {
      if ("([{".includes(rest[i]!)) d++; else if (")]}".includes(rest[i]!)) d--;
      else if (d === 0 && rest.startsWith(" in ", i)) return i; } return -1; })();
    const semiIdx = topIndex(rest, ";");
    if (inIdx >= 0) { cut = inIdx; cutLen = 4; }
    else if (semiIdx >= 0) { cut = semiIdx; cutLen = 1; }
    if (cut >= 0) {
      const value = parseExprStr(lang, rest.slice(0, cut), losses);
      const type = letM[2] ? parseType(lang, letM[2], losses) : undefined;
      return [{ kind: "let", name: letM[1]!, type, mutable: /let\s+mut/.test(s), init: value },
        ...parseBody(lang, rest.slice(cut + cutLen), losses)];
    }
  }
  if (/^if\b/.test(s)) {
    const thenIdx = topIndex(s, " then ");
    if (thenIdx > 0) {
      const cond = parseExprStr(lang, s.slice(2, thenIdx), losses);
      const rest = s.slice(thenIdx + 6);
      const elseIdx = topIndex(rest, " else ");
      if (elseIdx >= 0) return [{ kind: "if", cond,
        then: parseBody(lang, rest.slice(0, elseIdx), losses),
        else: parseBody(lang, rest.slice(elseIdx + 6), losses) }];
      return [{ kind: "if", cond, then: parseBody(lang, rest, losses) }];
    }
  }
  if (/^(match|case)\b/.test(s)) {
    const lowered = lowerLiteralMatch(lang, s, losses);
    if (lowered) return lowered;
    losses.t2(`${lang}/match`, "match/case with constructor/guard patterns is native-only in this subset");
    return [{ kind: "native", source: trim(s), lang }];
  }
  if (/^by\b/.test(s) || /\bby\s*$/.test(s)) {
    losses.t2(`${lang}/tactic`, "tactic proof (by ...) is native-only");
    return [{ kind: "native", source: trim(s), lang }];
  }
  return [{ kind: "return", value: parseExprStr(lang, s, losses) }];
}

// ---------- types ----------
const TYPE_MAP: Record<string, Type> = {
  Int: T.int, int: T.int, Integer: T.int, Z: T.int, Nat: T.int, nat: T.int, N: T.int,
  natural: T.int, UInt8: T.int, UInt16: T.int, UInt32: T.int, UInt64: T.int, Int32: T.int,
  Float: T.float, float: T.float, Double: T.float, double: T.float, R: T.float, real: T.float,
  Bool: T.bool, bool: T.bool, String: T.string, string: T.string, Char: T.string, char: T.string,
  Unit: T.void, unit: T.void, "()": T.void, PUnit: T.void,
  Prop: T.named("Prop"), Set: T.named("Set"), Type: T.named("Type"),
};
function parseType(lang: ProofLang, raw: string, losses: Losses): Type {
  let s = trim(raw).replace(/^\(+|\)+$/g, (m) => m).trim();
  s = s.replace(/^(Tot|PURE|Div|Ghost|Lemma)\s+/, (m, k) => {
    losses.t1(`${lang}/effect`, `${k} effect annotation dropped`);
    return "";
  });
  if (/\{[^}]*\|/.test(s) || /\{[^}]*\/\/ /.test(s)) {
    losses.t2(`${lang}/refinement`, `refinement/subtype type ${s} is proof-carrying, native-only`);
    return T.named("Refinement");
  }
  if (/^(forall|exists)\b/.test(s) || /\bProp\b/.test(s)) {
    losses.t2(`${lang}/proof-type`, `proof/quantified type ${s} is native-only`);
    return T.named("Prop");
  }
  const arrows = splitTop(s, "->");
  if (arrows.length > 1) {
    // dependent binder (x : A) -> B x ?
    const dep = arrows.slice(0, -1).some((a) => /^\(?\s*[A-Za-z_][\w']*\s*:/.test(a));
    if (dep) losses.t2(`${lang}/dependent-type`, `dependent function type ${s} is native-only`);
    return { kind: "fn", params: arrows.slice(0, -1).map((a) => parseType(lang, stripBinder(a), losses)),
      ret: parseType(lang, arrows[arrows.length - 1]!, losses) };
  }
  s = stripBinder(s);
  if (s.startsWith("(") && s.endsWith(")")) {
    const inner = s.slice(1, -1);
    if (topIndex(inner, ",") >= 0) {
      losses.t1(`${lang}/tuple-type`, "tuple type lowered to named Tuple");
      return T.named("Tuple", splitTop(inner, ",").map((p) => parseType(lang, p, losses)));
    }
    return parseType(lang, inner, losses);
  }
  // postfix (Isabelle): int list / int option / 'a set
  const post = s.match(/^(.+?)\s+(list|option|set)$/);
  if (post && lang === "isabelle") {
    const of = parseType(lang, post[1]!, losses);
    return post[2] === "list" ? T.array(of) : post[2] === "option" ? T.option(of)
      : (losses.t1("isabelle/set", "set type lowered to array"), T.array(of));
  }
  const words = s.split(/\s+/).filter(Boolean);
  const head = words[0] ?? "";
  const base = head.replace(/<.*>$/, "");
  const angle = head.match(/<(.+)>$/)?.[1];
  const argStrs = angle ? splitTop(angle, ",") : words.slice(1);
  if (["List", "list", "Seq", "seq", "Array", "array", "Vector", "Vec"].includes(base)) {
    if ((base === "Vector" || base === "Vec") && argStrs.length > 1)
      losses.t2(`${lang}/dependent-type`, "length-indexed Vector/Vec is dependent, native-only");
    if (base === "seq" || base === "Seq") losses.t1(`${lang}/seq`, "seq lowered to array");
    return T.array(argStrs[0] ? parseType(lang, argStrs.join(" "), losses) : T.any);
  }
  if (["Option", "option", "Maybe", "maybe"].includes(base))
    return T.option(argStrs[0] ? parseType(lang, argStrs.join(" "), losses) : T.any);
  if (["Map", "HashMap", "map", "Dict", "Finmap"].includes(base)) {
    const [k, v] = argStrs.length >= 2 ? argStrs : splitTop(argStrs.join(" "), " ");
    return T.map(k ? parseType(lang, k, losses) : T.string, v ? parseType(lang, v, losses) : T.any);
  }
  if (TYPE_MAP[base] && argStrs.length === 0) {
    if (["Nat", "nat", "N", "natural"].includes(base))
      losses.t1(`${lang}/nat`, "Nat (non-negative) lowered to int; negativity unchecked");
    if (["R", "real"].includes(base)) losses.t1(`${lang}/real`, "real lowered to float (exactness lost)");
    if (["Char", "char"].includes(base)) losses.t1(`${lang}/char`, "char lowered to string");
    return TYPE_MAP[base]!;
  }
  if (/^'[a-z]$/.test(base) || /^[a-z]$/.test(base)) return T.any; // type variable
  return T.named(base, argStrs.length ? argStrs.map((a) => parseType(lang, a, losses)) : undefined);
}
const stripBinder = (s: string) => {
  const m = trim(s).match(/^\(?\s*[A-Za-z_][\w']*\s*:\s*(.+?)\)?$/s);
  return m && !/->/.test(s.slice(0, s.indexOf(":"))) ? m[1]! : trim(s);
};
/** Signature arrow type -> params (unnamed p0..) + ret, or named binders. */
function sigToParams(lang: ProofLang, sig: string, losses: Losses, names?: string[]):
  { params: Param[]; ret: Type } {
  const parts = splitTop(sig, "->");
  const ret = parseType(lang, parts[parts.length - 1]!, losses);
  const params = parts.slice(0, -1).map((p, i) => {
    const binder = trim(p).match(/^\(?\s*([A-Za-z_][\w']*)\s*:\s*(.+?)\)?$/s);
    if (binder) {
      // dependent if ret mentions binder name
      if (new RegExp(`\\b${binder[1]}\\b`).test(parts[parts.length - 1]!))
        losses.t2(`${lang}/dependent-type`, `return type depends on parameter ${binder[1]}, native-only`);
      return { name: binder[1]!, type: parseType(lang, binder[2]!, losses) };
    }
    return { name: names?.[i] ?? `p${i}`, type: parseType(lang, p, losses) };
  });
  return { params, ret };
}

// ---------- shared lift helpers ----------
/** Group lines into top-level blocks: new block at col-0 line matching startRe. */
function blocks(src: string, startRe: RegExp): string[] {
  const out: string[] = []; let cur: string[] = [];
  for (const line of src.split("\n")) {
    if (line.trim() && !/^\s/.test(line) && startRe.test(line) && cur.some((l) => l.trim())) {
      out.push(cur.join("\n")); cur = [line];
    } else cur.push(line);
  }
  if (cur.some((l) => l.trim())) out.push(cur.join("\n"));
  return out.map(trim).filter(Boolean);
}
const joinLines = (s: string) => s.split("\n").map(trim).filter(Boolean).join(" ");
/** (a b : Int) (c : String) {d : Type} [inst] binders -> params; implicit/instance flagged. */
function parseBinders(lang: ProofLang, s: string, losses: Losses): { params: Param[]; rest: string } {
  const params: Param[] = []; let rest = trim(s);
  for (;;) {
    const m = rest.match(/^([({[])([^)\]}]*)([)\]}])\s*/);
    if (!m) break;
    const inner = m[2]!;
    if (m[1] === "{" || m[1] === "[")
      losses.t2(`${lang}/${m[1] === "{" ? "implicit" : "instance"}-binder`,
        `${m[1] === "{" ? "implicit" : "instance-implicit"} binder {${inner}} is native-only`);
    const colon = topIndex(inner, ":");
    if (colon >= 0) {
      const names = trim(inner.slice(0, colon)).split(/\s+/).filter(Boolean);
      const type = parseType(lang, inner.slice(colon + 1), losses);
      for (const n of names) params.push({ name: n, type });
    } else if (inner.trim()) {
      for (const n of trim(inner).split(/\s+/)) params.push({ name: n });
    }
    rest = rest.slice(m[0].length);
  }
  // bare names before : or :=
  const bare = rest.match(/^((?:[A-Za-z_][\w']*\s+)+)(?=:|:=)/);
  if (bare && !rest.startsWith(":")) {
    for (const n of trim(bare[1]!).split(/\s+/)) params.push({ name: n });
    rest = rest.slice(bare[0].length);
  }
  return { params, rest };
}
function renameName<T>(node: T, from: string, to: string): T {
  if (Array.isArray(node)) return node.map((n) => renameName(n, from, to)) as T;
  if (node && typeof node === "object") {
    const o = { ...(node as Record<string, unknown>) };
    if (o.kind === "name" && o.name === from) o.name = to;
    for (const k of Object.keys(o)) if (k !== "name") o[k] = renameName(o[k], from, to);
    return o as T;
  }
  return node;
}
/** Pattern equations -> if-chain body. Literal/var/Nat/list/option
 * patterns lower (patternCond); other constructor patterns T2. */
function equationsBody(lang: ProofLang, name: string, params: Param[],
  eqs: { pats: string[]; body: string }[], losses: Losses): Stmt[] {
  if (eqs.length === 1 && eqs[0]!.pats.every((p) => isVarPat(p) || p === "_")) {
    eqs[0]!.pats.forEach((p, i) => {
      if (params[i] && p !== "_") params[i]!.name = p;
    });
    return parseBody(lang, eqs[0]!.body, losses);
  }
  const build = (i: number): Stmt[] => {
    if (i >= eqs.length) {
      if ((eqs.every((e) => e.pats.length === 1) &&
          patsCover(eqs.map((e) => e.pats[0]!))) ||
          exhaustiveRows(eqs.map((e) => e.pats))) return [];
      losses.t2(`${lang}/pattern`, "non-exhaustive pattern equations have no IR fallthrough");
      return [{ kind: "native", source: `${name} equations`, lang }];
    }
    const eq = eqs[i]!;
    const conds: Expr[] = [];
    const binds: { name: string; init: Expr }[] = [];
    let ok = true;
    eq.pats.forEach((p, j) => {
      const param = params[j]?.name ?? `p${j}`;
      const pc = patternCond(lang, p, { kind: "name", name: param }, losses);
      if (!pc) { ok = false; return; }
      if (pc.cond) conds.push(pc.cond);
      binds.push(...pc.binds);
    });
    if (!ok) {
      losses.t2(`${lang}/pattern`, `constructor pattern in ${name} equation is native-only`);
      return [{ kind: "native", source: `${name} ${eq.pats.join(" ")} = ${eq.body}`, lang }];
    }
    let body = parseBody(lang, eq.body, losses);
    // plain variable binds rename (no let needed); constructor binds let
    const lets: Stmt[] = [];
    for (const b of binds) {
      if (b.init.kind === "name") body = renameName(body, b.name, b.init.name);
      else lets.push({ kind: "let", name: b.name, mutable: false, init: b.init });
    }
    body = [...lets, ...body];
    if (conds.length === 0) {
      if (i < eqs.length - 1)
        losses.t1(`${lang}/pattern-unreachable`,
          `equations after a variable/wildcard equation of ${name} are unreachable; dropped`);
      return body;
    }
    if (i === eqs.length - 1 && exhaustiveRows(eqs.map((e) => e.pats)))
      return body; // exhaustive: last equation is the else branch
    const cond = conds.reduce((a, b) => ({ kind: "binary", op: "&&", left: a, right: b } as Expr));
    return [{ kind: "if", cond, then: body, else: build(i + 1) }];
  };
  return build(0);
}
/** do-block lines (Lean/Idris/Agda main) -> stmts. Unknown line = native T2 stmt. */
function doStmts(lang: ProofLang, lines: string[], losses: Losses): Stmt[] {
  const out: Stmt[] = [];
  for (const raw of lines) {
    const line = trim(raw);
    if (!line || line === "do" || line === "begin" || line === "end") continue;
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^let\s+(mut\s+)?([A-Za-z_][\w']*)\s*(?::\s*([^:=]+?))?\s*(?::=|=)\s*(.+)$/)))
      out.push({ kind: "let", name: m[2]!, mutable: !!m[1],
        type: m[3] ? parseType(lang, m[3], losses) : undefined, init: parseExprStr(lang, m[4]!, losses) });
    else if ((m = line.match(/^return\s+(.+)$/)) || (m = line.match(/^pure\s+(.+)$/)))
      out.push({ kind: "return", value: parseExprStr(lang, m[1]!, losses) });
    else if ((m = line.match(/^([A-Za-z_][\w']*)\s*(?::=|<-)\s*(.+)$/)) && lang === "lean")
      out.push({ kind: "assign", target: { kind: "name", name: m[1]! }, op: "=", value: parseExprStr(lang, m[2]!, losses) });
    else if (/^(IO\.println|IO\.print|putStrLn|printLn|putStr|print_string|FStar\.IO\.print_string)\b/.test(line))
      out.push({ kind: "expr", expr: parseExprStr(lang, line, losses) });
    else if ((m = line.match(/^for\s+([A-Za-z_][\w']*)\s+in\s+(.+?)\s+do\s*$/))) {
      losses.t2(`${lang}/for`, "for-in loop body is native-only in this subset");
      out.push({ kind: "native", source: line, lang });
    } else {
      losses.t2(`${lang}/do-stmt`, `do-statement not in subset: ${line}`);
      out.push({ kind: "native", source: line, lang });
    }
  }
  return out;
}
const isMainName = (n: string) => n === "main" || n === "Main" || n === "_main";

// ---------- Lean4 ----------
function liftLean(src: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const decls: Decl[] = [];
  const clean = normalizeOps(stripComments(src, "lean"));
  const start = /^(import|open|namespace|end|section|variable|universe|def|theorem|lemma|example|inductive|structure|class|instance|abbrev|axiom|partial|unsafe|mutual|#|set_option|attribute|@)/;
  for (const block of blocks(clean, start)) {
    const head = block.split(/\s+/)[0]!;
    const flat = joinLines(block);
    if (head === "import") { decls.push({ kind: "import", source: trim(flat.slice(6)) }); continue; }
    if (head === "open") { losses.t1("lean/open", "open namespace dropped; names must be qualified"); continue; }
    if (head === "namespace" || head === "end" || head === "section") {
      losses.t1("lean/namespace", "namespace/section wrapper dropped"); continue;
    }
    if (head === "variable" || head === "universe") {
      decls.push(nativeDecl(losses, "lean", head, block, `${head} binder is native-only`)); continue;
    }
    if (["theorem", "lemma", "example"].includes(head)) {
      decls.push(nativeDecl(losses, "lean", "theorem", block, "theorem/lemma proof is native-only")); continue;
    }
    if (head === "axiom") { decls.push(nativeDecl(losses, "lean", "axiom", block, "axiom is native-only")); continue; }
    if (["class", "instance"].includes(head)) {
      decls.push(nativeDecl(losses, "lean", "typeclass", block, "typeclass/instance is native-only")); continue;
    }
    if (head.startsWith("#") || head === "set_option" || head === "attribute") {
      decls.push(nativeDecl(losses, "lean", "command", block, `${head} command is native-only`)); continue;
    }
    if (head === "inductive" || head === "structure") {
      const name = block.match(new RegExp(`^${head}\\s+([A-Za-z_][\\w.]*)`))?.[1] ?? "Anon";
      if (/\bextends\b/.test(flat)) { decls.push(nativeDecl(losses, "lean", "extends", block, "structure extends is native-only")); continue; }
      if (head === "structure") {
        const fields: { name: string; type?: Type }[] = [];
        for (const line of block.split("\n").slice(1)) {
          const fm = trim(line).match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/);
          if (fm && fm[1] !== "where") fields.push({ name: fm[1]!, type: parseType("lean", fm[2]!, losses) });
        }
        decls.push({ kind: "struct", name, fields }); continue;
      }
      const ctors = [...block.matchAll(/^\s*\|\s*([A-Za-z_][\w']*)\s*(?::\s*(.+))?$/gm)]
        .map((m) => ({ name: m[1]!, sig: m[2] }));
      const inline = flat.match(/where\s+(.+)$/)?.[1];
      if (ctors.length === 0 && inline)
        for (const part of splitTop(inline, "|")) {
          const cm = trim(part).match(/^([A-Za-z_][\w']*)\s*(.*)$/);
          if (cm) ctors.push({ name: cm[1]!, sig: cm[2] || undefined });
        }
      if (ctors.length && ctors.every((c) => !c.sig || trim(c.sig) === name))
        decls.push({ kind: "enum", name, variants: ctors.map((c) => c.name) });
      else if (ctors.length === 1 && ctors[0]!.sig && /->/.test(ctors[0]!.sig)) {
        const parts = splitTop(ctors[0]!.sig, "->").slice(0, -1);
        decls.push({ kind: "struct", name, fields: parts.map((p, i) => {
          const b = trim(p).match(/^\(?\s*([A-Za-z_][\w']*)\s*:\s*(.+?)\)?$/);
          return b ? { name: b[1]!, type: parseType("lean", b[2]!, losses) }
            : { name: `f${i}`, type: parseType("lean", p, losses) };
        }) });
      } else decls.push(nativeDecl(losses, "lean", "inductive", block,
        "inductive with payload/indexed constructors is native-only"));
      continue;
    }
    // def / abbrev / partial def / unsafe def / mutual
    let rest = flat.replace(/^@\[[^\]]*\]\s*/, "");
    if (/^mutual\b/.test(rest)) { decls.push(nativeDecl(losses, "lean", "mutual", block, "mutual definitions are native-only")); continue; }
    if (/^partial\b/.test(rest)) { losses.t1("lean/partial", "partial (non-termination unchecked) dropped"); rest = rest.replace(/^partial\s+/, ""); }
    if (/^unsafe\b/.test(rest)) { losses.t2("lean/unsafe", "unsafe definition is native-only"); }
    rest = rest.replace(/^unsafe\s+/, "");
    const dm = rest.match(/^(def|abbrev)\s+([A-Za-z_][\w.']*)\s*(.*)$/s);
    if (!dm) { decls.push(nativeDecl(losses, "lean", "decl", block, "unrecognised Lean declaration")); continue; }
    const [, kindKw, name] = dm as unknown as [string, string, string, string];
    let after = dm[3]!;
    // `where` helpers: lift each as its own decl (scope widens, T1).
    // Grouping uses the original block's indentation; flat text has none.
    {
      const blines = block.split("\n");
      const wi = blines.findIndex((l) => /^\s*where\b/.test(l) ||
        /\bwhere\s*$/.test(l));
      const flatWhere = wi < 0 ? /\bwhere\s+(?=[A-Za-z_])/.exec(after) : null;
      if (wi >= 0 || flatWhere) {
        const helperTexts: string[] = [];
        if (flatWhere) {
          helperTexts.push(trim(after.slice(flatWhere.index + flatWhere[0].length)));
          after = trim(after.slice(0, flatWhere.index));
        } else {
          const whereLine = blines[wi]!;
          const firstHelper = trim(whereLine.replace(/^\s*where\b/, ""));
          const restLines = blines.slice(wi + 1);
          const indents = restLines.filter((l) => l.trim())
            .map((l) => l.match(/^\s*/)![0].length);
          const base = indents.length ? Math.min(...indents) : 0;
          let cur: string[] = firstHelper ? [firstHelper] : [];
          for (const l of restLines) {
            const indent = l.match(/^\s*/)![0].length;
            if (l.trim() && indent <= base && /^[A-Za-z_]/.test(trim(l)) && cur.length) {
              helperTexts.push(joinLines(cur.join("\n")));
              cur = [trim(l)];
            } else if (l.trim()) cur.push(trim(l));
          }
          if (cur.length) helperTexts.push(joinLines(cur.join("\n")));
          const mainFlat = joinLines([...blines.slice(0, wi),
            whereLine.replace(/\bwhere\b[\s\S]*$/, "")].join("\n"));
          const mainDm = mainFlat.match(/^(?:partial\s+|unsafe\s+)?(?:def|abbrev)\s+[A-Za-z_][\w.']*\s*(.*)$/s);
          if (mainDm) after = mainDm[1]!;
        }
        for (const h of helperTexts) {
          if (!h) continue;
          losses.t1("lean/where",
            `where-helper ${h.split(/\s+/)[0]} lifted as a top-level definition; scope widened`);
          const sub = liftLean(`def ${h}`);
          losses.merge(sub.losses);
          decls.push(...sub.module.decls);
        }
      }
    }
    const assignIdx = topIndex(after, ":=");
    // equation def without := :  def f : Nat -> Nat | 0 => 1 | n + 1 => n
    const armIdx = assignIdx < 0 ? topIndex(after, "|") : -1;
    const sigPart = assignIdx >= 0 ? after.slice(0, assignIdx)
      : armIdx >= 0 ? after.slice(0, armIdx) : after;
    const bodyPart = assignIdx >= 0 ? after.slice(assignIdx + 2)
      : armIdx >= 0 ? after.slice(armIdx) : "";
    if (assignIdx < 0 && armIdx < 0) {
      decls.push(nativeDecl(losses, "lean", "signature-only", block,
        "definition without a body is native-only"));
      continue;
    }
    const { params, rest: sigRest } = parseBinders("lean", sigPart, losses);
    const retStr = trim(sigRest.replace(/^:/, ""));
    let ret = /^IO\b/.test(retStr) ? T.void : retStr ? parseType("lean", retStr, losses) : undefined;
    if (armIdx >= 0 && params.length === 0 && ret?.kind === "fn") {
      // arrow signature carries the parameters: Nat -> Nat = (p0 : Nat) : Nat
      ret.params.forEach((t, i) => params.push({ name: `p${i}`, type: t }));
      ret = ret.ret;
    }
    if (/\bby\b/.test(noStrings(bodyPart)) || scanProof("lean", bodyPart, losses)) {
      if (/\bby\b/.test(noStrings(bodyPart))) losses.t2("lean/tactic", "tactic proof (by ...) is native-only");
      scanTactics("lean", block, losses);
      decls.push({ kind: "native", source: trim(block), lang: "lean" }); continue;
    }
    if (retStr && isProofType(retStr)) {
      decls.push(nativeDecl(losses, "lean", "proof-def", block, "definition of a proof is native-only")); continue;
    }
    if (params.some((p) => p.type && new RegExp(`\\b${p.name}\\b`).test(retStr)))
      losses.t2("lean/dependent-type", "return type depends on a parameter, native-only");
    const bodyLines = block.split("\n");
    if (/\bdo\b/.test(bodyPart) || (isMainName(name) && ret?.kind === "named")) {
      const doIdx = bodyLines.findIndex((l) => /\bdo\b/.test(l));
      const stmts = doStmts("lean", bodyLines.slice(doIdx + 1), losses);
      decls.push({ kind: "fn", name, params, ret: ret ?? T.void, body: stmts }); continue;
    }
    if (bodyPart.trim().startsWith("|")) { // pattern equations
      const eqs = splitTop(bodyPart, "|").map((part) => {
        const ai = topIndex(part, "=>");
        return { pats: splitPats(part.slice(0, ai)), body: part.slice(ai + 2) };
      });
      decls.push({ kind: "fn", name, params, ret, body: equationsBody("lean", name, params, eqs, losses) });
      continue;
    }
    if (params.length === 0 && kindKw === "abbrev") {
      decls.push({ kind: "alias", name, type: parseType("lean", bodyPart, losses) }); continue;
    }
    if (params.length === 0 && !isMainName(name)) {
      decls.push({ kind: "const", name, type: ret, value: parseExprStr("lean", bodyPart, losses) }); continue;
    }
    decls.push({ kind: "fn", name, params, ret, body: parseBody("lean", bodyPart, losses) });
  }
  return { module: { decls }, losses };
}

// ---------- Coq ----------
function liftCoq(src: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const decls: Decl[] = [];
  let clean = normalizeOps(stripComments(src, "coq"));
  if (/%[A-Za-z]/.test(clean)) { losses.t1("coq/scope", "notation scope %X dropped"); clean = clean.replace(/%[A-Za-z]\b/g, ""); }
  // sentences: '.' followed by whitespace/EOF (not decimal, not qualified name)
  const sentences: string[] = []; let cur = "", inStr = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]!;
    if (inStr) { cur += c; if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; cur += c; continue; }
    if (c === "." && (i + 1 >= clean.length || /\s/.test(clean[i + 1]!))) {
      sentences.push(trim(cur)); cur = ""; continue;
    }
    cur += c;
  }
  if (trim(cur)) sentences.push(trim(cur));
  for (let i = 0; i < sentences.length; i++) {
    let s = joinLines(sentences[i]!);
    if (!s) continue;
    const head = s.split(/\s+/)[0]!;
    if (["Theorem", "Lemma", "Corollary", "Proposition", "Example", "Fact", "Remark"].includes(head)) {
      let proof = s;
      while (i + 1 < sentences.length && !/^(Qed|Admitted|Defined)\b/.test(sentences[i + 1]!))
        proof += ". " + joinLines(sentences[++i]!);
      if (i + 1 < sentences.length) proof += ". " + joinLines(sentences[++i]!);
      decls.push(nativeDecl(losses, "coq", "theorem", proof + ".", "theorem + tactic proof is native-only"));
      continue;
    }
    if (head === "Proof" || head === "Qed" || head === "Admitted") {
      decls.push(nativeDecl(losses, "coq", "tactic", s + ".", "tactic proof is native-only")); continue;
    }
    if (head === "Require" || head === "From" || head === "Import" || head === "Export") {
      const m = s.match(/(?:Require\s+(?:Import\s+|Export\s+)?|From\s+\S+\s+Require\s+(?:Import\s+)?|Import\s+)(.+)$/);
      decls.push({ kind: "import", source: trim(m?.[1] ?? s) }); continue;
    }
    if (head === "Module" || head === "End" || head === "Section") {
      losses.t1("coq/module", "module/section wrapper dropped"); continue;
    }
    if (["Axiom", "Parameter", "Hypothesis", "Conjecture", "Variable", "Variables"].includes(head)) {
      decls.push(nativeDecl(losses, "coq", "axiom", s + ".", "axiom/parameter is native-only")); continue;
    }
    if (["Notation", "Ltac", "Tactic", "Class", "Instance", "Coercion", "Canonical", "Hint",
      "Check", "Print", "Search", "Compute", "Eval", "Locate", "About", "Set", "Unset",
      "Obligation", "Program"].includes(head)) {
      decls.push(nativeDecl(losses, "coq", head.toLowerCase(), s + ".", `${head} is native-only`)); continue;
    }
    if (head === "Inductive" || head === "CoInductive") {
      const m = s.match(/^(?:Co)?Inductive\s+([A-Za-z_][\w']*)[^=]*:=\s*(.+)$/s);
      if (!m) { decls.push(nativeDecl(losses, "coq", "inductive", s, "unrecognised inductive")); continue; }
      const ctors = splitTop(m[2]!, "|").map((p) => trim(p));
      if (ctors.every((c) => /^[A-Za-z_][\w']*$/.test(c)))
        decls.push({ kind: "enum", name: m[1]!, variants: ctors });
      else if (ctors.length === 1) {
        const cm = ctors[0]!.match(/^[A-Za-z_][\w']*\s*(.+)$/s);
        const { params } = parseBinders("coq", cm?.[1] ?? "", losses);
        if (params.length) decls.push({ kind: "struct", name: m[1]!,
          fields: params.map((p) => ({ name: p.name, type: p.type })) });
        else decls.push(nativeDecl(losses, "coq", "inductive", s, "payload inductive is native-only"));
      } else decls.push(nativeDecl(losses, "coq", "inductive", s,
        "inductive with payload constructors is native-only"));
      continue;
    }
    if (head === "Record" || head === "Structure") {
      const m = s.match(/^(?:Record|Structure)\s+([A-Za-z_][\w']*)\s*(?::\s*[^{]+)?\s*:=\s*(?:[A-Za-z_][\w']*\s*)?\{(.+)\}$/s);
      if (!m) { decls.push(nativeDecl(losses, "coq", "record", s, "unrecognised record")); continue; }
      const fields = splitTop(m[2]!, ";").map((f) => {
        const fm = f.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
        return fm ? { name: fm[1]!, type: parseType("coq", fm[2]!, losses) } : { name: f };
      });
      decls.push({ kind: "struct", name: m[1]!, fields }); continue;
    }
    if (["Definition", "Fixpoint", "CoFixpoint", "Let"].includes(head)) {
      const m = s.match(/^(?:Definition|Fixpoint|CoFixpoint|Let)\s+([A-Za-z_][\w']*)\s*(.*)$/s);
      if (!m) { decls.push(nativeDecl(losses, "coq", "definition", s, "unrecognised definition")); continue; }
      const name = m[1]!, after = m[2]!;
      const assignIdx = topIndex(after, ":=");
      const sigPart = assignIdx >= 0 ? after.slice(0, assignIdx) : after;
      const bodyPart = assignIdx >= 0 ? after.slice(assignIdx + 2) : "";
      const { params, rest } = parseBinders("coq", sigPart, losses);
      const retStr = trim(rest.replace(/^:/, ""));
      if (scanProof("coq", bodyPart, losses) || (retStr && isProofType(retStr))) {
        decls.push({ kind: "native", source: s + ".", lang: "coq" }); continue;
      }
      const ret = retStr ? parseType("coq", retStr, losses) : undefined;
      if (params.length === 0) decls.push({ kind: "const", name, type: ret, value: parseExprStr("coq", bodyPart, losses) });
      else decls.push({ kind: "fn", name, params, ret, body: parseBody("coq", bodyPart, losses) });
      continue;
    }
    decls.push(nativeDecl(losses, "coq", "decl", s + ".", `unrecognised Coq sentence: ${head}`));
  }
  return { module: { decls }, losses };
}

// ---------- Agda / Idris2 (signature + equations) ----------
function liftAgdaIdris(lang: "agda" | "idris", src: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const decls: Decl[] = [];
  const clean = normalizeOps(stripComments(src, lang));
  const start = lang === "agda"
    ? /^(module|open|import|data|record|postulate|variable|abstract|private|public|mutual|infix|syntax|pattern|[A-Za-z_])/
    : /^(module|import|data|record|interface|implementation|namespace|total|partial|export|public|%|[A-Za-z_])/;
  const sigs = new Map<string, string>();
  const rawBlocks = blocks(clean, start);
  const merged: string[] = [];
  for (const b of rawBlocks) {
    // equation head: name pats = ... (pats may contain :: cons, not a
    // signature colon)
    const eqName = b.match(/^([A-Za-z_][\w']*)\b(?:[^:\n]|::)*?\s=\s/)?.[1];
    const prev = merged[merged.length - 1];
    const prevName = prev?.match(/^([A-Za-z_][\w']*)\s*:(?!:)/)?.[1] ??
      prev?.match(/^([A-Za-z_][\w']*)\b(?:[^:\n]|::)*?\s=\s/)?.[1];
    if (eqName && prev && prevName === eqName) merged[merged.length - 1] = prev + "\n" + b;
    else merged.push(b);
  }
  for (const block of merged) {
    const lines = block.split("\n");
    const first = trim(lines[0]!);
    const flat = joinLines(block);
    if (/^module\b/.test(first)) { losses.t1(`${lang}/module`, "module header dropped"); continue; }
    if (/^(open\s+import|import|open)\b/.test(first)) {
      decls.push({ kind: "import", source: trim(first.replace(/^open\s+import\s+|^import\s+|^open\s+/, "").split(/\s+/)[0]!) });
      continue;
    }
    if (/^postulate\b/.test(first)) { decls.push(nativeDecl(losses, lang, "postulate", block, "postulate (axiom) is native-only")); continue; }
    if (/^variable\b/.test(first)) { decls.push(nativeDecl(losses, lang, "variable", block, "variable binder is native-only")); continue; }
    if (/^(interface|implementation)\b/.test(first)) {
      decls.push(nativeDecl(losses, lang, "typeclass", block, "interface/implementation is native-only")); continue;
    }
    if (/^namespace\b/.test(first)) { losses.t1(`${lang}/namespace`, "namespace dropped"); continue; }
    if (first.startsWith("%")) {
      if (/^%default\s+total/.test(first)) losses.t1("idris/total", "%default total dropped (totality unchecked in IR)");
      else decls.push(nativeDecl(losses, lang, "directive", block, `${first.split(/\s+/)[0]} directive is native-only`));
      continue;
    }
    if (/^(infix|syntax|pattern)\b/.test(first)) {
      decls.push(nativeDecl(losses, lang, "syntax", block, "custom syntax/fixity is native-only")); continue;
    }
    if (/^data\b/.test(first)) {
      const name = first.match(/^data\s+([A-Za-z_][\w']*)/)?.[1] ?? "Anon";
      const eqForm = flat.match(/^data\s+[A-Za-z_][\w']*(?:\s*:\s*[^=]+?)?\s*=\s*(.+)$/s);
      if (eqForm && lang === "idris") {
        const ctors = splitTop(eqForm[1]!, "|").map(trim);
        if (ctors.every((c) => /^[A-Za-z_][\w']*$/.test(c)))
          decls.push({ kind: "enum", name, variants: ctors });
        else if (ctors.length === 1) {
          const parts = ctors[0]!.split(/\s+/).slice(1);
          decls.push({ kind: "struct", name, fields: parts.map((p, i) =>
            ({ name: `f${i}`, type: parseType(lang, p, losses) })) });
        } else decls.push(nativeDecl(losses, lang, "data", block, "data with payload constructors is native-only"));
        continue;
      }
      // where-form: indented ctor signatures
      const ctors = lines.slice(1).map(trim).filter(Boolean)
        .map((l) => l.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/)).filter(Boolean)
        .map((m) => ({ name: m![1]!, sig: m![2]! }));
      if (ctors.length && ctors.every((c) => trim(c.sig) === name))
        decls.push({ kind: "enum", name, variants: ctors.map((c) => c.name) });
      else if (ctors.length === 1 && /->/.test(ctors[0]!.sig)) {
        const parts = splitTop(ctors[0]!.sig, "->").slice(0, -1);
        decls.push({ kind: "struct", name, fields: parts.map((p, i) =>
          ({ name: `f${i}`, type: parseType(lang, stripBinder(p), losses) })) });
      } else decls.push(nativeDecl(losses, lang, "data", block,
        "indexed/payload data type is native-only"));
      continue;
    }
    if (/^record\b/.test(first)) {
      const name = first.match(/^record\s+([A-Za-z_][\w']*)/)?.[1] ?? "Anon";
      const fields: { name: string; type?: Type }[] = [];
      for (const line of lines.slice(1)) {
        const fm = trim(line).match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/);
        if (fm && !["field", "constructor"].includes(fm[1]!))
          fields.push({ name: fm[1]!, type: parseType(lang, fm[2]!, losses) });
      }
      decls.push({ kind: "struct", name, fields }); continue;
    }
    // modifiers
    let rest = flat;
    if (/^(private|public\s+export|export|abstract)\b/.test(rest)) {
      losses.t1(`${lang}/visibility`, "visibility modifier dropped");
      rest = rest.replace(/^(private|public\s+export|export|abstract)\s+/, "");
    }
    if (/^(total|partial)\b/.test(rest)) {
      losses.t1(`${lang}/totality`, "total/partial annotation dropped (unchecked in IR)");
      rest = rest.replace(/^(total|partial)\s+/, "");
    }
    // signature: name : type   (no = at top level before colon line end)
    const sigM = rest.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
    const eqIdx = topIndex(rest, " = ");
    if (sigM && (eqIdx < 0 || rest.indexOf(":") < eqIdx) && !/^\s*where\b/.test(sigM[2]!) &&
        lines.every((l) => !/^\s+\S+\s*=/.test(l) || trim(l).startsWith("where"))) {
      // signature block; equations may follow in same block (indented? no—next blocks)
      // but flat may contain following equations if they were col-0 in same block: split
      const sigLines = [first.replace(/^(private|public export|export|abstract|total|partial)\s+/, "")];
      const eqLines: string[] = [];
      for (const l of lines.slice(1)) {
        if (/^[A-Za-z_]/.test(l) && topIndex(l, " = ") > 0) eqLines.push(trim(l));
        else if (eqLines.length) eqLines[eqLines.length - 1] += "\n" + trim(l);
        else sigLines.push(trim(l));
      }
      const sig = joinLines(sigLines.join("\n")).match(/^[A-Za-z_][\w']*\s*:\s*(.+)$/s)?.[1] ?? sigM[2]!;
      sigs.set(sigM[1]!, sig);
      if (eqLines.length) {
        decls.push(...finishEquations(lang, sigM[1]!, sig, eqLines, losses));
        sigs.delete(sigM[1]!);
      }
      continue;
    }
    // equation block(s): name pats = body   (possibly several lines, one per block usually)
    const eqLines: string[] = [];
    for (const l of lines) {
      if (!trim(l)) continue;
      if (/^\s/.test(l) && eqLines.length) eqLines[eqLines.length - 1] += "\n" + trim(l);
      else eqLines.push(trim(l));
    }
    const firstEq = eqLines[0]?.match(/^([A-Za-z_][\w']*)\b/);
    if (firstEq && eqLines.every((l) => l.startsWith(firstEq[1]!))) {
      const name = firstEq[1]!;
      decls.push(...finishEquations(lang, name, sigs.get(name), eqLines, losses));
      sigs.delete(name);
      continue;
    }
    decls.push(nativeDecl(losses, lang, "decl", block, "unrecognised declaration"));
  }
  for (const [name, sig] of sigs)
    decls.push(nativeDecl(losses, lang, "signature-only", `${name} : ${sig}`,
      "signature without definition (postulate-like) is native-only"));
  return { module: { decls }, losses };
}
function finishEquations(lang: "agda" | "idris", name: string, sig: string | undefined,
  eqLines: string[], losses: Losses): Decl[] {
  const eqs = eqLines.map((l) => {
    const ai = topIndex(l, " = ");
    const lhs = ai >= 0 ? l.slice(0, ai) : l;
    return { pats: splitPats(lhs).slice(1), body: ai >= 0 ? l.slice(ai + 3) : "" };
  });
  const whole = eqLines.join("\n");
  if (scanProof(lang, whole, losses) || /\bRefl\b|\brefl\b/.test(whole) ||
      (sig && (isProofType(sig) || /≡/.test(sig)))) {
    if (/\bRefl\b|\brefl\b/.test(whole)) losses.t2(`${lang}/proof-term`, "proof term (Refl/refl) is native-only");
    scanTactics(lang, whole, losses);
    if (sig && /≡/.test(sig)) losses.t2(`${lang}/proof-type`, "equality proof type is native-only");
    return [{ kind: "native", source: (sig ? `${name} : ${sig}\n` : "") + whole, lang }];
  }
  if (/\bwhere\b/.test(whole)) {
    losses.t2(`${lang}/where`, "where-clause local definitions are native-only in this subset");
    return [{ kind: "native", source: whole, lang }];
  }
  let params: Param[] = [], ret: Type | undefined;
  if (sig) {
    if (/\{[^}]*:/.test(sig)) losses.t2(`${lang}/implicit-binder`, "implicit binder in signature is native-only");
    const patNames = (eqs[0]?.pats ?? []).map((_, i) =>
      eqs.map((e) => e.pats[i]).find((p) => p && isVarPat(p)) ?? `p${i}`);
    const parsed = sigToParams(lang, sig.replace(/\{[^}]*\}\s*->\s*/g, ""), losses, patNames);
    params = parsed.params;
    ret = parsed.ret.kind === "named" && parsed.ret.name === "IO" ? T.void : parsed.ret;
  } else {
    params = (eqs[0]?.pats ?? []).map((p, i) => ({ name: isVarPat(p) ? p : `p${i}` }));
  }
  // alias: name : Set/Type ; name = Int
  if (sig && /^(Set|Type|Type\s+\d+)$/.test(trim(sig)) && eqs.length === 1 && eqs[0]!.pats.length === 0)
    return [{ kind: "alias", name, type: parseType(lang, eqs[0]!.body, losses) }];
  if (params.length === 0 && eqs.length === 1 && eqs[0]!.pats.length === 0 && !isMainName(name)) {
    if (/\bdo\b/.test(eqs[0]!.body)) { /* fallthrough to fn */ }
    else return [{ kind: "const", name, type: ret, value: parseExprStr(lang, eqs[0]!.body, losses) }];
  }
  if (/\bdo\b/.test(eqs[0]?.body ?? "") || isMainName(name)) {
    const bodyText = eqs.map((e) => e.body).join("\n");
    const doLines = bodyText.replace(/^do\s*/, "").split(/\s{2,}|\n/).map(trim).filter(Boolean);
    // single-line do: split on known stmt starts is unreliable; require multiline or single stmt
    const stmts = doLines.length && !/\b(putStrLn|printLn)\b.*\b(putStrLn|printLn)\b/.test(bodyText)
      ? doStmts(lang, doLines, losses)
      : doStmts(lang, bodyText.replace(/^do\s*/, "").split("\n"), losses);
    return [{ kind: "fn", name, params, ret: ret ?? T.void, body: stmts }];
  }
  const body = equationsBody(lang, name, params, eqs, losses);
  // eta: f = \x -> body with a signature arity matching the lambda
  const only = body.length === 1 ? body[0] : undefined;
  if (only?.kind === "return" && only.value?.kind === "lambda" &&
      params.length === only.value.params.length && params.length > 0 &&
      typeof only.value.body === "object" && !Array.isArray(only.value.body)) {
    only.value.params.forEach((lp, i) => { params[i]!.name = lp.name; });
    return [{ kind: "fn", name, params, ret,
      body: [{ kind: "return", value: only.value.body }] }];
  }
  return [{ kind: "fn", name, params, ret, body }];
}

// ---------- Isabelle/HOL ----------
function liftIsabelle(src: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const decls: Decl[] = [];
  const clean = normalizeOps(stripComments(src, "isabelle"));
  const theory = clean.match(/theory\s+([A-Za-z_][\w']*)\s+imports\s+([\s\S]*?)\bbegin\b/);
  let body = clean;
  if (theory) {
    for (const imp of theory[2]!.split(/\s+/).filter(Boolean))
      if (imp !== "Main") decls.push({ kind: "import", source: imp.replace(/"/g, "") });
    body = clean.slice(clean.indexOf("begin") + 5).replace(/\bend\s*$/, "");
  }
  const start = /^(fun|function|definition|datatype|record|lemma|theorem|corollary|proposition|type_synonym|abbreviation|primrec|locale|class|instance|axiomatization|consts|ML|text|section|subsection|typedef|overloading|termination|declare|syntax|translations|nitpick|sledgehammer)/;
  for (const block of blocks(body, start)) {
    const head = block.split(/\s+/)[0]!;
    const flat = joinLines(block);
    if (["lemma", "theorem", "corollary", "proposition"].includes(head)) {
      decls.push(nativeDecl(losses, "isabelle", "theorem", block, "lemma/theorem + proof is native-only")); continue;
    }
    if (["locale", "class", "instance", "axiomatization", "consts", "ML", "typedef",
      "overloading", "declare", "syntax", "translations", "termination"].includes(head)) {
      decls.push(nativeDecl(losses, "isabelle", head.toLowerCase(), block, `${head} is native-only`)); continue;
    }
    if (["text", "section", "subsection"].includes(head)) {
      losses.t1("isabelle/text", "documentation command dropped"); continue;
    }
    if (head === "datatype") {
      const m = flat.match(/^datatype\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w']*)\s*=\s*(.+)$/s);
      if (!m) { decls.push(nativeDecl(losses, "isabelle", "datatype", block, "unrecognised datatype")); continue; }
      const ctors = splitTop(m[2]!, "|").map(trim);
      if (ctors.every((c) => /^[A-Za-z_][\w']*$/.test(c)))
        decls.push({ kind: "enum", name: m[1]!, variants: ctors });
      else if (ctors.length === 1) {
        const parts = ctors[0]!.split(/\s+/).slice(1);
        decls.push({ kind: "struct", name: m[1]!, fields: parts.map((p, i) =>
          ({ name: `f${i}`, type: parseType("isabelle", p, losses) })) });
      } else decls.push(nativeDecl(losses, "isabelle", "datatype", block,
        "datatype with payload constructors is native-only"));
      continue;
    }
    if (head === "record") {
      const m = flat.match(/^record\s+([A-Za-z_][\w']*)\s*=\s*(.+)$/s);
      if (!m) { decls.push(nativeDecl(losses, "isabelle", "record", block, "unrecognised record")); continue; }
      const fields: { name: string; type?: Type }[] = [];
      for (const fm of m[2]!.matchAll(/([A-Za-z_][\w']*)\s*::\s*("[^"]+"|[A-Za-z_][\w']*(?:\s+(?:list|option))?)/g))
        fields.push({ name: fm[1]!, type: parseType("isabelle", fm[2]!.replace(/"/g, ""), losses) });
      decls.push({ kind: "struct", name: m[1]!, fields }); continue;
    }
    if (head === "type_synonym" || head === "abbreviation") {
      const m = flat.match(/^(?:type_synonym|abbreviation)\s+([A-Za-z_][\w']*)\s*=\s*"?([^"]+)"?$/s);
      if (m) decls.push({ kind: "alias", name: m[1]!, type: parseType("isabelle", m[2]!, losses) });
      else decls.push(nativeDecl(losses, "isabelle", head, block, `unrecognised ${head}`));
      continue;
    }
    // fun / function / primrec / definition with quoted equations
    const nameM = flat.match(/^(?:fun|function|primrec|definition)\s+([A-Za-z_][\w']*)/);
    if (!nameM) { decls.push(nativeDecl(losses, "isabelle", "decl", block, "unrecognised command")); continue; }
    const name = nameM[1]!;
    const sigM = flat.match(/::\s*"([^"]+)"/);
    const quoted = [...flat.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    const eqStrs = quoted.filter((q) => q !== sigM?.[1]);
    if (scanProof("isabelle", flat, losses) || /\bproof\b|\bby\b/.test(noStrings(flat))) {
      if (/\bproof\b|\bby\b/.test(noStrings(flat))) losses.t2("isabelle/tactic", "proof/by tactic is native-only");
      decls.push({ kind: "native", source: trim(block), lang: "isabelle" }); continue;
    }
    let params: Param[] = [], ret: Type | undefined;
    if (sigM) { const p = sigToParams("isabelle", sigM[1]!.replace(/=>/g, "->"), losses); params = p.params; ret = p.ret; }
    const eqs = eqStrs.map((q) => {
      const ai = topIndex(q, " = ");
      const lhs = ai >= 0 ? q.slice(0, ai) : q;
      return { pats: splitPats(lhs).slice(1), body: ai >= 0 ? q.slice(ai + 3) : "" };
    }).filter((e) => e.body);
    if (eqs.length === 0) {
      decls.push(nativeDecl(losses, "isabelle", "definition", block, "definition without equation is native-only")); continue;
    }
    if (params.length === 0 && eqs[0]!.pats.length === 0)
      decls.push({ kind: "const", name, type: ret, value: parseExprStr("isabelle", eqs[0]!.body, losses) });
    else {
      if (params.length === 0) params = eqs[0]!.pats.map((p, i) => ({ name: isVarPat(p) ? p : `p${i}` }));
      decls.push({ kind: "fn", name, params, ret, body: equationsBody("isabelle", name, params, eqs, losses) });
    }
  }
  return { module: { decls }, losses };
}

// ---------- F* ----------
function liftFstar(src: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const decls: Decl[] = [];
  const clean = normalizeOps(stripComments(src, "fstar"));
  const start = /^(module|open|let|type|val|lemma|assume|new_effect|effect|sub_effect|kind|#|private|abstract|inline|unfold|irreducible|noextract|total)/;
  for (const block of blocks(clean, start)) {
    const flat = joinLines(block);
    const head = flat.split(/\s+/)[0]!;
    if (head === "module") { losses.t1("fstar/module", "module header dropped"); continue; }
    if (head === "open") { decls.push({ kind: "import", source: trim(flat.slice(4)).split(/\s+/)[0]! }); continue; }
    if (head.startsWith("#")) { decls.push(nativeDecl(losses, "fstar", "directive", block, `${head} directive is native-only`)); continue; }
    if (head === "lemma") { decls.push(nativeDecl(losses, "fstar", "lemma", block, "lemma proof is native-only")); continue; }
    if (head === "assume") { decls.push(nativeDecl(losses, "fstar", "assume", block, "assume (axiom) is native-only")); continue; }
    if (["new_effect", "effect", "sub_effect", "kind"].includes(head)) {
      decls.push(nativeDecl(losses, "fstar", "effect", block, "effect definition is native-only")); continue;
    }
    let rest = flat.replace(/^(private|abstract|inline|unfold|irreducible|noextract|total)\s+/, (m) => {
      losses.t1("fstar/modifier", `${trim(m)} modifier dropped`); return "";
    });
    if (/^val\b/.test(rest)) {
      decls.push(nativeDecl(losses, "fstar", "val", block,
        "val declaration/spec without body is native-only")); continue;
    }
    if (/^type\b/.test(rest)) {
      const m = rest.match(/^type\s+([A-Za-z_][\w']*)\s*(?:\([^)]*\)\s*)?=\s*(.+)$/s);
      if (!m) { decls.push(nativeDecl(losses, "fstar", "type", block, "unrecognised type")); continue; }
      const [, name, rhs] = m as unknown as [string, string, string];
      if (/\{[^}]*\|/.test(rhs) || (rhs.includes("{") && !rhs.trim().startsWith("{"))) {
        decls.push(nativeDecl(losses, "fstar", "refinement", block, "refinement type is proof-carrying, native-only")); continue;
      }
      if (rhs.trim().startsWith("{")) {
        const fields = splitTop(rhs.trim().slice(1, -1), ";").map((f) => {
          const fm = f.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
          return fm ? { name: fm[1]!, type: parseType("fstar", fm[2]!, losses) } : { name: f };
        });
        decls.push({ kind: "struct", name, fields }); continue;
      }
      if (rhs.includes("|")) {
        const ctors = splitTop(rhs, "|").map(trim).filter(Boolean);
        if (ctors.every((c) => /^[A-Za-z_][\w']*$/.test(c)))
          decls.push({ kind: "enum", name, variants: ctors });
        else if (ctors.length === 1) {
          const cm = ctors[0]!.match(/^[A-Za-z_][\w']*\s*:\s*(.+)$/s);
          const parts = cm ? splitTop(cm[1]!, "->").slice(0, -1) : [];
          decls.push({ kind: "struct", name, fields: parts.map((p, i) =>
            ({ name: `f${i}`, type: parseType("fstar", stripBinder(p), losses) })) });
        } else decls.push(nativeDecl(losses, "fstar", "type", block,
          "variant type with payload constructors is native-only"));
        continue;
      }
      decls.push({ kind: "alias", name, type: parseType("fstar", rhs, losses) }); continue;
    }
    const lm = rest.match(/^let\s+(rec\s+)?([A-Za-z_][\w']*)\s*(.*)$/s);
    if (!lm) { decls.push(nativeDecl(losses, "fstar", "decl", block, "unrecognised declaration")); continue; }
    const name = lm[2]!, after = lm[3]!;
    const eqM = after.match(/^\s*=\s*/);
    const eqIdx = eqM ? 0 : topIndex(after, " = ");
    const sigPart = eqM ? "" : eqIdx >= 0 ? after.slice(0, eqIdx) : after;
    const bodyPart = eqM ? after.slice(eqM[0].length) : eqIdx >= 0 ? after.slice(eqIdx + 3) : "";
    if (scanProof("fstar", flat, losses) || /\bLemma\b/.test(sigPart)) {
      if (/\bLemma\b/.test(sigPart)) losses.t2("fstar/lemma-type", "Lemma effect type is a proof, native-only");
      scanTactics("fstar", block, losses);
      decls.push({ kind: "native", source: trim(block), lang: "fstar" }); continue;
    }
    const { params, rest: sigRest } = parseBinders("fstar", sigPart, losses);
    const retStr = trim(sigRest.replace(/^:/, ""));
    const ret = retStr ? parseType("fstar", retStr, losses) : undefined;
    if (params.length === 0 && !isMainName(name)) {
      decls.push({ kind: "const", name, type: ret, value: parseExprStr("fstar", bodyPart, losses) }); continue;
    }
    if (isMainName(name) || /\bprint_string\b/.test(bodyPart)) {
      const stmts = splitTop(bodyPart.replace(/^begin\s+|\s+end$/g, ""), ";")
        .map((s) => ({ kind: "expr", expr: parseExprStr("fstar", s, losses) } as Stmt));
      decls.push({ kind: "fn", name, params, ret: ret ?? T.void, body: stmts }); continue;
    }
    decls.push({ kind: "fn", name, params, ret, body: parseBody("fstar", bodyPart, losses) });
  }
  return { module: { decls }, losses };
}

// ---------- Dafny ----------
function dafnyStmts(src: string, losses: Losses): Stmt[] {
  const out: Stmt[] = [];
  let s = trim(src);
  while (s.length) {
    s = trim(s);
    if (!s) break;
    let m: RegExpMatchArray | null;
    if ((m = s.match(/^(assert|assume|expect|invariant|decreases)\b[^;{]*/))) {
      losses.t2(`dafny/${m[1]}`, `${m[1]} is a proof obligation, native-only`);
      out.push({ kind: "native", source: m[0], lang: "dafny" });
      s = s.slice(m[0].length).replace(/^;/, ""); continue;
    }
    if ((m = s.match(/^if\s+([^{]+)\{/))) {
      const cond = parseExprStr("dafny", trim(m[1]!), losses);
      const [thenSrc, rest1] = takeBraced(s.slice(m[0].length - 1));
      let elseStmts: Stmt[] | undefined; let rest = trim(rest1);
      if (/^else\s+if\b/.test(rest)) { elseStmts = dafnyStmts(rest, losses); rest = ""; }
      else if (/^else\s*\{/.test(rest)) {
        const [elseSrc, rest2] = takeBraced(rest.slice(rest.indexOf("{")));
        elseStmts = dafnyStmts(elseSrc, losses); rest = rest2;
      }
      out.push({ kind: "if", cond, then: dafnyStmts(thenSrc, losses), else: elseStmts });
      s = rest; continue;
    }
    if ((m = s.match(/^while\s+([^{]+)\{/))) {
      const header = m[1]!;
      if (/\binvariant\b|\bdecreases\b/.test(header))
        losses.t2("dafny/invariant", "loop invariant/decreases is proof, native-only");
      const condSrc = trim(header.split(/\binvariant\b|\bdecreases\b/)[0]!);
      const [bodySrc, rest] = takeBraced(s.slice(m[0].length - 1));
      out.push({ kind: "while", cond: parseExprStr("dafny", condSrc, losses), body: dafnyStmts(bodySrc, losses) });
      s = rest; continue;
    }
    if ((m = s.match(/^for\s+([A-Za-z_][\w']*)\s*:=\s*(.+?)\s+(to|downto)\s+([^{]+)\{/))) {
      const [bodySrc, rest] = takeBraced(s.slice(m[0].length - 1));
      if (m[3] === "downto") losses.t1("dafny/for-downto", "downto loop lowered to ascending forRange (direction lost)");
      out.push({ kind: "forRange", name: m[1]!, from: parseExprStr("dafny", m[2]!, losses),
        to: parseExprStr("dafny", trim(m[4]!), losses), body: dafnyStmts(bodySrc, losses) });
      s = rest; continue;
    }
    // simple statement up to top-level ;
    const semi = topIndex(s, ";");
    const stmt = semi >= 0 ? s.slice(0, semi) : s;
    s = semi >= 0 ? s.slice(semi + 1) : "";
    const st = trim(stmt);
    if (!st) continue;
    if ((m = st.match(/^var\s+([A-Za-z_][\w']*)\s*(?::\s*([^:=]+?))?\s*(?::=\s*(.+))?$/s)))
      out.push({ kind: "let", name: m[1]!, mutable: true,
        type: m[2] ? parseType("dafny", m[2], losses) : undefined,
        init: m[3] ? parseExprStr("dafny", m[3], losses) : undefined });
    else if ((m = st.match(/^print\s+(.+)$/s))) {
      const args = splitTop(m[1]!, ",").map((a) => parseExprStr("dafny", a, losses));
      // canonical IR print adds the newline Dafny print does not:
      // a trailing "\n" arg is that newline, not a second argument
      const last = args[args.length - 1];
      if (last?.kind === "string" && last.value === "\n") args.pop();
      out.push({ kind: "expr", expr: { kind: "call", callee: { kind: "name", name: "print" }, args } });
    }
    else if ((m = st.match(/^return\s*(.*)$/s)))
      out.push({ kind: "return", value: m[1] ? parseExprStr("dafny", m[1], losses) : undefined });
    else if (st === "break") out.push({ kind: "break" });
    else if ((m = st.match(/^([A-Za-z_][\w'.]*)\s*(:=|\+=|-=|\*=)\s*(.+)$/s)))
      out.push({ kind: "assign", target: parseExprStr("dafny", m[1]!, losses),
        op: m[2] === ":=" ? "=" : m[2]!, value: parseExprStr("dafny", m[3]!, losses) });
    else out.push({ kind: "expr", expr: parseExprStr("dafny", st, losses) });
  }
  return out;
}
/** s starts at '{' -> [inner, rest-after-matching-}] */
function takeBraced(s: string): [string, string] {
  let depth = 0, inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return [s.slice(1, i), s.slice(i + 1)];
  }
  return [s.slice(1), ""];
}
function liftDafny(src: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const decls: Decl[] = [];
  const clean = normalizeOps(stripComments(src, "dafny"));
  // top-level chunks: header up to '{' + braced body, or line decls ending ';'/newline
  let rest = trim(clean);
  while (rest.length) {
    rest = trim(rest);
    if (!rest) break;
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^include\s+"([^"]+)"/))) {
      decls.push({ kind: "import", source: m[1]! }); rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^module\s+([A-Za-z_][\w']*)\s*\{/))) {
      const [inner, after] = takeBraced(rest.slice(m[0].length - 1));
      losses.t1("dafny/module", "module wrapper dropped");
      const sub = liftDafny(inner); decls.push(...sub.module.decls); losses.merge(sub.losses);
      rest = after; continue;
    }
    if ((m = rest.match(/^datatype\s+([A-Za-z_][\w']*)\s*(?:<[^>]*>)?\s*=\s*([\s\S]*?)(?=\n(?:datatype|function|method|class|const|type|lemma|module|include|predicate)\b|$)/))) {
      const name = m[1]!;
      const ctors = splitTop(trim(m[2]!), "|").map(trim).filter(Boolean);
      if (ctors.every((c) => /^[A-Za-z_][\w']*$/.test(c)))
        decls.push({ kind: "enum", name, variants: ctors });
      else if (ctors.length === 1) {
        const cm = ctors[0]!.match(/^[A-Za-z_][\w']*\s*\((.*)\)$/s);
        const fields = cm ? splitTop(cm[1]!, ",").map((f) => {
          const fm = f.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
          return fm ? { name: fm[1]!, type: parseType("dafny", fm[2]!, losses) } : { name: f };
        }) : [];
        decls.push({ kind: "struct", name, fields });
      } else decls.push(nativeDecl(losses, "dafny", "datatype", m[0],
        "datatype with payload constructors is native-only"));
      rest = rest.slice(m[0].length); continue;
    }
    const braceIdx = topIndex(rest, "{");
    const headKw = rest.split(/[\s(]/)[0]!;
    if (["function", "method", "datatype", "class", "trait", "lemma", "predicate",
      "copredicate", "iterator", "ghost"].includes(headKw) && braceIdx >= 0) {
      const header = trim(rest.slice(0, braceIdx));
      const [bodySrc, after] = takeBraced(rest.slice(braceIdx));
      rest = after;
      if (["lemma", "predicate", "copredicate"].includes(headKw) || /^ghost\b/.test(header)) {
        decls.push(nativeDecl(losses, "dafny", headKw, `${header} { ${trim(bodySrc)} }`,
          `${headKw}/ghost is proof, native-only`)); continue;
      }
      if (headKw === "trait" || headKw === "iterator") {
        decls.push(nativeDecl(losses, "dafny", headKw, header, `${headKw} is native-only`)); continue;
      }
      if (headKw === "datatype") {
        const dm = header.match(/^datatype\s+([A-Za-z_][\w']*)/);
        const name = dm?.[1] ?? "Anon";
        // constructors live in header after = (body usually empty) or in body
        const ctorSrc = header.includes("=") ? header.slice(header.indexOf("=") + 1) : bodySrc;
        const ctors = splitTop(ctorSrc, "|").map(trim).filter(Boolean);
        if (ctors.every((c) => /^[A-Za-z_][\w']*$/.test(c)))
          decls.push({ kind: "enum", name, variants: ctors });
        else if (ctors.length === 1) {
          const cm = ctors[0]!.match(/^[A-Za-z_][\w']*\s*\((.*)\)$/s);
          const fields = cm ? splitTop(cm[1]!, ",").map((f) => {
            const fm = f.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
            return fm ? { name: fm[1]!, type: parseType("dafny", fm[2]!, losses) } : { name: f };
          }) : [];
          decls.push({ kind: "struct", name, fields });
        } else decls.push(nativeDecl(losses, "dafny", "datatype", header,
          "datatype with payload constructors is native-only"));
        continue;
      }
      if (headKw === "class") {
        const name = header.match(/^class\s+([A-Za-z_][\w']*)/)?.[1] ?? "Anon";
        const fields: { name: string; type?: Type }[] = [];
        let hasMethods = false;
        for (const line of bodySrc.split("\n")) {
          const fm = trim(line).match(/^var\s+([A-Za-z_][\w']*)\s*:\s*([^;]+);?$/);
          if (fm) fields.push({ name: fm[1]!, type: parseType("dafny", fm[2]!, losses) });
          if (/^\s*(method|function|constructor)\b/.test(line)) hasMethods = true;
        }
        if (hasMethods) losses.t2("dafny/class-method", "class methods are native-only; fields lifted as struct");
        decls.push({ kind: "struct", name, fields }); continue;
      }
      // function / method
      const fm = header.match(/^(function|method)\s+([A-Za-z_][\w']*)\s*\(([^)]*)\)\s*(?:returns\s*\(([^)]*)\))?\s*(?::\s*([^{]+?))?\s*(?=\b(?:requires|ensures|decreases|reads|modifies)\b|$)/s);
      if (!fm) { decls.push(nativeDecl(losses, "dafny", headKw, header, "unrecognised header")); continue; }
      const name = fm[2]!;
      const params: Param[] = splitTop(fm[3]!, ",").map((p) => {
        const pm = p.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
        return pm ? { name: pm[1]!, type: parseType("dafny", pm[2]!, losses) } : { name: p };
      });
      let ret: Type | undefined = fm[5] ? parseType("dafny", trim(fm[5]), losses) : undefined;
      const namedReturns: { name: string; type: Type }[] = [];
      if (fm[4]) {
        for (const part of splitTop(fm[4]!, ",")) {
          const rm = part.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
          if (rm) namedReturns.push({ name: rm[1]!, type: parseType("dafny", rm[2]!, losses) });
        }
        if (namedReturns.length > 1)
          losses.t2("dafny/multi-return",
            "multiple named returns have no single IR return value; first is returned");
        if (namedReturns.length) ret = namedReturns[0]!.type;
        losses.t1("dafny/returns", "named return parameter lowered to let + return");
      }
      scanProof("dafny", header, losses); // requires/ensures/decreases -> T2, fn still lifted
      let body = headKw === "function"
        ? parseBody("dafny", trim(bodySrc), losses)
        : dafnyStmts(bodySrc, losses);
      if (namedReturns.length && headKw === "method") {
        body = [
          ...namedReturns.map((r): Stmt =>
            ({ kind: "let", name: r.name, type: r.type, mutable: true })),
          ...body,
          { kind: "return", value: { kind: "name", name: namedReturns[0]!.name } },
        ];
      }
      decls.push({ kind: "fn", name, params, ret: ret ?? (headKw === "method" ? T.void : undefined), body });
      continue;
    }
    // line declarations: const / type / newtype / import
    const lineEnd = rest.indexOf("\n");
    const line = trim(lineEnd >= 0 ? rest.slice(0, lineEnd) : rest);
    rest = lineEnd >= 0 ? rest.slice(lineEnd + 1) : "";
    if (!line) continue;
    if ((m = line.match(/^const\s+([A-Za-z_][\w']*)\s*(?::\s*([^:=]+?))?\s*:=\s*(.+?);?$/)))
      decls.push({ kind: "const", name: m[1]!, type: m[2] ? parseType("dafny", m[2], losses) : undefined,
        value: parseExprStr("dafny", m[3]!, losses) });
    else if ((m = line.match(/^type\s+([A-Za-z_][\w']*)\s*=\s*(.+?);?$/))) {
      if (/\|/.test(m[2]!)) decls.push(nativeDecl(losses, "dafny", "subset-type", line,
        "subset type is proof-carrying, native-only"));
      else decls.push({ kind: "alias", name: m[1]!, type: parseType("dafny", m[2]!, losses) });
    }
    else if (/^newtype\b/.test(line))
      decls.push(nativeDecl(losses, "dafny", "newtype", line, "newtype (bounded) is native-only"));
    else if ((m = line.match(/^import\s+(?:opened\s+)?([A-Za-z_][\w.']*)/)))
      decls.push({ kind: "import", source: m[1]! });
    else if (/^(function|method|datatype)\b/.test(line) && !line.includes("{")) {
      // datatype without braces: datatype Color = Red | Green
      const dm = line.match(/^datatype\s+([A-Za-z_][\w']*)\s*=\s*(.+)$/);
      if (dm) {
        const ctors = splitTop(dm[2]!, "|").map(trim);
        if (ctors.every((c) => /^[A-Za-z_][\w']*$/.test(c)))
          decls.push({ kind: "enum", name: dm[1]!, variants: ctors });
        else if (ctors.length === 1) {
          const cm = ctors[0]!.match(/^[A-Za-z_][\w']*\s*\((.*)\)$/s);
          const fields = cm ? splitTop(cm[1]!, ",").map((f) => {
            const fm2 = f.match(/^([A-Za-z_][\w']*)\s*:\s*(.+)$/s);
            return fm2 ? { name: fm2[1]!, type: parseType("dafny", fm2[2]!, losses) } : { name: f };
          }) : [];
          decls.push({ kind: "struct", name: dm[1]!, fields });
        } else decls.push(nativeDecl(losses, "dafny", "datatype", line,
          "datatype with payload constructors is native-only"));
      } else decls.push(nativeDecl(losses, "dafny", "decl", line, "bodyless function/method declaration is native-only"));
    }
    else decls.push(nativeDecl(losses, "dafny", "decl", line, "unrecognised Dafny declaration"));
  }
  return { module: { decls }, losses };
}
const LIFTERS: Record<ProofLang, (src: string) => { module: Module; losses: Losses }> = {
  lean: liftLean, coq: liftCoq,
  agda: (s) => liftAgdaIdris("agda", s), idris: (s) => liftAgdaIdris("idris", s),
  isabelle: liftIsabelle, fstar: liftFstar, dafny: liftDafny,
};

// ---------- emit ----------
const TYPE_EMIT: Record<ProofLang, Record<string, string>> = {
  lean: { int: "Int", float: "Float", bool: "Bool", string: "String", void: "Unit", any: "Int" },
  coq: { int: "Z", float: "R", bool: "bool", string: "string", void: "unit", any: "Z" },
  agda: { int: "Int", float: "Float", bool: "Bool", string: "String", void: "Unit", any: "Int" },
  idris: { int: "Int", float: "Double", bool: "Bool", string: "String", void: "()", any: "Int" },
  isabelle: { int: "int", float: "real", bool: "bool", string: "string", void: "unit", any: "'a" },
  fstar: { int: "int", float: "float", bool: "bool", string: "string", void: "unit", any: "int" },
  dafny: { int: "int", float: "real", bool: "bool", string: "string", void: "()", any: "int" },
};
function emitType(lang: ProofLang, t: Type | undefined, losses: Losses): string {
  if (!t) { losses.t1(`${lang}/untyped`, "untyped position emitted as int"); return TYPE_EMIT[lang].int; }
  switch (t.kind) {
    case "array": {
      const of = emitType(lang, t.of, losses);
      return lang === "isabelle" ? `${of} list` : lang === "dafny" ? `seq<${of}>`
        : `${lang === "coq" || lang === "fstar" ? "list" : "List"} ${wrapType(of)}`;
    }
    case "option": {
      const of = emitType(lang, t.of, losses);
      if (lang === "dafny") losses.t1("dafny/option", "Option is not built-in in Dafny; emitted as named type");
      return lang === "isabelle" ? `${of} option`
        : `${lang === "agda" || lang === "idris" ? "Maybe" : lang === "coq" || lang === "fstar" ? "option" : "Option"} ${wrapType(of)}`;
    }
    case "map": {
      losses.t1(`${lang}/map-type`, "map type emitted as named Map (no canonical proof-lang map)");
      const k = emitType(lang, t.key, losses), v = emitType(lang, t.value, losses);
      return lang === "dafny" ? `map<${k}, ${v}>` : `Map ${wrapType(k)} ${wrapType(v)}`;
    }
    case "named":
      if (!t.args?.length) return t.name;
      return lang === "dafny" ? `${t.name}<${t.args.map((a) => emitType(lang, a, losses)).join(", ")}>`
        : lang === "isabelle" ? `(${t.args.map((a) => emitType(lang, a, losses)).join(", ")}) ${t.name}`
        : `${t.name} ${t.args.map((a) => wrapType(emitType(lang, a, losses))).join(" ")}`;
    case "fn": {
      const parts = [...t.params.map((p) => emitType(lang, p, losses)), emitType(lang, t.ret, losses)];
      return lang === "dafny" ? `(${parts.slice(0, -1).join(", ")}) -> ${parts[parts.length - 1]}`
        : parts.map((p) => p.includes("->") ? `(${p})` : p).join(" -> ");
    }
    default: {
      if (t.kind === "float" && (lang === "coq" || lang === "isabelle" || lang === "dafny"))
        losses.t1(`${lang}/real`, "float emitted as exact real");
      if (t.kind === "float" && lang === "fstar")
        losses.t1("fstar/float", "F* has no core float; emitted as named float");
      if (t.kind === "any") losses.t1(`${lang}/any`, "any emitted as int (proof langs have no any)");
      return TYPE_EMIT[lang][t.kind]!;
    }
  }
}
const wrapType = (s: string) => /\s/.test(s) ? `(${s})` : s;
const OP_EMIT: Record<ProofLang, Record<string, string>> = {
  lean: { "==": "==", "&&": "&&", "||": "||", "++": "++", "%": "%", "/": "/" },
  coq: { "==": "=?", "!=": "<>?", "<": "<?", ">": ">?", "<=": "<=?", ">=": ">=?", "&&": "&&", "||": "||", "++": "++" },
  agda: { "==": "==", "&&": "∧", "||": "∨", "++": "++" },
  idris: { "==": "==", "&&": "&&", "||": "||", "++": "++" },
  isabelle: { "==": "=", "!=": "≠", "<=": "≤", ">=": "≥", "&&": "∧", "||": "∨", "++": "@" },
  fstar: { "==": "=", "!=": "<>", "&&": "&&", "||": "||", "++": "@", "%": "%", "/": "/" },
  dafny: { "==": "==", "&&": "&&", "||": "||", "++": "+", "%": "%", "/": "/" },
};
const PRINT_EMIT: Record<ProofLang, string> = {
  lean: "IO.println", coq: "print", agda: "putStrLn", idris: "putStrLn",
  isabelle: "writeln", fstar: "FStar.IO.print_string", dafny: "print",
};
function emitExpr(lang: ProofLang, e: Expr, losses: Losses): string {
  const self = (x: Expr) => emitExpr(lang, x, losses);
  const atom = (x: Expr) => ["int", "float", "bool", "string", "name", "null", "array"].includes(x.kind)
    ? self(x) : `(${self(x)})`;
  switch (e.kind) {
    case "int": case "float": return String(e.value);
    case "bool": return lang === "isabelle" ? (e.value ? "True" : "False") : String(e.value);
    case "string": return JSON.stringify(e.value);
    case "null": return { lean: "none", coq: "None", agda: "nothing", idris: "Nothing",
      isabelle: "None", fstar: "None", dafny: "null" }[lang];
    case "name": return e.name;
    case "array":
      if (lang === "agda") return e.items.length
        ? e.items.map((i) => `${atom(i)} ∷`).join(" ") + " []" : "[]";
      return `[${e.items.map(self).join(lang === "coq" || lang === "fstar" ? "; " : ", ")}]`;
    case "map":
      losses.t2(`${lang}/map-literal`, "map literal has no canonical proof-lang form, native-only");
      return "slopMapLiteral";
    case "interp": {
      losses.t1(`${lang}/interp`, "string interpolation lowered to concatenation with show");
      const show = { lean: "toString", coq: "show", agda: "show", idris: "show",
        isabelle: "show", fstar: "string_of_int", dafny: "" }[lang];
      const parts = e.parts.map((p) => typeof p === "string" ? JSON.stringify(p)
        : p.kind === "string" ? JSON.stringify(p.value)
        : show ? `${show} ${atom(p)}` : self(p));
      return `(${parts.join(lang === "dafny" ? " + " : " ++ ")})`;
    }
    case "binary": {
      if (lang === "coq" && e.op === "/") return `(Z.div ${atom(e.left)} ${atom(e.right)})`;
      if (lang === "coq" && e.op === "%") return `(Z.modulo ${atom(e.left)} ${atom(e.right)})`;
      if ((lang === "agda" || lang === "idris" || lang === "isabelle") && e.op === "/")
        return `(${self(e.left)} div ${self(e.right)})`;
      if ((lang === "agda" || lang === "idris" || lang === "isabelle") && e.op === "%")
        return `(${self(e.left)} mod ${self(e.right)})`;
      // string concatenation: ++ in Lean/Idris/Agda (String + is not
      // concatenation there), + only in Dafny
      const stringy = (x: Expr) => x.kind === "string" || x.kind === "interp" ||
        x.kind === "array" ||
        (x.kind === "binary" && x.op === "+" && (stringy(x.left) || stringy(x.right)));
      if (e.op === "+" && stringy(e) && lang !== "dafny")
        return `(${self(e.left)} ${lang === "isabelle" || lang === "fstar" ? "@" : "++"} ${self(e.right)})`;
      const op = OP_EMIT[lang][e.op] ?? e.op;
      return `(${self(e.left)} ${op} ${self(e.right)})`;
    }
    case "unary":
      if (e.op === "!") return lang === "coq" ? `(negb ${atom(e.expr)})`
        : lang === "isabelle" ? `(¬ ${self(e.expr)})`
        : lang === "agda" || lang === "idris" || lang === "fstar" ? `(not ${atom(e.expr)})`
        : `(!${self(e.expr)})`;
      return `(-${atom(e.expr)})`;
    case "call": {
      const flat = e.callee.kind === "name" ? e.callee.name : null;
      if (flat === "print") {
        if (lang === "coq" || lang === "isabelle")
          losses.t1(`${lang}/print`, `${lang} has no runtime print in the logic; emitted as ${PRINT_EMIT[lang]} placeholder`);
        const args = e.args.length ? e.args : [{ kind: "string", value: "" } as Expr];
        if (lang === "dafny") {
          // Dafny print adds no newline; IR print does. Interp parts
          // print as separate args (int + string is not a Dafny +).
          const flat = args.flatMap((a) => a.kind === "interp"
            ? a.parts.filter((p) => p !== "")
                .map((p) => typeof p === "string" ? JSON.stringify(p) : self(p))
            : [self(a)]);
          const last = args[args.length - 1];
          const hasNl = last?.kind === "string" && last.value.endsWith("\n");
          return `print ${hasNl ? flat.join(", ") : [...flat, '"\\n"'].join(", ")}`;
        }
        return `${PRINT_EMIT[lang]} ${args.map(atom).join(" ")}`;
      }
      if (flat === "slice" && e.args.length >= 2) {
        const [obj, from, to] = e.args as [Expr, Expr, Expr?];
        if (lang === "dafny")
          return `${atom(obj)}[${self(from)}..${to && to.kind !== "null" ? self(to) : ""}]`;
        if (!to || to.kind === "null") {
          const drop = { lean: "List.drop", coq: "skipn", agda: "drop",
            idris: "drop", isabelle: "drop", fstar: "List.drop" }[lang]!;
          return `(${drop} ${atom(from)} ${atom(obj)})`;
        }
        losses.t1(`${lang}/slice`, "bounded slice emitted as drop; upper bound dropped");
        const drop = { lean: "List.drop", coq: "skipn", agda: "drop",
          idris: "drop", isabelle: "drop", fstar: "List.drop" }[lang]!;
        return `(${drop} ${atom(from)} ${atom(obj)})`;
      }
      if (flat === "len") {
        const lenName = { lean: "List.length", coq: "length", agda: "length", idris: "length",
          isabelle: "length", fstar: "List.length", dafny: "" }[lang];
        if (lang === "dafny") return `|${self(e.args[0]!)}|`;
        return `${lenName} ${e.args.map(atom).join(" ")}`;
      }
      if (lang === "dafny") return `${self(e.callee)}(${e.args.map(self).join(", ")})`;
      return `${atom(e.callee)}${e.args.length ? " " + e.args.map(atom).join(" ") : ""}`;
    }
    case "member": return `${atom(e.object)}.${e.name}`;
    case "index":
      if (lang === "dafny") return `${atom(e.object)}[${self(e.index)}]`;
      losses.t1(`${lang}/index`, "indexing lowered to nth-style call (partial in proof langs)");
      return lang === "lean" ? `${atom(e.object)}[${self(e.index)}]!`
        : `nth ${atom(e.index)} ${atom(e.object)}`;
    case "lambda": {
      const ps = e.params.map((p) => p.name).join(" ");
      const body = Array.isArray(e.body) ? emitBodyExpr(lang, e.body, losses) : self(e.body);
      return lang === "lean" || lang === "coq" ? `(fun ${ps} => ${body})`
        : lang === "agda" ? `(λ ${ps} -> ${body})`
        : lang === "idris" ? `(\\${ps} => ${body})`
        : lang === "isabelle" ? `(λ${ps}. ${body})`
        : lang === "fstar" ? `(fun ${ps} -> ${body})`
        : `(${e.params.map((p) => p.type ? `${p.name}: ${emitType(lang, p.type, losses)}` : p.name).join(", ")}) => ${body}`;
    }
    case "await":
      losses.t2(`${lang}/await`, "async/await has no proof-lang equivalent, native-only");
      return self(e.expr);
    case "native":
      losses.t2(`native/${e.lang}`, `native ${e.lang} expression cannot emit as ${META[lang].name}`);
      return "slopNative";
  }
}
/** Pure fn body (let/if/return) -> expression text. Imperative stmts = T2. */
function emitBodyExpr(lang: ProofLang, body: Stmt[], losses: Losses): string {
  if (body.length === 0) return lang === "dafny" ? "0" : "()";
  const [first, ...rest] = body as [Stmt, ...Stmt[]];
  switch (first.kind) {
    case "let": {
      if (first.mutable) losses.t1(`${lang}/mutable-let`, "mutable let emitted as immutable binding");
      const bind = lang === "lean" || lang === "dafny"
        ? `let ${first.name} := ${first.init ? emitExpr(lang, first.init, losses) : "0"}`
        : `let ${first.name} = ${first.init ? emitExpr(lang, first.init, losses) : "0"}`;
      return `${bind} ${lang === "dafny" ? ";" : "in"} ${emitBodyExpr(lang, rest, losses)}`;
    }
    case "if": {
      // Continuation semantics: a branch that returns yields its value;
      // a branch that falls through continues with `rest`. The old
      // `let _ = (if ...); rest` discarded every branch return, so
      // clamp/fib/classify always yielded the fallthrough value.
      const returns = (ss: Stmt[]): boolean => {
        const last = ss[ss.length - 1];
        if (!last) return false;
        if (last.kind === "return") return true;
        if (last.kind === "if") return returns(last.then) && !!last.else && returns(last.else);
        return false;
      };
      const branch = (ss: Stmt[]) =>
        emitBodyExpr(lang, returns(ss) ? ss : [...ss, ...rest], losses);
      const then = branch(first.then);
      const els = branch(first.else ?? []);
      return `if ${emitExpr(lang, first.cond, losses)} then ${then} else ${els}`;
    }
    case "return": return first.value ? emitExpr(lang, first.value, losses) : "()";
    case "comment": return emitBodyExpr(lang, rest, losses);
    case "expr": {
      const e = emitExpr(lang, first.expr, losses);
      if (rest.length === 0) return e;
      return `let _ = (${e}) ${lang === "dafny" ? ";" : "in"} ${emitBodyExpr(lang, rest, losses)}`;
    }
    default:
      losses.t2(`${lang}/${first.kind}`, `${first.kind} statement has no pure proof-lang form, native-only`);
      return emitBodyExpr(lang, rest, losses);
  }
}
const commentLine = (lang: ProofLang, text: string) =>
  lang === "coq" || lang === "fstar" || lang === "isabelle" ? `(* ${text.replace(/\*\)/g, "* )")} *)`
    : `${META[lang].comment} ${text.replace(/\n/g, " ")}`;
/** Dafny methods cannot be called inside expressions; extract such calls
 *  to temp assignments before the statement that uses their value. */
let dafnyTempSeq = 0;
function dafnyExtract(e: Expr, methods: Set<string>, losses: Losses):
  { pre: string[]; expr: Expr } {
  const pre: string[] = [];
  const walk = (x: Expr): Expr => {
    switch (x.kind) {
      case "call": {
        const args = x.args.map(walk);
        const flat = x.callee.kind === "name" ? x.callee.name : null;
        if (flat && methods.has(flat)) {
          const tmp = `_slop_r${dafnyTempSeq++}`;
          pre.push(`var ${tmp} := ${emitExpr("dafny", { ...x, args }, losses)};`);
          return { kind: "name", name: tmp };
        }
        return { ...x, args };
      }
      case "binary": return { ...x, left: walk(x.left), right: walk(x.right) };
      case "unary": return { ...x, expr: walk(x.expr) };
      case "interp": return { ...x, parts: x.parts.map((q) =>
        typeof q === "string" ? q : walk(q)) };
      case "index": return { ...x, object: walk(x.object), index: walk(x.index) };
      case "member": return { ...x, object: walk(x.object) };
      case "array": return { ...x, items: x.items.map(walk) };
      default: return x;
    }
  };
  return { pre, expr: walk(e) };
}
function emitMain(lang: ProofLang, d: Extract<Decl, { kind: "fn" }>, losses: Losses,
  methods: Set<string> = new Set()): string {
  const lines: string[] = [];
  for (const s of d.body) {
    switch (s.kind) {
      case "let": lines.push(lang === "lean"
        ? `let ${s.mutable ? "mut " : ""}${s.name} := ${s.init ? emitExpr(lang, s.init, losses) : "0"}`
        : lang === "dafny" ? `var ${s.name} := ${s.init ? emitExpr(lang, s.init, losses) : "0"};`
        : `let ${s.name} = ${s.init ? emitExpr(lang, s.init, losses) : "0"}`); break;
      case "expr": {
        if (lang === "dafny") {
          const { pre, expr } = dafnyExtract(s.expr, methods, losses);
          lines.push(...pre, emitExpr(lang, expr, losses) + ";");
        } else lines.push(emitExpr(lang, s.expr, losses));
        break;
      }
      case "return": if (s.value) lines.push(lang === "dafny"
        ? `return ${emitExpr(lang, s.value, losses)};` : `return ${emitExpr(lang, s.value, losses)}`); break;
      case "assign":
        if (lang === "lean" || lang === "dafny")
          lines.push(`${emitExpr(lang, s.target, losses)} := ${emitExpr(lang, s.value, losses)}${lang === "dafny" ? ";" : ""}`);
        else { losses.t2(`${lang}/assign`, "assignment has no pure proof-lang form"); lines.push(commentLine(lang, `slop T2 assign`)); }
        break;
      case "comment": lines.push(commentLine(lang, s.text)); break;
      default:
        if (lang === "dafny") lines.push(emitDafnyStmt(s, losses, methods));
        else { losses.t2(`${lang}/${s.kind}`, `${s.kind} in main is native-only for ${META[lang].name}`);
          lines.push(commentLine(lang, `slop T2 ${s.kind}`)); }
    }
  }
  const ind = lines.map((l) => "  " + l).join("\n") || "  " + (lang === "dafny" ? "" : "pure ()");
  switch (lang) {
    case "lean": return `def main : IO Unit := do\n${ind}`;
    case "idris": return `main : IO ()\nmain = do\n${ind}`;
    case "agda": return `main : IO Unit\nmain = do\n${ind}`;
    case "fstar": return `let main =\n${lines.map((l) => "  " + l).join(";\n") || "  ()"}`;
    case "dafny": return `method Main() {\n${ind}\n}`;
    case "coq": losses.t1("coq/main", "Coq has no runnable main; emitted as Definition main");
      return `Definition main : unit :=\n${ind}.`;
    case "isabelle": losses.t1("isabelle/main", "Isabelle has no runnable main; emitted as definition");
      return `definition main :: "unit" where\n  "main = ()"`;
  }
}
function emitDafnyStmt(s: Stmt, losses: Losses, methods: Set<string> = new Set(),
  resultName?: string): string {
  const body = (ss: Stmt[]) => ss.map((x) => emitDafnyStmt(x, losses, methods, resultName)
    .split("\n").map((l) => "  " + l).join("\n")).join("\n");
  switch (s.kind) {
    case "let": return `var ${s.name}${s.type ? `: ${emitType("dafny", s.type, losses)}` : ""}${s.init ? ` := ${emitExpr("dafny", s.init, losses)}` : ""};`;
    case "assign": return s.op === "="
      ? `${emitExpr("dafny", s.target, losses)} := ${emitExpr("dafny", s.value, losses)};`
      // Dafny has no compound assignment; expand x += e to x := x + e
      : `${emitExpr("dafny", s.target, losses)} := ${emitExpr("dafny", s.target, losses)} ${s.op.slice(0, -1)} ${emitExpr("dafny", s.value, losses)};`;
    case "return": {
      if (!s.value) return "return;";
      const { pre, expr } = dafnyExtract(s.value, methods, losses);
      // Dafny methods return via named result, not `return expr;`
      if (resultName)
        return [...pre, `${resultName} := ${emitExpr("dafny", expr, losses)};`, "return;"].join("\n");
      return [...pre, `return ${emitExpr("dafny", expr, losses)};`].join("\n");
    }
    case "try": losses.t2("dafny/try", "try/catch has no Dafny form"); return "// slop T2 try";
    case "throw": losses.t2("dafny/throw", "throw has no Dafny form"); return "// slop T2 throw";
    case "expr": {
      const { pre, expr } = dafnyExtract(s.expr, methods, losses);
      return [...pre, `${emitExpr("dafny", expr, losses)};`].join("\n");
    }
    case "if": return `if ${emitExpr("dafny", s.cond, losses)} {\n${body(s.then)}\n}${s.else ? ` else {\n${body(s.else)}\n}` : ""}`;
    case "while": return `while ${emitExpr("dafny", s.cond, losses)} {\n${body(s.body)}\n}`;
    case "forRange": return `for ${s.name} := ${emitExpr("dafny", s.from, losses)} to ${s.inclusive ? `(${emitExpr("dafny", s.to, losses)} + 1)` : emitExpr("dafny", s.to, losses)} {\n${body(s.body)}\n}`;
    case "forEach": losses.t1("dafny/forEach", "forEach lowered to index loop placeholder");
      return `for ${s.name} := 0 to |${emitExpr("dafny", s.iter, losses)}| {\n${body(s.body)}\n}`;
    case "break": return "break;";
    case "continue": losses.t2("dafny/continue", "Dafny has no continue"); return "// slop T2 continue";
    case "comment": return `// ${s.text}`;
    case "native": losses.t2(`native/${s.lang}`, "native statement cannot emit as Dafny");
      return `// slop T2 native ${s.lang}: ${s.source.replace(/\n/g, " ")}`;
    case "forC": losses.t2("dafny/forC", "C-style for is native-only"); return "// slop T2 forC";
  }
}
function emitDecl(lang: ProofLang, d: Decl, losses: Losses, methods: Set<string> = new Set()): string {
  const E = (e: Expr) => emitExpr(lang, e, losses);
  const Ty = (t?: Type) => emitType(lang, t, losses);
  switch (d.kind) {
    case "import":
      return lang === "lean" ? `import ${d.source}`
        : lang === "coq" ? `Require Import ${d.source}.`
        : lang === "agda" ? `open import ${d.source}`
        : lang === "idris" ? `import ${d.source}`
        : lang === "isabelle" ? commentLine(lang, `imports ${d.source} (add to theory header)`)
        : lang === "fstar" ? `open ${d.source}`
        : `include "${d.source.endsWith(".dfy") ? d.source : d.source + ".dfy"}"`;
    case "comment": return commentLine(lang, d.text);
    case "native":
      losses.t2(`native/${d.lang}`, `native ${d.lang} block cannot emit as ${META[lang].name}`);
      return commentLine(lang, `slop T2 native ${d.lang}: ${d.source.replace(/\n/g, " ")}`);
    case "alias":
      return lang === "lean" ? `abbrev ${d.name} := ${Ty(d.type)}`
        : lang === "coq" ? `Definition ${d.name} := ${Ty(d.type)}.`
        : lang === "agda" ? `${d.name} : Set\n${d.name} = ${Ty(d.type)}`
        : lang === "idris" ? `${d.name} : Type\n${d.name} = ${Ty(d.type)}`
        : lang === "isabelle" ? `type_synonym ${d.name} = "${Ty(d.type)}"`
        : lang === "fstar" ? `type ${d.name} = ${Ty(d.type)}`
        : `type ${d.name} = ${Ty(d.type)}`;
    case "const":
      return lang === "lean" ? `def ${d.name}${d.type ? ` : ${Ty(d.type)}` : ""} := ${E(d.value)}`
        : lang === "coq" ? `Definition ${d.name}${d.type ? ` : ${Ty(d.type)}` : ""} := ${E(d.value)}.`
        : lang === "agda" || lang === "idris"
          ? `${d.type ? `${d.name} : ${Ty(d.type)}\n` : ""}${d.name} = ${E(d.value)}`
        : lang === "isabelle" ? `definition ${d.name}${d.type ? ` :: "${Ty(d.type)}"` : ""} where\n  "${d.name} = ${E(d.value)}"`
        : lang === "fstar" ? `let ${d.name}${d.type ? ` : ${Ty(d.type)}` : ""} = ${E(d.value)}`
        : `const ${d.name}${d.type ? `: ${Ty(d.type)}` : ""} := ${E(d.value)}`;
    case "enum":
      return lang === "lean" ? `inductive ${d.name} where\n${d.variants.map((v) => `  | ${v}`).join("\n")}`
        : lang === "coq" ? `Inductive ${d.name} := ${d.variants.join(" | ")}.`
        : lang === "agda" ? `data ${d.name} : Set where\n${d.variants.map((v) => `  ${v} : ${d.name}`).join("\n")}`
        : lang === "idris" ? `data ${d.name} = ${d.variants.join(" | ")}`
        : lang === "isabelle" ? `datatype ${d.name} = ${d.variants.join(" | ")}`
        : lang === "fstar" ? `type ${d.name} =\n${d.variants.map((v) => `  | ${v}`).join("\n")}`
        : `datatype ${d.name} = ${d.variants.join(" | ")}`;
    case "struct": {
      const f = d.fields;
      return lang === "lean" ? `structure ${d.name} where\n${f.map((x) => `  ${x.name} : ${Ty(x.type)}`).join("\n")}`
        : lang === "coq" ? `Record ${d.name} := { ${f.map((x) => `${x.name} : ${Ty(x.type)}`).join("; ")} }.`
        : lang === "agda" ? `record ${d.name} : Set where\n  field\n${f.map((x) => `    ${x.name} : ${Ty(x.type)}`).join("\n")}`
        : lang === "idris" ? `record ${d.name} where\n  constructor Mk${d.name}\n${f.map((x) => `  ${x.name} : ${Ty(x.type)}`).join("\n")}`
        : lang === "isabelle" ? `record ${d.name} =\n${f.map((x) => `  ${x.name} :: ${Ty(x.type)}`).join("\n")}`
        : lang === "fstar" ? `type ${d.name} = { ${f.map((x) => `${x.name} : ${Ty(x.type)}`).join("; ")} }`
        : `datatype ${d.name} = ${d.name}(${f.map((x) => `${x.name}: ${Ty(x.type)}`).join(", ")})`;
    }
    case "fn": {
      if (d.async) losses.t2(`${lang}/async`, "async fn has no proof-lang equivalent");
      if (isMainName(d.name) && (d.ret?.kind === "void" || !d.ret ||
          d.body.some((s) => s.kind === "expr"))) return emitMain(lang, d, losses, methods);
      const body = lang === "dafny" && (d.ret?.kind === "void" ||
        d.body.some((s) => ["while", "assign", "forRange"].includes(s.kind)))
        ? "" : emitBodyExpr(lang, d.body, losses);
      const ps = d.params;
      switch (lang) {
        case "lean": return `def ${d.name}${ps.map((p) => ` (${p.name} : ${Ty(p.type)})`).join("")}${d.ret ? ` : ${Ty(d.ret)}` : ""} :=\n  ${body}`;
        case "coq": return `Definition ${d.name}${ps.map((p) => ` (${p.name} : ${Ty(p.type)})`).join("")}${d.ret ? ` : ${Ty(d.ret)}` : ""} :=\n  ${body}.`;
        case "agda": case "idris": {
          const sig = ps.some((p) => p.type) || d.ret
            ? `${d.name} : ${[...ps.map((p) => Ty(p.type)), Ty(d.ret)].join(" -> ")}\n` : "";
          return `${sig}${d.name}${ps.length ? " " + ps.map((p) => p.name).join(" ") : ""} = ${body}`;
        }
        case "isabelle": {
          const sig = [...ps.map((p) => Ty(p.type)), Ty(d.ret)].join(" -> ");
          return `fun ${d.name} :: "${sig}" where\n  "${d.name}${ps.length ? " " + ps.map((p) => p.name).join(" ") : ""} = ${body}"`;
        }
        case "fstar": return `let ${d.name}${ps.map((p) => ` (${p.name} : ${Ty(p.type)})`).join("")}${d.ret ? ` : ${Ty(d.ret)}` : ""} =\n  ${body}`;
        case "dafny": {
          if (methods.has(d.name)) {
            const returnsValue = d.body.some((s) => s.kind === "return" && s.value) ||
              (d.ret && d.ret.kind !== "void");
            const ret = returnsValue
              ? ` returns (result: ${Ty(d.ret && d.ret.kind !== "void" ? d.ret : undefined)})` : "";
            return `method ${d.name}(${ps.map((p) => `${p.name}: ${Ty(p.type)}`).join(", ")})${ret} {\n${d.body.map((s) => "  " + emitDafnyStmt(s, losses, methods, returnsValue ? "result" : undefined).split("\n").join("\n  ")).join("\n")}\n}`;
          }
          return `function ${d.name}(${ps.map((p) => `${p.name}: ${Ty(p.type)}`).join(", ")})${d.ret ? `: ${Ty(d.ret)}` : ""} {\n  ${body}\n}`;
        }
      }
    }
  }
}
function emitModule(lang: ProofLang, module: Module): { code: string; losses: Losses } {
  dafnyTempSeq = 0; // deterministic temp names per emit
  const losses = new Losses();
  const parts: string[] = [];
  if (lang === "isabelle") {
    const imports = module.decls.filter((d) => d.kind === "import")
      .map((d) => (d as Extract<Decl, { kind: "import" }>).source);
    parts.push(`theory ${module.name ?? "Slop"} imports ${["Main", ...imports].join(" ")} begin`);
    for (const d of module.decls) if (d.kind !== "import") parts.push(emitDecl(lang, d, losses));
    parts.push("end");
  } else {
    if (lang === "fstar") parts.push(`module ${module.name ?? "Slop"}`);
    if (lang === "agda") parts.push(`module ${module.name ?? "Slop"} where`);
    // Dafny: imperative fns are methods (callable only as statements /
    // assignment RHS), pure fns are functions (callable in expressions)
    const methods = new Set<string>();
    if (lang === "dafny")
      for (const d of module.decls)
        if (d.kind === "fn" && !isMainName(d.name) &&
            (d.ret?.kind === "void" ||
             d.body.some((s) => ["while", "assign", "forRange", "forEach"].includes(s.kind))))
          methods.add(d.name);
    for (const d of module.decls) parts.push(emitDecl(lang, d, losses, methods));
  }
  return { code: parts.filter(Boolean).join("\n\n") + "\n", losses };
}

function makePreset(lang: ProofLang): LanguagePreset {
  return definePreset({
    schema: "slop.preset/1", id: META[lang].id, name: META[lang].name,
    extensions: META[lang].ext, semantics: SEM[lang],
    lift: (source) => LIFTERS[lang](source),
    emit: (module) => emitModule(lang, module),
  });
}
export const lean4 = makePreset("lean");
export const coq = makePreset("coq");
export const agda = makePreset("agda");
export const idris2 = makePreset("idris");
export const isabelle = makePreset("isabelle");
export const fstar = makePreset("fstar");
export const dafny = makePreset("dafny");
export const proofPresets = [lean4, coq, agda, idris2, isabelle, fstar, dafny];
