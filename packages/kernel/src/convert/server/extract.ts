// Registry extractor: DockFlow tRPC router composition -> procedures[].
// Read-only over the DockFlow tree. Composition starts at appRouter and
// follows imports, re-exports, spreads, nested t.router({}) and aliases,
// so ids are the real router paths a client calls.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { splitTop, tokenize, type Tok } from "./scan";
import { effectsOf, type AuthClass, type JsonSchema, type Loss, type Procedure, type Registry } from "./types";
import { newZodState, zodToJsonSchema, type Expr, type ZodState } from "./zod-schema";

const BASES: Record<string, AuthClass> = {
  protectedProcedure: "protected",
  publicProcedure: "public",
  hostProcedure: "host",
};

interface Range { a: number; b: number }
interface Module {
  rel: string;
  abs: string;
  src: string;
  toks: Tok[];
  imports: Map<string, { from: string; imported: string }>;
  reexports: Map<string, { from: string; imported: string }>;
  exportAll: string[];
  consts: Map<string, Range>;
  functions: Map<string, { params: string[]; ret: Range | null }>;
}

export interface ExtractOptions {
  serverDir?: string;
  entry?: string;
  entryExport?: string;
}

export class ModuleGraph {
  root: string;
  cache = new Map<string, Module | null>();
  exportCache = new Map<string, { mod: Module; range: Range } | null>();
  constructor(root: string) { this.root = resolve(root); }

  rel(abs: string): string { return relative(this.root, abs).split("\\").join("/"); }

  resolveSpecifier(fromAbs: string, spec: string): string | null {
    let base: string | null = null;
    if (spec.startsWith(".")) base = resolve(dirname(fromAbs), spec);
    else if (spec.startsWith("@dockflow/lib/")) base = join(this.root, "packages/lib/src", spec.slice(14));
    else if (spec.startsWith("@dockflow/client/")) base = join(this.root, "packages/client/src", spec.slice(17));
    else if (spec.startsWith("@dockflow/server/")) base = join(this.root, "packages/server/src", spec.slice(17));
    else if (spec.startsWith("@dockflow/plugin-")) {
      const rest = spec.slice("@dockflow/plugin-".length);
      const slash = rest.indexOf("/");
      if (slash > 0) base = join(this.root, "plugins", rest.slice(0, slash), rest.slice(slash + 1));
    }
    else if (spec === "@dockflow/lib") base = join(this.root, "packages/lib/src/index");
    else if (spec === "@dockflow/client") base = join(this.root, "packages/client/src/index");
    if (!base) return null;
    const candidates = [
      base, `${base}.ts`, `${base}.tsx`,
      base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"),
      join(base, "index.ts"), join(base, "index.tsx"),
    ];
    for (const c of candidates) {
      if (existsSync(c) && statSync(c).isFile() && /\.tsx?$/.test(c)) return c;
    }
    return null;
  }

  load(abs: string): Module | null {
    const key = resolve(abs);
    if (this.cache.has(key)) return this.cache.get(key)!;
    let mod: Module | null = null;
    try {
      const src = readFileSync(key, "utf8");
      mod = parseModule(this.rel(key), key, src);
    } catch { mod = null; }
    this.cache.set(key, mod);
    return mod;
  }

  loadSpecifier(fromAbs: string, spec: string): Module | null {
    const abs = this.resolveSpecifier(fromAbs, spec);
    return abs ? this.load(abs) : null;
  }

  /** Resolve an exported name in a module to its defining range+module. */
  resolveExport(mod: Module, name: string, depth = 0): { mod: Module; range: Range } | null {
    if (depth > 20) return null;
    const cacheKey = `${mod.abs}#${name}`;
    if (depth === 0 && this.exportCache.has(cacheKey)) return this.exportCache.get(cacheKey)!;
    const result = this.resolveExportInner(mod, name, depth);
    if (depth === 0) this.exportCache.set(cacheKey, result);
    return result;
  }

  private resolveExportInner(mod: Module, name: string, depth: number): { mod: Module; range: Range } | null {
    const local = mod.consts.get(name);
    if (local) return { mod, range: local };
    const re = mod.reexports.get(name);
    if (re) {
      const target = this.loadSpecifier(mod.abs, re.from);
      if (target) return this.resolveExport(target, re.imported, depth + 1);
      return null;
    }
    for (const spec of mod.exportAll) {
      const target = this.loadSpecifier(mod.abs, spec);
      if (!target) continue;
      const found = this.resolveExport(target, name, depth + 1);
      if (found) return found;
    }
    // imported then re-exported by name without `from` (export { x })
    const imp = mod.imports.get(name);
    if (imp) {
      const target = this.loadSpecifier(mod.abs, imp.from);
      if (target) return this.resolveExport(target, imp.imported, depth + 1);
    }
    return null;
  }

