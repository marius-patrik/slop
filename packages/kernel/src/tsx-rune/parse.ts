// TSX subset parser -> Rune IR. Hand-written recursive descent over the
// source text (the repo has no parser dependency, and JSX text needs raw
// source access). Everything outside the subset becomes an "unsupported"
// node/expr plus a T2 loss entry naming the construct — never a silent
// rewrite, never a crash on user code.
import { Losses } from "../loss";
import {
  RT, tailwindStyle,
  type RuneAttr, type RuneComponent, type RuneExpr, type RuneHandler,
  type RuneInterface, type RuneNode, type RuneProp, type RunePureFn,
  type RuneState, type RuneStmt, type RuneStyleDecl, type RuneType,
} from "./ir";

export type ParsedTsx = {
  components: RuneComponent[];
  interfaces: RuneInterface[];
  pureFunctions: RunePureFn[];
  moduleConsts: { name: string; type: RuneType; init: RuneExpr }[];
  /** imported local name -> module specifier */
  imports: Map<string, string>;
  losses: Losses;
};

const HOOKS_STATE = new Set(["useState", "useRef"]);
const HOOKS_KNOWN_UNSUPPORTED = new Set([
  "useEffect", "useLayoutEffect", "useContext", "useReducer", "useTransition",
  "useDeferredValue", "useId", "useSyncExternalStore", "useInsertionEffect",
  "useImperativeHandle", "useDebugValue", "useOptimistic", "useActionState",
  "use", "useRouter", "usePathname", "useSearchParams", "useParams",
]);
const IMPURE = [
  "console.", "fetch(", "Date.now", "new Date", "Math.random", "setTimeout",
  "setInterval", "localStorage", "sessionStorage", "document.", "window.",
  "await ", "process.", "crypto.randomUUID",
];

export class TsxParser {
  pos = 0;
  losses = new Losses();
  imports = new Map<string, string>();
  interfaces: RuneInterface[] = [];
  components: RuneComponent[] = [];
  pureFunctions: RunePureFn[] = [];
  moduleConsts: ParsedTsx["moduleConsts"] = [];
  /** names bound by imports from "react" (hooks etc.) */
  reactNames = new Set<string>();

  constructor(public src: string) {}

