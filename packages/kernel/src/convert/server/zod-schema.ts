// Zod expression -> JSON Schema, for the shapes DockFlow actually uses.
// Anything not representable exactly is a named loss (T1: schema kept,
// semantics dropped; T2: schema unknown), never a silent approximation.

import { splitTop, type Tok } from "./scan";
import type { JsonSchema, Loss } from "./types";

/** A token range in some module, with that module's name resolution. */
export interface Expr {
  toks: Tok[];
  a: number;
  b: number;
  file: string;
  resolveIdent: (name: string) => Expr | null;
  resolveFn: (name: string) => { params: string[]; ret: Expr } | null;
}

export interface ZodState {
  losses: Loss[];
  constructors: Map<string, number>;
  chainMethods: Map<string, number>;
  depth: number;
  subst: Map<string, Expr>;
  seen: Set<string>;
  /** Memoized conversions by file:range (shared schema consts convert once;
   *  constructor/chain counts are therefore per unique schema expression). */
  cache: Map<string, ZodResult>;
}

export function newZodState(): ZodState {
  return {
    losses: [],
    constructors: new Map(),
    chainMethods: new Map(),
    depth: 0,
    subst: new Map(),
    seen: new Set(),
    cache: new Map(),
  };
}

export interface ZodResult {
  schema: JsonSchema;
  exact: boolean;
  optional: boolean;
  /** Schema before the last optional/nullable/default wrapper (.unwrap) */
  inner?: ZodResult;
}

const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

function loss(st: ZodState, tier: "T1" | "T2", construct: string, e: Expr, at: number, msg: string) {
  st.losses.push({ tier, construct, file: e.file, line: e.toks[at]?.line ?? 1, message: msg });
}

/** Strip outer parens and trailing `as ...` / `satisfies ...`. */
function strip(e: Expr): Expr {
  let { a, b } = e;
  const t = e.toks;
  for (;;) {
    while (a < b && t[a]!.v === "(" && matchAt(t, a) === b - 1) { a++; b--; }
    // trailing `as const` / `as Type` / `satisfies Type` at top level
    let depth = 0;
    let cut = -1;
    for (let i = a; i < b; i++) {
      const v = t[i]!.v;
      if (t[i]!.t === "punct" && "([{".includes(v)) depth++;
      else if (t[i]!.t === "punct" && ")]}".includes(v)) depth--;
      else if (depth === 0 && t[i]!.t === "id" && (v === "as" || v === "satisfies") && i > a) cut = i;
    }
    if (cut > a) { b = cut; continue; }
    break;
  }
  return { ...e, a, b };
}

function matchAt(t: Tok[], i: number): number {
  const open = t[i]!.v;
  const close = open === "(" ? ")" : open === "[" ? "]" : "}";
  let depth = 0;
  for (let j = i; j < t.length; j++) {
    if (t[j]!.t !== "punct") continue;
    if (t[j]!.v === open) depth++;
    else if (t[j]!.v === close && --depth === 0) return j;
  }
  return -1;
}

function literalValue(e: Expr): { ok: boolean; value?: unknown } {
  const s = strip(e);
  const t = s.toks;
  if (s.b - s.a === 1) {
    const tok = t[s.a]!;
    if (tok.t === "str") return { ok: true, value: tok.v };
    if (tok.t === "tpl" && !tok.v.includes("${")) return { ok: true, value: tok.v };
    if (tok.t === "num") return { ok: true, value: Number(tok.v.replace(/_/g, "").replace(/n$/, "")) };
    if (tok.v === "true") return { ok: true, value: true };
    if (tok.v === "false") return { ok: true, value: false };
    if (tok.v === "null") return { ok: true, value: null };
    if (tok.v === "undefined") return { ok: true, value: undefined };
  }
  if (s.b - s.a === 2 && t[s.a]!.v === "-" && t[s.a + 1]!.t === "num")
    return { ok: true, value: -Number(t[s.a + 1]!.v) };
  return { ok: false };
}

function stringArray(e: Expr, st: ZodState): string[] | null {
  const s = strip(e);
  const t = s.toks;
  if (t[s.a]?.v === "[") {
    const out: string[] = [];
    for (const [a, b] of splitTop(t, s.a + 1, s.b - 1)) {
      const lit = literalValue({ ...s, a, b });
      if (typeof lit.value !== "string") return null;
      out.push(lit.value);
    }
    return out;
  }
  if (s.b - s.a === 3 && t[s.a]!.t === "id" && t[s.a + 1]!.v === "." && t[s.a + 2]!.t === "id") {
    const resolved = s.resolveIdent(t[s.a]!.v);
    if (resolved) {
      const r = strip(resolved);
      if (r.toks[r.a]?.v === "{") {
        for (const [a, b] of splitTop(r.toks, r.a + 1, r.b - 1)) {
          const colon = findTop(r.toks, a, b, ":");
          if (colon > a && r.toks[a]!.v === t[s.a + 2]!.v)
            return stringArray({ ...r, a: colon + 1, b }, st);
        }
      }
    }
    return null;
  }
  if (s.b - s.a === 1 && t[s.a]!.t === "id") {
    const name = t[s.a]!.v;
    const sub = st.subst.get(name);
    if (sub) return stringArray(sub, st);
    const resolved = s.resolveIdent(name);
    if (resolved) {
      const r = strip(resolved);
      if (r.toks[r.a]?.v === "{") {
        // const object: enum values are its string values
        const out: string[] = [];
        for (const [a, b] of splitTop(r.toks, r.a + 1, r.b - 1)) {
          const colon = findTop(r.toks, a, b, ":");
          if (colon < 0) return null;
          const lit = literalValue({ ...r, a: colon + 1, b });
          if (typeof lit.value !== "string") return null;
          out.push(lit.value);
        }
        return out;
      }
      return stringArray(resolved, st);
    }
  }
  return null;
}