  /** Resolve an identifier used inside `mod` (local const or import). */
  resolveIdent(mod: Module, name: string): { mod: Module; range: Range } | null {
    const local = mod.consts.get(name);
    if (local) return { mod, range: local };
    const imp = mod.imports.get(name);
    if (imp) {
      if (imp.imported === "*") return null;
      const target = this.loadSpecifier(mod.abs, imp.from);
      if (target) return this.resolveExport(target, imp.imported);
    }
    return null;
  }

  resolveFunction(mod: Module, name: string): { mod: Module; params: string[]; ret: Range | null } | null {
    const local = mod.functions.get(name);
    if (local) return { mod, ...local };
    const imp = mod.imports.get(name);
    if (imp && imp.imported !== "*") {
      const target = this.loadSpecifier(mod.abs, imp.from);
      if (target) {
        const fn = target.functions.get(imp.imported);
        if (fn) return { mod: target, ...fn };
        const re = target.reexports.get(imp.imported);
        if (re) {
          const t2 = this.loadSpecifier(target.abs, re.from);
          if (t2) return this.resolveFunction(t2, re.imported);
        }
        for (const spec of target.exportAll) {
          const t2 = this.loadSpecifier(target.abs, spec);
          if (t2) {
            const found = this.resolveFunction(t2, imp.imported);
            if (found) return found;
          }
        }
      }
    }
    return null;
  }

  expr(mod: Module, range: Range): Expr {
    return {
      toks: mod.toks,
      a: range.a,
      b: range.b,
      file: mod.rel,
      resolveIdent: (name) => {
        if (name.includes(".")) {
          const [ns, member] = name.split(".", 2) as [string, string];
          const imp = mod.imports.get(ns);
          if (imp?.imported === "*") {
            const target = this.loadSpecifier(mod.abs, imp.from);
            if (target) {
              const r = this.resolveExport(target, member);
              if (r) return this.expr(r.mod, r.range);
            }
          }
          return null;
        }
        const r = this.resolveIdent(mod, name);
        return r ? this.expr(r.mod, r.range) : null;
      },
      resolveFn: (name) => {
        const fn = this.resolveFunction(mod, name);
        if (!fn || !fn.ret) return null;
        return { params: fn.params, ret: this.expr(fn.mod, fn.ret) };
      },
    };
  }
}

function parseModule(rel: string, abs: string, src: string): Module {
  const toks = tokenize(src);
  const mod: Module = {
    rel, abs, src, toks,
    imports: new Map(), reexports: new Map(), exportAll: [],
    consts: new Map(), functions: new Map(),
  };
  let depth = 0;
  let i = 0;
  const at = (j: number) => toks[j]?.v;
  while (i < toks.length) {
    const tok = toks[i]!;
    if (tok.t === "punct" && "([{".includes(tok.v)) { depth++; i++; continue; }
    if (tok.t === "punct" && ")]}".includes(tok.v)) { depth--; i++; continue; }
    if (depth !== 0) { i++; continue; }

    if (tok.v === "import" && at(i + 1) !== "(" && at(i + 1) !== ".") {
      i = parseImport(mod, i);
      continue;
    }
    let j = i;
    if (at(j) === "export") {
      if (at(j + 1) === "{" || at(j + 1) === "*") { i = parseReexport(mod, j); continue; }
      if (at(j + 1) === "default") { i = j + 2; continue; }
      j++;
    }
    if (at(j) === "declare" || at(j) === "abstract") j++;
    if (at(j) === "const" || at(j) === "let" || at(j) === "var") {
      i = parseVarDecl(mod, j);
      continue;
    }
    if (at(j) === "async" && at(j + 1) === "function") j++;
    if (at(j) === "function") {
      i = parseFunctionDecl(mod, j);
      continue;
    }
    i++;
  }
  return mod;
}