  // ----- cursor helpers -----
  eof() { return this.pos >= this.src.length; }
  peek(n = 0) { return this.src[this.pos + n] ?? ""; }
  rest() { return this.src.slice(this.pos); }
  skipWs() {
    for (;;) {
      while (!this.eof() && /\s/.test(this.peek())) this.pos++;
      if (this.rest().startsWith("//")) {
        const end = this.src.indexOf("\n", this.pos);
        this.pos = end < 0 ? this.src.length : end;
      } else if (this.rest().startsWith("/*")) {
        const end = this.src.indexOf("*/", this.pos + 2);
        this.pos = end < 0 ? this.src.length : end + 2;
      } else return;
    }
  }
  /** match a literal token (after whitespace); ident-boundary checked */
  match(tok: string): boolean {
    this.skipWs();
    if (!this.src.startsWith(tok, this.pos)) return false;
    const after = this.src[this.pos + tok.length] ?? "";
    if (/[A-Za-z0-9_$]/.test(tok[tok.length - 1]!) && /[A-Za-z0-9_$]/.test(after))
      return false;
    this.pos += tok.length;
    return true;
  }
  is(tok: string): boolean {
    const save = this.pos;
    const r = this.match(tok);
    this.pos = save;
    return r;
  }
  expect(tok: string): boolean {
    if (this.match(tok)) return true;
    this.losses.t2("tsx-rune/parse", `expected "${tok}" at offset ${this.pos}: ${JSON.stringify(this.rest().slice(0, 40))}`);
    return false;
  }
  ident(): string {
    this.skipWs();
    const m = this.rest().match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
    if (!m) return "";
    this.pos += m[0].length;
    return m[0];
  }
  peekIdent(): string {
    const save = this.pos;
    const id = this.ident();
    this.pos = save;
    return id;
  }
  stringLit(): string {
    this.skipWs();
    const q = this.peek();
    if (q !== '"' && q !== "'") return "";
    this.pos++;
    let out = "";
    while (!this.eof() && this.peek() !== q) {
      const c = this.src[this.pos++]!;
      if (c === "\\") {
        const e = this.src[this.pos++] ?? "";
        out += { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', "`": "`", "0": "\0" }[e] ?? e;
      } else out += c;
    }
    this.pos++; // closing quote
    return out;
  }
  /** skip a balanced {...} / (...) / [...] group; cursor must be at opener */
  skipBalanced(): string {
    this.skipWs();
    const open = this.peek();
    const close = { "{": "}", "(": ")", "[": "]" }[open];
    if (!close) return "";
    const start = this.pos;
    let depth = 0;
    while (!this.eof()) {
      const c = this.peek();
      if (c === '"' || c === "'" || c === "`") { this.skipStringLike(); continue; }
      if (this.rest().startsWith("//") || this.rest().startsWith("/*")) { this.skipWs(); continue; }
      if (c === open) depth++;
      else if (c === close) { depth--; if (!depth) { this.pos++; break; } }
      this.pos++;
    }
    return this.src.slice(start, this.pos);
  }
  skipStringLike() {
    const q = this.peek();
    this.pos++;
    while (!this.eof()) {
      const c = this.peek();
      if (c === "\\") { this.pos += 2; continue; }
      if (q === "`" && c === "$" && this.peek(1) === "{") {
        this.pos++; this.skipBalanced(); continue;
      }
      this.pos++;
      if (c === q) return;
    }
  }
  /** source slice of the balanced group starting at/after cursor, without consuming */
  peekBalanced(): string {
    const save = this.pos;
    const s = this.skipBalanced();
    this.pos = save;
    return s;
  }

  t2(construct: string, message: string) {
    if (!this.losses.entries.some((e) => e.tier === "T2" && e.construct === construct && e.message === message))
      this.losses.t2(construct, message);
  }
  t1(construct: string, message: string) {
    if (!this.losses.entries.some((e) => e.tier === "T1" && e.construct === construct && e.message === message))
      this.losses.t1(construct, message);
  }

  // ----- types -----
  parseType(): RuneType {
    this.skipWs();
    let t: RuneType;
    if (this.is("{")) {
      // inline object type: only usable as props shape, handled by caller
      this.skipBalanced();
      this.t2("tsx-rune/object-type", "inline object type outside props position is not in the subset; declare an interface");
      t = RT.string;
    } else if (this.is("(")) {
      // function type (a: string) => void
      const params: RuneType[] = [];
      this.expect("(");
      while (!this.is(")") && !this.eof()) {
        this.ident();
        this.match("?");
        if (this.match(":")) params.push(this.parseType());
        if (!this.match(",")) break;
      }
      this.expect(")");
      this.expect("=>");
      t = { kind: "fn", params, ret: this.parseType() };
    } else if (this.peek() === '"' || this.peek() === "'") {
      this.stringLit();
      while (this.match("|")) { if (this.peek() === '"' || this.peek() === "'") this.stringLit(); else this.parseType(); }
      this.t1("tsx-rune/literal-union", "string literal union type lowered to string; the literal set is not enforced in Rust");
      return RT.string;
    } else {
      const name = this.ident();
      switch (name) {
        case "number": t = RT.number; break;
        case "string": t = RT.string; break;
        case "boolean": t = RT.boolean; break;
        case "void": case "undefined": t = RT.void; break;
        case "React": {
          // React.MouseEvent / React.ChangeEvent<HTMLInputElement> etc.
          this.match(".");
          const sub = this.ident();
          if (this.is("<")) this.skipAngle();
          t = /Event$/.test(sub) ? RT.named("__event") : RT.node;
          break;
        }
        case "ReactNode": case "ReactElement": case "JSX": {
          if (name === "JSX") { this.match("."); this.ident(); }
          t = RT.node; break;
        }
        case "Array": {
          this.expect("<"); const of = this.parseType(); this.expect(">");
          t = RT.array(of); break;
        }
        case "any": case "unknown": case "object": case "Record": case "Map": case "Set": case "Date": {
          if (this.is("<")) this.skipAngle();
          this.t2("tsx-rune/any-type", `type "${name}" has no exact Rust equivalent in the subset; give it a concrete type`);
          t = RT.string; break;
        }
        case "Promise": {
          this.t2("tsx-rune/async", "Promise type: async is not in the subset");
          if (this.is("<")) this.skipAngle();
          t = RT.void; break;
        }
        default: {
          if (/Event$/.test(name)) {
            if (this.is("<")) this.skipAngle();
            t = RT.named("__event");
            break;
          }
          if (this.is("<")) {
            this.skipAngle();
            this.t2("tsx-rune/generic-type", `generic type "${name}<...>" is not in the subset`);
          }
          t = RT.named(name);
        }
      }
    }
    for (;;) {
      if (this.match("[")) { this.expect("]"); t = RT.array(t); }
      else if (this.is("|")) {
        this.match("|");
        this.skipWs();
        if (this.peek() === '"' || this.peek() === "'") {
          this.stringLit();
          this.t1("tsx-rune/literal-union", "string literal union type lowered to string; the literal set is not enforced in Rust");
          t = RT.string;
        } else {
          const save = this.pos;
          const n = this.ident();
          if (n === "null" || n === "undefined") {
            if (t.kind !== "option") t = RT.option(t);
          } else {
            this.pos = save;
            this.parseType();
            this.t2("tsx-rune/union-type", "union type other than T | null is not in the subset");
          }
        }
      } else if (this.match("&")) {
        this.parseType();
        this.t2("tsx-rune/intersection-type", "intersection type is not in the subset");
      } else return t;
    }
  }
  skipAngle() {
    this.skipWs();
    if (this.peek() !== "<") return;
    let depth = 0;
    while (!this.eof()) {
      const c = this.peek();
      if (c === "<") depth++;
      else if (c === ">") { depth--; this.pos++; if (!depth) return; continue; }
      else if (c === '"' || c === "'") { this.stringLit(); continue; }
      this.pos++;
    }
  }

  /** interface fields / inline props shape: { a: string; b?: number } */
  parseFields(): { name: string; type: RuneType; optional: boolean }[] {
    const fields: { name: string; type: RuneType; optional: boolean }[] = [];
    this.expect("{");
    while (!this.is("}") && !this.eof()) {
      this.match("readonly");
      this.match("public");
      const name = this.ident();
      if (!name) { this.pos++; continue; }
      const optional = this.match("?");
      if (this.is("(")) {
        // method signature in interface: onSave(): void
        const params: RuneType[] = [];
        this.expect("(");
        while (!this.is(")") && !this.eof()) {
          this.ident(); this.match("?");
          if (this.match(":")) params.push(this.parseType());
          if (!this.match(",")) break;
        }
        this.expect(")");
        this.expect(":");
        fields.push({ name, type: { kind: "fn", params, ret: this.parseType() }, optional });
      } else {
        this.expect(":");
        fields.push({ name, type: this.parseType(), optional });
      }
      this.match(";"); this.match(",");
    }
    this.expect("}");
    return fields;
  }

  // ----- expressions -----
  parseExpr(): RuneExpr { return this.parseTernary(); }

  parseTernary(): RuneExpr {
    const cond = this.parseBinary(0);
    this.skipWs();
    if (this.peek() === "?" && this.peek(1) !== "." && this.peek(1) !== "?") {
      this.pos++;
      const then = this.parseExpr();
      this.expect(":");
      const els = this.parseExpr();
      return { kind: "ternary", cond, then, else: els };
    }
    return cond;
  }

  static BIN: [string, number][] = [
    ["??", 1], ["||", 2], ["&&", 3],
    ["===", 4], ["!==", 4], ["==", 4], ["!=", 4],
    ["<=", 5], [">=", 5], ["<", 5], [">", 5],
    ["+", 6], ["-", 6], ["**", 8], ["*", 7], ["/", 7], ["%", 7],
  ];
  parseBinary(minPrec: number): RuneExpr {
    let left = this.parseUnary();
    for (;;) {
      this.skipWs();
      // `as Type` / `satisfies Type` / `instanceof` postfix
      const word = this.peekIdent();
      if (word === "as" || word === "satisfies") {
        this.ident(); this.parseType();
        continue;
      }
      if (word === "instanceof" || word === "in") {
        this.ident(); this.parseUnary();
        this.t2(`tsx-rune/${word}`, `"${word}" is not in the subset`);
        left = { kind: "unsupported", construct: `tsx-rune/${word}`, source: word };
        continue;
      }
      let matched: [string, number] | undefined;
      for (const [op, prec] of TsxParser.BIN) {
        if (prec < minPrec) continue;
        if (this.src.startsWith(op, this.pos)) {
          // don't eat JSX closing or arrow or comment starts
          if (op === "<" && /[A-Za-z/]/.test(this.peek(1))) continue;
          // compound assignment += -= *= /= %= is statement-level
          if (op.length === 1 && this.peek(1) === "=") continue;
          // ++ / -- postfix is statement-level
          if ((op === "+" || op === "-") && this.peek(1) === op) continue;
          if (op === "/" && (this.peek(1) === "/" || this.peek(1) === "*")) continue;
          matched = [op, prec];
          break;
        }
      }
      if (!matched) return left;
      const [op, prec] = matched;
      this.pos += op.length;
      const right = this.parseBinary(prec + 1);
      left = { kind: "binary", op, left, right };
    }
  }

  parseUnary(): RuneExpr {
    this.skipWs();
    const c = this.peek();
    if (c === "!" && this.peek(1) !== "=") { this.pos++; return { kind: "unary", op: "!", expr: this.parseUnary() }; }
    if (c === "-" && !/[0-9]/.test(this.peek(1)) || c === "-" && this.peek(1) === "-") {
      if (this.peek(1) === "-") {
        this.pos += 2;
        const e = this.parseUnary();
        this.t2("tsx-rune/incdec", "++/-- in expression position is not in the subset; use += 1 as a statement");
        return { kind: "unsupported", construct: "tsx-rune/incdec", source: "--" };
      }
      this.pos++;
      return { kind: "unary", op: "-", expr: this.parseUnary() };
    }
    if (c === "+" && this.peek(1) !== "+") { this.pos++; return this.parseUnary(); }
    if (this.is("await")) {
      this.match("await"); this.parseUnary();
      this.t2("tsx-rune/async", "await is not in the subset");
      return { kind: "unsupported", construct: "tsx-rune/async", source: "await" };
    }
    if (this.is("typeof") || this.is("void") || this.is("delete")) {
      const w = this.ident(); this.parseUnary();
      this.t2(`tsx-rune/${w}`, `"${w}" is not in the subset`);
      return { kind: "unsupported", construct: `tsx-rune/${w}`, source: w };
    }
    return this.parsePostfix();
  }

  parsePostfix(): RuneExpr {
    let e = this.parsePrimary();
    for (;;) {
      this.skipWs();
      if (this.src.startsWith("?.", this.pos) && this.peek(2) !== "(") {
        this.pos += 2;
        const name = this.ident();
        e = { kind: "member", object: e, name, optional: true };
      } else if (this.peek() === "." && /[A-Za-z_$]/.test(this.peek(1))) {
        this.pos++;
        e = { kind: "member", object: e, name: this.ident() };
      } else if (this.peek() === "[") {
        this.pos++;
        const index = this.parseExpr();
        this.expect("]");
        e = { kind: "index", object: e, index };
      } else if (this.peek() === "(") {
        this.pos++;
        const args: RuneExpr[] = [];
        while (!this.is(")") && !this.eof()) {
          if (this.match("...")) {
            this.t2("tsx-rune/spread", "spread argument is not in the subset");
            args.push(this.parseExpr());
          } else args.push(this.parseExpr());
          if (!this.match(",")) break;
        }
        this.expect(")");
        e = { kind: "call", callee: e, args };
      } else if (this.peek() === "!" && this.peek(1) !== "=") {
        this.pos++; // non-null assertion, erased
      } else if (this.peek() === "`") {
        // tagged template
        this.t2("tsx-rune/tagged-template", "tagged template literal is not in the subset");
        this.skipStringLike();
        e = { kind: "unsupported", construct: "tsx-rune/tagged-template", source: "tag``" };
      } else return e;
    }
  }

  /** arrow lookahead: (params) => / ident => ; returns params or null */
  tryArrowParams(): { name: string; type?: RuneType; default?: RuneExpr }[] | null {
    const save = this.pos;
    this.skipWs();
    const params: { name: string; type?: RuneType; default?: RuneExpr }[] = [];
    if (this.peek() === "(") {
      // scan to matching ) and check for =>
      const group = this.peekBalanced();
      const after = this.pos + group.length;
      const tail = this.src.slice(after).match(/^\s*(?::[^=]+?)?=>/);
      // a parenthesized expr followed by => is an arrow; but (a + b) => is
      // invalid TS anyway. Params must look like idents/types/defaults.
      if (!tail || /[+\-*/%<>&|!]/.test(group.replace(/=>/g, "")) && !group.includes(":")) {
        // still could be (e) => ... with no operators; handled below
        if (!tail) return null;
      }
      if (!tail) return null;
      this.pos++; // (
      while (!this.is(")") && !this.eof()) {
        if (this.match("...")) this.t2("tsx-rune/rest-params", "rest parameters are not in the subset");
        if (this.is("{") || this.is("[")) {
          this.t2("tsx-rune/destructured-param", "destructured parameter outside component props is not in the subset");
          this.skipBalanced();
          params.push({ name: "_destructured" });
        } else {
          const name = this.ident();
          this.match("?");
          let type: RuneType | undefined;
          if (this.match(":")) type = this.parseType();
          let def: RuneExpr | undefined;
          if (this.match("=")) def = this.parseExpr();
          if (name) params.push({ name, type, default: def });
        }
        if (!this.match(",")) break;
      }
      this.expect(")");
      if (this.match(":")) this.parseType(); // return annotation
      if (!this.match("=>")) { this.pos = save; return null; }
      return params;
    }
    const id = this.peekIdent();
    if (id) {
      const after = this.src.slice(this.pos).match(/^[A-Za-z_$][A-Za-z0-9_$]*\s*=>/);
      if (after) {
        this.ident(); this.match("=>");
        return [{ name: id }];
      }
    }
    this.pos = save;
    return null;
  }

  parseArrowBody(): RuneExpr | RuneStmt[] {
    this.skipWs();
    if (this.is("{")) return this.parseBlock();
    return this.parseExpr();
  }

  parsePrimary(): RuneExpr {
    this.skipWs();
    const c = this.peek();
    if (c === '"' || c === "'") return { kind: "string", value: this.stringLit() };
    if (c === "`") return this.parseTemplate();
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(this.peek(1)))) {
      const m = this.rest().match(/^(0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/)!;
      this.pos += m[0].length;
      return { kind: "number", value: Number(m[0].replace(/_/g, "")) };
    }
    if (c === "<" && /[A-Za-z>]/.test(this.peek(1))) {
      return { kind: "node", node: this.parseJsx() };
    }
    if (c === "(") {
      const arrow = this.tryArrowParams();
      if (arrow) return { kind: "arrow", params: arrow, body: this.parseArrowBody() };
      this.pos++;
      const e = this.parseExpr();
      this.expect(")");
      return e;
    }
    if (c === "[") {
      this.pos++;
      const items: { spread?: boolean; expr: RuneExpr }[] = [];
      while (!this.is("]") && !this.eof()) {
        if (this.match("...")) items.push({ spread: true, expr: this.parseExpr() });
        else items.push({ expr: this.parseExpr() });
        if (!this.match(",")) break;
      }
      this.expect("]");
      return { kind: "array", items };
    }
    if (c === "{") {
      // object literal: emitted as a struct literal when the expected
      // type is a declared interface, refused T2 otherwise (emit side).
      this.pos++;
      const entries: { name: string; value: RuneExpr }[] = [];
      while (!this.is("}") && !this.eof()) {
        if (this.match("...")) {
          this.t2("tsx-rune/spread", "object spread is not in the subset");
          this.parseExpr();
        } else {
          const name = this.peek() === '"' || this.peek() === "'"
            ? this.stringLit() : this.ident();
          if (this.match(":")) entries.push({ name, value: this.parseExpr() });
          else if (name) entries.push({ name, value: { kind: "name", name } });
        }
        if (!this.match(",")) break;
      }
      this.expect("}");
      return { kind: "object", entries };
    }
    const arrow = this.tryArrowParams();
    if (arrow) return { kind: "arrow", params: arrow, body: this.parseArrowBody() };
    const id = this.ident();
    if (!id) {
      const src = this.rest().slice(0, 30);
      this.t2("tsx-rune/parse", `cannot parse expression at offset ${this.pos}: ${JSON.stringify(src)}`);
      this.pos++;
      return { kind: "unsupported", construct: "tsx-rune/parse", source: src };
    }
    if (id === "true") return { kind: "boolean", value: true };
    if (id === "false") return { kind: "boolean", value: false };
    if (id === "null" || id === "undefined") return { kind: "null" };
    if (id === "new") {
      const what = this.ident();
      if (this.is("(")) this.skipBalanced();
      this.t2("tsx-rune/new", `"new ${what}(...)" is not in the subset`);
      return { kind: "unsupported", construct: "tsx-rune/new", source: `new ${what}` };
    }
    if (id === "function") {
      this.t2("tsx-rune/function-expr", "function expression is not in the subset; use an arrow function");
      if (this.peekIdent()) this.ident();
      if (this.is("(")) this.skipBalanced();
      if (this.is("{")) this.skipBalanced();
      return { kind: "unsupported", construct: "tsx-rune/function-expr", source: "function" };
    }
    return { kind: "name", name: id };
  }

