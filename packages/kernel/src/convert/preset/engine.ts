// Generic preset engine: canonical IR -> target source, driven entirely by
// a declarative LanguagePreset (preset.ts). One engine for every target;
// presets are data an LSP bootstrap can derive. Constructs a preset cannot
// express become named losses, never silent drops.

import type { Expr, Loss, Module, Param, Pattern, Stmt } from "../ir.ts";
import { fill, type LanguagePreset } from "./preset.ts";

export type EmitResult = { code: string; losses: Loss[] };

class Emitter {
  losses: Loss[] = [];
  /** use-path qualification: leaf name -> full source path, collected
   *  from the module's use/export statements. Targets without an
   *  import line (Blood) qualify at use sites instead of losing the
   *  import; names the preset prelude provides are not qualified. */
  aliases = new Map<string, string>();
  provided = new Set<string>();
  /** >0 while emitting a fn whose Result return became fails {} */
  inFailsFn = 0;
  constructor(private p: LanguagePreset, private file: string,
              body: Stmt[] = []) {
    const provides = new Set(p.preludeProvides ?? []);
    for (const st of body) {
      if (st.k !== "export") continue;
      for (const n of st.names) {
        // frontend use_names: local = full path, exported = leaf
        const full = n.local.replace(/^crate::/, "").replace(/::self$/, "");
        const leaf = n.exported === "self"
          ? full.split("::").pop() ?? full : n.exported;
        if (leaf === "*") continue;
        if (provides.has(leaf) || provides.has(full.split("::").pop() ?? "")) {
          this.provided.add(leaf);
        } else if (full.includes("::")) {
          this.aliases.set(leaf, full);
        }
      }
    }
  }

  /** Qualify a possibly-pathed name: single segment through aliases,
   *  multi-segment by separator mapping (Value::Num -> Value.Num). */
  qualifyPath(raw: string): string {
    if (!raw.includes("::")) return this.qualify(raw);
    const segments = raw.split("::");
    const head = segments[0];
    const rest = segments.slice(1);
    // crate:: is Rust-internal; targets with a namespace line drop it
    if (head === "crate" && this.p.syntax.namespace) {
      return rest.join(this.p.syntax.pathSep);
    }
    if (this.provided.has(head) || this.p.nameMap[head]) {
      return [this.p.nameMap[head] ?? head, ...rest]
        .join(this.p.syntax.pathSep);
    }
    const full = this.aliases.get(head);
    if (full) {
      return [...full.split("::"), ...rest].join(this.p.syntax.pathSep);
    }
    return this.path(raw);
  }