function parseImport(mod: Module, i: number): number {
  const toks = mod.toks;
  let j = i + 1;
  if (toks[j]?.t === "str") return j + 1; // side-effect import
  // collect until `from 'spec'` or `;`
  const names: { local: string; imported: string }[] = [];
  let spec: string | null = null;
  while (j < toks.length && toks[j]!.v !== ";") {
    const v = toks[j]!.v;
    if (v === "from" && toks[j + 1]?.t === "str") { spec = toks[j + 1]!.v; j += 2; break; }
    if (v === "{") {
      const end = matchTok(toks, j);
      for (const [a, b] of splitTop(toks, j + 1, end)) {
        const ids = toks.slice(a, b).filter((x) => x.t === "id" && x.v !== "type" && x.v !== "as");
        if (ids.length === 1) names.push({ local: ids[0]!.v, imported: ids[0]!.v });
        else if (ids.length >= 2) names.push({ local: ids[1]!.v, imported: ids[0]!.v });
      }
      j = end + 1;
      continue;
    }
    if (v === "*") {
      // * as ns
      if (toks[j + 1]?.v === "as" && toks[j + 2]?.t === "id")
        names.push({ local: toks[j + 2]!.v, imported: "*" });
      j += 3;
      continue;
    }
    if (toks[j]!.t === "id" && v !== "type") {
      names.push({ local: v, imported: "default" });
    }
    j++;
  }
  if (spec) for (const n of names) mod.imports.set(n.local, { from: spec, imported: n.imported });
  return j;
}

function parseReexport(mod: Module, i: number): number {
  const toks = mod.toks;
  let j = i + 1;
  if (toks[j]?.v === "*") {
    if (toks[j + 1]?.v === "as") {
      // export * as ns from 'x' — namespace re-export, record as import-like
      const ns = toks[j + 2]?.v;
      let k = j + 3;
      if (toks[k]?.v === "from" && toks[k + 1]?.t === "str" && ns) {
        mod.imports.set(ns, { from: toks[k + 1]!.v, imported: "*" });
        return k + 2;
      }
      return k;
    }
    if (toks[j + 1]?.v === "from" && toks[j + 2]?.t === "str") {
      mod.exportAll.push(toks[j + 2]!.v);
      return j + 3;
    }
    return j + 1;
  }
  // export { a, b as c } [from 'x']
  const end = matchTok(toks, j);
  const entries: { local: string; exported: string }[] = [];
  for (const [a, b] of splitTop(toks, j + 1, end)) {
    const ids = toks.slice(a, b).filter((x) => x.t === "id" && x.v !== "type" && x.v !== "as");
    if (ids.length === 1) entries.push({ local: ids[0]!.v, exported: ids[0]!.v });
    else if (ids.length >= 2) entries.push({ local: ids[0]!.v, exported: ids[1]!.v });
  }
  let k = end + 1;
  if (toks[k]?.v === "from" && toks[k + 1]?.t === "str") {
    const spec = toks[k + 1]!.v;
    for (const e of entries) mod.reexports.set(e.exported, { from: spec, imported: e.local });
    return k + 2;
  }
  // export { x } of a local/imported binding: consts/imports already cover it
  return k;
}

function matchTok(toks: Tok[], i: number): number {
  const open = toks[i]!.v;
  const close = open === "(" ? ")" : open === "[" ? "]" : "}";
  let depth = 0;
  for (let j = i; j < toks.length; j++) {
    if (toks[j]!.t !== "punct") continue;
    if (toks[j]!.v === open) depth++;
    else if (toks[j]!.v === close && --depth === 0) return j;
  }
  return toks.length - 1;
}

/** End of an initializer/declarator starting at `a`: top-level , or ; */
function declEnd(toks: Tok[], a: number): number {
  let depth = 0;
  let angle = 0;
  for (let j = a; j < toks.length; j++) {
    const t = toks[j]!;
    if (t.t === "punct" && "([{".includes(t.v)) depth++;
    else if (t.t === "punct" && ")]}".includes(t.v)) { if (depth === 0) return j; depth--; }
    else if (t.v === "<" && j > a && toks[j - 1]!.end === t.start && toks[j - 1]!.t === "id") angle++;
    else if (t.v === ">" && angle > 0) angle--;
    else if (t.v === ">>" && angle >= 2) angle -= 2;
    else if (depth === 0 && angle === 0 && (t.v === "," || t.v === ";")) return j;
  }
  return toks.length;
}