  parseTemplate(): RuneExpr {
    // cursor at backtick
    this.pos++;
    const parts: (string | RuneExpr)[] = [];
    let lit = "";
    while (!this.eof()) {
      const c = this.peek();
      if (c === "`") { this.pos++; break; }
      if (c === "$" && this.peek(1) === "{") {
        if (lit) { parts.push(lit); lit = ""; }
        this.pos += 2;
        parts.push(this.parseExpr());
        this.expect("}");
        continue;
      }
      if (c === "\\") {
        this.pos++;
        const e = this.src[this.pos++] ?? "";
        lit += { n: "\n", t: "\t", r: "\r", "`": "`", "\\": "\\", "$": "$" }[e] ?? e;
        continue;
      }
      lit += c;
      this.pos++;
    }
    if (lit || !parts.length) parts.push(lit);
    return { kind: "template", parts };
  }

  // ----- statements (handler / local bodies) -----
  parseBlock(): RuneStmt[] {
    this.expect("{");
    const stmts: RuneStmt[] = [];
    while (!this.is("}") && !this.eof()) {
      const s = this.parseStmt();
      if (s) stmts.push(...(Array.isArray(s) ? s : [s]));
    }
    this.expect("}");
    return stmts;
  }

  parseStmt(): RuneStmt | RuneStmt[] | null {
    this.skipWs();
    if (this.match(";")) return null;
    if (this.is("{")) return this.parseBlock();
    const word = this.peekIdent();
    if (word === "const" || word === "let" || word === "var") {
      this.ident();
      if (this.is("{") || this.is("[")) {
        const src = this.skipBalanced();
        this.t2("tsx-rune/destructuring", `destructuring ${src.slice(0, 60)} in a handler body is not in the subset`);
        if (this.match("=")) this.parseExpr();
        this.match(";");
        return { kind: "unsupported", construct: "tsx-rune/destructuring", source: src };
      }
      const name = this.ident();
      let type: RuneType | undefined;
      if (this.match(":")) type = this.parseType();
      let init: RuneExpr | undefined;
      if (this.match("=")) init = this.parseExpr();
      this.match(";");
      return { kind: "let", name, type, mutable: word !== "const", init };
    }
    if (word === "if") {
      this.ident(); this.expect("(");
      const cond = this.parseExpr();
      this.expect(")");
      const then = this.asBlock();
      let els: RuneStmt[] | undefined;
      if (this.match("else")) {
        els = this.peekIdent() === "if"
          ? [this.parseStmt() as RuneStmt]
          : this.asBlock();
      }
      return { kind: "if", cond, then, else: els };
    }
    if (word === "for") {
      this.ident();
      this.match("await");
      this.expect("(");
      const decl = this.peekIdent();
      if (decl === "const" || decl === "let" || decl === "var") this.ident();
      const name = this.ident();
      if (this.match("of")) {
        const iter = this.parseExpr();
        this.expect(")");
        return { kind: "forOf", name, iter, body: this.asBlock() };
      }
      if (this.match("in")) {
        this.t2("tsx-rune/for-in", "for...in is not in the subset; use for...of");
        this.parseExpr(); this.expect(")"); this.asBlock();
        return { kind: "unsupported", construct: "tsx-rune/for-in", source: "for-in" };
      }
      // C-style: for (let i = 0; i < n; i++) — init already partly read
      let init: RuneStmt | undefined;
      let type: RuneType | undefined;
      if (this.match(":")) type = this.parseType();
      let initExpr: RuneExpr | undefined;
      if (this.match("=")) initExpr = this.parseExpr();
      init = { kind: "let", name, type, mutable: true, init: initExpr };
      this.expect(";");
      const cond = this.is(";") ? undefined : this.parseExpr();
      this.expect(";");
      let step: RuneStmt | undefined;
      if (!this.is(")")) {
        const stepExpr = this.parseExpr();
        this.skipWs();
        if (this.src.startsWith("++", this.pos) || this.src.startsWith("--", this.pos)) {
          const op = this.src.slice(this.pos, this.pos + 2);
          this.pos += 2;
          step = { kind: "assign", target: stepExpr,
            op: op === "++" ? "+=" : "-=", value: { kind: "number", value: 1 } };
        } else {
          let matched = false;
          for (const op of ["+=", "-=", "*=", "/=", "="]) {
            if (this.src.startsWith(op, this.pos)) {
              this.pos += op.length;
              step = { kind: "assign", target: stepExpr, op, value: this.parseExpr() };
              matched = true;
              break;
            }
          }
          if (!matched) step = { kind: "expr", expr: stepExpr };
        }
      }
      this.expect(")");
      return { kind: "forC", init, cond, step, body: this.asBlock() };
    }
    if (word === "return") {
      this.ident();
      this.skipWs();
      if (this.is(";") || this.is("}")) { this.match(";"); return { kind: "return" }; }
      const value = this.parseExpr();
      this.match(";");
      return { kind: "return", value };
    }
    if (word === "while") {
      this.ident(); this.expect("(");
      const cond = this.parseExpr();
      this.expect(")");
      return { kind: "while", cond, body: this.asBlock() };
    }
    if (word === "throw" || word === "do" || word === "switch" || word === "try") {
      this.t2(`tsx-rune/${word}`, `"${word}" statement is not in the subset`);
      // skip the construct roughly: to end of block or semicolon at depth 0
      this.skipStatement();
      return { kind: "unsupported", construct: `tsx-rune/${word}`, source: word };
    }
    if (word === "break" || word === "continue") {
      this.ident(); this.match(";");
      return { kind: word };
    }
    // expression / assignment statement
    const expr = this.parseExpr();
    this.skipWs();
    for (const op of ["+=", "-=", "*=", "/=", "%=", "="]) {
      if (this.src.startsWith(op, this.pos) && this.src[this.pos + op.length] !== "=" && this.src[this.pos + op.length] !== ">") {
        this.pos += op.length;
        const value = this.parseExpr();
        this.match(";");
        return { kind: "assign", target: expr, op, value };
      }
    }
    if (this.src.startsWith("++", this.pos) || this.src.startsWith("--", this.pos)) {
      const op = this.src.slice(this.pos, this.pos + 2);
      this.pos += 2;
      this.match(";");
      return { kind: "assign", target: expr, op: op === "++" ? "+=" : "-=",
        value: { kind: "number", value: 1 } };
    }
    this.match(";");
    return { kind: "expr", expr };
  }
  asBlock(): RuneStmt[] {
    this.skipWs();
    if (this.is("{")) return this.parseBlock();
    const s = this.parseStmt();
    return s ? (Array.isArray(s) ? s : [s]) : [];
  }
  skipStatement() {
    let depth = 0;
    while (!this.eof()) {
      const c = this.peek();
      if (c === '"' || c === "'" || c === "`") { this.skipStringLike(); continue; }
      if (c === "{" || c === "(" || c === "[") depth++;
      else if (c === "}" || c === ")" || c === "]") {
        if (!depth) return;
        depth--;
        this.pos++;
        if (!depth && c === "}") {
          // catch/finally/else may follow; keep skipping those clauses
          const w = this.peekIdent();
          if (w === "catch" || w === "finally" || w === "else") continue;
          return;
        }
        continue;
      } else if (c === ";" && !depth) { this.pos++; return; }
      this.pos++;
    }
  }