function findTop(t: Tok[], a: number, b: number, v: string): number {
  let depth = 0;
  for (let i = a; i < b; i++) {
    if (t[i]!.t === "punct" && "([{".includes(t[i]!.v)) depth++;
    else if (t[i]!.t === "punct" && ")]}".includes(t[i]!.v)) depth--;
    else if (depth === 0 && t[i]!.v === v) return i;
  }
  return -1;
}

interface Suffix { name: string; args: [number, number][] | null; at: number }

/** Parse `primary (.name(args)?)*`; returns primary end + suffixes. */
function parseChain(e: Expr): { primaryEnd: number; suffixes: Suffix[] } | null {
  const t = e.toks;
  let i = e.a;
  if (i >= e.b) return null;
  // primary: ident | literal | bracketed
  if (t[i]!.t === "punct" && "([{".includes(t[i]!.v)) {
    const m = matchAt(t, i);
    if (m < 0) return null;
    i = m + 1;
  } else {
    i++;
  }
  const primaryEnd = i;
  const suffixes: Suffix[] = [];
  while (i < e.b) {
    if (t[i]!.v === "." || t[i]!.v === "?.") {
      const nameTok = t[i + 1];
      if (!nameTok || nameTok.t !== "id") return null;
      const at = i + 1;
      i += 2;
      let args: [number, number][] | null = null;
      if (i < e.b && t[i]!.v === "(") {
        const m = matchAt(t, i);
        if (m < 0) return null;
        args = splitTop(t, i + 1, m);
        i = m + 1;
      }
      suffixes.push({ name: nameTok.v, args, at });
    } else if (t[i]!.v === "(") {
      // direct call of primary: helper(args) — handled by caller via marker
      const m = matchAt(t, i);
      if (m < 0) return null;
      suffixes.push({ name: "()", args: splitTop(t, i + 1, m), at: i });
      i = m + 1;
    } else if (t[i]!.v === "[") {
      const m = matchAt(t, i);
      if (m < 0) return null;
      suffixes.push({ name: "[]", args: [[i + 1, m]], at: i });
      i = m + 1;
    } else if (t[i]!.v === "<") {
      // generic arguments on a call: skip balanced <>
      let depth = 0;
      while (i < e.b) {
        if (t[i]!.v === "<") depth++;
        else if (t[i]!.v === ">" && --depth === 0) { i++; break; }
        i++;
      }
    } else return null;
  }
  return { primaryEnd, suffixes };
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function zodToJsonSchema(raw: Expr, st: ZodState): ZodResult {
  if (st.subst.size === 0) {
    const key = `${raw.file}:${raw.a}:${raw.b}`;
    const hit = st.cache.get(key);
    // Schemas are treated as immutable after conversion (chain application
    // copies before mutating), so cached results are shared, not cloned.
    if (hit) return hit;
    const result = zodToJsonSchemaInner(raw, st);
    st.cache.set(key, result);
    return result;
  }
  return zodToJsonSchemaInner(raw, st);
}

function zodToJsonSchemaInner(raw: Expr, st: ZodState): ZodResult {
  const e = strip(raw);
  const t = e.toks;
  const fail = (construct: string, msg: string): ZodResult => {
    loss(st, "T2", construct, e, e.a, msg);
    return { schema: {}, exact: false, optional: false };
  };
  if (st.depth > 40) return fail("zod/recursion", "schema nesting too deep / cyclic reference");
  if (e.a >= e.b) return fail("zod/empty", "empty schema expression");

  const chain = parseChain(e);
  if (!chain) return fail("zod/unparsed", `cannot parse schema expression: ${src(e).slice(0, 80)}`);
  const head = t[e.a]!;
  let result: ZodResult;
  let suffixStart = 0;

  if (head.t === "id" && head.v === "z" && chain.suffixes[0]?.args) {
    // z.ctor(args) or z.coerce.ctor(args)
    let ctor = chain.suffixes[0]!;
    let ctorName = ctor.name;
    suffixStart = 1;
    if (ctorName === "coerce" && chain.suffixes[1]?.args) {
      ctor = chain.suffixes[1]!;
      ctorName = `coerce.${ctor.name}`;
      suffixStart = 2;
    }
    bump(st.constructors, ctorName);
    result = zodConstructor(ctorName, ctor, e, st);
  } else if (head.t === "id" && chain.suffixes[0]?.name === "()") {
    // helper call: resolve function, substitute params, convert its return
    const fn = e.resolveFn(head.v);
    const call = chain.suffixes[0]!;
    if (!fn) {
      bump(st.constructors, `helper:${head.v}`);
      return fail("zod/helper-call", `schema helper ${head.v}() not resolvable to a Zod expression`);
    }
    bump(st.constructors, `helper:${head.v}`);
    const subst = new Map(st.subst);
    fn.params.forEach((p, idx) => {
      const arg = call.args?.[idx];
      if (arg) subst.set(p, { ...e, a: arg[0], b: arg[1] });
    });
    st.depth++;
    const inner = zodToJsonSchema(fn.ret, { ...st, subst, depth: st.depth });
    st.depth--;
    result = inner;
    suffixStart = 1;
  } else if (head.t === "id" && chain.primaryEnd === e.a + 1 && chain.suffixes.length === 0) {
    // bare identifier: referenced schema const, or substituted param
    const sub = st.subst.get(head.v);
    if (sub) {
      st.depth++;
      result = zodToJsonSchema(sub, { ...st, depth: st.depth });
      st.depth--;
      return result;
    }
    const key = `${e.file}:${head.v}`;
    if (st.seen.has(key)) return fail("zod/cycle", `cyclic schema reference ${head.v}`);
    const resolved = e.resolveIdent(head.v);
    if (!resolved) return fail("zod/unresolved-ident", `schema identifier ${head.v} not resolvable`);
    st.seen.add(key);
    st.depth++;
    result = zodToJsonSchema(resolved, { ...st, depth: st.depth });
    st.depth--;
    st.seen.delete(key);
    return result;
  } else if (head.t === "id" && chain.suffixes.length > 0 && chain.suffixes[0]!.name !== "()") {
    // identifier with chain: referencedSchema.optional() etc. Resolve head
    // as a schema, then apply suffixes — unless head is a namespace whose
    // member is the schema (schemas.foo), tried first.
    const member = chain.suffixes[0]!;
    if (member.args === null) {
      const shapeResolved = e.resolveIdent(head.v);
      if (shapeResolved) {
        const sr = strip(shapeResolved);
        if (sr.toks[sr.a]?.v === "{") {
          for (const [x, y] of splitTop(sr.toks, sr.a + 1, sr.b - 1)) {
            const colon = findTop(sr.toks, x, y, ":");
            if (colon > x && sr.toks[x]!.v === member.name) {
              st.depth++;
              result = zodToJsonSchema({ ...sr, a: colon + 1, b: y }, { ...st, depth: st.depth });
              st.depth--;
              suffixStart = 1;
              for (let i = suffixStart; i < chain.suffixes.length; i++)
                result = applyChain(result, chain.suffixes[i]!, e, st);
              return result;
            }
          }
        }
      }
    }
    const nsResolved = member.args === null ? e.resolveIdent(`${head.v}.${member.name}`) : null;
    if (nsResolved) {
      st.depth++;
      result = zodToJsonSchema(nsResolved, { ...st, depth: st.depth });
      st.depth--;
      suffixStart = 1;
    } else {
      const sub = st.subst.get(head.v);
      const resolved = sub ?? e.resolveIdent(head.v);
      if (!resolved) return fail("zod/unresolved-ident", `schema identifier ${head.v} not resolvable`);
      st.depth++;
      result = zodToJsonSchema(resolved, { ...st, depth: st.depth });
      st.depth--;
      suffixStart = 0;
    }
  } else {
    return fail("zod/unparsed", `unsupported schema expression: ${src(e).slice(0, 80)}`);
  }

  for (let i = suffixStart; i < chain.suffixes.length; i++) {
    const seg = chain.suffixes[i]!;
    if (seg.name === "shape" && chain.suffixes[i + 1] && chain.suffixes[i + 1]!.args === null) {
      // schema.shape.field — the field's own schema
      bump(st.chainMethods, "shape");
      const props = result.schema.properties as Record<string, JsonSchema> | undefined;
      const field = chain.suffixes[i + 1]!.name;
      if (props && field in props) {
        const required = (result.schema.required as string[] | undefined) ?? [];
        result = { schema: props[field]!, exact: result.exact, optional: !required.includes(field) };
      } else {
        loss(st, "T2", "zod/shape-field", e, seg.at, `.shape.${field} not in converted object schema`);
        result = { schema: {}, exact: false, optional: false };
      }
      i++;
      continue;
    }
    result = applyChain(result, seg, e, st);
  }
  return result;
}

function src(e: Expr): string {
  return e.toks.slice(e.a, e.b).map((x) => x.v).join(" ");
}

function argExpr(e: Expr, s: Suffix, idx: number): Expr | null {
  const a = s.args?.[idx];
  return a ? { ...e, a: a[0], b: a[1] } : null;
}

function subSchema(e: Expr, s: Suffix, idx: number, st: ZodState): ZodResult {
  const a = argExpr(e, s, idx);
  if (!a) {
    loss(st, "T2", "zod/missing-arg", e, s.at, "missing schema argument");
    return { schema: {}, exact: false, optional: false };
  }
  st.depth++;
  const r = zodToJsonSchema(a, { ...st, depth: st.depth });
  st.depth--;
  return r;
}

function zodConstructor(name: string, s: Suffix, e: Expr, st: ZodState): ZodResult {
  const ok = (schema: JsonSchema, exact = true): ZodResult => ({ schema, exact, optional: false });
  switch (name) {
    case "string": return ok({ type: "string" });
    case "number": case "coerce.number": return ok({ type: "number" });
    case "boolean": case "coerce.boolean": return ok({ type: "boolean" });
    case "bigint": case "coerce.bigint":
      loss(st, "T1", "zod/bigint", e, s.at, "bigint has no JSON type; emitted as integer");
      return ok({ type: "integer" }, false);
    case "date": case "coerce.date":
      loss(st, "T1", "zod/date", e, s.at, "Date input emitted as date-time string");
      return ok({ type: "string", format: "date-time" }, false);
    case "null": return ok({ type: "null" });
    case "undefined": case "void": return ok({ type: "null" });
    case "unknown": case "any": return ok({});
    case "never": return ok({ not: {} });
    case "nan":
      loss(st, "T1", "zod/nan", e, s.at, "NaN not representable in JSON");
      return ok({ type: "number" }, false);
    case "symbol": case "function": case "custom": case "instanceof": case "file": {
      loss(st, "T2", `zod/${name}`, e, s.at, `z.${name}() has no JSON Schema equivalent`);
      return ok({}, false);
    }
    case "literal": {
      const a = argExpr(e, s, 0);
      if (!a) return ok({}, false);
      const arr = stringArray(a, st);
      if (arr) return ok({ enum: arr });
      const lit = literalValue(a);
      if (lit.ok) return ok({ const: lit.value });
      loss(st, "T2", "zod/literal", e, s.at, "non-literal z.literal argument");
      return ok({}, false);
    }
    case "enum": case "nativeEnum": {
      const a = argExpr(e, s, 0);
      const arr = a ? stringArray(a, st) : null;
      if (arr) return ok({ type: "string", enum: arr });
      loss(st, "T2", "zod/enum", e, s.at, "z.enum argument not a resolvable string list");
      return ok({ type: "string" }, false);
    }
    case "array": {
      const inner = subSchema(e, s, 0, st);
      return ok({ type: "array", items: inner.schema }, inner.exact);
    }
    case "object": case "strictObject": case "looseObject": {
      const a = argExpr(e, s, 0);
      if (!a) return ok({ type: "object" }, false);
      return objectSchema(a, e, st, name);
    }
    case "record": case "partialRecord": {
      const hasKey = (s.args?.length ?? 0) >= 2;
      const val = subSchema(e, s, hasKey ? 1 : 0, st);
      let exact = val.exact;
      if (hasKey) {
        const key = subSchema(e, s, 0, st);
        exact = exact && key.exact;
        const schema: JsonSchema = { type: "object", additionalProperties: val.schema };
        if (Array.isArray(key.schema.enum)) {
          schema.propertyNames = { enum: key.schema.enum };
        } else if (key.schema.pattern) {
          schema.propertyNames = { pattern: key.schema.pattern };
        }
        return ok(schema, exact);
      }
      return ok({ type: "object", additionalProperties: val.schema }, exact);
    }
    case "tuple": {
      const a = argExpr(e, s, 0);
      if (!a) return ok({ type: "array" }, false);
      const items: JsonSchema[] = [];
      let exact = true;
      const inner = strip(a);
      if (inner.toks[inner.a]?.v === "[") {
        for (const [x, y] of splitTop(inner.toks, inner.a + 1, inner.b - 1)) {
          st.depth++;
          const r = zodToJsonSchema({ ...inner, a: x, b: y }, { ...st, depth: st.depth });
          st.depth--;
          items.push(r.schema);
          exact = exact && r.exact;
        }
      } else exact = false;
      return ok({ type: "array", prefixItems: items, items: false, minItems: items.length, maxItems: items.length }, exact);
    }
    case "union": {
      const a = argExpr(e, s, 0);
      if (!a) return ok({}, false);
      const inner = strip(a);
      const options: JsonSchema[] = [];
      let exact = true;
      if (inner.toks[inner.a]?.v === "[") {
        for (const [x, y] of splitTop(inner.toks, inner.a + 1, inner.b - 1)) {
          st.depth++;
          const r = zodToJsonSchema({ ...inner, a: x, b: y }, { ...st, depth: st.depth });
          st.depth--;
          options.push(r.schema);
          exact = exact && r.exact;
        }
        return ok({ anyOf: options }, exact);
      }
      loss(st, "T2", "zod/union", e, s.at, "z.union argument not an array literal");
      return ok({}, false);
    }
    case "discriminatedUnion": {
      const a = argExpr(e, s, 1);
      if (!a) return ok({}, false);
      const inner = strip(a);
      const options: JsonSchema[] = [];
      let exact = true;
      if (inner.toks[inner.a]?.v === "[") {
        for (const [x, y] of splitTop(inner.toks, inner.a + 1, inner.b - 1)) {
          st.depth++;
          const r = zodToJsonSchema({ ...inner, a: x, b: y }, { ...st, depth: st.depth });
          st.depth--;
          options.push(r.schema);
          exact = exact && r.exact;
        }
        return ok({ anyOf: options }, exact);
      }
      loss(st, "T2", "zod/discriminatedUnion", e, s.at, "options not an array literal");
      return ok({}, false);
    }
    case "intersection": {
      const l = subSchema(e, s, 0, st);
      const r = subSchema(e, s, 1, st);
      return ok({ allOf: [l.schema, r.schema] }, l.exact && r.exact);
    }
    case "lazy": {
      // z.lazy(() => schema)
      const a = argExpr(e, s, 0);
      if (a) {
        const arrow = findTop(a.toks, a.a, a.b, "=>");
        if (arrow > 0) {
          st.depth++;
          const r = zodToJsonSchema({ ...a, a: arrow + 1 }, { ...st, depth: st.depth });
          st.depth--;
          loss(st, "T1", "zod/lazy", e, s.at, "recursive schema inlined once; recursion not represented");
          return { ...r, exact: false };
        }
      }
      loss(st, "T2", "zod/lazy", e, s.at, "z.lazy body not an arrow returning a schema");
      return ok({}, false);
    }
    case "preprocess": case "pipe": {
      const inner = subSchema(e, s, name === "pipe" ? 0 : 1, st);
      loss(st, "T1", `zod/${name}`, e, s.at, `z.${name} transform semantics not in JSON Schema`);
      return { ...inner, exact: false };
    }
    case "set": {
      const inner = subSchema(e, s, 0, st);
      loss(st, "T1", "zod/set", e, s.at, "Set emitted as array");
      return ok({ type: "array", items: inner.schema, uniqueItems: true }, false);
    }
    case "map": {
      loss(st, "T1", "zod/map", e, s.at, "Map emitted as object");
      return ok({ type: "object" }, false);
    }
    case "promise": {
      loss(st, "T2", "zod/promise", e, s.at, "z.promise has no JSON equivalent");
      return ok({}, false);
    }
    default: {
      loss(st, "T2", `zod/${name}`, e, s.at, `z.${name} not converted`);
      return ok({}, false);
    }
  }
}

function objectSchema(a: Expr, e: Expr, st: ZodState, kind: string): ZodResult {
  const inner = strip(a);
  const t = inner.toks;
  if (t[inner.a]?.v !== "{") {
    // z.object(someShapeIdent)
    if (inner.b - inner.a === 1 && t[inner.a]!.t === "id") {
      const resolved = inner.resolveIdent(t[inner.a]!.v);
      if (resolved) return objectSchema(resolved, e, st, kind);
    }
    loss(st, "T2", "zod/object-shape", e, inner.a, "z.object argument not an object literal");
    return { schema: { type: "object" }, exact: false, optional: false };
  }
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  let exact = true;
  for (const [x, y] of splitTop(t, inner.a + 1, inner.b - 1)) {
    if (t[x]!.v === "...") {
      // spread of another shape/schema: plain shape object literal,
      // referenced shape const, schema.shape, or a whole z.object
      const spreadExpr = strip({ ...inner, a: x + 1, b: y });
      const stoks = spreadExpr.toks;
      let r: ZodResult;
      if (stoks[spreadExpr.b - 1]?.v === "shape" && stoks[spreadExpr.b - 2]?.v === ".") {
        st.depth++;
        r = zodToJsonSchema({ ...spreadExpr, b: spreadExpr.b - 2 }, { ...st, depth: st.depth });
        st.depth--;
      } else if (stoks[spreadExpr.a]?.v === "{") {
        r = objectSchema(spreadExpr, e, st, "object");
      } else if (spreadExpr.b - spreadExpr.a === 1 && stoks[spreadExpr.a]!.t === "id"
        && (() => { const rr = spreadExpr.resolveIdent(stoks[spreadExpr.a]!.v); return rr && strip(rr).toks[strip(rr).a]?.v === "{"; })()) {
        const rr = spreadExpr.resolveIdent(stoks[spreadExpr.a]!.v)!;
        r = objectSchema(rr, e, st, "object");
      } else {
        st.depth++;
        r = zodToJsonSchema(spreadExpr, { ...st, depth: st.depth });
        st.depth--;
      }
      const props = r.schema.properties as Record<string, JsonSchema> | undefined;
      if (props) {
        Object.assign(properties, props);
        for (const k of (r.schema.required as string[] | undefined) ?? []) if (!required.includes(k)) required.push(k);
        exact = exact && r.exact;
      } else {
        loss(st, "T1", "zod/object-spread", inner, x, "spread shape not resolvable to properties");
        exact = false;
      }
      continue;
    }
    const colon = findTop(t, x, y, ":");
    if (colon < 0) {
      // shorthand { foo } — value is identifier foo
      if (y - x === 1 && t[x]!.t === "id") {
        st.depth++;
        const r = zodToJsonSchema({ ...inner, a: x, b: y }, { ...st, depth: st.depth });
        st.depth--;
        properties[t[x]!.v] = r.schema;
        if (!r.optional) required.push(t[x]!.v);
        exact = exact && r.exact;
        continue;
      }
      loss(st, "T1", "zod/object-entry", inner, x, "unparsed object entry");
      exact = false;
      continue;
    }
    const keyTok = t[x]!;
    if (keyTok.t !== "id" && keyTok.t !== "str") {
      loss(st, "T1", "zod/object-key", inner, x, "computed object key in schema");
      exact = false;
      continue;
    }
    st.depth++;
    const r = zodToJsonSchema({ ...inner, a: colon + 1, b: y }, { ...st, depth: st.depth });
    st.depth--;
    properties[keyTok.v] = r.schema;
    if (!r.optional) required.push(keyTok.v);
    exact = exact && r.exact;
  }
  const schema: JsonSchema = { type: "object", properties };
  if (required.length) schema.required = required;
  if (kind === "strictObject") schema.additionalProperties = false;
  return { schema, exact, optional: false };
}

function applyChain(r: ZodResult, s: Suffix, e: Expr, st: ZodState): ZodResult {
  bump(st.chainMethods, s.name);
  const schema: JsonSchema = { ...r.schema };
  let exact = r.exact;
  let optional = r.optional;
  const argLit = (idx = 0) => {
    const a = argExpr(e, s, idx);
    return a ? literalValue(a) : { ok: false as const };
  };
  const num = (idx = 0): number | null => {
    const a = argExpr(e, s, idx);
    return a ? evalNumber(a, st) : null;
  };
  const t1 = (msg: string) => {
    loss(st, "T1", `zod-chain/${s.name}`, e, s.at, msg);
    exact = false;
  };
  let inner = r.inner;
  switch (s.name) {
    case "optional": optional = true; inner = r; break;
    case "nullable":
      return { schema: { anyOf: [schema, { type: "null" }] }, exact, optional,
        inner: r };
    case "nullish":
      optional = true;
      return { schema: { anyOf: [schema, { type: "null" }] }, exact, optional,
        inner: r };
    case "default": case "prefault": {
      const lit = argLit();
      if (lit.ok && lit.value !== undefined) schema.default = lit.value;
      optional = true;
      inner = r;
      break;
    }
    case "catch": {
      const lit = argLit();
      if (lit.ok && lit.value !== undefined) schema.default = lit.value;
      t1(".catch fallback semantics not in JSON Schema");
      break;
    }
    case "describe": {
      const lit = argLit();
      if (typeof lit.value === "string") schema.description = lit.value;
      break;
    }
    case "meta": break; // metadata only
    case "brand": case "readonly": break;
    case "min": case "gte": {
      const v = num(); if (v === null) { t1(".min argument not a number literal"); break; }
      if (schema.type === "string") schema.minLength = v;
      else if (schema.type === "array") schema.minItems = v;
      else schema.minimum = v;
      break;
    }
    case "max": case "lte": {
      const v = num(); if (v === null) { t1(".max argument not a number literal"); break; }
      if (schema.type === "string") schema.maxLength = v;
      else if (schema.type === "array") schema.maxItems = v;
      else schema.maximum = v;
      break;
    }
    case "length": {
      const v = num(); if (v === null) { t1(".length argument not a number literal"); break; }
      if (schema.type === "array") { schema.minItems = v; schema.maxItems = v; }
      else { schema.minLength = v; schema.maxLength = v; }
      break;
    }
    case "nonempty":
      if (schema.type === "array") schema.minItems = 1; else schema.minLength = 1;
      break;
    case "int": schema.type = "integer"; break;
    case "positive": schema.exclusiveMinimum = 0; break;
    case "nonnegative": schema.minimum = 0; break;
    case "negative": schema.exclusiveMaximum = 0; break;
    case "nonpositive": schema.maximum = 0; break;
    case "gt": { const v = num(); if (v !== null) schema.exclusiveMinimum = v; else t1(".gt argument not literal"); break; }
    case "lt": { const v = num(); if (v !== null) schema.exclusiveMaximum = v; else t1(".lt argument not literal"); break; }
    case "multipleOf": case "step": { const v = num(); if (v !== null) schema.multipleOf = v; else t1("argument not literal"); break; }
    case "finite": case "safe": break;
    case "uuid": schema.format = "uuid"; break;
    case "email": schema.format = "email"; break;
    case "url": schema.format = "uri"; break;
    case "datetime": schema.format = "date-time"; break;
    case "date": schema.format = "date"; break;
    case "time": schema.format = "time"; break;
    case "ip": case "ipv4": schema.format = "ipv4"; break;
    case "ipv6": schema.format = "ipv6"; break;
    case "regex": {
      const a = argExpr(e, s, 0);
      const tok = a ? a.toks[a.a] : undefined;
      if (tok?.t === "regex") {
        const m = /^\/(.*)\/[a-z]*$/s.exec(tok.v);
        if (m) schema.pattern = m[1];
      } else t1(".regex argument not a regex literal");
      break;
    }
    case "startsWith": { const lit = argLit(); if (typeof lit.value === "string") schema.pattern = `^${escRe(lit.value)}`; else t1("argument not literal"); break; }
    case "endsWith": { const lit = argLit(); if (typeof lit.value === "string") schema.pattern = `${escRe(lit.value)}$`; else t1("argument not literal"); break; }
    case "includes": { const lit = argLit(); if (typeof lit.value === "string") schema.pattern = escRe(lit.value); else t1("argument not literal"); break; }
    case "trim": case "toLowerCase": case "toUpperCase":
      // Exact: the transform wraps the schema-so-far as its input, so
      // chain order is preserved — constraints before .trim() validate
      // the raw string, constraints after it validate the trimmed one
      // (z.string().trim().min(1) rejects "   "). validateSchema below
      // is the canonical consumer; surfaces apply the same spec.
      return { schema: { type: "string", "x-slop-transform": s.name,
        "x-slop-input": schema }, exact, optional };
    case "refine": case "superRefine": case "check": {
      // Arbitrary predicate: not JSON Schema. Carry its source so the
      // obligation is exact data for a runtime, never silently dropped.
      const a = argExpr(e, s, 0);
      if (a) schema[`x-slop-${s.name}`] = src(a);
      t1(`.${s.name} custom validation not in JSON Schema`);
      break;
    }
    case "transform": {
      const a = argExpr(e, s, 0);
      if (a) schema["x-slop-transform-fn"] = src(a);
      t1(".transform changes the value type; input schema kept");
      break;
    }
    case "pipe": {
      const other = subSchema(e, s, 0, st);
      schema["x-slop-pipe-output"] = other.schema;
      t1(".pipe output schema differs; input schema kept");
      break;
    }
    case "array":
      return { schema: { type: "array", items: schema }, exact, optional: false };
    case "or": {
      const other = subSchema(e, s, 0, st);
      return { schema: { anyOf: [schema, other.schema] }, exact: exact && other.exact, optional };
    }
    case "and": {
      const other = subSchema(e, s, 0, st);
      return { schema: { allOf: [schema, other.schema] }, exact: exact && other.exact, optional };
    }
    case "partial": case "required": {
      if (schema.type === "object" && schema.properties) {
        if (s.name === "partial") delete schema.required;
        else schema.required = Object.keys(schema.properties as object);
      } else t1(`.${s.name} on non-object schema`);
      break;
    }
    case "extend": case "merge": {
      const other = s.name === "extend"
        ? (() => { const a = argExpr(e, s, 0); return a ? objectSchema(a, e, st, "object") : null; })()
        : subSchema(e, s, 0, st);
      if (other && schema.type === "object") {
        schema.properties = { ...(schema.properties as object), ...(other.schema.properties as object) };
        const req = new Set([...((schema.required as string[]) ?? []), ...((other.schema.required as string[]) ?? [])]);
        if (req.size) schema.required = [...req]; else delete schema.required;
        exact = exact && other.exact;
      } else t1(`.${s.name} target not an object schema`);
      break;
    }
    case "omit": case "pick": {
      const a = argExpr(e, s, 0);
      const keys: string[] = [];
      if (a) {
        const inner = strip(a);
        if (inner.toks[inner.a]?.v === "{") {
          for (const [x] of splitTop(inner.toks, inner.a + 1, inner.b - 1)) keys.push(inner.toks[x]!.v);
        }
      }
      if (schema.type === "object" && schema.properties && keys.length) {
        const props = { ...(schema.properties as Record<string, JsonSchema>) };
        if (s.name === "omit") for (const k of keys) delete props[k];
        else for (const k of Object.keys(props)) if (!keys.includes(k)) delete props[k];
        schema.properties = props;
        if (Array.isArray(schema.required))
          schema.required = (schema.required as string[]).filter((k) => k in props);
      } else t1(`.${s.name} not applicable`);
      break;
    }
    case "keyof": {
      if (schema.type === "object" && schema.properties)
        return { schema: { type: "string", enum: Object.keys(schema.properties as object) }, exact, optional: false };
      t1(".keyof on non-object schema");
      break;
    }
    case "strict": schema.additionalProperties = false; break;
    case "passthrough": case "loose": break;
    case "strip": break;
    case "catchall": {
      const other = subSchema(e, s, 0, st);
      schema.additionalProperties = other.schema;
      exact = exact && other.exact;
      break;
    }
    case "element": {
      if (schema.type === "array" && schema.items)
        return { schema: schema.items as JsonSchema, exact, optional: false };
      t1(".element on non-array schema");
      break;
    }
    case "unwrap": case "removeDefault":
      if (r.inner) return r.inner;
      t1(`.${s.name} on schema with no tracked wrapper`);
      break;
    default:
      t1(`zod chain method .${s.name} not converted`);
  }
  return { schema, exact, optional, inner };
}


/** Evaluate a numeric literal / const reference / simple arithmetic expr. */
function evalNumber(raw: Expr, st: ZodState): number | null {
  const e = strip(raw);
  const lit = literalValue(e);
  if (typeof lit.value === "number") return lit.value;
  const t = e.toks;
  if (e.b - e.a === 1 && t[e.a]!.t === "id") {
    const sub = st.subst.get(t[e.a]!.v);
    if (sub) return evalNumber(sub, st);
    const resolved = e.resolveIdent(t[e.a]!.v);
    if (resolved && st.depth < 40) {
      st.depth++;
      const v = evalNumber(resolved, { ...st, depth: st.depth });
      st.depth--;
      return v;
    }
    return null;
  }
  // binary arithmetic over evaluable operands, lowest precedence last
  for (const ops of [["+", "-"], ["*", "/", "%"], ["**"]]) {
    let depth = 0;
    for (let i = e.b - 1; i > e.a; i--) {
      const v = t[i]!.v;
      if (t[i]!.t === "punct" && ")]}".includes(v)) depth++;
      else if (t[i]!.t === "punct" && "([{".includes(v)) depth--;
      else if (depth === 0 && ops.includes(v)) {
        const l = evalNumber({ ...e, b: i }, st);
        const r = evalNumber({ ...e, a: i + 1 }, st);
        if (l === null || r === null) return null;
        return v === "+" ? l + r : v === "-" ? l - r : v === "*" ? l * r
          : v === "/" ? l / r : v === "%" ? l % r : l ** r;
      }
    }
  }
  return null;
}

/** Canonical validation semantics for emitted schemas, transforms
 * included: validate x-slop-input, apply x-slop-transform, then
 * validate the outer (post-transform) constraints. Returns the
 * transformed value (object properties / array items rewritten). */
export function validateSchema(schema: JsonSchema, value: unknown,
    path = "$"): { ok: boolean; value: unknown; errors: string[] } {
  const errors: string[] = [];
  const fail = (msg: string) => errors.push(`${path}: ${msg}`);
  let v = value;
  if (v === undefined && "default" in schema) v = schema.default;
  const transform = schema["x-slop-transform"];
  if (typeof transform === "string") {
    const inner = validateSchema(
      (schema["x-slop-input"] as JsonSchema) ?? {}, v, path);
    if (!inner.ok) return inner;
    v = inner.value;
    if (typeof v !== "string") { fail(`expected string before .${transform}()`); }
    else v = transform === "trim" ? v.trim()
      : transform === "toLowerCase" ? v.toLowerCase() : v.toUpperCase();
  }
  if (Array.isArray(schema.anyOf)) {
    for (const sub of schema.anyOf as JsonSchema[]) {
      const r = validateSchema(sub, v, path);
      if (r.ok) return { ok: true, value: r.value, errors: [] };
    }
    fail("no anyOf branch matched");
    return { ok: false, value: v, errors };
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf as JsonSchema[]) {
      const r = validateSchema(sub, v, path);
      if (!r.ok) errors.push(...r.errors); else v = r.value;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(v as never))
    fail(`not one of ${JSON.stringify(schema.enum)}`);
  const type = schema.type as string | undefined;
  if (type === "string" && typeof v !== "string") fail("expected string");
  if (type === "number" && typeof v !== "number") fail("expected number");
  if (type === "integer" && !(typeof v === "number" && Number.isInteger(v)))
    fail("expected integer");
  if (type === "boolean" && typeof v !== "boolean") fail("expected boolean");
  if (type === "null" && v !== null) fail("expected null");
  if (typeof v === "string") {
    if (typeof schema.minLength === "number" && v.length < schema.minLength)
      fail(`shorter than minLength ${schema.minLength}`);
    if (typeof schema.maxLength === "number" && v.length > schema.maxLength)
      fail(`longer than maxLength ${schema.maxLength}`);
    if (typeof schema.pattern === "string"
      && !new RegExp(schema.pattern).test(v))
      fail(`does not match pattern ${schema.pattern}`);
  }
  if (typeof v === "number") {
    if (typeof schema.minimum === "number" && v < schema.minimum)
      fail(`below minimum ${schema.minimum}`);
    if (typeof schema.maximum === "number" && v > schema.maximum)
      fail(`above maximum ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === "number"
      && v <= schema.exclusiveMinimum) fail("not above exclusiveMinimum");
    if (typeof schema.exclusiveMaximum === "number"
      && v >= schema.exclusiveMaximum) fail("not below exclusiveMaximum");
  }
  if (type === "array") {
    if (!Array.isArray(v)) fail("expected array");
    else {
      if (typeof schema.minItems === "number" && v.length < schema.minItems)
        fail(`fewer than minItems ${schema.minItems}`);
      if (typeof schema.maxItems === "number" && v.length > schema.maxItems)
        fail(`more than maxItems ${schema.maxItems}`);
      if (schema.items && typeof schema.items === "object")
        v = v.map((item, i) => {
          const r = validateSchema(schema.items as JsonSchema, item,
            `${path}[${i}]`);
          errors.push(...r.errors);
          return r.value;
        });
    }
  }
  if (type === "object") {
    if (typeof v !== "object" || v === null || Array.isArray(v))
      fail("expected object");
    else {
      const obj = { ...(v as Record<string, unknown>) };
      const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
      for (const req of (schema.required as string[] | undefined) ?? [])
        if (!(req in obj) || obj[req] === undefined)
          errors.push(`${path}.${req}: required`);
      for (const [k, sub] of Object.entries(props)) {
        if (!(k in obj) || obj[k] === undefined) {
          if ("default" in sub) obj[k] = sub.default;
          continue;
        }
        const r = validateSchema(sub, obj[k], `${path}.${k}`);
        errors.push(...r.errors);
        obj[k] = r.value;
      }
      if (schema.additionalProperties === false)
        for (const k of Object.keys(obj))
          if (!(k in props)) errors.push(`${path}.${k}: additional property`);
      v = obj;
    }
  }
  return { ok: errors.length === 0, value: v, errors };
}