function parseVarDecl(mod: Module, i: number): number {
  const toks = mod.toks;
  let j = i + 1;
  while (j < toks.length) {
    // destructuring declaration: skip declarator
    if (toks[j]?.v === "{" || toks[j]?.v === "[") {
      j = matchTok(toks, j) + 1;
      // skip type annotation / initializer
      const end = declEnd(toks, j);
      j = end;
    } else if (toks[j]?.t === "id") {
      const name = toks[j]!.v;
      j++;
      // optional type annotation until top-level =
      let depth = 0;
      let eq = -1;
      for (let k = j; k < toks.length; k++) {
        const t = toks[k]!;
        if (t.t === "punct" && "([{<".includes(t.v)) depth++;
        else if (t.t === "punct" && ")]}>".includes(t.v)) depth--;
        else if (depth === 0 && t.v === "=") { eq = k; break; }
        else if (depth === 0 && (t.v === "," || t.v === ";")) break;
      }
      if (eq >= 0) {
        const end = declEnd(toks, eq + 1);
        mod.consts.set(name, { a: eq + 1, b: end });
        maybeArrowFunction(mod, name, eq + 1, end);
        j = end;
      }
    } else break;
    if (toks[j]?.v === ",") { j++; continue; }
    if (toks[j]?.v === ";") j++;
    break;
  }
  return j;
}

function maybeArrowFunction(mod: Module, name: string, a: number, b: number) {
  const toks = mod.toks;
  let j = a;
  if (toks[j]?.v === "async") j++;
  let params: string[] = [];
  if (toks[j]?.v === "(") {
    const end = matchTok(toks, j);
    params = splitTop(toks, j + 1, end).map(([x]) => toks[x]?.v ?? "");
    j = end + 1;
    // return type annotation until =>
    while (j < b && toks[j]!.v !== "=>") j++;
    if (j >= b) return;
    j++;
  } else if (toks[j]?.t === "id" && toks[j + 1]?.v === "=>") {
    params = [toks[j]!.v];
    j += 2;
  } else return;
  if (toks[j]?.v === "{") {
    const end = matchTok(toks, j);
    mod.functions.set(name, { params, ret: findReturn(toks, j + 1, end) });
  } else {
    mod.functions.set(name, { params, ret: { a: j, b } });
  }
}

function findReturn(toks: Tok[], a: number, b: number): Range | null {
  let depth = 0;
  for (let j = a; j < b; j++) {
    const t = toks[j]!;
    if (t.t === "punct" && "([{".includes(t.v)) depth++;
    else if (t.t === "punct" && ")]}".includes(t.v)) depth--;
    else if (depth === 0 && t.v === "return" && j + 1 < b && toks[j + 1]!.v !== ";") {
      return { a: j + 1, b: declEnd(toks, j + 1) };
    }
  }
  return null;
}

function parseFunctionDecl(mod: Module, i: number): number {
  const toks = mod.toks;
  let j = i + 1;
  if (toks[j]?.v === "*") j++;
  const name = toks[j]?.t === "id" ? toks[j]!.v : null;
  j++;
  if (toks[j]?.v === "<") { // generics
    let depth = 0;
    while (j < toks.length) {
      if (toks[j]!.v === "<") depth++;
      else if (toks[j]!.v === ">" && --depth === 0) { j++; break; }
      j++;
    }
  }
  let params: string[] = [];
  if (toks[j]?.v === "(") {
    const end = matchTok(toks, j);
    params = splitTop(toks, j + 1, end).map(([x]) => toks[x]?.v ?? "");
    j = end + 1;
  }
  while (j < toks.length && toks[j]!.v !== "{" && toks[j]!.v !== ";") j++;
  if (toks[j]?.v === "{") {
    const end = matchTok(toks, j);
    if (name) mod.functions.set(name, { params, ret: findReturn(toks, j + 1, end) });
    return end + 1;
  }
  return j + 1;
}

// ---------- composition ----------

interface Ctx {
  graph: ModuleGraph;
  procedures: Procedure[];
  losses: Loss[];
  zod: ZodState;
  visitedTerminals: Set<string>; // file:line of .query/.mutation token
}

function stripRange(mod: Module, r: Range): Range {
  let { a, b } = r;
  const t = mod.toks;
  for (;;) {
    while (a < b && t[a]!.v === "(" && matchTok(t, a) === b - 1) { a++; b--; }
    let depth = 0;
    let cut = -1;
    for (let i = a; i < b; i++) {
      const v = t[i]!.v;
      if (t[i]!.t === "punct" && "([{".includes(v)) depth++;
      else if (t[i]!.t === "punct" && ")]}".includes(v)) depth--;
      else if (depth === 0 && t[i]!.t === "id" && (v === "as" || v === "satisfies") && i > a) cut = i;
    }
    if (cut > a) { b = cut; continue; }
    return { a, b };
  }
}