  // ----- JSX -----
  parseJsx(): RuneNode {
    this.skipWs();
    this.expect("<");
    if (this.match(">")) {
      const children = this.parseJsxChildren("");
      return { kind: "fragment", children };
    }
    const tag = this.ident();
    let fullTag = tag;
    while (this.match(".")) fullTag += "." + this.ident();
    const attrs: RuneAttr[] = [];
    const events: { name: string; handler: RuneExpr }[] = [];
    let key: RuneExpr | undefined;
    let className = "";
    let classExpr: RuneExpr | undefined;
    let inlineStyle: RuneStyleDecl[] = [];
    let selfClosing = false;
    for (;;) {
      this.skipWs();
      if (this.match("/>")) { selfClosing = true; break; }
      if (this.match(">")) break;
      if (this.eof()) break;
      if (this.match("{")) {
        this.match("...");
        this.t2("tsx-rune/spread-attr", `spread attribute on <${fullTag}> is not in the subset`);
        this.parseExpr();
        this.expect("}");
        continue;
      }
      // attribute name: ident with - and : and data-/aria-
      const m = this.rest().match(/^[A-Za-z_][A-Za-z0-9_:\-]*/);
      if (!m) { this.pos++; continue; }
      const attrName = m[0];
      this.pos += attrName.length;
      let value: RuneExpr | true = true;
      if (this.match("=")) {
        this.skipWs();
        if (this.peek() === '"' || this.peek() === "'") {
          value = { kind: "string", value: this.stringLit() };
        } else if (this.match("{")) {
          if (attrName === "style" && this.is("{")) {
            inlineStyle = this.parseStyleObject();
            this.expect("}");
            continue;
          }
          value = this.parseExpr();
          this.expect("}");
        } else {
          value = { kind: "string", value: this.ident() };
        }
      }
      if (attrName === "key") { if (value !== true) key = value; continue; }
      if (attrName === "ref") {
        this.t2("tsx-rune/ref-attr", `ref attribute on <${fullTag}> is not in the subset (no DOM node access)`);
        continue;
      }
      if (attrName === "dangerouslySetInnerHTML") {
        this.t2("tsx-rune/dangerously-set-inner-html", "dangerouslySetInnerHTML is not in the subset");
        continue;
      }
      if (/^on[A-Z]/.test(attrName)) {
        if (value === true) {
          this.t2("tsx-rune/event-handler", `${attrName} without a handler expression`);
        } else events.push({ name: attrName, handler: value });
        continue;
      }
      if (attrName === "className" || attrName === "class") {
        if (value !== true && value.kind === "string") className = value.value;
        else if (value !== true) classExpr = value;
        continue;
      }
      attrs.push({ name: attrName, value });
    }
    const children = selfClosing ? [] : this.parseJsxChildren(fullTag);
    const isComponent = /^[A-Z]/.test(fullTag) || fullTag.includes(".");
    if (isComponent) {
      if (className || classExpr || inlineStyle.length)
        this.t1("tsx-rune/component-class", `className/style on component <${fullTag}> is passed as a prop only if the component declares it; styling a child component from the parent is not modelled`);
      const props = [...attrs];
      if (classExpr) props.push({ name: "className", value: classExpr });
      else if (className) props.push({ name: "className", value: { kind: "string", value: className } });
      return { kind: "component", name: fullTag, props, events, key, children };
    }
    const tw = tailwindStyle(className);
    if (tw.unknown.length)
      this.t1("tsx-rune/tailwind-unknown",
        `Tailwind classes outside the subset, preserved verbatim in className: ${tw.unknown.join(" ")}`);
    if (classExpr)
      this.t1("tsx-rune/tailwind-dynamic",
        "dynamic className expression: no static Tailwind resolution; the expression is carried as class_name");
    return {
      kind: "element", tag: fullTag, attrs, className, classExpr,
      style: tw.style, variantStyle: tw.variantStyle,
      unknownClasses: tw.unknown, inlineStyle, events, key, children,
    };
  }