  /** Qualify a bare name through use aliases / prelude provision. */
  qualify(name: string): string {
    if (this.provided.has(name)) return this.p.nameMap[name] ?? name;
    const full = this.aliases.get(name);
    if (full) return this.path(full);
    return this.p.nameMap[name] ?? this.path(name);
  }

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
    t = t.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (id) => {
      if (this.p.typeMap[id]) return this.p.typeMap[id];
      if (this.provided.has(id)) return this.p.nameMap[id] ?? id;
      const full = this.aliases.get(id);
      return full ? this.path(full) : id;
    });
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
        const path = this.qualifyPath(pat.path);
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
      case "array": {
        if (this.p.unsupported["slice-pattern"]) {
          this.loss("preset/slice-pattern", this.p.unsupported["slice-pattern"]);
        }
        return `[${pat.items.map((i) => (i ? this.pattern(i) : "..")).join(", ")}]`;
      }
      case "default": return this.pattern(pat.pattern);
      case "rest": return this.pattern(pat.pattern);
      case "member": return pat.name;
      case "index": return "_";
    }
  }

  literal(v: string | number | boolean | null, float?: boolean): string {
    if (v === null) return this.p.syntax.literals.null;
    if (typeof v === "boolean") return v ? this.p.syntax.literals.true : this.p.syntax.literals.false;
    if (typeof v === "number") {
      // 1.0 must not collapse to 1: Blood (and Rust) type them apart
      return float && Number.isInteger(v) ? `${v}.0` : String(v);
    }
    return JSON.stringify(v);
  }

  expr(e: Expr): string {
    const s = this.p.syntax;
    switch (e.k) {
      case "lit": return this.literal(e.value, e.float);
      case "undef": return s.literals.null;
      case "name": return e.name === "self" ? this.p.syntax.selfName : this.qualifyPath(e.name);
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
      case "template": {
        // Parts are literal text and interpolated expressions; dropping
        // the expressions would be silent loss, so both renderings
        // carry them: interpolation ("${expr}") or a format call.
        const exprs = e.parts.filter((x) => typeof x !== "string") as Expr[];
        if (this.p.syntax.templateStyle === "format") {
          const fmt = e.parts.map((x) => typeof x === "string"
            ? x.replace(/\{/g, "{{").replace(/\}/g, "}}") : "{}").join("");
          const args = exprs.map((x) => this.expr(x)).join(", ");
          return `format!(${JSON.stringify(fmt)}${args ? ", " + args : ""})`;
        }
        const body = e.parts.map((x) => typeof x === "string"
          ? x.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
              .replace(/\$/g, "$$").replace(/\n/g, "\\n")
          : `\${${this.expr(x)}}`).join("");
        return `"${body}"`;
      }
      case "array": {
        if (e.repeat && e.items[0]) {
          return fill(s.arrayRepeat ?? "[{item}; {count}]", {
            item: this.expr(e.items[0].expr), count: this.expr(e.repeat) });
        }
        const items = e.items.map((i) => (i ? this.expr(i.expr) : s.literals.null)).join(", ");
        return e.list && s.listLit
          ? fill(s.listLit, { items }) : `[${items}]`;
      }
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
        return fill(s.structLit, { path: this.qualifyPath(e.path), fields: fields.join(", ") });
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
        const leaf = e.name.split("::").pop() ?? e.name;
        const template = this.p.macroMap?.[leaf];
        if (template && e.args) {
          const rendered = e.args.map((a) => this.expr(a));
          // Bridged-semantics loss only when the template actually
          // drops an argument (e.g. a panic/assert message).
          const referenced = template.includes("{args}")
            ? rendered.length
            : Math.max(0, ...[...template.matchAll(/\{arg(\d)\}/g)]
                .map((m) => Number(m[1]) + 1));
          if (this.p.macroLoss?.[leaf] && rendered.length > referenced) {
            this.loss(`preset/macro-${leaf}`, this.p.macroLoss[leaf]);
          }
          return fill(template, {
            args: rendered.join(", "),
            arg0: rendered[0] ?? "", arg1: rendered[1] ?? "",
            arg2: rendered[2] ?? "",
          });
        }
        const reason = this.p.unsupported["rust/macro"];
        this.loss(`preset/macro-${leaf}`,
          reason ?? `macro ${e.name}! carried verbatim`);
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

  /** Split Result<T, E> at the top-level comma; null when not Result. */
  resultParts(retTy: string | undefined): { ok: string; err: string } | null {
    if (!retTy) return null;
    const m = retTy.match(/^(?:[\w:]+::)?Result<(.+)>$/s);
    if (!m) return null;
    let depth = 0;
    for (let i = 0; i < m[1].length; i++) {
      const c = m[1][i];
      if (c === "<" || c === "(" || c === "[") depth++;
      else if (c === ">" || c === ")" || c === "]") depth--;
      else if (c === "," && depth === 0) {
        return { ok: m[1].slice(0, i).trim(), err: m[1].slice(i + 1).trim() };
      }
    }
    return null;
  }

  /** True when this preset renders Result returns as fails {}: the
   *  signature unwraps to T and Ok/Err returns become value/fail. */
  failsMode(retTy: string | undefined,
            effects: { fails?: string[] } | undefined): boolean {
    return Boolean(this.p.syntax.failsClause && effects?.fails?.length
      && this.resultParts(retTy));
  }

  fnSig(name: string, params: Param[], retTy: string | undefined,
        generics: string[] | undefined, pub: boolean | undefined,
        opts: { async?: boolean;
                effects?: { needs?: string[]; fails?: string[] } } = {}): string {
    const s = this.p.syntax;
    const gen = generics && generics.length ? `<${generics.join(", ")}>` : "";
    let asyncPrefix = "";
    if (opts.async) {
      if (s.asyncPrefix !== undefined) asyncPrefix = s.asyncPrefix;
      else this.loss("preset/async",
        `${this.p.name} preset has no async fn form; emitted synchronous, task semantics named`);
    }
    const fails = this.failsMode(retTy, opts.effects);
    const shownRet = fails ? this.resultParts(retTy)!.ok : retTy;
    const ret = shownRet && shownRet !== "()" ? ` -> ${this.type(shownRet)}` : "";
    let clauses = "";
    if (opts.effects?.needs?.length && s.needsClause) {
      const services: string[] = [];
      for (const need of opts.effects.needs) {
        const svc = this.p.needsMap?.[need];
        if (svc) services.push(svc);
        else this.loss("preset/needs",
          `effect ${need} has no ${this.p.name} service mapping; needs clause omits it`);
      }
      if (services.length) {
        clauses += fill(s.needsClause, { names: services.join(", ") });
      }
    }
    if (fails) {
      clauses += fill(s.failsClause!, {
        names: opts.effects!.fails!.map((f) => this.type(f)).join(", ") });
    }
    return `${pub ? s.pub : ""}${asyncPrefix}${s.fn} ${name}${gen}(${params.map((p) => this.param(p)).join(", ")})${ret}${clauses}`;
  }

  /** Emit a fn body, unwrapping Ok/Err returns in fails mode. */
  fnBody(body: Stmt[], depth: number, fails: boolean): string {
    if (fails) this.inFailsFn++;
    const out = this.block(body, depth);
    if (fails) this.inFailsFn--;
    return out;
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
        const declTy = d.ty ?? (d.pattern as { ty?: string }).ty;
        const ty = declTy ? `: ${this.type(declTy)}` : "";
        const init = d.init ? ` = ${this.expr(d.init)}` : "";
        return `${ind}${kw} ${this.pattern(d.pattern)}${ty}${init}${term}`;
      }
      case "return": {
        if (this.inFailsFn > 0 && st.value?.k === "call"
            && st.value.callee.k === "name") {
          const leaf = st.value.callee.name.split("::").pop();
          const arg = st.value.args[0] ? this.expr(st.value.args[0].expr) : "";
          if (leaf === "Ok") return `${ind}return ${arg}${term}`;
          if (leaf === "Err") {
            return `${ind}${fill(s.failStmt ?? "fail {expr}", { expr: arg })}${term}`;
          }
        }
        return `${ind}return${st.value ? " " + this.expr(st.value) : ""}${term}`;
      }
      case "throw":
        return `${ind}${fill(s.failStmt ?? "throw {expr}", { expr: this.expr(st.value) })}${term}`;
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
      case "break":
        return `${ind}break${st.value ? " " + this.expr(st.value) : ""}${term}`;
      case "continue": return `${ind}continue${term}`;
      case "fnDecl": {
        const f = st.fn;
        if (f.k !== "fn") return "";
        const sig = this.fnSig(st.name, f.params, f.retTy, f.generics, f.pub,
          { async: f.async, effects: f.effects });
        return `${ind}${sig} ${this.fnBody(f.body, depth,
          this.failsMode(f.retTy, f.effects))}`;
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
          const sig = this.fnSig(m.name, m.params, m.retTy, undefined, false,
            { async: m.async, effects: m.effects });
          return m.body
            ? `${ind}${s.indent}${sig} ${this.fnBody(m.body, depth + 1,
                this.failsMode(m.retTy, m.effects))}`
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
            const sig = this.fnSig(`${tyName}.${m.name}`, params, m.retTy, undefined, m.pub,
              { async: m.async, effects: m.effects });
            return `${ind}${sig} ${this.fnBody(m.body, depth,
              this.failsMode(m.retTy, m.effects))}`;
          }).join("\n\n");
        }
        const head = st.trait
          ? `${s.impl} ${this.path(st.trait)} for ${this.type(st.ty)}`
          : `${s.impl} ${this.type(st.ty)}`;
        const tyName = this.type(st.ty).split(s.pathSep).pop() ?? st.ty;
        const methods = st.methods.map((m) => {
          const params = m.params.map((p) =>
            p.pattern.k === "name" && p.pattern.name === "self" ? { ...p, ty: tyName } : p);
          const sig = this.fnSig(m.name, params, m.retTy, undefined, m.pub,
            { async: m.async, effects: m.effects });
          return `${ind}${s.indent}${sig} ${this.fnBody(m.body, depth + 1,
            this.failsMode(m.retTy, m.effects))}`;
        }).join("\n\n");
        return `${ind}${head} {\n${methods}\n${ind}}`;
      }
      case "typeAlias": {
        const gen = st.generics?.length ? `<${st.generics.join(", ")}>` : "";
        return `${ind}${st.pub ? s.pub : ""}type ${st.name}${gen} = ${this.type(st.ty)}${term}`;
      }
      case "constDecl":
        return `${ind}${st.pub ? s.pub : ""}const ${st.name}${st.ty ? `: ${this.type(st.ty)}` : ""} = ${this.expr(st.value)}${term}`;
      case "export": {
        if (s.useStmt) {
          return st.names.map((n) => {
            const full = n.local.replace(/^crate::/, "");
            return `${ind}${fill(s.useStmt!, { path: this.path(full) })}${term}`;
          }).join("\n");
        }
        const unresolved = st.names.filter((n) => {
          const leaf = n.exported === "self"
            ? n.local.replace(/::self$/, "").split("::").pop() ?? ""
            : n.exported;
          return leaf === "*"
            || (!this.provided.has(leaf) && !this.aliases.has(leaf)
                && !n.local.includes("::"));
        });
        if (unresolved.length) {
          this.loss("preset/use",
            `use of ${unresolved.map((n) => n.local).join(", ")} cannot qualify in ${this.p.name}; glob/bare imports named`);
        }
        return "";
      }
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
  const e = new Emitter(preset, mod.id, mod.body);
  const parts: string[] = [];
  if (preset.syntax.namespace && namespace) {
    parts.push(fill(preset.syntax.namespace, { name: namespace }));
  }
  // Runtime prelude (e.g. the Blood Value/rt port) rides along only
  // when the module actually references a provided name.
  if (preset.prelude && preset.preludeProvides?.length) {
    const text = JSON.stringify(mod.body);
    const used = preset.preludeProvides.some((name) =>
      new RegExp(`\\b${name}\\b`).test(text));
    if (used) parts.push(preset.prelude);
  }
  parts.push(e.stmts(mod.body, 0));
  return { code: parts.filter(Boolean).join("\n\n") + "\n", losses: e.losses };
}