interface Entry { key: string | null; spread: Range | null; value: Range; line: number }

function parseEntries(mod: Module, obj: Range): Entry[] {
  const t = mod.toks;
  const entries: Entry[] = [];
  for (const [a, b] of splitTop(t, obj.a + 1, obj.b - 1)) {
    if (t[a]!.v === "...") {
      entries.push({ key: null, spread: { a: a + 1, b }, value: { a, b }, line: t[a]!.line });
      continue;
    }
    // key: value | 'key': value | shorthand | [computed]: value | method
    let depth = 0;
    let colon = -1;
    for (let i = a; i < b; i++) {
      const v = t[i]!.v;
      if (t[i]!.t === "punct" && "([{".includes(v)) depth++;
      else if (t[i]!.t === "punct" && ")]}".includes(v)) depth--;
      else if (depth === 0 && v === ":") { colon = i; break; }
      else if (depth === 0 && v === "?" && t[i + 1]?.v === ":") { colon = i + 1; break; }
    }
    if (colon > a) {
      const keyTok = t[a]!;
      const key = keyTok.t === "id" || keyTok.t === "str" ? keyTok.v : null;
      entries.push({ key, spread: null, value: { a: colon + 1, b }, line: keyTok.line });
    } else if (b - a === 1 && t[a]!.t === "id") {
      entries.push({ key: t[a]!.v, spread: null, value: { a, b }, line: t[a]!.line });
    } else {
      entries.push({ key: null, spread: null, value: { a, b }, line: t[a]!.line });
    }
  }
  return entries;
}

interface ChainSeg { name: string; args: Range[] | null; at: number }

function parseChain(mod: Module, r: Range): { base: string; segs: ChainSeg[] } | null {
  const t = mod.toks;
  if (t[r.a]?.t !== "id") return null;
  const base = t[r.a]!.v;
  let i = r.a + 1;
  const segs: ChainSeg[] = [];
  while (i < r.b) {
    if (t[i]!.v !== "." && t[i]!.v !== "?.") return null;
    const nameTok = t[i + 1];
    if (!nameTok || nameTok.t !== "id") return null;
    const at = i + 1;
    i += 2;
    let args: Range[] | null = null;
    if (i < r.b && t[i]!.v === "(") {
      const m = matchTok(t, i);
      args = splitTop(t, i + 1, m).map(([a, b]) => ({ a, b }));
      i = m + 1;
    }
    segs.push({ name: nameTok.v, args, at });
  }
  return { base, segs };
}

const lineCache = new WeakMap<Module, string[]>();
function docAbove(mod: Module, line: number): string | undefined {
  let lines = lineCache.get(mod);
  if (!lines) { lines = mod.src.split("\n"); lineCache.set(mod, lines); }
  const out: string[] = [];
  for (let i = line - 2; i >= 0 && i >= line - 8; i--) {
    const s = lines[i]!.trim();
    if (s.startsWith("//")) out.unshift(s.replace(/^\/\/\s?/, ""));
    else if (s.startsWith("*") || s.startsWith("/*")) {
      out.unshift(s.replace(/^\/\*+\s?/, "").replace(/^\*\s?/, "").replace(/\*\/$/, "").trim());
      if (s.startsWith("/*")) break;
    } else break;
  }
  const text = out.join(" ").trim();
  return text || undefined;
}