  parseStyleObject(): RuneStyleDecl[] {
    const decls: RuneStyleDecl[] = [];
    this.expect("{");
    while (!this.is("}") && !this.eof()) {
      this.skipWs();
      const name = this.peek() === '"' || this.peek() === "'"
        ? this.stringLit() : this.ident();
      this.expect(":");
      this.skipWs();
      let value: string;
      if (this.peek() === '"' || this.peek() === "'") value = this.stringLit();
      else {
        const e = this.parseExpr();
        if (e.kind === "number") value = `${e.value}px`;
        else {
          this.t2("tsx-rune/style-expr", `inline style value for "${name}" must be a string or number literal in the subset`);
          value = "";
        }
      }
      const property = name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
      if (value) decls.push({ property, value });
      if (!this.match(",")) break;
    }
    this.expect("}");
    return decls;
  }

  parseJsxChildren(tag: string): RuneNode[] {
    const children: RuneNode[] = [];
    for (;;) {
      if (this.eof()) {
        this.t2("tsx-rune/parse", `unclosed JSX element <${tag}>`);
        return children;
      }
      if (this.src.startsWith("</", this.pos)) {
        this.pos += 2;
        this.skipWs();
        if (this.peek() !== ">") { this.ident(); while (this.match(".")) this.ident(); }
        this.expect(">");
        return children;
      }
      if (this.peek() === "<" && /[A-Za-z>]/.test(this.peek(1))) {
        children.push(this.parseJsx());
        continue;
      }
      if (this.peek() === "{") {
        this.pos++;
        this.skipWs();
        if (this.src.startsWith("/*", this.pos)) {
          const end = this.src.indexOf("*/", this.pos);
          this.pos = end < 0 ? this.src.length : end + 2;
          this.expect("}");
          continue;
        }
        const expr = this.parseExpr();
        this.expect("}");
        children.push(this.jsxChildExpr(expr));
        continue;
      }
      // raw text until < or {
      const start = this.pos;
      while (!this.eof() && this.peek() !== "<" && this.peek() !== "{") this.pos++;
      const raw = this.src.slice(start, this.pos);
      // JSX whitespace rule: lines trimmed, joined with one space
      const text = raw.split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
      if (text) children.push({ kind: "text", text: decodeEntities(text) });
    }
  }

  /** {cond && <X/>}, {cond ? <A/> : <B/>}, {xs.map(x => <li/>)}, {expr} */
  jsxChildExpr(expr: RuneExpr): RuneNode {
    if (expr.kind === "node") return expr.node;
    if (expr.kind === "binary" && expr.op === "&&" && expr.right.kind === "node")
      return { kind: "conditional", cond: expr.left, then: expr.right.node };
    if (expr.kind === "ternary" &&
        (expr.then.kind === "node" || expr.then.kind === "null") &&
        (expr.else.kind === "node" || expr.else.kind === "null")) {
      const then: RuneNode = expr.then.kind === "node" ? expr.then.node : { kind: "fragment", children: [] };
      const els: RuneNode | undefined = expr.else.kind === "node" ? expr.else.node : undefined;
      return { kind: "conditional", cond: expr.cond, then, else: els };
    }
    if (expr.kind === "call" && expr.callee.kind === "member" &&
        expr.callee.name === "map" && expr.args.length === 1 &&
        expr.args[0]!.kind === "arrow") {
      const arrow = expr.args[0]!;
      const body = arrow.body;
      let node: RuneNode | undefined;
      if (!Array.isArray(body) && body.kind === "node") node = body.node;
      if (Array.isArray(body)) {
        const ret = body.find((s) => s.kind === "return");
        if (ret?.kind === "return" && ret.value?.kind === "node") node = ret.value.node;
        if (body.length > 1)
          this.t2("tsx-rune/list-body", "statements before return in a .map() render callback are not in the subset");
      }
      if (node) {
        const key = (node.kind === "element" || node.kind === "component") ? node.key : undefined;
        return { kind: "list", items: expr.callee.object,
          item: arrow.params[0]?.name ?? "item",
          index: arrow.params[1]?.name, key, body: node };
      }
    }
    return { kind: "expr", expr };
  }

  // ----- top level -----
  parseModule(): ParsedTsx {
    while (!this.eof()) {
      this.skipWs();
      if (this.eof()) break;
      if (this.match(";")) continue;
      const start = this.pos;
      let exported = false;
      let isDefault = false;
      if (this.match("export")) {
        exported = true;
        if (this.match("default")) isDefault = true;
        if (this.is("{")) { // export { A, B } / export { A } from "..."
          this.skipBalanced();
          if (this.match("from")) this.stringLit();
          this.match(";");
          this.t1("tsx-rune/reexport", "re-export list ignored; declarations keep their own export flags");
          continue;
        }
        if (this.match("*")) {
          this.match("from"); this.stringLit(); this.match(";");
          this.t2("tsx-rune/reexport-star", "export * is not in the subset");
          continue;
        }
      }
      const word = this.peekIdent();
      if (word === "import" && !exported) { this.parseImport(); continue; }
      if (word === "interface" || (word === "type" && this.looksLikeTypeDecl())) {
        this.parseInterfaceDecl();
        continue;
      }
      if (word === "class" || word === "abstract" || word === "enum" || word === "namespace" || word === "declare") {
        this.t2(`tsx-rune/${word}`, `top-level "${word}" is not in the subset (function components and pure functions only)`);
        this.skipStatement();
        continue;
      }
      if (word === "async") {
        this.t2("tsx-rune/async", "async function/component is not in the subset");
        this.skipStatement();
        continue;
      }
      if (word === "function") {
        this.parseFunctionDecl(start, exported, isDefault);
        continue;
      }
      if (word === "const" || word === "let" || word === "var") {
        this.parseConstDecl(start, exported, isDefault);
        continue;
      }
      if (isDefault && word) {
        // export default Name;
        const name = this.ident();
        this.match(";");
        const comp = this.components.find((c) => c.name === name);
        if (comp) { comp.isDefault = true; comp.exported = true; }
        else this.t1("tsx-rune/default-export", `default export of "${name}" does not name a component in this file`);
        continue;
      }
      this.t2("tsx-rune/top-level", `unsupported top-level construct at offset ${this.pos}: ${JSON.stringify(this.rest().slice(0, 40))}`);
      this.skipStatement();
    }
    return {
      components: this.components, interfaces: this.interfaces,
      pureFunctions: this.pureFunctions, moduleConsts: this.moduleConsts,
      imports: this.imports, losses: this.losses,
    };
  }

  looksLikeTypeDecl(): boolean {
    return /^type\s+[A-Za-z_$][A-Za-z0-9_$]*\s*(<[^>]*>)?\s*=/.test(this.rest());
  }

  parseImport() {
    this.ident(); // import
    this.skipWs();
    if (this.peek() === '"' || this.peek() === "'") {
      const mod = this.stringLit();
      this.match(";");
      this.t1("tsx-rune/side-effect-import", `side-effect import "${mod}" dropped (styles/assets are not modelled)`);
      return;
    }
    this.match("type");
    const names: { local: string; imported: string }[] = [];
    if (this.is("{")) {
      this.pos++;
      while (!this.is("}") && !this.eof()) {
        this.match("type");
        const imported = this.ident();
        let local = imported;
        if (this.match("as")) local = this.ident();
        if (imported) names.push({ local, imported });
        if (!this.match(",")) break;
      }
      this.expect("}");
    } else if (this.match("*")) {
      this.match("as");
      const local = this.ident();
      names.push({ local, imported: "*" });
    } else {
      const local = this.ident();
      if (local) names.push({ local, imported: "default" });
      if (this.match(",")) {
        if (this.is("{")) {
          this.pos++;
          while (!this.is("}") && !this.eof()) {
            this.match("type");
            const imported = this.ident();
            let l = imported;
            if (this.match("as")) l = this.ident();
            if (imported) names.push({ local: l, imported });
            if (!this.match(",")) break;
          }
          this.expect("}");
        }
      }
    }
    this.match("from");
    const mod = this.stringLit();
    this.match(";");
    for (const n of names) {
      this.imports.set(n.local, mod);
      if (mod === "react") this.reactNames.add(n.local);
    }
    if (mod.endsWith(".css"))
      this.t1("tsx-rune/css-import", `CSS import "${mod}" dropped; Tailwind classes and inline styles carry the styling in the subset`);
  }

