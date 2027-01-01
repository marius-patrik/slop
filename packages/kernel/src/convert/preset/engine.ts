// Generic preset engine: canonical IR -> target source, driven entirely by
// a declarative LanguagePreset (preset.ts). One engine for every target;
// presets are data an LSP bootstrap can derive. Constructs a preset cannot
// express become named losses, never silent drops.

import type { Expr, Loss, Module, Param, Pattern, Stmt } from "../ir.ts";
import { fill, type LanguagePreset } from "./preset.ts";

export type EmitResult = { code: string; losses: Loss[] };

class Emitter {
  losses: Loss[] = [];
  constructor(private p: LanguagePreset, private file: string) {}

  loss(construct: string, message: string) {
    this.losses.push({ tier: "T1", construct, file: this.file, line: 1, message });
  }

  path(raw: string): string {
    return raw.split("::").join(this.p.syntax.pathSep);
  }

  /** Map a canonical type text through the preset. */
  type(raw: string | undefined): string {
    if (!raw) return "";
    let t = raw.trim();
    if (t.startsWith("&mut ")) {
      return fill(this.p.syntax.mutBorrowType, { ty: this.type(t.slice(5)) });
    }
    if (t.startsWith("&")) {
      return fill(this.p.syntax.borrowType, { ty: this.type(t.slice(1)) });
    }
    // path separators + head renames, recursively inside generics
    t = t.split("::").join(this.p.syntax.pathSep);
    t = t.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (id) => this.p.typeMap[id] ?? id);
    if (this.p.unsupported["dyn-trait"] && /\bdyn\b/.test(t)) {
      this.loss("preset/dyn-trait", this.p.unsupported["dyn-trait"]);
    }
    return t;
  }

  pattern(pat: Pattern): string {
    switch (pat.k) {
      case "name": return pat.name;
      case "wildcard": return "_";
      case "litPat": return this.literal(pat.value);
      case "variant": {
        const path = this.path(pat.path);
        if (pat.fields.length === 0) return path;
        if (pat.named) {
          return `${path} { ${pat.fields.map((f) => this.pattern(f)).join(", ")} }`;
        }
        return `${path}(${pat.fields.map((f) => this.pattern(f)).join(", ")})`;
      }
      case "tuplePat": return `(${pat.items.map((i) => this.pattern(i)).join(", ")})`;
      case "orPat": return pat.options.map((o) => this.pattern(o)).join(" | ");
      case "rangePat":
        return fill(pat.inclusive ? this.p.syntax.rangeInclusive : this.p.syntax.range, {
          from: pat.from ? this.expr(pat.from) : "",
          to: pat.to ? this.expr(pat.to) : "",
        });
      case "object":
        return `{ ${pat.props.map((pr) => pr.key).join(", ")} }`;
      case "array":
        return `[${pat.items.map((i) => (i ? this.pattern(i) : "_")).join(", ")}]`;
      case "default": return this.pattern(pat.pattern);
      case "rest": return this.pattern(pat.pattern);
      case "member": return pat.name;
      case "index": return "_";
    }
  }

  literal(v: string | number | boolean | null): string {
    if (v === null) return this.p.syntax.literals.null;
    if (typeof v === "boolean") return v ? this.p.syntax.literals.true : this.p.syntax.literals.false;
    if (typeof v === "number") return String(v);
    return JSON.stringify(v);
  }

  expr(e: Expr): string {
    const s = this.p.syntax;
    switch (e.k) {
      case "lit": return this.literal(e.value);
      case "undef": return s.literals.null;
      case "name": return e.name === "self" ? this.p.syntax.selfName : (this.p.nameMap[e.name] ?? this.path(e.name));
      case "this": return this.p.syntax.selfName;
      case "member": return `${this.expr(e.object)}.${this.p.methodMap[e.name] ?? e.name}`;
      case "index": return `${this.expr(e.object)}[${this.expr(e.index)}]`;
      case "call": {
        const args = e.args.map((a) => this.expr(a.expr)).join(", ");
        return `${this.expr(e.callee)}(${args})`;
      }
      case "new": {
        const args = e.args.map((a) => this.expr(a.expr)).join(", ");
        return `${this.expr(e.callee)}(${args})`;
      }
      case "binary": {
        const op = this.p.operatorMap[e.op] ?? e.op;
        return `(${this.expr(e.left)} ${op} ${this.expr(e.right)})`;
      }
      case "unary": return `${e.op}${this.expr(e.expr)}`;
      case "update": return `${this.expr(e.target)} ${e.op === "++" ? "+= 1" : "-= 1"}`;
      case "assign": {
        const target = "k" in e.target && e.target.k !== undefined && !("pattern" in e.target)
          ? this.expr(e.target as Expr) : "_";
        return `${target} ${e.op} ${this.expr(e.value)}`;
      }
      case "cond": return `(if ${this.expr(e.cond)} { ${this.expr(e.then)} } else { ${this.expr(e.else)} })`;
      case "template":
        return JSON.stringify(e.parts.map((x) => (typeof x === "string" ? x : "")).join(""));
      case "array": return `[${e.items.map((i) => (i ? this.expr(i.expr) : s.literals.null)).join(", ")}]`;
      case "object":
        return `{ ${e.props.map((pr) => "spread" in pr ? `..${this.expr(pr.spread)}` : `${pr.key}: ${this.expr(pr.value)}`).join(", ")} }`;
      case "fn": {
        const params = e.params.map((pr) => this.param(pr)).join(", ");
        const body = e.exprBody ? this.expr(e.exprBody) : this.block(e.body, 0);
        return fill(s.closure, { params, body });
      }
      case "await": return this.expr(e.expr);
      case "match": {
        const arms = e.arms.map((arm) => fill(s.matchArm, {
          pattern: this.pattern(arm.pattern),
          guard: arm.guard ? ` if ${this.expr(arm.guard)}` : "",
          body: this.expr(arm.body),
        })).join(" ");
        return `${s.match} ${this.expr(e.scrutinee)} { ${arms} }`;
      }
      case "ref": return fill(e.mutable ? s.refMut : s.ref, { expr: this.expr(e.expr) });
      case "deref": return fill(s.deref, { expr: this.expr(e.expr) });
      case "propagate": return fill(s.propagate, { expr: this.expr(e.expr) });
      case "tuple": return `(${e.items.map((i) => this.expr(i)).join(", ")})`;
      case "structLit": {
        const fields = e.fields.map((f) => `${f.name}: ${this.expr(f.value)}`);
        if (e.rest) fields.push(`..${this.expr(e.rest)}`);
        return fill(s.structLit, { path: this.path(e.path), fields: fields.join(", ") });
      }
      case "range":
        return fill(e.inclusive ? s.rangeInclusive : s.range, {
          from: e.from ? this.expr(e.from) : "",
          to: e.to ? this.expr(e.to) : "",
        });
      case "cast": return fill(s.cast, { expr: this.expr(e.expr), ty: this.type(e.ty) });
      case "block": {
        const inner = this.stmts(e.body, 1);
        const tail = e.tail ? `\n${s.indent}${this.expr(e.tail)}` : "";
        return `{\n${inner}${tail}\n}`;
      }
      case "macro": {
        const reason = this.p.unsupported["rust/macro"];
        this.loss("preset/macro", reason ?? `macro ${e.name}! carried verbatim`);
        return reason ? s.literals.null : `${e.name}!(${e.tokens})`;
      }
      case "jsx": case "jsxText": case "class": case "hook": case "regex":
      case "bigint": case "tagged": case "yield": case "seq": case "import":
      case "importMeta": case "private": case "super": case "unsupported": {
        this.loss(`preset/${e.k}`, `IR construct ${e.k} not expressible via ${this.p.name} preset`);
        return s.literals.null;
      }
    }
  }

  param(pr: Param): string {
    const s = this.p.syntax;
    const name = pr.pattern.k === "name" ? pr.pattern.name : this.pattern(pr.pattern);
    const ty = this.type(pr.ty);
    if (name === "self") {
      const t = pr.borrow === "mut" ? s.param.selfMut
        : pr.borrow === "move" ? s.param.selfMove : s.param.self;
      return fill(t, { ty });
    }
    // Type text may already carry & / &mut from the frontend; strip it so
    // the preset's ownership spelling is the single source.
    const bare = ty.replace(/^(view |mut |&mut |&)/, "");
    const t = pr.borrow === "mut" ? s.param.mut
      : pr.borrow === "borrow" ? s.param.borrow : s.param.move;
    return fill(t, { name, ty: bare || ty });
  }

  fnSig(name: string, params: Param[], retTy: string | undefined,
        generics: string[] | undefined, pub: boolean | undefined): string {
    const s = this.p.syntax;
    const gen = generics && generics.length ? `<${generics.join(", ")}>` : "";
    const ret = retTy && retTy !== "()" ? ` -> ${this.type(retTy)}` : "";
    return `${pub ? s.pub : ""}${s.fn} ${name}${gen}(${params.map((p) => this.param(p)).join(", ")})${ret}`;
  }

  block(body: Stmt[], depth: number): string {
    return `{\n${this.stmts(body, depth + 1)}\n${this.p.syntax.indent.repeat(depth)}}`;
  }

  stmts(body: Stmt[], depth: number): string {
    return body.map((st) => this.stmt(st, depth)).filter(Boolean).join("\n");
  }

  stmt(st: Stmt, depth: number): string {
    const s = this.p.syntax;
    const ind = s.indent.repeat(depth);
    const term = s.stmtTerminator;
    switch (st.k) {
      case "expr": return `${ind}${this.expr(st.expr)}${term}`;
      case "var": {
        const d = st.decls[0];
        if (!d) return "";
        const mutable = d.pattern.k === "name" && d.pattern.mutable;
        const kw = mutable ? s.letMut : s.let;
        const ty = d.ty ? `: ${this.type(d.ty)}` : "";
        const init = d.init ? ` = ${this.expr(d.init)}` : "";
        return `${ind}${kw} ${this.pattern(d.pattern)}${ty}${init}${term}`;
      }
      case "return": return `${ind}return${st.value ? " " + this.expr(st.value) : ""}${term}`;
      case "if": {
        const els = st.else ? ` else ${this.block(st.else, depth)}` : "";
        return `${ind}if ${this.expr(st.cond)} ${this.block(st.then, depth)}${els}`;
      }
      case "block": return `${ind}${this.block(st.body, depth)}`;
      case "forOf": {
        const left = typeof st.left === "object" && "k" in st.left && st.left.k === "var"
          ? this.pattern(st.left.decls[0].pattern) : "_";
        return `${ind}for ${left} in ${this.expr(st.right)} ${this.block(st.body, depth)}`;
      }
      case "while":
        return `${ind}while ${this.expr(st.cond)} ${this.block(st.body, depth)}`;
      case "break": return `${ind}break${term}`;
      case "continue": return `${ind}continue${term}`;
      case "fnDecl": {
        const f = st.fn;
        if (f.k !== "fn") return "";
        const sig = this.fnSig(st.name, f.params, f.retTy, f.generics, f.pub);
        return `${ind}${sig} ${this.block(f.body, depth)}`;
      }
      case "structDecl": {
        const gen = st.generics?.length ? `<${st.generics.join(", ")}>` : "";
        const derive = st.derives?.length
          ? `${ind}${fill(s.derive, { names: st.derives.map((d) => d in this.p.deriveMap ? this.p.deriveMap[d] : d).filter(Boolean).join(", ") })}\n` : "";
        if (st.tupleFields?.length) {
          return `${derive}${ind}${st.pub ? s.pub : ""}${s.struct} ${st.name}${gen}(${st.tupleFields.map((t) => this.type(t)).join(", ")})${term}`;
        }
        const fields = st.fields.map((f) =>
          `${ind}${s.indent}${f.pub ? s.pub : ""}${f.name}: ${this.type(f.ty)},`).join("\n");
        return `${derive}${ind}${st.pub ? s.pub : ""}${s.struct} ${st.name}${gen} {\n${fields}\n${ind}}`;
      }
      case "enumDecl": {
        const gen = st.generics?.length ? `<${st.generics.join(", ")}>` : "";
        const derive = st.derives?.length
          ? `${ind}${fill(s.derive, { names: st.derives.map((d) => d in this.p.deriveMap ? this.p.deriveMap[d] : d).filter(Boolean).join(", ") })}\n` : "";
        const variants = st.variants.map((v) => {
          if (v.fields.length === 0) return `${ind}${s.indent}${fill(s.variantUnit, { name: v.name })},`;
          if (v.fields[0].name) {
            const fields = v.fields.map((f) => `${f.name}: ${this.type(f.ty)}`).join(", ");
            return `${ind}${s.indent}${fill(s.variantNamed, { name: v.name, fields })},`;
          }
          const fields = v.fields.map((f) => this.type(f.ty)).join(", ");
          return `${ind}${s.indent}${fill(s.variantTuple, { name: v.name, fields })},`;
        }).join("\n");
        return `${derive}${ind}${st.pub ? s.pub : ""}${s.enum} ${st.name}${gen} {\n${variants}\n${ind}}`;
      }
      case "traitDecl": {
        const gen = st.generics?.length ? `<${st.generics.join(", ")}>` : "";
        const methods = st.methods.map((m) => {
          const sig = this.fnSig(m.name, m.params, m.retTy, undefined, false);
          return m.body
            ? `${ind}${s.indent}${sig} ${this.block(m.body, depth + 1)}`
            : `${ind}${s.indent}${sig}${term}`;
        }).join("\n");
        return `${ind}${st.pub ? s.pub : ""}${s.trait} ${st.name}${gen} {\n${methods}\n${ind}}`;
      }
      case "implDecl": {
        if (st.trait && s.traitImpl === "none") {
          this.loss("preset/trait-impl",
            this.p.unsupported["trait-impl"] ?? `trait impl ${st.trait} not expressible`);
        }
        if (s.methodStyle === "qualified-fn" && !st.trait) {
          const tyName = this.type(st.ty).split(s.pathSep).pop() ?? st.ty;
          return st.methods.map((m) => {
            const params = m.params.map((p) =>
              p.pattern.k === "name" && p.pattern.name === "self"
                ? { ...p, ty: tyName } : p);
            const sig = this.fnSig(`${tyName}.${m.name}`, params, m.retTy, undefined, m.pub);
            return `${ind}${sig} ${this.block(m.body, depth)}`;
          }).join("\n\n");
        }
        const head = st.trait
          ? `${s.impl} ${this.path(st.trait)} for ${this.type(st.ty)}`
          : `${s.impl} ${this.type(st.ty)}`;
        const tyName = this.type(st.ty).split(s.pathSep).pop() ?? st.ty;
        const methods = st.methods.map((m) => {
          const params = m.params.map((p) =>
            p.pattern.k === "name" && p.pattern.name === "self" ? { ...p, ty: tyName } : p);
          const sig = this.fnSig(m.name, params, m.retTy, undefined, m.pub);
          return `${ind}${s.indent}${sig} ${this.block(m.body, depth + 1)}`;
        }).join("\n\n");
        return `${ind}${head} {\n${methods}\n${ind}}`;
      }
      case "typeAlias": {
        const gen = st.generics?.length ? `<${st.generics.join(", ")}>` : "";
        return `${ind}${st.pub ? s.pub : ""}type ${st.name}${gen} = ${this.type(st.ty)}${term}`;
      }
      case "constDecl":
        return `${ind}${st.pub ? s.pub : ""}const ${st.name}${st.ty ? `: ${this.type(st.ty)}` : ""} = ${this.expr(st.value)}${term}`;
      case "export":
        this.loss("preset/use", `use/import of ${st.from ?? ""} has no ${this.p.name} equivalent in preset; paths must be fully qualified`);
        return "";
      case "empty": return "";
      default:
        this.loss(`preset/${st.k}`, `IR statement ${st.k} not expressible via ${this.p.name} preset`);
        return `${ind}${s.lineComment} slop loss: ${st.k}`;
    }
  }
}

/** Emit one IR module through a preset. `namespace` names the module for
 *  languages with a namespace line (Blood); ignored otherwise. */
export function emitModule(mod: Module, preset: LanguagePreset, namespace?: string): EmitResult {
  const e = new Emitter(preset, mod.id);
  const parts: string[] = [];
  if (preset.syntax.namespace && namespace) {
    parts.push(fill(preset.syntax.namespace, { name: namespace }));
  }
  parts.push(e.stmts(mod.body, 0));
  return { code: parts.filter(Boolean).join("\n\n") + "\n", losses: e.losses };
}