function compose(ctx: Ctx, path: string, mod: Module, rawRange: Range, stack: string[], entryLine?: number) {
  const r = stripRange(mod, rawRange);
  const t = mod.toks;
  if (r.a >= r.b) return;
  const line = t[r.a]!.line;
  const loss = (tier: "T1" | "T2", construct: string, message: string, at = r.a) =>
    ctx.losses.push({ tier, construct, file: mod.rel, line: t[at]?.line ?? line, message });

  // t.router({...}) / router({...})
  const chain = parseChain(mod, r);
  if (chain && chain.segs.length === 1 && chain.segs[0]!.name === "router" && chain.segs[0]!.args?.length === 1) {
    const arg = stripRange(mod, chain.segs[0]!.args[0]!);
    if (t[arg.a]?.v === "{") return composeEntries(ctx, path, mod, arg, stack);
    // t.router(someObjectIdent)
    return compose(ctx, path, mod, arg, stack, entryLine);
  }
  // object literal of procedures/routers
  if (t[r.a]!.v === "{") return composeEntries(ctx, path, mod, r, stack);
  // procedure chain (incl. raw t.procedure)
  if (chain && (chain.base in BASES || chain.segs.some((s) => s.name === "query" || s.name === "mutation"))) {
    if (chain.base === "t" && chain.segs[0]?.name === "procedure") {
      loss("T1", "procedure/raw", `${path}: raw t.procedure (no auth/idempotency middleware); treated as public`);
      return finishProcedure(ctx, path, mod, chain.segs.slice(1), "public",
        chain.segs.filter((s) => s.name === "input" && s.args?.[0]).map((s) => ({ mod, range: s.args![0]! })), entryLine);
    }
    return emitProcedure(ctx, path, mod, r, chain, entryLine);
  }
  // bare identifier / namespace member reference
  if (chain && chain.segs.length === 0) {
    const key = `${path}|${mod.rel}:${chain.base}`;
    if (stack.includes(key)) { loss("T2", "router/cycle", `cyclic router reference ${chain.base} at ${path}`); return; }
    const resolved = ctx.graph.resolveIdent(mod, chain.base);
    if (!resolved) { loss("T2", "router/unresolved", `router value ${chain.base} at ${path || "<root>"} not resolvable`); return; }
    return compose(ctx, path, resolved.mod, resolved.range, [...stack, key], entryLine);
  }
  if (chain && chain.segs.length === 1 && chain.segs[0]!.args === null) {
    const imp = mod.imports.get(chain.base);
    if (imp?.imported === "*") {
      const target = ctx.graph.loadSpecifier(mod.abs, imp.from);
      const resolved = target ? ctx.graph.resolveExport(target, chain.segs[0]!.name) : null;
      if (resolved) return compose(ctx, path, resolved.mod, resolved.range, stack, entryLine);
    }
    // member of a local/imported procedure-object const
    const objResolved = ctx.graph.resolveIdent(mod, chain.base);
    if (objResolved) {
      const objRange = stripRange(objResolved.mod, objResolved.range);
      const ot = objResolved.mod.toks;
      const inner = ot[objRange.a]?.v === "{" ? objRange : null;
      if (inner) {
        const entry = parseEntries(objResolved.mod, inner).find((en) => en.key === chain.segs[0]!.name);
        if (entry) return compose(ctx, path, objResolved.mod, entry.value, stack, entry.line);
      }
    }
    loss("T2", "router/unresolved-member", `router value ${chain.base}.${chain.segs[0]!.name} at ${path} not resolvable`);
    return;
  }
  // unknown factory call: compose each argument at same path, named loss
  if (chain && chain.segs.length === 1 && chain.segs[0]!.name === "()" ) {
    loss("T1", "router/factory", `unknown router factory at ${path}; composing arguments`);
    return;
  }
  // direct call ident(args)
  if (t[r.a]!.t === "id" && t[r.a + 1]?.v === "(" && matchTok(t, r.a + 1) === r.b - 1) {
    const fn = ctx.graph.resolveFunction(mod, t[r.a]!.v);
    if (fn?.ret) {
      loss("T1", "router/factory", `router factory ${t[r.a]!.v}() at ${path || "<root>"} composed from its return value; factory parameters are host bindings`);
      return compose(ctx, path, fn.mod, fn.ret, stack, entryLine);
    }
    loss("T1", "router/factory", `unknown router factory ${t[r.a]!.v}() at ${path || "<root>"}; composing arguments`);
    for (const [a, b] of splitTop(t, r.a + 2, r.b - 1)) compose(ctx, path, mod, { a, b }, stack, entryLine);
    return;
  }
  loss("T2", "router/uncomposed", `value at ${path || "<root>"} is not a router/procedure: ${t.slice(r.a, Math.min(r.b, r.a + 8)).map((x) => x.v).join(" ")}`);
}

function composeEntries(ctx: Ctx, path: string, mod: Module, obj: Range, stack: string[]) {
  for (const entry of parseEntries(mod, obj)) {
    if (entry.spread) {
      compose(ctx, path, mod, entry.spread, stack, entry.line);
    } else if (entry.key !== null) {
      compose(ctx, path ? `${path}.${entry.key}` : entry.key, mod, entry.value, stack, entry.line);
    } else {
      ctx.losses.push({
        tier: "T2", construct: "router/entry", file: mod.rel, line: entry.line,
        message: `unparsed router entry under ${path || "<root>"}`,
      });
    }
  }
}