  parseInterfaceDecl() {
    const word = this.ident(); // interface | type
    const name = this.ident();
    if (this.is("<")) {
      this.skipAngle();
      this.t2("tsx-rune/generic-interface", `generic interface "${name}<...>" is not in the subset`);
    }
    if (word === "interface") {
      if (this.match("extends")) {
        const base = this.ident();
        this.t2("tsx-rune/interface-extends", `interface "${name}" extends "${base}": inheritance is not in the subset; inline the fields`);
      }
      const fields = this.parseFields();
      this.interfaces.push({ name, fields });
    } else {
      this.expect("=");
      this.skipWs();
      if (this.is("{")) {
        this.interfaces.push({ name, fields: this.parseFields() });
      } else {
        // type alias to a RuneType: record as single-field-free alias via
        // a synthetic interface is wrong; store type for resolution.
        const t = this.parseType();
        this.typeAliases.set(name, t);
      }
      this.match(";");
    }
  }
  typeAliases = new Map<string, RuneType>();

  /** params of a component: (), (props: Props), ({a, b = 1}: Props), ({a}: {a: string}) */
  parseComponentParams(): { props: RuneProp[]; propsName?: string } {
    this.expect("(");
    this.skipWs();
    if (this.match(")")) return { props: [] };
    if (this.is("{")) {
      // destructured
      const destructure: { name: string; alias?: string; default?: RuneExpr }[] = [];
      this.pos++;
      while (!this.is("}") && !this.eof()) {
        if (this.match("...")) {
          const rest = this.ident();
          this.t2("tsx-rune/rest-props", `rest props "...${rest}" are not in the subset; name each prop`);
          break;
        }
        const name = this.ident();
        let alias: string | undefined;
        if (this.match(":")) alias = this.ident();
        let def: RuneExpr | undefined;
        if (this.match("=")) def = this.parseExpr();
        if (name) destructure.push({ name, alias, default: def });
        if (!this.match(",")) break;
      }
      this.expect("}");
      let fields: { name: string; type: RuneType; optional: boolean }[] = [];
      if (this.match(":")) {
        this.skipWs();
        if (this.is("{")) fields = this.parseFields();
        else {
          const t = this.parseType();
          if (t.kind === "named") {
            const iface = this.interfaces.find((i) => i.name === t.name);
            if (iface) fields = iface.fields;
            else this.t2("tsx-rune/props-type", `props type "${t.name}" is not an interface declared in this file`);
          }
        }
      }
      this.expect(")");
      const props: RuneProp[] = destructure.map((d) => {
        const f = fields.find((x) => x.name === d.name);
        if (!f && fields.length)
          this.t2("tsx-rune/props-type", `destructured prop "${d.name}" is not in the props type`);
        return { name: d.alias ?? d.name, type: f?.type ?? RT.string,
          optional: f?.optional ?? !!d.default, default: d.default };
      });
      // props declared in the type but not destructured are still props
      for (const f of fields)
        if (!props.some((p) => p.name === f.name) && !destructure.some((d) => d.name === f.name))
          props.push({ name: f.name, type: f.type, optional: f.optional });
      return { props };
    }
    const propsName = this.ident();
    let props: RuneProp[] = [];
    if (this.match(":")) {
      this.skipWs();
      if (this.is("{")) {
        props = this.parseFields().map((f) => ({ ...f }));
      } else {
        const t = this.parseType();
        if (t.kind === "named") {
          const iface = this.interfaces.find((i) => i.name === t.name);
          if (iface) props = iface.fields.map((f) => ({ ...f }));
          else this.t2("tsx-rune/props-type", `props type "${t.name}" is not an interface declared in this file`);
        } else {
          this.t2("tsx-rune/props-type", "component props must be an interface declared in this file or an inline object type");
        }
      }
    } else if (propsName) {
      this.t2("tsx-rune/props-type", `component parameter "${propsName}" has no props type annotation`);
    }
    this.expect(")");
    return { props, propsName: propsName || undefined };
  }