function emitProcedure(
  ctx: Ctx, path: string, mod: Module, r: Range,
  chain: { base: string; segs: ChainSeg[] }, entryLine?: number,
) {
  const t = mod.toks;
  let auth: AuthClass | null = BASES[chain.base] ?? null;
  let segs = chain.segs;
  if (!auth) {
    // base is a procedure-prefix const: resolve and prepend its chain
    const resolved = ctx.graph.resolveIdent(mod, chain.base);
    if (resolved) {
      const prefixRange = stripRange(resolved.mod, resolved.range);
      const prefix = parseChain(resolved.mod, prefixRange);
      if (prefix && BASES[prefix.base]) {
        auth = BASES[prefix.base]!;
        // prefix inputs are in resolved.mod; convert them there
        const prefixInputs = prefix.segs.filter((s) => s.name === "input" && s.args?.[0]);
        const inputs: { mod: Module; range: Range }[] = [
          ...prefixInputs.map((s) => ({ mod: resolved.mod, range: s.args![0]! })),
          ...segs.filter((s) => s.name === "input" && s.args?.[0]).map((s) => ({ mod, range: s.args![0]! })),
        ];
        return finishProcedure(ctx, path, mod, segs, auth, inputs, entryLine);
      }
    }
    ctx.losses.push({
      tier: "T2", construct: "procedure/base", file: mod.rel, line: t[r.a]!.line,
      message: `procedure at ${path} has unknown base ${chain.base}`,
    });
    return;
  }
  const inputs = segs
    .filter((s) => s.name === "input" && s.args?.[0])
    .map((s) => ({ mod, range: s.args![0]! }));
  finishProcedure(ctx, path, mod, segs, auth, inputs, entryLine);
}

function finishProcedure(
  ctx: Ctx, path: string, mod: Module, segs: ChainSeg[],
  auth: AuthClass, inputs: { mod: Module; range: Range }[], entryLine?: number,
) {
  const t = mod.toks;
  const terminal = segs.find((s) => s.name === "query" || s.name === "mutation" || s.name === "subscription");
  if (!terminal) {
    ctx.losses.push({
      tier: "T2", construct: "procedure/no-terminal", file: mod.rel,
      line: t[segs[0]?.at ?? 0]?.line ?? 1,
      message: `procedure chain at ${path} has no query/mutation terminal`,
    });
    return;
  }
  if (terminal.name === "subscription") {
    ctx.losses.push({
      tier: "T2", construct: "procedure/subscription", file: mod.rel, line: t[terminal.at]!.line,
      message: `subscription ${path} not converted (no subscription surface in registry)`,
    });
    return;
  }
  for (const seg of segs) {
    if (seg.name === "use") {
      ctx.losses.push({
        tier: "T1", construct: "procedure/middleware", file: mod.rel, line: t[seg.at]!.line,
        message: `${path}: .use() middleware semantics not in registry; body must enforce it`,
      });
    }
    if (seg.name === "meta" && seg.args?.[0]) {
      const arg = seg.args[0];
      const text = t.slice(arg.a, arg.b).map((x) => x.v).join(" ");
      if (/hostAccess\s*:\s*true/.test(text)) auth = "host";
    }
  }
  ctx.visitedTerminals.add(`${mod.rel}:${t[terminal.at]!.line}`);

  let inputSchema: JsonSchema | null = null;
  let inputExact = true;
  if (inputs.length) {
    const schemas: JsonSchema[] = [];
    for (const input of inputs) {
      const before = ctx.zod.losses.length;
      const res = zodToJsonSchema(ctx.graph.expr(input.mod, input.range), ctx.zod);
      const schema = { ...res.schema };
      if (res.optional) schema["x-slop-optional"] = true;
      schemas.push(schema);
      inputExact = inputExact && res.exact && ctx.zod.losses.length === before;
    }
    inputSchema = schemas.length === 1 ? schemas[0]! : mergeSchemas(schemas);
  }

  ctx.procedures.push({
    id: path,
    kind: terminal.name as "query" | "mutation",
    auth,
    inputSchema,
    inputExact,
    file: mod.rel,
    line: t[terminal.at]!.line,
    bodyRef: { module: mod.rel, line: t[terminal.at]!.line },
    description: entryLine ? docAbove(mod, entryLine) : undefined,
    effects: effectsOf(path, terminal.name as "query" | "mutation", auth),
  });
}