  parseFunctionDecl(start: number, exported: boolean, isDefault: boolean) {
    this.ident(); // function
    this.match("*");
    const name = this.ident();
    if (this.is("<")) {
      this.skipAngle();
      this.t2("tsx-rune/generic-fn", `generic function "${name}<...>" is not in the subset`);
    }
    // Decide component vs pure by scanning the body slice.
    const paramsStart = this.pos;
    const paramsGroup = this.peekBalanced();
    let afterParams = this.pos + paramsGroup.length;
    const retMatch = this.src.slice(afterParams).match(/^\s*:\s*[^{]+/);
    if (retMatch) afterParams += retMatch[0].length;
    const bodyStart = this.src.indexOf("{", afterParams);
    const savedPos = this.pos;
    this.pos = bodyStart < 0 ? this.src.length : bodyStart;
    const bodySrc = bodyStart < 0 ? "" : this.peekBalanced();
    this.pos = savedPos;
    const isComponent = /^[A-Z]/.test(name) &&
      (/\breturn\s*\(?\s*</.test(bodySrc) || /\buse(State|Ref|Memo|Callback|Effect)\b/.test(bodySrc));
    if (isComponent) {
      const { props, propsName } = this.parseComponentParams();
      if (this.match(":")) this.parseType(); // return annotation, ignored
      const comp = this.parseComponentBody(name, props, propsName, exported, isDefault);
      this.components.push(comp);
      return;
    }
    // pure function: parse params/return/body with the same grammar as
    // handlers, so one typed emitter handles both.
    void paramsStart; void paramsGroup;
    const params = this.parsePureParams();
    let ret: RuneType | undefined;
    if (this.match(":")) ret = this.parseType();
    this.checkPure(name, bodySrc);
    const body = this.is("{") ? this.parseBlock() : [];
    this.pureFunctions.push({ name, exported, params, ret, body });
    void start;
  }

  parsePureParams(): { name: string; type?: RuneType }[] {
    this.expect("(");
    const params: { name: string; type?: RuneType }[] = [];
    while (!this.is(")") && !this.eof()) {
      if (this.match("..."))
        this.t2("tsx-rune/rest-params", "rest parameters are not in the subset");
      if (this.is("{") || this.is("[")) {
        this.t2("tsx-rune/destructured-param", "destructured parameter is not in the subset");
        this.skipBalanced();
        if (this.match(":")) this.parseType();
        params.push({ name: "_destructured" });
      } else {
        const name = this.ident();
        this.match("?");
        let type: RuneType | undefined;
        if (this.match(":")) type = this.parseType();
        else if (name)
          this.t2("tsx-rune/param-type", `parameter "${name}" has no type annotation; pure functions need typed parameters to emit Rust`);
        if (this.match("=")) {
          this.t2("tsx-rune/default-param", `default value for parameter "${name}" is not in the subset`);
          this.parseExpr();
        }
        if (name) params.push({ name, type });
      }
      if (!this.match(",")) break;
    }
    this.expect(")");
    return params;
  }

  checkPure(name: string, bodySrc: string) {
    for (const bad of IMPURE) {
      if (bodySrc.includes(bad))
        this.t2("tsx-rune/impure-fn",
          `function "${name}" uses "${bad.trim()}": not a pure function, and side effects are not in the subset (register a Rust binding for imported helpers, or move the effect into a handler)`);
    }
  }

  parseConstDecl(start: number, exported: boolean, isDefault: boolean) {
    this.ident(); // const/let/var
    const name = this.ident();
    let annotation: RuneType | undefined;
    // React.FC<Props> annotation
    this.skipWs();
    if (this.peek() === ":") {
      const save = this.pos;
      this.pos++;
      const tname = this.ident();
      if ((tname === "React" || tname === "FC" || tname === "FunctionComponent")) {
        if (tname === "React") { this.match("."); this.ident(); }
        let props: RuneProp[] = [];
        if (this.match("<")) {
          this.skipWs();
          if (this.is("{")) props = this.parseFields().map((f) => ({ ...f }));
          else {
            const t = this.parseType();
            if (t.kind === "named") {
              const iface = this.interfaces.find((i) => i.name === t.name);
              if (iface) props = iface.fields.map((f) => ({ ...f }));
              else this.t2("tsx-rune/props-type", `props type "${t.name}" is not an interface declared in this file`);
            }
          }
          this.expect(">");
        }
        this.expect("=");
        this.skipWs();
        // arrow with destructured or props param; props already known
        const arrowParams = this.tryArrowParams();
        void arrowParams;
        const comp = this.parseComponentBody(name, props, undefined, exported, isDefault, true);
        this.components.push(comp);
        this.match(";");
        return;
      }
      this.pos = save;
      this.match(":");
      annotation = this.parseType();
    }
    if (!this.match("=")) {
      this.t2("tsx-rune/top-level", `top-level declaration "${name}" without initializer is not in the subset`);
      this.match(";");
      return;
    }
    this.skipWs();
    const arrowSave = this.pos;
    if (/^[A-Z]/.test(name) && this.is("(") && /^\(\s*\{/.test(this.rest())) {
      const { props, propsName } = this.parseComponentParams();
      if (this.match(":")) this.parseType();
      this.expect("=>");
      const comp = this.parseComponentBody(name, props, propsName, exported, isDefault, true);
      this.components.push(comp);
      this.match(";");
      return;
    }
    const arrowParams = this.tryArrowParams();
    if (arrowParams) {
      this.skipWs();
      const bodyIsBlock = this.is("{");
      const bodySrc = bodyIsBlock ? this.peekBalanced() : this.rest().slice(0, 200);
      const isComponent = /^[A-Z]/.test(name) &&
        (bodyIsBlock
          ? /\breturn\s*\(?\s*</.test(bodySrc) || /\buse(State|Ref|Memo|Callback|Effect)\b/.test(bodySrc)
          : this.peek() === "<");
      if (isComponent) {
        // re-parse params as component props: arrowParams already consumed
        // destructuring was refused there, so handle the common shapes:
        // () =>, (props) => with annotation on the const, ({...}) refused.
        const props: RuneProp[] = [];
        let propsName: string | undefined;
        if (arrowParams.length === 1 && arrowParams[0]!.name !== "_destructured") {
          propsName = arrowParams[0]!.name;
          const t = arrowParams[0]!.type;
          if (t?.kind === "named") {
            const iface = this.interfaces.find((i) => i.name === t.name);
            if (iface) props.push(...iface.fields.map((f) => ({ ...f })));
            else this.t2("tsx-rune/props-type", `props type "${t.name}" is not an interface declared in this file`);
          } else if (!t) {
            this.t2("tsx-rune/props-type", `component parameter "${propsName}" has no props type annotation`);
          }
        } else if (arrowParams.length > 1) {
          this.t2("tsx-rune/component-params", `component "${name}" takes ${arrowParams.length} parameters; components take one props parameter`);
        }
        const comp = this.parseComponentBody(name, props, propsName, exported, isDefault, true);
        this.components.push(comp);
        this.match(";");
        return;
      }
      // pure arrow function
      void arrowSave; void start;
      for (const p of arrowParams)
        if (!p.type)
          this.t2("tsx-rune/param-type", `parameter "${p.name}" of "${name}" has no type annotation; pure functions need typed parameters to emit Rust`);
      const bodyRaw = this.parseArrowBody();
      this.match(";");
      const body: RuneStmt[] = Array.isArray(bodyRaw) ? bodyRaw
        : [{ kind: "return", value: bodyRaw }];
      this.checkPure(name, JSON.stringify(body));
      const params = arrowParams.map((p) => ({ name: p.name, type: p.type }));
      const ret = annotation?.kind === "fn" ? annotation.ret : annotation;
      this.pureFunctions.push({ name, exported, params, ret, body });
      return;
    }
    // module const: literal / array / template only
    const valueStart = this.pos;
    const expr = this.parseExpr();
    this.match(";");
    const source = this.src.slice(start, this.pos);
    if (expr.kind === "number" || expr.kind === "string" || expr.kind === "boolean" ||
        expr.kind === "array" || expr.kind === "template" ||
        (expr.kind === "unary" && expr.expr.kind === "number")) {
      const type = annotation ?? inferLiteralType(expr);
      this.moduleConsts.push({ name, type, init: expr });
      void source;
    } else {
      this.t2("tsx-rune/module-const",
        `module-level "${name}" initializer ${JSON.stringify(this.src.slice(valueStart, valueStart + 40))} is not a literal in the subset`);
    }
  }

  consumeStatement() {
    let depth = 0;
    while (!this.eof()) {
      const c = this.peek();
      if (c === '"' || c === "'" || c === "`") { this.skipStringLike(); continue; }
      if (this.rest().startsWith("//") || this.rest().startsWith("/*")) { this.skipWs(); continue; }
      if (c === "{" || c === "(" || c === "[") depth++;
      else if (c === "}" || c === ")" || c === "]") {
        if (!depth) return;
        depth--;
        this.pos++;
        if (!depth && c === "}") { this.match(";"); return; }
        continue;
      } else if (c === ";" && !depth) { this.pos++; return; }
      else if (c === "\n" && !depth) {
        // ASI: stop if next line starts a new top-level decl
        const tail = this.src.slice(this.pos + 1);
        if (/^\s*(export|import|function|const|let|var|interface|type|class)\b/.test(tail)) {
          this.pos++;
          return;
        }
      }
      this.pos++;
    }
  }

  /** Component body. Cursor at "{" (block) or at JSX/expr for arrow form
   *  when `arrow` is true. */
  parseComponentBody(name: string, props: RuneProp[], propsName: string | undefined,
                     exported: boolean, isDefault: boolean, arrow = false): RuneComponent {
    const state: RuneState[] = [];
    const derived: RuneComponent["derived"] = [];
    const handlers: RuneHandler[] = [];
    let view: RuneNode | undefined;
    const earlyReturns: { cond: RuneExpr; node: RuneNode }[] = [];

    const finish = (): RuneComponent => {
      if (!view) {
        this.t2("tsx-rune/no-view", `component "${name}" never returns JSX`);
        view = { kind: "fragment", children: [] };
      }
      for (const er of earlyReturns.reverse())
        view = { kind: "conditional", cond: er.cond, then: er.node, else: view };
      return { name, exported, isDefault, props, propsName, state, derived, handlers, view };
    };

    this.skipWs();
    if (arrow && !this.is("{")) {
      // expression-bodied component: () => <div/>
      const expr = this.parseExpr();
      view = expr.kind === "node" ? expr.node : this.jsxChildExpr(expr);
      return finish();
    }
    this.expect("{");
    while (!this.is("}") && !this.eof()) {
      this.skipWs();
      if (this.match(";")) continue;
      const word = this.peekIdent();
      if (word === "return") {
        this.ident();
        this.skipWs();
        if (this.match(";") || this.is("}")) {
          view = { kind: "fragment", children: [] };
          continue;
        }
        const expr = this.parseExpr();
        this.match(";");
        view = expr.kind === "node" ? expr.node
          : expr.kind === "null" ? { kind: "fragment", children: [] }
          : this.jsxChildExpr(expr);
        continue;
      }
      if (word === "if") {
        // early return: if (cond) return <.../>;
        const save = this.pos;
        this.ident(); this.expect("(");
        const cond = this.parseExpr();
        this.expect(")");
        this.skipWs();
        const braced = this.is("{");
        if (braced) this.pos++;
        if (this.peekIdent() === "return") {
          this.ident();
          const expr = this.parseExpr();
          this.match(";");
          if (braced) this.expect("}");
          earlyReturns.push({ cond,
            node: expr.kind === "node" ? expr.node : this.jsxChildExpr(expr) });
          continue;
        }
        this.pos = save;
        this.t2("tsx-rune/component-if", `if statement in component "${name}" body is not in the subset (only early return); move it into JSX as {cond && ...} or a handler`);
        this.skipStatement();
        continue;
      }
      if (word === "const" || word === "let" || word === "var") {
        this.parseComponentDecl(name, props, propsName, state, derived, handlers);
        continue;
      }
      if (word === "function") {
        this.ident();
        const hname = this.ident();
        const params = this.parseHandlerParams();
        if (this.match(":")) this.parseType();
        const body = this.parseBlock();
        handlers.push({ name: hname, params, body });
        continue;
      }
      // anything else at component top level is a side effect / unsupported
      const src = this.rest().slice(0, 50);
      this.t2("tsx-rune/component-statement",
        `statement in component "${name}" body is not in the subset: ${JSON.stringify(src)}`);
      this.skipStatement();
    }
    this.expect("}");
    return finish();
  }

  parseHandlerParams(): { name: string; type?: RuneType }[] {
    this.expect("(");
    const params: { name: string; type?: RuneType }[] = [];
    while (!this.is(")") && !this.eof()) {
      const name = this.ident();
      this.match("?");
      let type: RuneType | undefined;
      if (this.match(":")) {
        // event types: React.MouseEvent, ChangeEvent<HTMLInputElement>, etc.
        const save = this.pos;
        const tname = this.ident();
        if (tname === "React") { this.match("."); this.ident(); if (this.is("<")) this.skipAngle(); type = undefined; }
        else if (/Event$/.test(tname)) { if (this.is("<")) this.skipAngle(); type = undefined; }
        else { this.pos = save; type = this.parseType(); }
      }
      if (this.match("=")) this.parseExpr();
      if (name) params.push({ name, type });
      if (!this.match(",")) break;
    }
    this.expect(")");
    return params;
  }

  parseComponentDecl(compName: string, props: RuneProp[], propsName: string | undefined,
                     state: RuneState[], derived: RuneComponent["derived"],
                     handlers: RuneHandler[]) {
    this.ident(); // const/let/var
    this.skipWs();
    // const { a, b } = props;
    if (this.is("{")) {
      const fields: string[] = [];
      this.pos++;
      while (!this.is("}") && !this.eof()) {
        const n = this.ident();
        if (this.match(":")) this.ident();
        if (this.match("=")) this.parseExpr();
        if (n) fields.push(n);
        if (!this.match(",")) break;
      }
      this.expect("}");
      this.expect("=");
      const src = this.ident();
      this.match(";");
      if (src !== propsName)
        this.t2("tsx-rune/destructuring", `destructuring from "${src}" in component "${compName}" is not in the subset (only from props)`);
      void fields; // props already carry these names
      return;
    }
    // const [value, setValue] = useState(init);
    if (this.is("[")) {
      this.pos++;
      const valueName = this.ident();
      this.match(",");
      const setterName = this.ident();
      this.expect("]");
      this.expect("=");
      const hook = this.parseHookCall();
      this.match(";");
      if (hook?.name === "useState") {
        state.push({ name: valueName, setter: setterName,
          type: hook.typeArg ?? (isLiteralInit(hook.args[0]) ? inferLiteralType(hook.args[0]) : undefined),
          init: hook.args[0] ?? { kind: "null" } });
      } else if (hook) {
        this.t2(`tsx-rune/${hook.name}`, `${hook.name} is not in the subset (hooks state is useState/useRef/useMemo/useCallback)`);
      }
      return;
    }
    const name = this.ident();
    let annotation: RuneType | undefined;
    if (this.match(":")) annotation = this.parseType();
    if (!this.match("=")) {
      this.t2("tsx-rune/component-decl", `declaration "${name}" without initializer in component "${compName}"`);
      this.match(";");
      return;
    }
    this.skipWs();
    // hook call?
    const hookSave = this.pos;
    const hook = this.tryHookCall();
    if (hook) {
      this.match(";");
      if (hook.name === "useRef") {
        const init = hook.args[0] ?? { kind: "null" as const };
        if (hook.typeArg?.kind === "named" && /Element|HTMLElement/.test(hook.typeArg.name)) {
          this.t2("tsx-rune/dom-ref", `useRef<${hook.typeArg.name}> is a DOM node ref: not in the subset`);
        }
        state.push({ name, setter: "", type: hook.typeArg ?? (isLiteralInit(init) ? inferLiteralType(init) : undefined), init, ref: true });
      } else if (hook.name === "useMemo") {
        const fn = hook.args[0];
        if (fn?.kind === "arrow") {
          const init = Array.isArray(fn.body)
            ? (fn.body.find((s) => s.kind === "return") as { value?: RuneExpr } | undefined)?.value
            : fn.body;
          if (init) derived.push({ name, type: annotation, init });
          else this.t2("tsx-rune/useMemo", "useMemo callback must return a value");
          if (Array.isArray(fn.body) && fn.body.length > 1)
            this.t2("tsx-rune/useMemo", "statements before return in useMemo callback are not in the subset");
        } else this.t2("tsx-rune/useMemo", "useMemo first argument must be an arrow function");
        this.t1("tsx-rune/useMemo-deps", "useMemo dependency array ignored: the value is recomputed on every render (same result for a pure computation, no memoization)");
      } else if (hook.name === "useCallback") {
        const fn = hook.args[0];
        if (fn?.kind === "arrow") {
          handlers.push({ name, params: fn.params,
            body: Array.isArray(fn.body) ? fn.body
              : [{ kind: "expr", expr: fn.body }], memoized: true });
        } else this.t2("tsx-rune/useCallback", "useCallback first argument must be an arrow function");
        this.t1("tsx-rune/useCallback-deps", "useCallback dependency array ignored: the handler is a plain method");
      } else if (HOOKS_KNOWN_UNSUPPORTED.has(hook.name) || /^use[A-Z]/.test(hook.name)) {
        this.t2(`tsx-rune/${hook.name}`, `${hook.name} is not in the subset (hooks state is useState/useRef/useMemo/useCallback)`);
      }
      return;
    }
    this.pos = hookSave;
    // handler arrow?
    const arrowParams = this.tryArrowParams();
    if (arrowParams) {
      const body = this.parseArrowBody();
      this.match(";");
      handlers.push({ name, params: arrowParams,
        body: Array.isArray(body) ? body : [{ kind: "expr", expr: body }] });
      return;
    }
    const init = this.parseExpr();
    this.match(";");
    derived.push({ name, type: annotation, init });
    void props;
  }

  /** useState<T>(...) / React.useState(...) at cursor; null if not a hook call */
  tryHookCall(): { name: string; typeArg?: RuneType; args: RuneExpr[] } | null {
    const save = this.pos;
    let name = this.ident();
    if (name === "React" && this.match(".")) name = this.ident();
    if (!/^use[A-Z]/.test(name) && name !== "use") { this.pos = save; return null; }
    return this.finishHookCall(name);
  }
  parseHookCall(): { name: string; typeArg?: RuneType; args: RuneExpr[] } | null {
    let name = this.ident();
    if (name === "React" && this.match(".")) name = this.ident();
    if (!name) return null;
    return this.finishHookCall(name);
  }
  finishHookCall(name: string): { name: string; typeArg?: RuneType; args: RuneExpr[] } {
    let typeArg: RuneType | undefined;
    if (this.is("<")) {
      this.pos++;
      typeArg = this.parseType();
      this.expect(">");
    }
    const args: RuneExpr[] = [];
    if (this.match("(")) {
      while (!this.is(")") && !this.eof()) {
        args.push(this.parseExpr());
        if (!this.match(",")) break;
      }
      this.expect(")");
    }
    return { name, typeArg, args };
  }
}

function isLiteralInit(e: RuneExpr | undefined): boolean {
  return !!e && ["number", "string", "boolean", "array", "template", "null"].includes(e.kind) ||
    (e?.kind === "unary" && e.expr.kind === "number");
}
function inferLiteralType(e: RuneExpr | undefined): RuneType {
  if (!e) return RT.string;
  switch (e.kind) {
    case "number": return RT.number;
    case "string": case "template": return RT.string;
    case "boolean": return RT.boolean;
    case "array": return RT.array(e.items.length ? inferLiteralType(e.items[0]!.expr) : RT.string);
    case "unary": return inferLiteralType(e.expr);
    case "null": return RT.option(RT.string);
    default: return RT.string;
  }
}

function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, "\u00a0");
}

export function parseTsx(source: string): ParsedTsx {
  return new TsxParser(source).parseModule();
}