function mergeSchemas(schemas: JsonSchema[]): JsonSchema {
  if (schemas.every((s) => s.type === "object" && s.properties)) {
    const properties: Record<string, unknown> = {};
    const required = new Set<string>();
    for (const s of schemas) {
      Object.assign(properties, s.properties as object);
      for (const k of (s.required as string[] | undefined) ?? []) required.add(k);
    }
    const out: JsonSchema = { type: "object", properties };
    if (required.size) out.required = [...required];
    return out;
  }
  return { allOf: schemas };
}

// ---------- top level ----------

function listFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) listFiles(p, out);
    else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

/** All procedure-chain terminals in a module (definition census). */
function definitionTerminals(mod: Module): { file: string; line: number }[] {
  const t = mod.toks;
  const out: { file: string; line: number }[] = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i]!.t !== "id" || !(t[i]!.v in BASES)) continue;
    // walk chain suffixes
    let j = i + 1;
    while (t[j]?.v === "." && t[j + 1]?.t === "id") {
      const name = t[j + 1]!.v;
      if ((name === "query" || name === "mutation") && t[j + 2]?.v === "(") {
        out.push({ file: mod.rel, line: t[j + 1]!.line });
        break;
      }
      j += 2;
      if (t[j]?.v === "(") j = matchTok(t, j) + 1;
      else break;
    }
  }
  return out;
}

export function extractRegistry(root: string, opts: ExtractOptions = {}): Registry {
  const graph = new ModuleGraph(root);
  const serverDir = join(graph.root, opts.serverDir ?? "packages/server/src");
  const files = listFiles(serverDir);
  const modules: Module[] = [];
  for (const f of files) {
    const mod = graph.load(f);
    if (mod) modules.push(mod);
  }
  const ctx: Ctx = {
    graph,
    procedures: [],
    losses: [],
    zod: newZodState(),
    visitedTerminals: new Set(),
  };
  const entryAbs = join(graph.root, opts.entry ?? "packages/server/src/trpc.ts");
  const entryMod = graph.load(entryAbs);
  if (!entryMod) throw new Error(`entry module not found: ${entryAbs}`);
  const entryName = opts.entryExport ?? "appRouter";
  const entryRange = entryMod.consts.get(entryName);
  if (!entryRange) throw new Error(`${entryName} not found in ${entryMod.rel}`);
  compose(ctx, "", entryMod, entryRange, []);

  const definitions = modules.flatMap(definitionTerminals);
  const unreachable = definitions.filter((d) => !ctx.visitedTerminals.has(`${d.file}:${d.line}`));
  const losses = [...ctx.losses, ...ctx.zod.losses];
  const withInput = ctx.procedures.filter((p) => p.inputSchema !== null);
  const inputExact = withInput.filter((p) => p.inputExact).length;
  const byAuth: Record<AuthClass, number> = { public: 0, protected: 0, host: 0 };
  for (const p of ctx.procedures) byAuth[p.auth]++;
  const ranked = (m: Map<string, number>): [string, number][] =>
    [...m.entries()].sort((a, b) => b[1] - a[1]);

  // JS object semantics: a later spread/entry overrides an earlier id.
  const byId = new Map<string, Procedure>();
  for (const p of ctx.procedures) {
    const prev = byId.get(p.id);
    if (prev) {
      losses.push({
        tier: "T1", construct: "router/duplicate-id", file: p.file, line: p.line,
        message: `${p.id} defined twice (${prev.file}:${prev.line} overridden by ${p.file}:${p.line}); last wins`,
      });
    }
    byId.set(p.id, p);
  }
  ctx.procedures = [...byId.values()];
  ctx.procedures.sort((a, b) => a.id.localeCompare(b.id));
  return {
    schema: "slop.convert/1",
    router: { module: entryMod.rel, export: entryName },
    procedures: ctx.procedures,
    losses,
    stats: {
      reachable: ctx.procedures.length,
      queries: ctx.procedures.filter((p) => p.kind === "query").length,
      mutations: ctx.procedures.filter((p) => p.kind === "mutation").length,
      byAuth,
      withInput: withInput.length,
      inputExact,
      schemaCoveragePct: withInput.length
        ? Math.round((inputExact / withInput.length) * 1000) / 10
        : 100,
      definitionsFound: definitions.length,
      unreachable,
      zodConstructors: ranked(ctx.zod.constructors),
      zodChainMethods: ranked(ctx.zod.chainMethods),
      filesScanned: modules.length,
    },
  };
}
