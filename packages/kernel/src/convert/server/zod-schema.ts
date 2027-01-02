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

/** Literal list behind a z.enum / z.literal argument: array literal
 *  (spread elements resolved recursively), const array/object (values),
 *  member of a const object, Object.values/keys of a const object,
 *  Object.freeze(...) wrapper. Null when any element is not a literal
 *  of the requested kind — never a partial list. */
function literalList(e: Expr, st: ZodState, stringsOnly: boolean,
    depth = 0): unknown[] | null {
  if (depth > 16) return null;
  const s = strip(e);
  const t = s.toks;
  const okVal = (v: unknown) => v !== undefined
    && (!stringsOnly || typeof v === "string");
  if (t[s.a]?.v === "[") {
    const out: unknown[] = [];
    for (const [a, b] of splitTop(t, s.a + 1, s.b - 1)) {
      if (t[a]?.v === "...") {
        const inner = literalList({ ...s, a: a + 1, b }, st, stringsOnly,
          depth + 1);
        if (!inner) return null;
        out.push(...inner);
        continue;
      }
      const lit = literalValue({ ...s, a, b });
      if (!lit.ok || !okVal(lit.value)) {
        // const reference to a literal element
        const num = evalNumber({ ...s, a, b }, st);
        if (num === null || !okVal(num)) return null;
        out.push(num);
        continue;
      }
      out.push(lit.value);
    }
    return out;
  }
  if (t[s.a]?.v === "{") {
    // const object: enum values are its literal values (spread merged)
    const out: unknown[] = [];
    for (const [a, b] of splitTop(t, s.a + 1, s.b - 1)) {
      if (t[a]?.v === "...") {
        const inner = literalList({ ...s, a: a + 1, b }, st, stringsOnly,
          depth + 1);
        if (!inner) return null;
        out.push(...inner);
        continue;
      }
      const colon = findTop(t, a, b, ":");
      if (colon < 0) return null;
      const lit = literalValue({ ...s, a: colon + 1, b });
      if (!lit.ok || !okVal(lit.value)) return null;
      out.push(lit.value);
    }
    return out;
  }
  // Object.values(CONST) / Object.keys(CONST) / Object.freeze([...])
  const call = splitCall(s);
  if (call && call.args.length === 1) {
    const callee = src(strip(call.callee)).replace(/ /g, "");
    if (callee === "Object.freeze")
      return literalList(call.args[0]!, st, stringsOnly, depth + 1);
    if (callee === "Object.values" || callee === "Object.keys") {
      const arg = strip(call.args[0]!);
      const obj = arg.toks[arg.a]?.v === "{" ? arg
        : arg.b - arg.a === 1 && arg.toks[arg.a]?.t === "id"
          ? (() => { const r = st.subst.get(arg.toks[arg.a]!.v)
              ?? arg.resolveIdent(arg.toks[arg.a]!.v);
            return r ? strip(r) : null; })()
          : null;
      if (!obj || obj.toks[obj.a]?.v !== "{") return null;
      if (callee === "Object.values")
        return literalList(obj, st, stringsOnly, depth + 1);
      const keys: string[] = [];
      for (const [a, b] of splitTop(obj.toks, obj.a + 1, obj.b - 1)) {
        if (obj.toks[a]?.v === "...") return null;
        const colon = findTop(obj.toks, a, b, ":");
        const keyTok = obj.toks[a]!;
        if (colon < 0 || (keyTok.t !== "id" && keyTok.t !== "str"))
          return null;
        keys.push(keyTok.v);
      }
      return keys;
    }
    return null;
  }
  if (s.b - s.a === 3 && t[s.a]!.t === "id" && t[s.a + 1]!.v === "."
      && t[s.a + 2]!.t === "id") {
    const dotted = s.resolveIdent(`${t[s.a]!.v}.${t[s.a + 2]!.v}`);
    if (dotted) return literalList(dotted, st, stringsOnly, depth + 1);
    const resolved = st.subst.get(t[s.a]!.v) ?? s.resolveIdent(t[s.a]!.v);
    if (resolved) {
      const r = strip(resolved);
      if (r.toks[r.a]?.v === "{") {
        for (const [a, b] of splitTop(r.toks, r.a + 1, r.b - 1)) {
          const colon = findTop(r.toks, a, b, ":");
          if (colon > a && r.toks[a]!.v === t[s.a + 2]!.v)
            return literalList({ ...r, a: colon + 1, b }, st, stringsOnly,
              depth + 1);
        }
      }
    }
    return null;
  }
  if (s.b - s.a === 1 && t[s.a]!.t === "id") {
    const name = t[s.a]!.v;
    const sub = st.subst.get(name);
    if (sub) return literalList(sub, st, stringsOnly, depth + 1);
    const resolved = s.resolveIdent(name);
    if (resolved) return literalList(resolved, st, stringsOnly, depth + 1);
  }
  return null;
}

function stringArray(e: Expr, st: ZodState): string[] | null {
  return literalList(e, st, true) as string[] | null;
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
    case "bigint":
      // JSON has no bigint type; the exact extension keyword is
      // evaluated by validateSchema (typeof value === "bigint"),
      // same precedent as x-slop-transform. The runtime Zod parse
      // checks the real BigInt value variant.
      return ok({ "x-slop-type": "bigint" });
    case "coerce.bigint":
      return ok({ "x-slop-type": "bigint", "x-slop-coerce": true });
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
      const arr = literalList(a, st, false);
      if (arr && arr.length) return ok({ enum: arr });
      const lit = literalValue(a);
      if (lit.ok) return ok({ const: lit.value });
      loss(st, "T2", "zod/literal", e, s.at, "non-literal z.literal argument");
      return ok({}, false);
    }
    case "enum": case "nativeEnum": {
      const a = argExpr(e, s, 0);
      const arr = a ? literalList(a, st, false) : null;
      if (arr && arr.length)
        return ok(arr.every((v) => typeof v === "string")
          ? { type: "string", enum: arr } : { enum: arr });
      loss(st, "T2", "zod/enum", e, s.at, "z.enum argument not a resolvable literal list");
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
      if (name === "pipe") {
        const out = subSchema(e, s, 1, st);
        if (inner.exact && out.exact
          && JSON.stringify(out.schema) === JSON.stringify(inner.schema))
          return inner;
      } else {
        // z.preprocess(v => v, schema): identity preprocess is exact
        const fnArg = argExpr(e, s, 0);
        const arrow = fnArg ? parseArrow(fnArg) : null;
        const body = arrow ? blockReturn(arrow.body) : null;
        if (arrow && body) {
          const b = strip(body);
          if (b.b - b.a === 1 && b.toks[b.a]?.v === arrow.param) return inner;
        }
      }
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

// ---- .refine/.superRefine/.check predicates -> JSON Schema ----
// Recognisable predicate shapes convert exactly; anything else returns
// null and stays a T1 loss with its source carried (never approximated).
// The base schema is context: it says whether .length is string or array
// length, which properties exist for defined-count / cross-field enum
// checks, and what .includes means.

interface PredCtx {
  param: string;
  /** destructured parameter names -> property path from the value */
  aliases: Map<string, string[]>;
  base: JsonSchema;
  st: ZodState;
  depth: number;
}

interface Arrow { param: string; aliases: Map<string, string[]>; body: Expr }

function parseArrow(raw: Expr): Arrow | null {
  const e = strip(raw);
  const t = e.toks;
  const arrow = findTop(t, e.a, e.b, "=>");
  if (arrow < 0) return null;
  let a = e.a;
  if (t[a]?.v === "async") return null; // async predicate: not a boolean shape
  const aliases = new Map<string, string[]>();
  let param = "";
  if (t[a]?.v === "(" && matchAt(t, a) === arrow - 1 || (t[a]?.v === "(" && t[matchAt(t, a) + 1]?.v === ":")) {
    const close = matchAt(t, a);
    const parts = splitTop(t, a + 1, close);
    if (parts.length === 0) return null;
    const [pa, pb] = parts[0]!;
    if (t[pa]?.v === "{") {
      // destructured object parameter: ({ a, b: c }) => ...
      param = "\0value";
      for (const [x, y] of splitTop(t, pa + 1, matchAt(t, pa))) {
        const colon = findTop(t, x, y, ":");
        const eq = findTop(t, x, y, "=");
        if (eq >= 0) return null; // defaults change presence semantics
        const key = t[x]!.v;
        const local = colon > x ? t[colon + 1]!.v : key;
        if (t[x]?.v === "..." || !local) return null;
        aliases.set(local, [key]);
      }
    } else if (t[pa]?.t === "id") {
      param = t[pa]!.v;
    } else return null;
  } else if (arrow - a === 1 && t[a]?.t === "id") {
    param = t[a]!.v;
  } else return null;
  return { param, aliases, body: { ...e, a: arrow + 1, b: e.b } };
}

/** Block body -> the single returned expression, or null. A block with
 *  any other statement (guards, throws, locals) is not converted. */
function blockReturn(body: Expr): Expr | null {
  const e = strip(body);
  const t = e.toks;
  if (t[e.a]?.v !== "{" || matchAt(t, e.a) !== e.b - 1) return e;
  let i = e.a + 1;
  if (t[i]?.v === "return") {
    let end = e.b - 1;
    if (t[end - 1]?.v === ";") end--;
    if (findTop(t, i + 1, end, ";") >= 0) return null;
    return { ...e, a: i + 1, b: end };
  }
  // Leading locals then a single return:
  //   const lower = path.toLowerCase();
  //   return EXTS.find((x) => lower.endsWith(x)) ?? null;
  // Substitute locals into the return (reverse order). A local used
  // more than once may only substitute a pure initializer, or the
  // substitution would duplicate its evaluation.
  const stmts = parsePredStmts(e, e.a + 1, e.b - 1);
  if (!stmts || stmts.length < 2) return null;
  const last = stmts[stmts.length - 1]!;
  if (last.k !== "return" || !last.expr) return null;
  const locals = stmts.slice(0, -1);
  if (!locals.every((s) => s.k === "local")) return null;
  let result: Expr = last.expr;
  for (let k = locals.length - 1; k >= 0; k--) {
    const local = locals[k] as { k: "local"; name: string; expr: Expr };
    const uses = countIdentUses(
      [...locals.slice(k + 1), last], local.name);
    if (uses > 1 && !isPureInit(local.expr,
        { param: "", aliases: new Map(), base: {}, st: null as never,
          depth: 0 })) return null;
    const substituted = substIdent(result, local.name, local.expr);
    if (!substituted) return null;
    result = substituted;
    // Later locals were already substituted into result; earlier
    // locals referenced by this initializer are handled when their
    // turn comes only if they appear in result — they do, through
    // this substitution.
  }
  return result;
}

/** Statement-level predicate bodies: guard clauses and multiple
 *  returns (`if (!v) return false; return v.length > 2`), locals,
 *  destructuring from the value, if/else returns. Parsed to a small
 *  statement tree and evaluated to a schema with continuation
 *  semantics: falling off the end is a falsy return. Anything outside
 *  the tree (loops, throws, side-effect statements) returns null and
 *  stays a named loss — never a partial predicate. */
type PredStmt =
  | { k: "return"; expr: Expr | null }
  | { k: "if"; cond: Expr; then: PredStmt[]; else: PredStmt[] }
  | { k: "local"; name: string; expr: Expr }
  | { k: "destructure"; from: Expr; props: { key: string; local: string }[] }
  | { k: "block"; body: PredStmt[] }
  | { k: "expr"; expr: Expr };

function parsePredStmts(e: Expr, a: number, b: number): PredStmt[] | null {
  const out: PredStmt[] = [];
  let i = a;
  while (i < b) {
    if (e.toks[i]?.v === ";") { i++; continue; }
    const one = parsePredStmt(e, i, b);
    if (!one) return null;
    out.push(one.stmt);
    i = one.next;
  }
  return out;
}

function parsePredStmt(e: Expr, a: number, b: number):
    { stmt: PredStmt; next: number } | null {
  const t = e.toks;
  const semiEnd = (from: number): number => {
    let depth = 0;
    for (let i = from; i < b; i++) {
      const v = t[i]!.v;
      if (t[i]!.t === "punct" && "([{".includes(v)) depth++;
      else if (t[i]!.t === "punct" && ")]}".includes(v)) depth--;
      else if (depth === 0 && v === ";") return i;
    }
    return b;
  };
  const head = t[a]?.v;
  if (head === "{") {
    const close = matchAt(t, a);
    if (close < 0 || close >= b) return null;
    const body = parsePredStmts(e, a + 1, close);
    return body ? { stmt: { k: "block", body }, next: close + 1 } : null;
  }
  if (head === "if" && t[a + 1]?.v === "(") {
    const condClose = matchAt(t, a + 1);
    if (condClose < 0) return null;
    const thenOne = parsePredStmt(e, condClose + 1, b);
    if (!thenOne) return null;
    const then = thenOne.stmt.k === "block" ? thenOne.stmt.body : [thenOne.stmt];
    let next = thenOne.next;
    let els: PredStmt[] = [];
    if (t[next]?.v === "else") {
      const elseOne = parsePredStmt(e, next + 1, b);
      if (!elseOne) return null;
      els = elseOne.stmt.k === "block" ? elseOne.stmt.body : [elseOne.stmt];
      next = elseOne.next;
    }
    return { stmt: { k: "if", cond: { ...e, a: a + 2, b: condClose },
      then, else: els }, next };
  }
  if (head === "return") {
    const end = semiEnd(a + 1);
    return { stmt: { k: "return",
      expr: end > a + 1 ? { ...e, a: a + 1, b: end } : null },
      next: Math.min(end + 1, b) };
  }
  if (head === "const" || head === "let" || head === "var") {
    const end = semiEnd(a + 1);
    // single declarator only
    if (findTop(t, a + 1, end, ",") >= 0) return null;
    const eq = findTop(t, a + 1, end, "=");
    if (eq < 0) return null;
    if (t[a + 1]?.t === "id" && eq === a + 2)
      return { stmt: { k: "local", name: t[a + 1]!.v,
        expr: { ...e, a: eq + 1, b: end } }, next: Math.min(end + 1, b) };
    if (t[a + 1]?.v === "{" && matchAt(t, a + 1) === eq - 1) {
      const props: { key: string; local: string }[] = [];
      for (const [x, y] of splitTop(t, a + 2, eq - 1)) {
        const colon = findTop(t, x, y, ":");
        if (findTop(t, x, y, "=") >= 0 || t[x]?.v === "...") return null;
        const key = t[x]!.v;
        const local = colon > x ? t[colon + 1]!.v : key;
        if (!key || !local) return null;
        props.push({ key, local });
      }
      return { stmt: { k: "destructure",
        from: { ...e, a: eq + 1, b: end }, props },
        next: Math.min(end + 1, b) };
    }
    return null;
  }
  if (["for", "while", "do", "switch", "try", "throw", "class",
      "function"].includes(head ?? ""))
    return null;
  const end = semiEnd(a);
  if (end === a) return null;
  return { stmt: { k: "expr", expr: { ...e, a, b: end } },
    next: Math.min(end + 1, b) };
}

/** Substitute identifier `name` in an expression with a parenthesized
 *  copy of `replacement` tokens. The result keeps the original
 *  expression's name resolution (the replacement is a value path or a
 *  same-module local initializer). Null when substitution could change
 *  meaning: the name is bound inside (arrow param / declaration) or
 *  used as a property key. */
function substIdent(e: Expr, name: string, replacement: Expr): Expr | null {
  const t = e.toks;
  const out: Tok[] = [];
  let uses = 0;
  for (let i = e.a; i < e.b; i++) {
    const tok = t[i]!;
    if (tok.t === "id" && tok.v === name) {
      const prev = t[i - 1]?.v;
      const next = t[i + 1]?.v;
      if (prev === "." || prev === "?.") { out.push(tok); continue; }
      if (next === ":" && (prev === "{" || prev === ","))
        { out.push(tok); continue; } // object key
      if (prev === "const" || prev === "let" || prev === "var"
          || prev === "function" || next === "=>")
        return null; // bound inside
      uses++;
      out.push({ t: "punct", v: "(", line: tok.line, start: 0, end: 0 });
      for (let j = replacement.a; j < replacement.b; j++)
        out.push(replacement.toks[j]!);
      out.push({ t: "punct", v: ")", line: tok.line, start: 0, end: 0 });
      continue;
    }
    out.push(tok);
  }
  void uses;
  return { ...e, toks: out, a: 0, b: out.length };
}

function countIdentUses(stmts: PredStmt[], name: string): number {
  let n = 0;
  const scan = (e: Expr | null) => {
    if (!e) return;
    for (let i = e.a; i < e.b; i++)
      if (e.toks[i]?.t === "id" && e.toks[i]!.v === name
          && e.toks[i - 1]?.v !== "." && e.toks[i - 1]?.v !== "?.")
        n++;
  };
  const walk = (list: PredStmt[]) => {
    for (const s of list) {
      if (s.k === "return" || s.k === "expr") scan(s.expr);
      else if (s.k === "local") scan(s.expr);
      else if (s.k === "destructure") scan(s.from);
      else if (s.k === "if") { scan(s.cond); walk(s.then); walk(s.else); }
      else if (s.k === "block") walk(s.body);
    }
  };
  walk(stmts);
  return n;
}

function substStmts(stmts: PredStmt[], name: string,
    replacement: Expr): PredStmt[] | null {
  const out: PredStmt[] = [];
  for (const s of stmts) {
    switch (s.k) {
      case "return": {
        if (!s.expr) { out.push(s); break; }
        const expr = substIdent(s.expr, name, replacement);
        if (!expr) return null;
        out.push({ k: "return", expr });
        break;
      }
      case "expr": {
        const expr = substIdent(s.expr, name, replacement);
        if (!expr) return null;
        out.push({ k: "expr", expr });
        break;
      }
      case "local": {
        if (s.name === name) return null; // rebinding shadows
        const expr = substIdent(s.expr, name, replacement);
        if (!expr) return null;
        out.push({ k: "local", name: s.name, expr });
        break;
      }
      case "destructure": {
        if (s.props.some((p) => p.local === name)) return null;
        const from = substIdent(s.from, name, replacement);
        if (!from) return null;
        out.push({ k: "destructure", from, props: s.props });
        break;
      }
      case "if": {
        const cond = substIdent(s.cond, name, replacement);
        const then = substStmts(s.then, name, replacement);
        const els = substStmts(s.else, name, replacement);
        if (!cond || !then || !els) return null;
        out.push({ k: "if", cond, then, else: els });
        break;
      }
      case "block": {
        const body = substStmts(s.body, name, replacement);
        if (!body) return null;
        out.push({ k: "block", body });
        break;
      }
    }
  }
  return out;
}


/** Pure initializer forms that may be inlined at multiple use sites:
 *  paths, literals, arithmetic, and pure string/array methods on a
 *  pure receiver with pure arguments. */
function isPureInit(raw: Expr, ctx: PredCtx, depth = 0): boolean {
  if (depth > 12) return false;
  const e = strip(raw);
  if (literalValue(e).ok) return true;
  if (targetPath(e, ctx)) return true;
  if (arithTree(e, ctx)) return true;
  const call = splitCall(e);
  if (call) {
    const callee = strip(call.callee);
    const method = /\.([A-Za-z_$][A-Za-z0-9_$]*)$/
      .exec(src(callee).replace(/ /g, ""))?.[1];
    if (method && ["split", "trim", "toLowerCase", "toUpperCase",
        "slice", "substring", "concat", "join", "padStart", "padEnd",
        "repeat", "replace", "replaceAll", "normalize", "at",
        "flat", "keys", "values", "entries"].includes(method)) {
      const recv: Expr = { ...callee, b: callee.b - 2 };
      return isPureInit(recv, ctx, depth + 1)
        && call.args.every((a) => isPureInit(a, ctx, depth + 1));
    }
    if (src(callee).replace(/ /g, "") === "JSON.stringify"
        && call.args.length === 1)
      return isPureInit(call.args[0]!, ctx, depth + 1);
  }
  return false;
}

const FALSE_SCHEMA: JsonSchema = { not: {} };

function evalPredStmts(stmts: PredStmt[], ctx: PredCtx,
    cont: JsonSchema): JsonSchema | null {
  if (ctx.depth > 24) return null;
  if (!stmts.length) return cont;
  const [head, ...rest] = stmts as [PredStmt, ...PredStmt[]];
  switch (head.k) {
    case "return":
      // statements after a return are unreachable
      return head.expr
        ? predSchema(head.expr, { ...ctx, depth: ctx.depth + 1 })
        : FALSE_SCHEMA;
    case "local": {
      if (head.name === ctx.param || ctx.aliases.has(head.name))
        return null;
      const uses = countIdentUses(rest, head.name);
      // an initializer evaluated once may only be inlined at
      // multiple sites when it is pure; a single use is always exact
      if (uses !== 1 && !isPureInit(head.expr, ctx)) return null;
      if (uses === 0) return evalPredStmts(rest, ctx, cont);
      const sub = substStmts(rest, head.name, strip(head.expr));
      if (!sub) return null;
      return evalPredStmts(sub, ctx, cont);
    }
    case "destructure": {
      const from = targetPath(head.from, ctx);
      if (!from) return null;
      const aliases = new Map(ctx.aliases);
      for (const p of head.props) {
        if (p.local === ctx.param) return null;
        aliases.set(p.local, [...from, p.key]);
      }
      return evalPredStmts(rest, { ...ctx, aliases }, cont);
    }
    case "block": {
      const restSchema = evalPredStmts(rest, ctx, cont);
      if (!restSchema) return null;
      return evalPredStmts(head.body, ctx, restSchema);
    }
    case "if": {
      const cond = predSchema(head.cond, { ...ctx, depth: ctx.depth + 1 });
      if (!cond) return null;
      const restSchema = evalPredStmts(rest, ctx, cont);
      if (!restSchema) return null;
      const thenSchema = evalPredStmts(head.then, ctx, restSchema);
      const elseSchema = evalPredStmts(head.else, ctx, restSchema);
      if (!thenSchema || !elseSchema) return null;
      if (JSON.stringify(thenSchema) === JSON.stringify(elseSchema))
        return thenSchema;
      if (JSON.stringify(thenSchema) === JSON.stringify(FALSE_SCHEMA))
        return mergeSchemas(negateSchema(cond), elseSchema);
      if (JSON.stringify(elseSchema) === JSON.stringify(FALSE_SCHEMA))
        return mergeSchemas(cond, thenSchema);
      return { anyOf: [mergeSchemas(cond, thenSchema),
        mergeSchemas(negateSchema(cond), elseSchema)] };
    }
    case "expr":
      return null; // side-effect statement: not a pure predicate
  }
}

/** Block-bodied predicate -> schema, or null. */
function blockPredicate(body: Expr, ctx: PredCtx): JsonSchema | null {
  const e = strip(body);
  const t = e.toks;
  if (t[e.a]?.v !== "{" || matchAt(t, e.a) !== e.b - 1) return null;
  const stmts = parsePredStmts(e, e.a + 1, e.b - 1);
  if (!stmts) return null;
  return evalPredStmts(stmts, ctx, FALSE_SCHEMA);
}

/** superRefine/check body: sequence of issue guards
 *  (`if (cond) ctx.addIssue(...)`, optionally braced, early returns,
 *  locals) is the conjunction of the negated guard conditions that
 *  are actually reached. Anything else stays a loss. */
function issuePredicate(body: Expr, ctx: PredCtx): JsonSchema | null {
  const e = strip(body);
  const t = e.toks;
  if (t[e.a]?.v !== "{" || matchAt(t, e.a) !== e.b - 1) return null;
  const stmts = parsePredStmts(e, e.a + 1, e.b - 1);
  if (!stmts) return null;
  const isIssue = (expr: Expr): boolean => {
    const s = src(strip(expr));
    return /\b(addIssue|issues\s*\.\s*push)\b/.test(s)
      && !/\b(throw|await|yield)\b/.test(s);
  };
  const evalSeq = (list: PredStmt[], depth: number): JsonSchema | null => {
    if (depth > 24) return null;
    if (!list.length) return {};
    const [head, ...rest] = list as [PredStmt, ...PredStmt[]];
    switch (head.k) {
      case "return":
        // `return ctx.addIssue(...)` still reports the issue
        return head.expr && isIssue(head.expr) ? FALSE_SCHEMA : {};
      case "expr":
        return isIssue(head.expr) ? FALSE_SCHEMA : null;
      case "local": {
        if (head.name === ctx.param || ctx.aliases.has(head.name))
          return null;
        const uses = countIdentUses(rest, head.name);
        if (uses === 0) return evalSeq(rest, depth + 1);
        const sub = substStmts(rest, head.name, strip(head.expr));
        return sub ? evalSeq(sub, depth + 1) : null;
      }
      case "destructure": {
        const from = targetPath(head.from, ctx);
        if (!from) return null;
        const aliases = new Map(ctx.aliases);
        for (const p of head.props) aliases.set(p.local, [...from, p.key]);
        const saved = ctx.aliases;
        ctx.aliases = aliases;
        const r = evalSeq(rest, depth + 1);
        ctx.aliases = saved;
        return r;
      }
      case "block":
        return evalSeq([...head.body, ...rest], depth + 1);
      case "if": {
        const cond = predSchema(head.cond, { ...ctx, depth: depth + 1 });
        if (!cond) return null;
        const thenSchema = evalSeq([...head.then, ...rest], depth + 1);
        const elseSchema = evalSeq([...head.else, ...rest], depth + 1);
        if (!thenSchema || !elseSchema) return null;
        if (JSON.stringify(thenSchema) === JSON.stringify(elseSchema))
          return thenSchema;
        if (JSON.stringify(thenSchema) === JSON.stringify(FALSE_SCHEMA))
          return mergeSchemas(negateSchema(cond), elseSchema);
        if (JSON.stringify(elseSchema) === JSON.stringify(FALSE_SCHEMA))
          return mergeSchemas(cond, thenSchema);
        return { anyOf: [mergeSchemas(cond, thenSchema),
          mergeSchemas(negateSchema(cond), elseSchema)] };
      }
    }
  };
  return evalSeq(stmts, 0);
}

function schemaAtPath(base: JsonSchema, path: string[]): JsonSchema | null {
  let cur: JsonSchema = base;
  for (const f of path) {
    const props = cur.properties as Record<string, JsonSchema> | undefined;
    if (!props || !(f in props)) return null;
    cur = props[f]!;
  }
  return cur;
}

/** Wrap a constraint on value[path] as a schema on the value itself.
 *  `required`: absent property makes the predicate false (or throws),
 *  so presence is required. Otherwise absence satisfies the predicate
 *  (e.g. `v.a !== 1`), encoded as not(required + violating value). */
function wrapPath(path: string[], inner: JsonSchema, required: boolean): JsonSchema {
  if (path.length === 0) return inner;
  let cur = inner;
  for (let i = path.length - 1; i >= 0; i--) {
    const f = path[i]!;
    if (!required && i === path.length - 1) {
      cur = { anyOf: [{ not: { required: [f] } }, { properties: { [f]: cur } }] };
    } else {
      cur = { properties: { [f]: cur }, required: [f] };
    }
  }
  return cur;
}

const isPlainObj = (v: unknown): v is JsonSchema =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Conjoin two schemas, merging keys where that is exact and falling
 *  back to allOf on any conflict. */
function mergeSchemas(a: JsonSchema, b: JsonSchema): JsonSchema {
  const out: JsonSchema = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (!(k in out)) { out[k] = v; continue; }
    const cur = out[k];
    if (JSON.stringify(cur) === JSON.stringify(v)) continue;
    const tightenMax = ["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"];
    const tightenMin = ["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"];
    if (tightenMax.includes(k) && typeof cur === "number" && typeof v === "number") {
      out[k] = Math.max(cur, v); continue;
    }
    if (tightenMin.includes(k) && typeof cur === "number" && typeof v === "number") {
      out[k] = Math.min(cur, v); continue;
    }
    if (k === "required" && Array.isArray(cur) && Array.isArray(v)) {
      out[k] = [...new Set([...(cur as string[]), ...(v as string[])])]; continue;
    }
    if (k === "properties" && isPlainObj(cur) && isPlainObj(v)) {
      const props: Record<string, JsonSchema> = { ...(cur as Record<string, JsonSchema>) };
      for (const [f, sub] of Object.entries(v as Record<string, JsonSchema>))
        props[f] = f in props ? mergeSchemas(props[f]!, sub) : sub;
      out[k] = props; continue;
    }
    if (k === "items" && isPlainObj(cur) && isPlainObj(v)) {
      out[k] = mergeSchemas(cur, v); continue;
    }
    if (k === "enum" && Array.isArray(cur) && Array.isArray(v)) {
      out[k] = (cur as unknown[]).filter((x) => (v as unknown[]).includes(x)); continue;
    }
    if (k === "allOf" && Array.isArray(cur) && Array.isArray(v)) {
      out[k] = [...cur, ...v]; continue;
    }
    // conflict: keep both, exactly, via allOf
    return { ...a, allOf: [...((a.allOf as JsonSchema[] | undefined) ?? []), b] };
  }
  return out;
}

/** Split at top-level occurrences of any of `ops`; null if none. */
function splitOps(e: Expr, ops: string[]): { parts: Expr[]; ops: string[] } | null {
  const t = e.toks;
  const parts: Expr[] = [];
  const found: string[] = [];
  let depth = 0;
  let start = e.a;
  for (let i = e.a; i < e.b; i++) {
    const v = t[i]!.v;
    if (t[i]!.t === "punct" && "([{".includes(v)) depth++;
    else if (t[i]!.t === "punct" && ")]}".includes(v)) depth--;
    else if (depth === 0 && ops.includes(v) && i > start) {
      parts.push({ ...e, a: start, b: i });
      found.push(v);
      start = i + 1;
    }
  }
  if (!found.length) return null;
  parts.push({ ...e, a: start, b: e.b });
  return { parts, ops: found };
}

/** Property path of a target expression (`v`, `v.a.b`, `v?.a`, `v['a']`,
 *  destructured alias), or null. */
function targetPath(raw: Expr, ctx: PredCtx): string[] | null {
  const e = strip(raw);
  const t = e.toks;
  if (e.b - e.a === 1 && t[e.a]?.t === "id") {
    if (t[e.a]!.v === ctx.param) return [];
    return ctx.aliases.get(t[e.a]!.v) ?? null;
  }
  // chain of .field / ?.field / ['field'] on the parameter or an alias
  let i = e.a;
  if (t[i]?.t !== "id") return null;
  let path: string[] | null;
  if (t[i]!.v === ctx.param) path = [];
  else path = ctx.aliases.get(t[i]!.v) ? [...ctx.aliases.get(t[i]!.v)!] : null;
  if (!path) return null;
  i++;
  while (i < e.b) {
    if ((t[i]?.v === "." || t[i]?.v === "?.") && t[i + 1]?.t === "id") {
      path.push(t[i + 1]!.v);
      i += 2;
    } else if (t[i]?.v === "[" && t[i + 1]?.t === "str" && t[i + 2]?.v === "]") {
      path.push(t[i + 1]!.v);
      i += 3;
    } else return null;
  }
  return path;
}

/** Literal / const-reference value of an operand, if statically known. */
function constValue(raw: Expr, ctx: PredCtx): { ok: boolean; value?: unknown } {
  const lit = literalValue(raw);
  if (lit.ok) return lit;
  const num = evalNumber(raw, ctx.st);
  if (num !== null) return { ok: true, value: num };
  const e = strip(raw);
  if (e.b - e.a === 1 && e.toks[e.a]?.t === "id" && ctx.depth < 8) {
    const resolved = e.resolveIdent(e.toks[e.a]!.v);
    if (resolved) return constValue(resolved, { ...ctx, depth: ctx.depth + 1 });
  }
  return { ok: false };
}

/** Regex literal token -> JSON Schema pattern, or null. Flags i/s/m
 *  become inline modifiers; g/y are stateful and rejected. */
function regexPattern(tokV: string): string | null {
  const m = /^\/(.*)\/([a-z]*)$/s.exec(tokV);
  if (!m) return null;
  const flags = m[2]!;
  if (/[gy]/.test(flags)) return null;
  const inline = flags.split("").filter((f) => "ism".includes(f)).join("");
  if (inline.length !== flags.replace(/u|d|v/g, "").length) return null;
  return (inline ? `(?${inline})` : "") + m[1];
}

function regexOf(raw: Expr, ctx: PredCtx): string | null {
  const e = strip(raw);
  const tok = e.toks[e.a];
  if (e.b - e.a === 1 && tok?.t === "regex") return regexPattern(tok.v);
  if (e.b - e.a === 1 && tok?.t === "id" && ctx.depth < 8) {
    const resolved = e.resolveIdent(tok.v);
    if (resolved) return regexOf(resolved, { ...ctx, depth: ctx.depth + 1 });
  }
  return null;
}

type LengthKind = "length" | "keys" | "definedValues" | "trimLength" | "optLength";
interface LengthOf { path: string[]; kind: LengthKind }

/** `v.length`, `v.a.length`, `Object.keys(v).length`,
 *  `Object.values(v).filter(x => x !== undefined).length`,
 *  `v.trim().length` shapes. */
function lengthOf(raw: Expr, ctx: PredCtx): LengthOf | null {
  const e = strip(raw);
  const t = e.toks;
  if (t[e.b - 1]?.v !== "length") return null;
  if (t[e.b - 2]?.v === "?.") {
    // v.text?.length: undefined when the field is nullish
    const p = targetPath({ ...e, b: e.b - 2 }, ctx);
    return p ? { path: p, kind: "optLength" } : null;
  }
  if (t[e.b - 2]?.v !== ".") return null;
  const head: Expr = { ...e, b: e.b - 2 };
  const p = targetPath(head, ctx);
  if (p) return { path: p, kind: "length" };
  const call = splitCall(head);
  if (!call) return null;
  const callee = src(strip(call.callee)).replace(/ /g, "");
  if ((callee === "Object.keys" || callee === "Object.values") && call.args.length === 1) {
    const argPath = targetPath(call.args[0]!, ctx);
    if (!argPath) return null;
    return { path: argPath, kind: callee === "Object.keys" ? "keys" : "definedValues" };
  }
  if (callee.endsWith(".trim") && call.args.length === 0) {
    const base = targetPath({ ...call.callee, b: strip(call.callee).b - 2 }, ctx);
    if (base) return { path: base, kind: "trimLength" };
  }
  if (callee.endsWith(".filter") && call.args.length === 1) {
    // Object.values(v).filter(x => x !== undefined).length
    const recv = strip(call.callee);
    const recvCall = splitCall({ ...recv, b: recv.b - 2 });
    if (recvCall && src(strip(recvCall.callee)).replace(/ /g, "") === "Object.values"
      && recvCall.args.length === 1) {
      const argPath = targetPath(recvCall.args[0]!, ctx);
      const arrow = parseArrow(call.args[0]!);
      if (argPath && arrow) {
        const body = blockReturn(arrow.body);
        if (body) {
          const s = src(strip(body)).replace(/ /g, "");
          if (s === `${arrow.param}!==undefined` || s === `undefined!==${arrow.param}`)
            return { path: argPath, kind: "definedValues" };
        }
      }
    }
  }
  return null;
}

/** `callee(args)` split, or null. */
function splitCall(raw: Expr): { callee: Expr; args: Expr[] } | null {
  const e = strip(raw);
  const t = e.toks;
  if (t[e.b - 1]?.v !== ")") return null;
  // find the '(' matching the final ')'
  let depth = 0;
  for (let i = e.b - 1; i >= e.a; i--) {
    if (t[i]?.t !== "punct") continue;
    if (t[i]!.v === ")") depth++;
    else if (t[i]!.v === "(" && --depth === 0) {
      if (i === e.a) return null;
      return {
        callee: { ...e, b: i },
        args: splitTop(t, i + 1, e.b - 1).map(([a, b]) => ({ ...e, a, b })),
      };
    }
  }
  return null;
}

/** Is value[path] guaranteed present by the base schema? */
function fieldRequired(path: string[], ctx: PredCtx): boolean {
  if (path.length === 0) return true;
  const parent = schemaAtPath(ctx.base, path.slice(0, -1));
  const req = parent?.required as string[] | undefined;
  return !!req?.includes(path[path.length - 1]!);
}

const FLIP: Record<string, string> = {
  "===": "===", "!==": "!==", "==": "==", "!=": "!=",
  "<": ">", ">": "<", "<=": ">=", ">=": "<=",
};

/** Bound schema for `n <op> bound` over a numeric quantity whose JSON
 *  Schema keywords are given (minimum/maximum or minLength/...). */
function boundSchema(op: string, bound: number, lo: string, hi: string): JsonSchema | null {
  if (!Number.isInteger(bound) && (lo.includes("Length") || lo.includes("Items") || lo.includes("Properties")))
    return null;
  switch (op) {
    case "<": return lo === "minimum" ? { exclusiveMaximum: bound } : { [hi]: bound - 1 };
    case "<=": return { [hi]: bound };
    case ">": return lo === "minimum" ? { exclusiveMinimum: bound } : { [lo]: bound + 1 };
    case ">=": return { [lo]: bound };
    case "===": return { [lo]: bound, [hi]: bound };
    case "!==": return { not: { [lo]: bound, [hi]: bound } };
    default: return null;
  }
}

function lengthComparison(l: LengthOf, op: string, bound: number, ctx: PredCtx): JsonSchema | null {
  if (l.kind === "optLength") return null; // arith comparison handles it
  if (l.kind === "trimLength") {
    // only emptiness of the trimmed string is a pattern
    if ((op === ">" && bound === 0) || (op === ">=" && bound === 1) || (op === "!==" && bound === 0))
      return wrapPath(l.path, { pattern: "\\S" }, true);
    if ((op === "===" && bound === 0) || (op === "<" && bound === 1) || (op === "<=" && bound === 0))
      return wrapPath(l.path, { pattern: "^\\s*$" }, true);
    return null;
  }
  if (l.kind === "keys") {
    const s = boundSchema(op, bound, "minProperties", "maxProperties");
    return s ? wrapPath(l.path, s, true) : null;
  }
  if (l.kind === "definedValues") {
    const base = schemaAtPath(ctx.base, l.path);
    const props = base?.properties as Record<string, JsonSchema> | undefined;
    if (!props) return null;
    const keys = Object.keys(props);
    if (keys.length > 12) return null;
    const branches: JsonSchema[] = [];
    for (let mask = 0; mask < (1 << keys.length); mask++) {
      const present = keys.filter((_, i) => mask & (1 << i));
      const n = present.length;
      const ok = op === "===" ? n === bound : op === "!==" ? n !== bound
        : op === "<" ? n < bound : op === "<=" ? n <= bound
        : op === ">" ? n > bound : n >= bound;
      if (!ok) continue;
      const absent = keys.filter((k) => !present.includes(k));
      const branch: JsonSchema = {};
      if (present.length) branch.required = present;
      if (absent.length)
        branch.not = absent.length === 1
          ? { required: absent }
          : { anyOf: absent.map((k) => ({ required: [k] })) };
      branches.push(branch);
    }
    if (!branches.length) return wrapPath(l.path, { not: {} }, true);
    const s = branches.length === 1 ? branches[0]! : { anyOf: branches };
    return wrapPath(l.path, s, true);
  }
  const base = schemaAtPath(ctx.base, l.path);
  const type = base?.type;
  if (type === "string") {
    const s = boundSchema(op, bound, "minLength", "maxLength");
    return s ? wrapPath(l.path, s, true) : null;
  }
  if (type === "array") {
    const s = boundSchema(op, bound, "minItems", "maxItems");
    return s ? wrapPath(l.path, s, true) : null;
  }
  return null; // .length of unknown type: string/array/object differ
}


/** Buffer.byteLength(arg, enc?) / new TextEncoder().encode(arg).length
 *  where arg is the value, a field, JSON.stringify of it, or its trim.
 *  JSON Schema has no byte-length keyword; the fragment carries the
 *  exact bound as x-slop-byte-length, which validateSchema (the
 *  canonical consumer) evaluates with the same byte semantics. */
interface ByteLengthOf { path: string[]; of: string; encoding: string; fallback?: string }
function byteLengthOf(raw: Expr, ctx: PredCtx): ByteLengthOf | null {
  const e = strip(raw);
  let arg: Expr | null = null;
  let encoding = "utf8";
  const call = splitCall(e);
  if (call && src(strip(call.callee)).replace(/ /g, "") === "Buffer.byteLength"
      && call.args.length >= 1) {
    arg = call.args[0]!;
    if (call.args[1]) {
      const enc = literalValue(call.args[1]);
      if (typeof enc.value !== "string") return null;
      encoding = enc.value.toLowerCase().replace("-", "");
    }
  } else if (e.toks[e.b - 1]?.v === "length" && e.toks[e.b - 2]?.v === ".") {
    const inner = splitCall({ ...e, b: e.b - 2 });
    if (inner && inner.args.length === 1
        && src(strip(inner.callee)).replace(/ /g, "")
          .endsWith("TextEncoder().encode"))
      arg = inner.args[0]!;
  }
  if (!arg) return null;
  if (!["utf8", "ascii", "latin1", "binary", "base64", "hex",
      "utf16le", "ucs2"].includes(encoding))
    return null;
  const p = targetPath(arg, ctx);
  if (p) return { path: p, of: "value", encoding };
  // JSON.stringify(v) ?? '' — the fallback covers unserializable v
  const coalesce = splitOps(strip(arg), ["??"]);
  if (coalesce && coalesce.parts.length === 2) {
    const fb = literalValue(coalesce.parts[1]!);
    const innerCall = splitCall(coalesce.parts[0]!);
    if (typeof fb.value === "string" && innerCall
        && src(strip(innerCall.callee)).replace(/ /g, "") === "JSON.stringify"
        && innerCall.args.length === 1) {
      const p2 = targetPath(innerCall.args[0]!, ctx);
      if (p2) return { path: p2, of: "json", encoding, fallback: fb.value };
    }
    return null;
  }
  const inner = splitCall(arg);
  if (inner) {
    const callee = src(strip(inner.callee)).replace(/ /g, "");
    if (callee === "JSON.stringify" && inner.args.length === 1) {
      const p2 = targetPath(inner.args[0]!, ctx);
      if (p2) return { path: p2, of: "json", encoding };
    }
    if (callee.endsWith(".trim") && inner.args.length === 0) {
      const recv = strip(inner.callee);
      const p2 = targetPath({ ...recv, b: recv.b - 2 }, ctx);
      if (p2) return { path: p2, of: "trim", encoding };
    }
  }
  return null;
}

/** Arithmetic expression tree over value paths, for cross-field
 *  comparisons JSON Schema cannot state (points.length === u * v,
 *  start < end, a + b <= 10). Carried as x-slop-compare data and
 *  evaluated by validateSchema with exact JS arithmetic semantics —
 *  runtime execution of the predicate, never an approximation. */
type ArithTree = Record<string, unknown>;
function arithTree(raw: Expr, ctx: PredCtx, depth = 0): ArithTree | null {
  if (depth > 24) return null;
  const e = strip(raw);
  const t = e.toks;
  const bl = byteLengthOf(e, ctx);
  if (bl) return { byteLength: bl };
  if (t[e.b - 1]?.v === "length" && t[e.b - 2]?.v === ".") {
    const split = splitCall({ ...e, b: e.b - 2 });
    if (split && split.args.length === 1) {
      const sc = strip(split.callee);
      if (src(sc).replace(/ /g, "").endsWith(".split")) {
        const recv = targetPath({ ...sc, b: sc.b - 2 }, ctx);
        const sep = literalValue(split.args[0]!);
        if (recv && typeof sep.value === "string")
          return { splitLength: [recv, sep.value] };
      }
    }
  }
  const l = lengthOf(e, ctx);
  if (l) {
    if (l.kind === "length") return { length: l.path };
    if (l.kind === "keys") return { keys: l.path };
    if (l.kind === "trimLength") return { trimLength: l.path };
    if (l.kind === "optLength") return { optLength: l.path };
    return null; // definedValues: enumeration form handles it
  }
  const p = targetPath(e, ctx);
  if (p) return { path: p };
  const num = evalNumber(e, ctx.st);
  if (num !== null) return { const: num };
  const lit = literalValue(e);
  if (lit.ok && (typeof lit.value === "string"
      || typeof lit.value === "boolean" || lit.value === null))
    return { const: lit.value };
  if (e.b - e.a > 1 && ["-", "+", "~"].includes(t[e.a]!.v)) {
    const arg = arithTree({ ...e, a: e.a + 1 }, ctx, depth + 1);
    return arg ? { unary: t[e.a]!.v, arg } : null;
  }
  const call = splitCall(e);
  if (call) {
    const callee = src(strip(call.callee)).replace(/ /g, "");
    if (callee.startsWith("Math.")
        && ["min", "max", "abs", "floor", "ceil", "round", "trunc",
          "sign", "pow", "hypot", "sqrt"].includes(callee.slice(5))) {
      const args: ArithTree[] = [];
      for (const a of call.args) {
        const tree = arithTree(a, ctx, depth + 1);
        if (!tree) return null;
        args.push(tree);
      }
      return { call: callee, args };
    }
    if (callee === "Number" && call.args.length === 1) {
      const arg = arithTree(call.args[0]!, ctx, depth + 1);
      return arg ? { call: "Number", args: [arg] } : null;
    }
    // other calls fall through: named-helper inlining below
  }
  // a ?? b / a || b over arith operands
  for (const op of ["??", "||"]) {
    const parts = splitOps(e, [op]);
    if (parts && parts.parts.length >= 2) {
      const args: ArithTree[] = [];
      for (const part of parts.parts) {
        const tree = arithTree(part, ctx, depth + 1);
        if (!tree) return null;
        args.push(tree);
      }
      return { coalesce: op, args };
    }
  }
  // index access: v.items[0], v['key'], segments[0] via split below
  if (t[e.b - 1]?.v === "]") {
    let d = 0;
    for (let i = e.b - 1; i >= e.a; i--) {
      if (t[i]!.v === "]") d++;
      else if (t[i]!.v === "[" && --d === 0) {
        if (i === e.a) break;
        const idx = literalValue({ ...e, a: i + 1, b: e.b - 1 });
        const base = arithTree({ ...e, b: i }, ctx, depth + 1);
        if (base && idx.ok
            && (typeof idx.value === "string"
              || typeof idx.value === "number"))
          return { index: [base, idx.value] };
        // v.split(sep)[n]
        const split = splitCall({ ...e, b: i });
        if (split && split.args.length === 1 && typeof idx.value === "number") {
          const sc = strip(split.callee);
          if (src(sc).replace(/ /g, "").endsWith(".split")) {
            const recv = targetPath({ ...sc, b: sc.b - 2 }, ctx);
            const sep = literalValue(split.args[0]!);
            if (recv && typeof sep.value === "string")
              return { splitIndex: [recv, sep.value, idx.value] };
          }
        }
        return null;
      }
    }
  }
  // named helper call with a single-return body: serializedBytes(v)
  {
    const inlined = inlineNamedCall(e, { ...ctx, depth: ctx.depth + 1 });
    if (inlined) return arithTree(inlined, ctx, depth + 1);
  }
  // binary arithmetic, lowest precedence first; ** right-associative
  const levels: [string[], boolean][] = [
    [["|"], false], [["^"], false], [["&"], false],
    [["<<", ">>", ">>>"], false], [["+", "-"], false],
    [["*", "/", "%"], false], [["**"], true],
  ];
  for (const [ops, rightAssoc] of levels) {
    let d = 0;
    let split = -1;
    for (let i = e.a; i < e.b; i++) {
      const v = t[i]!.v;
      if (t[i]!.t === "punct" && "([{".includes(v)) d++;
      else if (t[i]!.t === "punct" && ")]}".includes(v)) d--;
      else if (d === 0 && i > e.a && ops.includes(v)) {
        if ((v === "+" || v === "-")
            && ["+", "-", "*", "/", "%", "**", "(", ",", "?", ":",
              "<<", ">>", ">>>", "&", "|", "^", "~", "!"]
              .includes(t[i - 1]!.v))
          continue; // unary sign, not binary
        split = i;
        if (rightAssoc) break;
      }
    }
    if (split > e.a) {
      const left = arithTree({ ...e, b: split }, ctx, depth + 1);
      const right = arithTree({ ...e, a: split + 1 }, ctx, depth + 1);
      if (!left || !right) return null;
      return { op: t[split]!.v, args: [left, right] };
    }
  }
  return null;
}

function treeHasPath(tree: ArithTree): boolean {
  if ("path" in tree || "length" in tree || "keys" in tree
      || "trimLength" in tree || "optLength" in tree
      || "byteLength" in tree || "index" in tree || "splitIndex" in tree
      || "splitLength" in tree)
    return true;
  const args = tree.args as ArithTree[] | undefined;
  if (args) return args.some(treeHasPath);
  if (tree.arg) return treeHasPath(tree.arg as ArithTree);
  return false;
}


/** Does the expression reference the predicate parameter (or an alias)?
 *  Such an operand must never const-fold through a same-named module
 *  const that the parameter shadows. */
function mentionsParam(raw: Expr, ctx: PredCtx): boolean {
  const e = strip(raw);
  for (let i = e.a; i < e.b; i++) {
    const tok = e.toks[i]!;
    if (tok.t === "id" && (tok.v === ctx.param || ctx.aliases.has(tok.v))
        && e.toks[i - 1]?.v !== ".")
      return true;
  }
  return false;
}

/** Cross-field / arithmetic comparison as exact x-slop-compare data. */
function arithComparison(left: Expr, op: string, right: Expr,
    ctx: PredCtx): JsonSchema | null {
  if (!["===", "!==", "==", "!=", "<", "<=", ">", ">="].includes(op))
    return null;
  const l = arithTree(left, ctx);
  const r = arithTree(right, ctx);
  if (!l || !r || (!treeHasPath(l) && !treeHasPath(r))) return null;
  return { "x-slop-compare": { op, left: l, right: r } };
}

function comparison(left: Expr, op: string, right: Expr, ctx: PredCtx): JsonSchema | null {
  // named helper call inlined: wikiExtension(path) !== null,
  // serializedBytes(value) <= maxBytes
  if (ctx.depth <= 8) {
    const li = inlineNamedCall(left, ctx);
    if (li) return comparison(li, op, right, { ...ctx, depth: ctx.depth + 1 });
    const ri = inlineNamedCall(right, ctx);
    if (ri) return comparison(left, op, ri, { ...ctx, depth: ctx.depth + 1 });
  }
  // find(...) !== null (optionally ?? null wrapped): found-ness pattern
  if (op === "===" || op === "!==") {
    for (const [side, other] of [[left, right], [right, left]] as const) {
      const lit = literalValue(other);
      if (!lit.ok || (lit.value !== null && lit.value !== undefined))
        continue;
      let unwrapped = strip(side);
      const coalesce = splitOps(unwrapped, ["??"]);
      if (coalesce && coalesce.parts.length === 2) {
        const fb = literalValue(coalesce.parts[1]!);
        if (fb.ok && (fb.value === null || fb.value === undefined))
          unwrapped = strip(coalesce.parts[0]!);
      }
      const frag = findPattern(unwrapped, ctx);
      if (frag) return op === "!==" ? frag : negateSchema(frag);
    }
  }
  // byte-length bound: exact fragment, evaluated by validateSchema
  for (const [side, other, flip] of [[left, right, false], [right, left, true]] as const) {
    const bl = byteLengthOf(side, ctx);
    if (bl) {
      const bound = mentionsParam(other, ctx)
        ? null : evalNumber(other, ctx.st);
      if (bound !== null)
        return wrapPath(bl.path, { "x-slop-byte-length": {
          of: bl.of, encoding: bl.encoding,
          ...(bl.fallback !== undefined ? { fallback: bl.fallback } : {}),
          op: flip ? FLIP[op]! : op, bound } }, true);
    }
  }
  return comparisonExact(left, op, right, ctx)
    ?? arithComparison(left, op, right, ctx);
}

function comparisonExact(left: Expr, op: string, right: Expr, ctx: PredCtx): JsonSchema | null {
  // typeof v === 'string'
  for (const [side, other, flipped] of [[left, right, false], [right, left, true]] as const) {
    const s = strip(side);
    if (s.toks[s.a]?.v === "typeof") {
      const p = targetPath({ ...s, a: s.a + 1 }, ctx);
      const lit = literalValue(other);
      if (!p || typeof lit.value !== "string") return null;
      if (op !== "===" && op !== "!==") return null;
      const typeName = lit.value;
      if (typeName === "undefined") {
        if (p.length === 0) return null;
        const req = wrapPath(p.slice(0, -1), { required: [p[p.length - 1]!] }, true);
        return op === "===" ? { not: req } : req;
      }
      if (!["string", "number", "boolean", "object"].includes(typeName)) return null;
      // typeof null === 'object': JSON Schema type object excludes null,
      // so that one is not exact without an anyOf; include it exactly.
      const inner: JsonSchema = typeName === "object"
        ? { anyOf: [{ type: "object" }, { type: "array" }, { type: "null" }] }
        : { type: typeName };
      const wrapped = wrapPath(p, inner, true);
      return op === "===" ? wrapped : { not: wrapped };
    }
    void flipped;
  }
  // length comparisons
  for (const [side, other, flip] of [[left, right, false], [right, left, true]] as const) {
    const l = lengthOf(side, ctx);
    if (l) {
      const bound = mentionsParam(other, ctx)
        ? null : evalNumber(other, ctx.st);
      if (bound === null) return null; // e.g. points.length === u * v
      return lengthComparison(l, flip ? FLIP[op]! : op, bound, ctx);
    }
  }
  // v % n === 0  ->  multipleOf
  {
    const mod = splitOps(strip(left), ["%"]);
    if (mod && mod.parts.length === 2 && (op === "===" || op === "!==")) {
      const p = targetPath(mod.parts[0]!, ctx);
      const n = evalNumber(mod.parts[1]!, ctx.st);
      const rhs = evalNumber(right, ctx.st);
      if (p && n !== null && n !== 0 && rhs === 0) {
        const s: JsonSchema = { multipleOf: Math.abs(n) };
        return wrapPath(p, op === "===" ? s : { not: s }, true);
      }
    }
  }
  const lp = targetPath(left, ctx);
  const rp = targetPath(right, ctx);
  if (lp && rp) {
    // cross-field: exact only when both fields have finite enum/const
    // domains in the base schema (enumerate the satisfying pairs)
    if (JSON.stringify(lp) === JSON.stringify(rp))
      return (op === "===" || op === "<=" || op === ">=") ? {} : { not: {} };
    const ls = schemaAtPath(ctx.base, lp);
    const rs = schemaAtPath(ctx.base, rp);
    const domain = (s: JsonSchema | null): unknown[] | null =>
      s && Array.isArray(s.enum) ? s.enum as unknown[]
        : s && "const" in s ? [s.const] : null;
    const ld = domain(ls);
    const rd = domain(rs);
    // absent-field combinations (both undefined are ===) are only
    // excluded when the base schema requires both fields
    if (!ld || !rd || ld.length * rd.length > 64) return null;
    if (!fieldRequired(lp, ctx) || !fieldRequired(rp, ctx)) return null;
    const branches: JsonSchema[] = [];
    for (const x of ld) for (const y of rd) {
      const ok = op === "===" ? x === y : op === "!==" ? x !== y
        : op === "<" ? (x as number) < (y as number)
        : op === "<=" ? (x as number) <= (y as number)
        : op === ">" ? (x as number) > (y as number)
        : op === ">=" ? (x as number) >= (y as number) : null;
      if (ok === null) return null;
      if (ok) branches.push(mergeSchemas(
        wrapPath(lp, { const: x }, true), wrapPath(rp, { const: y }, true)));
    }
    if (!branches.length) return { not: {} };
    return branches.length === 1 ? branches[0]! : { anyOf: branches };
  }
  // path vs literal (either side)
  const path = lp ?? rp;
  if (!path) return null;
  const lit = constValue(lp ? right : left, ctx);
  if (!lit.ok) return null;
  const effOp = lp ? op : FLIP[op]!;
  const v = lit.value;
  if (v === undefined || v === null) {
    if (effOp === "===" || effOp === "!==") {
      if (v === undefined) {
        if (path.length === 0) return null;
        const req = wrapPath(path.slice(0, -1), { required: [path[path.length - 1]!] }, true);
        return effOp === "===" ? { not: req } : req;
      }
      const s: JsonSchema = { const: null };
      return wrapPath(path, effOp === "===" ? s : { not: s }, effOp === "===");
    }
    if (effOp === "==" || effOp === "!=") {
      // == null means null or undefined (absent)
      if (path.length === 0) return null;
      const present = wrapPath(path, { const: null }, true);
      const absent = { not: wrapPath(path.slice(0, -1), { required: [path[path.length - 1]!] }, true) };
      const s: JsonSchema = { anyOf: [absent, present] };
      return effOp === "==" ? s : { not: s };
    }
    return null;
  }
  if (effOp === "===") return wrapPath(path, { const: v }, true);
  if (effOp === "!==") return wrapPath(path, { not: { const: v } }, false);
  if (typeof v === "number" && ["<", "<=", ">", ">="].includes(effOp)) {
    const s = boundSchema(effOp, v, "minimum", "maximum");
    return s ? wrapPath(path, s, true) : null;
  }
  return null; // loose equality coercion, string ordering, ...
}


/** Regex for one split segment satisfying a predicate fragment
 *  (enum/const/pattern/length bounds), or null. The segment cannot
 *  contain the separator, which is what makes the composed pattern
 *  exact. */
function segmentPattern(frag: JsonSchema, sep: string): string | null {
  const notSep = `[^${escRe(sep)}]`;
  if (Array.isArray(frag.enum)) {
    const vals = frag.enum as unknown[];
    if (!vals.every((v) => typeof v === "string")) return null;
    return `(?:${vals.map((v) => escRe(v as string)).join("|")})`;
  }
  if ("const" in frag && typeof frag.const === "string")
    return escRe(frag.const);
  if (typeof frag.pattern === "string") {
    let body = frag.pattern;
    const anchoredStart = body.startsWith("^");
    const anchoredEnd = body.endsWith("$") && !body.endsWith("\\$");
    if (anchoredStart) body = body.slice(1);
    if (anchoredEnd) body = body.slice(0, -1);
    return `${anchoredStart ? "" : `${notSep}*?`}(?:${body})`
      + `${anchoredEnd ? "" : `${notSep}*`}`;
  }
  const min = typeof frag.minLength === "number" ? frag.minLength : null;
  const max = typeof frag.maxLength === "number" ? frag.maxLength : null;
  if (min !== null || max !== null)
    return `${notSep}{${min ?? 0},${max ?? ""}}`;
  if (Array.isArray(frag.anyOf)) {
    const parts: string[] = [];
    for (const sub of frag.anyOf as JsonSchema[]) {
      const part = segmentPattern(sub, sep);
      if (part === null) return null;
      parts.push(part);
    }
    return `(?:${parts.join("|")})`;
  }
  return null;
}

/** CONST.find/some(x => v.endsWith(x)) and startsWith/includes forms:
 *  membership in a literal list tested against the value, as an exact
 *  pattern. Also v.toLowerCase().endsWith(x) (case-insensitive). */
function findPattern(raw: Expr, ctx: PredCtx): JsonSchema | null {
  const call = splitCall(raw);
  if (!call || call.args.length !== 1) return null;
  const callee = strip(call.callee);
  const calleeSrc = src(callee).replace(/ /g, "");
  const method = /\.(find|some)$/.exec(calleeSrc)?.[1];
  if (!method) return null;
  const recv: Expr = { ...callee, b: callee.b - 2 };
  const values = literalArray(recv, ctx);
  if (!values || !values.every((v) => typeof v === "string")) return null;
  const arrow = parseArrow(call.args[0]!);
  if (!arrow) return null;
  const body = blockReturn(arrow.body);
  if (!body) return null;
  const inner = splitCall(body);
  if (!inner || inner.args.length !== 1) return null;
  const innerCallee = strip(inner.callee);
  const innerMethod = /\.(endsWith|startsWith|includes)$/
    .exec(src(innerCallee).replace(/ /g, ""))?.[1];
  if (!innerMethod) return null;
  const arg = strip(inner.args[0]!);
  if (arg.b - arg.a !== 1 || arg.toks[arg.a]?.v !== arrow.param)
    return null;
  let recvExpr: Expr = { ...innerCallee, b: innerCallee.b - 2 };
  let insensitive = false;
  const caseCall = splitCall(recvExpr);
  if (caseCall && caseCall.args.length === 0) {
    const cc = strip(caseCall.callee);
    if (/\.(toLowerCase|toUpperCase)$/.test(src(cc).replace(/ /g, ""))) {
      insensitive = true;
      recvExpr = { ...cc, b: cc.b - 2 };
    }
  }
  const p = targetPath(recvExpr, ctx);
  if (!p) return null;
  const alt = (values as string[]).map(escRe).join("|");
  const pattern = innerMethod === "endsWith" ? `(?:${alt})$`
    : innerMethod === "startsWith" ? `^(?:${alt})` : `(?:${alt})`;
  return wrapPath(p, { pattern: insensitive ? `(?i)${pattern}` : pattern },
    true);
}

/** Call-shaped predicate leaves. */
function callPredicate(e: Expr, ctx: PredCtx): JsonSchema | null {
  const call = splitCall(e);
  if (!call) return null;
  const callee = strip(call.callee);
  const calleeSrc = src(callee).replace(/ /g, "");
  const arg0 = call.args[0];

  // Boolean(inner)
  if (calleeSrc === "Boolean" && arg0) return predSchema(arg0, ctx);
  // Array.isArray(v) / Number.isInteger(v) / Number.isFinite(v)
  if (arg0 && (calleeSrc === "Array.isArray" || calleeSrc === "Number.isInteger"
    || calleeSrc === "Number.isFinite")) {
    const p = targetPath(arg0, ctx);
    if (!p) return null;
    const inner: JsonSchema = calleeSrc === "Array.isArray" ? { type: "array" }
      : calleeSrc === "Number.isInteger" ? { type: "integer" } : { type: "number" };
    return wrapPath(p, inner, true);
  }
  // Object.hasOwn(v, 'field')
  if (calleeSrc === "Object.hasOwn" && call.args.length === 2) {
    const p = targetPath(call.args[0]!, ctx);
    const lit = literalValue(call.args[1]!);
    if (p && typeof lit.value === "string")
      return wrapPath(p, { required: [lit.value] }, true);
    return null;
  }
  // regex.test(v) / IDENT_RE.test(v), optionally on v.trim()
  if (calleeSrc.endsWith(".test") && arg0) {
    const pattern = regexOf({ ...callee, b: callee.b - 2 }, ctx);
    if (pattern === null) return null;
    const p = targetPath(arg0, ctx);
    if (p) {
      // RegExp.test coerces undefined to "undefined": an absent field
      // can satisfy the predicate, which required+pattern would reject
      if (!fieldRequired(p, ctx)) {
        const m = /^\(\?([ism]+)\)/.exec(pattern);
        const re = m ? new RegExp(pattern.slice(m[0].length), m[1])
          : new RegExp(pattern);
        if (re.test("undefined")) return null;
      }
      return wrapPath(p, { pattern }, true);
    }
    const innerCall = splitCall(arg0);
    if (innerCall && src(strip(innerCall.callee)).replace(/ /g, "").endsWith(".trim")
      && innerCall.args.length === 0) {
      const recv = strip(innerCall.callee);
      const tp = targetPath({ ...recv, b: recv.b - 2 }, ctx);
      // /^\s*(?:body)\s*$/ is exact for an anchored pattern on trim()
      if (tp && pattern.startsWith("^") && pattern.endsWith("$")
        && !pattern.endsWith("\\$"))
        return wrapPath(tp, { pattern: `^\\s*(?:${pattern.slice(1, -1)})\\s*$` }, true);
    }
    return null;
  }
  // v.match(/re/) / v.match(IDENT_RE) as a truthy leaf
  if (calleeSrc.endsWith(".match") && arg0) {
    const p = targetPath({ ...callee, b: callee.b - 2 }, ctx);
    const pattern = regexOf(arg0, ctx);
    if (p && pattern !== null) return wrapPath(p, { pattern }, true);
    return null;
  }
  // membership: [lits].includes(v), CONST.includes(v), SET.has(v)
  if ((calleeSrc.endsWith(".includes") || calleeSrc.endsWith(".has")) && arg0) {
    const recv: Expr = { ...callee, b: callee.b - 2 };
    const p = targetPath(arg0, ctx);
    if (p) {
      const values = literalArray(recv, ctx);
      if (values) return wrapPath(p, { enum: values }, true);
    }
  }
  // CONST.find/some(x => v.endsWith(x)) membership pattern
  {
    const frag = findPattern(e, ctx);
    if (frag) return frag;
  }
  // method on the target: v.includes/startsWith/endsWith/every/some/...
  const method = /\.([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(calleeSrc)?.[1];
  if (method) {
    const recv: Expr = { ...callee, b: callee.b - 2 };
    // v.split(sep).some/every(segment => pred)
    if ((method === "some" || method === "every") && arg0) {
      const split = splitCall(recv);
      if (split && src(strip(split.callee)).replace(/ /g, "").endsWith(".split")
          && split.args.length === 1) {
        const sc = strip(split.callee);
        const p = targetPath({ ...sc, b: sc.b - 2 }, ctx);
        const sep = literalValue(split.args[0]!);
        const arrow = parseArrow(arg0);
        if (!p || typeof sep.value !== "string" || sep.value.length !== 1
            || !arrow || ctx.depth > 8)
          return null;
        const body = blockReturn(arrow.body)
          ?? null;
        const frag = body
          ? predSchema(body, { param: arrow.param,
              aliases: arrow.aliases, base: { type: "string" },
              st: ctx.st, depth: ctx.depth + 1 })
          : blockPredicate(arrow.body, { param: arrow.param,
              aliases: arrow.aliases, base: { type: "string" },
              st: ctx.st, depth: ctx.depth + 1 });
        if (!frag) return null;
        const seg = segmentPattern(frag, sep.value);
        if (seg === null) return null;
        const s = escRe(sep.value);
        const pattern = method === "some"
          ? `(^|${s})(?:${seg})(${s}|$)`
          : `^(?:${seg})(?:${s}(?:${seg}))*$`;
        return wrapPath(p, { pattern }, true);
      }
    }
    // v.split(sep).includes(segment)
    if (method === "includes" && arg0) {
      const split = splitCall(recv);
      if (split && src(strip(split.callee)).replace(/ /g, "").endsWith(".split")
        && split.args.length === 1) {
        const sc = strip(split.callee);
        const p = targetPath({ ...sc, b: sc.b - 2 }, ctx);
        const sep = literalValue(split.args[0]!);
        const seg = literalValue(arg0);
        if (p && typeof sep.value === "string" && typeof seg.value === "string"
          && sep.value.length > 0)
          return wrapPath(p, {
            pattern: `(^|${escRe(sep.value)})${escRe(seg.value)}(${escRe(sep.value)}|$)`,
          }, true);
        return null;
      }
    }
    const p = targetPath(recv, ctx);
    if (p) {
      const base = schemaAtPath(ctx.base, p);
      if ((method === "includes" || method === "startsWith" || method === "endsWith") && arg0) {
        const lit = literalValue(arg0);
        if (call.args.length > 1) {
          const pos = evalNumber(call.args[1]!, ctx.st);
          if (pos !== 0) return null;
        }
        if (typeof lit.value === "string" && base?.type === "string") {
          const pattern = method === "includes" ? escRe(lit.value)
            : method === "startsWith" ? `^${escRe(lit.value)}` : `${escRe(lit.value)}$`;
          return wrapPath(p, { pattern }, true);
        }
        if (method === "includes" && lit.ok && base?.type === "array")
          return wrapPath(p, { contains: { const: lit.value } }, true);
        return null;
      }
      if ((method === "every" || method === "some") && arg0) {
        const arrow = parseArrow(arg0);
        if (!arrow || ctx.depth > 8) return null;
        const body = blockReturn(arrow.body);
        if (!body) return null;
        const itemBase = isPlainObj(base?.items) ? base.items as JsonSchema : {};
        const inner = predSchema(body, {
          param: arrow.param, aliases: arrow.aliases, base: itemBase,
          st: ctx.st, depth: ctx.depth + 1,
        });
        if (!inner) return null;
        return wrapPath(p, method === "every" ? { items: inner } : { contains: inner }, true);
      }
      if (method === "hasOwnProperty" && arg0) {
        const lit = literalValue(arg0);
        if (typeof lit.value === "string")
          return wrapPath(p, { required: [lit.value] }, true);
        return null;
      }
    }
  }
  // named helper with a single-return body, inlined
  if (ctx.depth <= 8) {
    const inlined = inlineNamedCall(e, ctx);
    if (inlined)
      return predSchema(inlined, { ...ctx, depth: ctx.depth + 1 });
  }
  // named predicate applied to the value or a field: isThing(v.a)
  if (callee.b - callee.a === 1 && callee.toks[callee.a]?.t === "id" && arg0
    && call.args.length === 1) {
    const p = targetPath(arg0, ctx);
    if (p && ctx.depth < 8) {
      const inner = namedPredicate(callee.toks[callee.a]!.v, callee,
        schemaAtPath(ctx.base, p) ?? {}, ctx.st, ctx.depth + 1);
      if (inner) return wrapPath(p, inner, true);
    }
  }
  return null;
}

/** Array of literals, a const array, or `new Set([...])` / const Set. */
function literalArray(raw: Expr, ctx: PredCtx): unknown[] | null {
  const e = strip(raw);
  const t = e.toks;
  if (t[e.a]?.v === "[") {
    const out: unknown[] = [];
    for (const [a, b] of splitTop(t, e.a + 1, e.b - 1)) {
      const lit = literalValue({ ...e, a, b });
      if (!lit.ok) return null;
      out.push(lit.value);
    }
    return out;
  }
  if (t[e.a]?.v === "new") {
    const call = splitCall(e);
    if (call && src(strip(call.callee)).replace(/ /g, "") === "newSet" && call.args[0])
      return literalArray(call.args[0], ctx);
    return null;
  }
  if (e.b - e.a === 1 && t[e.a]?.t === "id" && ctx.depth < 8) {
    const resolved = e.resolveIdent(t[e.a]!.v);
    if (resolved) return literalArray(resolved, { ...ctx, depth: ctx.depth + 1 });
  }
  const strs = stringArray(e, ctx.st);
  return strs;
}

/** Negate a fragment, flipping single-bound schemas to their canonical
 *  positive form (not(v < 0) is minimum: 0, not a nested not). */
function negateSchema(s: JsonSchema): JsonSchema {
  const keys = Object.keys(s);
  if (keys.length === 1) {
    const k = keys[0]!;
    const v = s[k];
    if (k === "not" && isPlainObj(v)) return v;
    if (typeof v === "number") {
      const flip: Record<string, [string, number]> = {
        exclusiveMaximum: ["minimum", v], exclusiveMinimum: ["maximum", v],
        minimum: ["exclusiveMaximum", v], maximum: ["exclusiveMinimum", v],
        minLength: ["maxLength", v - 1], maxLength: ["minLength", v + 1],
        minItems: ["maxItems", v - 1], maxItems: ["minItems", v + 1],
        minProperties: ["maxProperties", v - 1], maxProperties: ["minProperties", v + 1],
      };
      if (flip[k]) return { [flip[k]![0]]: flip[k]![1] };
    }
  }
  return { not: s };
}

function predSchema(raw: Expr, ctx: PredCtx): JsonSchema | null {
  if (ctx.depth > 24) return null;
  const e = strip(raw);
  const t = e.toks;
  if (e.a >= e.b) return null;
  // ternary
  {
    let depth = 0;
    for (let i = e.a; i < e.b; i++) {
      const v = t[i]!.v;
      if (t[i]!.t === "punct" && "([{".includes(v)) depth++;
      else if (t[i]!.t === "punct" && ")]}".includes(v)) depth--;
      else if (depth === 0 && v === "?") {
        const colon = findTop(t, i + 1, e.b, ":");
        if (colon < 0) return null;
        const cond = predSchema({ ...e, b: i }, ctx);
        const yes = predSchema({ ...e, a: i + 1, b: colon }, ctx);
        const no = predSchema({ ...e, a: colon + 1 }, ctx);
        if (!cond || !yes || !no) return null;
        return { anyOf: [mergeSchemas(cond, yes), mergeSchemas({ not: cond }, no)] };
      }
    }
  }
  const or = splitOps(e, ["||"]);
  if (or) {
    const branches: JsonSchema[] = [];
    for (const part of or.parts) {
      const s = predSchema(part, ctx);
      if (!s) return null;
      branches.push(s);
    }
    return { anyOf: branches };
  }
  const and = splitOps(e, ["&&"]);
  if (and) {
    let acc: JsonSchema = {};
    for (const part of and.parts) {
      const s = predSchema(part, ctx);
      if (!s) return null;
      acc = mergeSchemas(acc, s);
    }
    return acc;
  }
  if (t[e.a]?.v === "!") {
    const inner = predSchema({ ...e, a: e.a + 1 }, ctx);
    return inner ? negateSchema(inner) : null;
  }
  const cmp = splitOps(e, ["===", "!==", "==", "!=", "<=", ">=", "<", ">"]);
  if (cmp) {
    if (cmp.parts.length !== 2) return null;
    return comparison(cmp.parts[0]!, cmp.ops[0]!, cmp.parts[1]!, ctx);
  }
  // 'field' in v
  const inOp = splitOps(e, ["in"]);
  if (inOp && inOp.parts.length === 2) {
    const lit = literalValue(inOp.parts[0]!);
    const p = targetPath(inOp.parts[1]!, ctx);
    if (p && typeof lit.value === "string")
      return wrapPath(p, { required: [lit.value] }, true);
    return null;
  }
  // truthy leaves
  const lit = literalValue(e);
  if (lit.value === true) return {};
  if (lit.value === false) return { not: {} };
  const p = targetPath(e, ctx);
  if (p) return wrapPath(p, { not: { enum: [false, null, 0, ""] } }, true);
  const l = lengthOf(e, ctx);
  if (l) return lengthComparison(l, ">", 0, ctx);
  return callPredicate(e, ctx);
}

/** Locate a function declaration's body by scanning its defining
 *  file (resolveFn returns only the first return expression, so the
 *  whole body must be recovered to convert guard clauses exactly —
 *  converting the first return alone would be a partial predicate). */
function functionBody(ret: Expr, name: string): Expr | null {
  const t = ret.toks;
  for (let i = 0; i + 1 < t.length; i++) {
    if (t[i]?.v !== "function" || t[i + 1]?.v !== name) continue;
    let j = i + 2;
    if (t[j]?.v === "<") { // generics
      let d = 0;
      while (j < t.length) {
        if (t[j]!.v === "<") d++;
        else if (t[j]!.v === ">" && --d === 0) { j++; break; }
        j++;
      }
    }
    if (t[j]?.v !== "(") continue;
    j = matchAt(t, j) + 1;
    while (j < t.length && t[j]?.v !== "{" && t[j]?.v !== ";") j++;
    if (t[j]?.v !== "{") continue;
    const bodyEnd = matchAt(t, j);
    if (ret.a <= j || ret.b > bodyEnd) continue;
    return { ...ret, a: j, b: bodyEnd + 1 };
  }
  return null;
}

/** Parse a function expression `function name?(params) { body }`
 *  (const-assigned validator) into param + body, or null. */
function parseFunctionExpr(raw: Expr):
    { param: string; aliases: Map<string, string[]>; body: Expr } | null {
  const e = strip(raw);
  const t = e.toks;
  let i = e.a;
  if (t[i]?.v === "async") return null;
  if (t[i]?.v !== "function") return null;
  i++;
  if (t[i]?.t === "id") i++; // optional name
  if (t[i]?.v === "<") {
    let d = 0;
    while (i < e.b) {
      if (t[i]!.v === "<") d++;
      else if (t[i]!.v === ">" && --d === 0) { i++; break; }
      i++;
    }
  }
  if (t[i]?.v !== "(") return null;
  const paramsClose = matchAt(t, i);
  if (paramsClose < 0) return null;
  const parts = splitTop(t, i + 1, paramsClose);
  if (!parts.length) return null;
  const [pa, pb] = parts[0]!;
  const aliases = new Map<string, string[]>();
  let param = "";
  if (t[pa]?.v === "{") {
    param = "\0value";
    for (const [x, y] of splitTop(t, pa + 1, matchAt(t, pa))) {
      const colon = findTop(t, x, y, ":");
      if (findTop(t, x, y, "=") >= 0 || t[x]?.v === "...") return null;
      const key = t[x]!.v;
      const local = colon > x ? t[colon + 1]!.v : key;
      if (!local) return null;
      aliases.set(local, [key]);
    }
  } else if (t[pa]?.t === "id") {
    param = t[pa]!.v;
  } else return null;
  void pb;
  let j = paramsClose + 1;
  while (j < e.b && t[j]?.v !== "{" && t[j]?.v !== ";") j++;
  if (t[j]?.v !== "{" || matchAt(t, j) !== e.b - 1) return null;
  return { param, aliases, body: { ...e, a: j, b: e.b } };
}

/** Predicate schema for a named function reference, or null. */
function namedPredicate(name: string, at: Expr, base: JsonSchema,
    st: ZodState, depth: number): JsonSchema | null {
  if (depth > 8) return null;
  // const arrow / function expression: the whole initializer is
  // visible, so its body shape is verified directly
  const resolved = at.resolveIdent(name);
  if (resolved) {
    const arrow = parseArrow(resolved);
    const fnExpr = arrow ? null : parseFunctionExpr(resolved);
    const parsed = arrow ?? fnExpr;
    if (parsed) {
      const ctx: PredCtx = {
        param: parsed.param, aliases: parsed.aliases, base, st,
        depth: depth + 1,
      };
      const body = blockReturn(parsed.body);
      if (body) return predSchema(body, ctx);
      return blockPredicate(parsed.body, ctx);
    }
    const r = strip(resolved);
    if (r.b - r.a === 1 && r.toks[r.a]?.t === "id")
      return namedPredicate(r.toks[r.a]!.v, r, base, st, depth + 1);
  }
  const fn = at.resolveFn(name);
  if (!fn || fn.params.length === 0) return null;
  const body = functionBody(fn.ret, name);
  if (!body) return null;
  const ctx: PredCtx = {
    param: fn.params[0]!, aliases: new Map(), base, st, depth: depth + 1,
  };
  const single = blockReturn(body);
  if (single) return predSchema(single, ctx);
  return blockPredicate(body, ctx);
}

/** Inline a single-argument call to a named function whose body is a
 *  single return: `serializedBytes(value)`, `wikiExtension(path)`.
 *  The parameter is substituted with the argument expression; the
 *  result keeps the callee module's name resolution. Null when the
 *  callee is not such a function. */
function inlineNamedCall(raw: Expr, ctx: PredCtx): Expr | null {
  if (ctx.depth > 8) return null;
  const call = splitCall(raw);
  if (!call || call.args.length !== 1) return null;
  const callee = strip(call.callee);
  if (callee.b - callee.a !== 1 || callee.toks[callee.a]?.t !== "id")
    return null;
  const name = callee.toks[callee.a]!.v;
  if (name === ctx.param || ctx.aliases.has(name)) return null;
  const arg = strip(call.args[0]!);
  const resolved = callee.resolveIdent(name);
  if (resolved) {
    const parsed = parseArrow(resolved) ?? parseFunctionExpr(resolved);
    if (parsed) {
      const body = blockReturn(parsed.body);
      if (!body) return null;
      if (parsed.aliases.size) return null;
      return substIdent(body, parsed.param, arg);
    }
    return null;
  }
  const fn = callee.resolveFn(name);
  if (!fn || fn.params.length !== 1) return null;
  const body = functionBody(fn.ret, name);
  if (!body) return null;
  const single = blockReturn(body);
  if (!single) return null;
  return substIdent(single, fn.params[0]!, arg);
}

/** .refine/.superRefine/.check argument -> exact JSON Schema fragment
 *  to conjoin with the base schema, or null if not recognisable. */
function refineFragment(arg: Expr, kind: string, base: JsonSchema,
    st: ZodState): JsonSchema | null {
  const e = strip(arg);
  const t = e.toks;
  // .check({ check: fn }) object form
  if (t[e.a]?.v === "{") {
    for (const [x, y] of splitTop(t, e.a + 1, e.b - 1)) {
      const colon = findTop(t, x, y, ":");
      if (colon > x && (t[x]!.v === "check" || t[x]!.v === "fn"))
        return refineFragment({ ...e, a: colon + 1, b: y }, kind, base, st);
    }
    return null;
  }
  const arrow = parseArrow(e) ?? parseFunctionExpr(e);
  if (arrow) {
    const ctx: PredCtx = {
      param: arrow.param, aliases: arrow.aliases, base, st, depth: 0,
    };
    const body = blockReturn(arrow.body);
    if (body) return predSchema(body, ctx);
    if (kind === "superRefine" || kind === "check")
      return issuePredicate(arrow.body, ctx);
    return blockPredicate(arrow.body, ctx);
  }
  if (e.b - e.a === 1 && t[e.a]?.t === "id")
    return namedPredicate(t[e.a]!.v, e, base, st, 0);
  // namespace member: predicates.isThing
  if (e.b - e.a === 3 && t[e.a]?.t === "id" && t[e.a + 1]?.v === "."
    && t[e.a + 2]?.t === "id") {
    const resolved = e.resolveIdent(`${t[e.a]!.v}.${t[e.a + 2]!.v}`);
    if (resolved) return refineFragment(resolved, kind, base, st);
  }
  return null;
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
      // Recognisable predicate shapes convert to exact JSON Schema
      // conjoined with the base. Only a truly arbitrary predicate
      // stays T1, with its source carried so the obligation is exact
      // data for a runtime, never silently dropped.
      const a = argExpr(e, s, 0);
      const fragment = a ? refineFragment(a, s.name, schema, st) : null;
      if (fragment) return { schema: mergeSchemas(schema, fragment), exact, optional, inner };
      if (a) schema[`x-slop-${s.name}`] = src(a);
      t1(`.${s.name} custom validation not in JSON Schema`);
      break;
    }
    case "transform": {
      const a = argExpr(e, s, 0);
      const arrow = a ? parseArrow(a) : null;
      const body = arrow ? blockReturn(arrow.body) : null;
      if (arrow && body) {
        const b = strip(body);
        // identity (incl. cast-only): value and schema unchanged, exact
        if (b.b - b.a === 1 && b.toks[b.a]?.v === arrow.param) break;
        // v => v.trim() etc. is the same transform the chain methods emit
        const call = splitCall(b);
        if (call && call.args.length === 0) {
          const callee = strip(call.callee);
          const method = callee.toks[callee.b - 1]?.v;
          if ((method === "trim" || method === "toLowerCase" || method === "toUpperCase")
            && callee.b - callee.a === 3 && callee.toks[callee.a]?.v === arrow.param)
            return { schema: { type: "string", "x-slop-transform": method,
              "x-slop-input": schema }, exact, optional };
        }
      }
      if (a) schema["x-slop-transform-fn"] = src(a);
      t1(".transform changes the value type; input schema kept");
      break;
    }
    case "pipe": {
      const other = subSchema(e, s, 0, st);
      // piping into an identical schema changes nothing, exactly
      if (other.exact && JSON.stringify(other.schema) === JSON.stringify(schema)) break;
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


const NUMBER_CONSTS: Record<string, number> = {
  MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
  MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
  MAX_VALUE: Number.MAX_VALUE, MIN_VALUE: Number.MIN_VALUE,
  EPSILON: Number.EPSILON, POSITIVE_INFINITY: Infinity,
  NEGATIVE_INFINITY: -Infinity, NaN,
};
const MATH_CONSTS: Record<string, number> = {
  PI: Math.PI, E: Math.E, LN2: Math.LN2, LN10: Math.LN10,
  LOG2E: Math.LOG2E, LOG10E: Math.LOG10E, SQRT2: Math.SQRT2,
  SQRT1_2: Math.SQRT1_2,
};

/** Evaluate a numeric literal / const reference / arithmetic expr over
 *  evaluable operands: member of a const object (LIMITS.max), .length
 *  of a const array/string, Number/Math constants and pure Math calls,
 *  bitwise ops — all with JS semantics, so the bound is exact. */
function evalNumber(raw: Expr, st: ZodState): number | null {
  const e = strip(raw);
  const lit = literalValue(e);
  if (typeof lit.value === "number") return lit.value;
  const t = e.toks;
  if (st.depth > 40) return null;
  const deeper = (x: Expr) => evalNumber(x, { ...st, depth: st.depth + 1 });
  if (e.b - e.a === 1 && t[e.a]!.t === "id") {
    const sub = st.subst.get(t[e.a]!.v);
    if (sub) return deeper(sub);
    const resolved = e.resolveIdent(t[e.a]!.v);
    return resolved ? deeper(resolved) : null;
  }
  // unary -x / +x / ~x
  if (e.b - e.a > 1 && ["-", "+", "~"].includes(t[e.a]!.v)) {
    const v = deeper({ ...e, a: e.a + 1 });
    if (v === null) return null;
    return t[e.a]!.v === "-" ? -v : t[e.a]!.v === "+" ? +v : ~v;
  }
  // member access: Number.X / Math.X / CONST.field / CONST.length
  if (e.b - e.a === 3 && t[e.a]!.t === "id" && t[e.a + 1]!.v === "."
      && t[e.a + 2]!.t === "id") {
    const [obj, field] = [t[e.a]!.v, t[e.a + 2]!.v];
    if (obj === "Number" && field in NUMBER_CONSTS)
      return NUMBER_CONSTS[field]!;
    if (obj === "Math" && field in MATH_CONSTS) return MATH_CONSTS[field]!;
    const dotted = e.resolveIdent(`${obj}.${field}`);
    if (dotted) return deeper(dotted);
    const base = st.subst.get(obj) ?? e.resolveIdent(obj);
    if (base) {
      const r = strip(base);
      if (field === "length") {
        if (r.toks[r.a]?.v === "[")
          return splitTop(r.toks, r.a + 1, r.b - 1).length;
        const s = literalValue(r);
        if (typeof s.value === "string") return s.value.length;
      }
      if (r.toks[r.a]?.v === "{") {
        for (const [x, y] of splitTop(r.toks, r.a + 1, r.b - 1)) {
          const colon = findTop(r.toks, x, y, ":");
          if (colon > x && r.toks[x]!.v === field)
            return deeper({ ...r, a: colon + 1, b: y });
        }
      }
    }
    return null;
  }
  // "str".length / [..].length
  if (e.b - e.a >= 3 && t[e.b - 1]!.v === "length" && t[e.b - 2]!.v === ".") {
    const head = strip({ ...e, b: e.b - 2 });
    if (head.toks[head.a]?.v === "[")
      return splitTop(head.toks, head.a + 1, head.b - 1).length;
    const s = literalValue(head);
    if (typeof s.value === "string") return s.value.length;
  }
  // pure calls: Math.min/max/floor/... , Number(x), parseInt("..", r)
  const call = splitCall(e);
  if (call) {
    const callee = src(strip(call.callee)).replace(/ /g, "");
    const args = call.args.map((a) => deeper(a));
    if (callee.startsWith("Math.") && args.every((a) => a !== null)) {
      const fn = (Math as unknown as Record<string, unknown>)[callee.slice(5)];
      if (typeof fn === "function"
          && ["min", "max", "floor", "ceil", "round", "trunc", "abs",
            "sign", "pow", "sqrt", "cbrt", "log2", "log10", "hypot",
            "imul", "clz32", "fround"].includes(callee.slice(5)))
        return (fn as (...xs: number[]) => number)(...(args as number[]));
    }
    if (callee === "Number" && args.length === 1) return args[0] ?? null;
    if ((callee === "parseInt" || callee === "Number.parseInt")
        && call.args[0]) {
      const s = literalValue(call.args[0]);
      if (typeof s.value === "string")
        return parseInt(s.value, args[1] ?? undefined);
    }
    return null;
  }
  // binary arithmetic over evaluable operands, lowest precedence last
  const levels: [string[], (l: number, r: number) => number][] = [
    [["|"], (l, r) => l | r],
    [["^"], (l, r) => l ^ r],
    [["&"], (l, r) => l & r],
    [["<<", ">>", ">>>"], (l, r) => 0], // dispatched below
    [["+", "-"], (l, r) => 0],
    [["*", "/", "%"], (l, r) => 0],
    [["**"], (l, r) => l ** r],
  ];
  for (const [ops] of levels) {
    let depth = 0;
    // ** is right-associative: split at its first top-level occurrence
    const idxs = ops[0] === "**"
      ? Array.from({ length: e.b - e.a - 1 }, (_, k) => e.a + 1 + k)
      : Array.from({ length: e.b - e.a - 1 }, (_, k) => e.b - 1 - k);
    const fwd = ops[0] === "**";
    for (const i of idxs) {
      const v = t[i]!.v;
      if (t[i]!.t === "punct" && ")]}".includes(v)) depth += fwd ? -1 : 1;
      else if (t[i]!.t === "punct" && "([{".includes(v)) depth += fwd ? 1 : -1;
      else if (depth === 0 && ops.includes(v)) {
        // a leading sign belongs to the left operand's unary, and a
        // sign right after another operator is unary too
        if ((v === "+" || v === "-")
            && ["+", "-", "*", "/", "%", "**", "(", ",", "?", ":",
              "<<", ">>", ">>>", "&", "|", "^", "~", "!"]
              .includes(t[i - 1]!.v))
          continue;
        const l = deeper({ ...e, b: i });
        const r = deeper({ ...e, a: i + 1 });
        if (l === null || r === null) return null;
        switch (v) {
          case "|": return l | r;
          case "^": return l ^ r;
          case "&": return l & r;
          case "<<": return l << r;
          case ">>": return l >> r;
          case ">>>": return l >>> r;
          case "+": return l + r;
          case "-": return l - r;
          case "*": return l * r;
          case "/": return l / r;
          case "%": return l % r;
          default: return l ** r;
        }
      }
    }
  }
  return null;
}


/** Byte length with Buffer.byteLength semantics for the encodings
 *  refine conversion emits. */
function byteLengthOfValue(str: string, encoding: string): number {
  const buf = (globalThis as { Buffer?: typeof Buffer }).Buffer;
  if (buf) return buf.byteLength(str, encoding as BufferEncoding);
  switch (encoding) {
    case "utf8": return new TextEncoder().encode(str).length;
    case "ascii": case "latin1": case "binary": return str.length;
    case "utf16le": case "ucs2": return str.length * 2;
    case "hex": return Math.floor(str.length / 2);
    case "base64": return Math.floor(str.replace(/=+$/, "").length * 3 / 4);
    default: return NaN;
  }
}

const THROW = Symbol("throw");

/** Evaluate an x-slop-compare arithmetic tree against a value with
 *  exact JS semantics. THROW marks the cases where the original
 *  predicate throws (length of nullish, keys of nullish): validation
 *  fails, as it does when a refine throws. */
function evalArithTree(tree: ArithTree, root: unknown): unknown {
  const getPath = (path: string[]): unknown => {
    let cur: unknown = root;
    for (const f of path) {
      if (cur === null || cur === undefined) return undefined;
      cur = (cur as Record<string, unknown>)[f];
    }
    return cur;
  };
  const len = (v: unknown): unknown => {
    if (typeof v === "string" || Array.isArray(v)) return v.length;
    if (v !== null && typeof v === "object"
        && typeof (v as { length?: unknown }).length === "number")
      return (v as { length: number }).length;
    return THROW;
  };
  if ("const" in tree) return tree.const;
  if ("path" in tree) return getPath(tree.path as string[]);
  if ("length" in tree) return len(getPath(tree.length as string[]));
  if ("optLength" in tree) {
    const v = getPath(tree.optLength as string[]);
    return v === null || v === undefined ? undefined : len(v);
  }
  if ("trimLength" in tree) {
    const v = getPath(tree.trimLength as string[]);
    return typeof v === "string" ? v.trim().length : THROW;
  }
  if ("keys" in tree) {
    const v = getPath(tree.keys as string[]);
    return v !== null && (typeof v === "object" || typeof v === "function")
      ? Object.keys(v as object).length : THROW;
  }
  if ("byteLength" in tree) {
    const bl = tree.byteLength as ByteLengthOf;
    const v = getPath(bl.path);
    const str = bl.of === "json"
      ? JSON.stringify(v) ?? bl.fallback
      : bl.of === "trim"
        ? typeof v === "string" ? v.trim() : undefined
        : v;
    return typeof str === "string"
      ? byteLengthOfValue(str, bl.encoding) : THROW;
  }
  if ("splitIndex" in tree) {
    const [path, sep, n] = tree.splitIndex as [string[], string, number];
    const v = getPath(path);
    return typeof v === "string" ? v.split(sep)[n] : THROW;
  }
  if ("splitLength" in tree) {
    const [path, sep] = tree.splitLength as [string[], string];
    const v = getPath(path);
    return typeof v === "string" ? v.split(sep).length : THROW;
  }
  if ("index" in tree) {
    const [base, idx] = tree.index as [ArithTree, string | number];
    const b = evalArithTree(base, root);
    if (b === THROW) return THROW;
    if (b === null || b === undefined) return THROW;
    return (b as Record<string, unknown>)[idx as string];
  }
  if ("coalesce" in tree) {
    const args = tree.args as ArithTree[];
    let cur = evalArithTree(args[0]!, root);
    for (const arg of args.slice(1)) {
      const done = tree.coalesce === "??"
        ? cur !== null && cur !== undefined : !!cur;
      if (done) break;
      cur = evalArithTree(arg, root);
    }
    return cur;
  }
  if ("unary" in tree) {
    const a = evalArithTree(tree.arg as ArithTree, root);
    if (a === THROW) return THROW;
    return tree.unary === "-" ? -(a as number)
      : tree.unary === "+" ? +(a as number) : ~(a as number);
  }
  if ("call" in tree) {
    const args = (tree.args as ArithTree[])
      .map((a) => evalArithTree(a, root));
    if (args.includes(THROW)) return THROW;
    if (tree.call === "Number") return Number(args[0]);
    const fn = (Math as unknown as Record<string, unknown>)[
      (tree.call as string).slice(5)];
    return typeof fn === "function"
      ? (fn as (...xs: unknown[]) => unknown)(...args) : THROW;
  }
  if ("op" in tree) {
    const [l, r] = (tree.args as ArithTree[])
      .map((a) => evalArithTree(a, root));
    if (l === THROW || r === THROW) return THROW;
    switch (tree.op) {
      case "+": return (l as number) + (r as number);
      case "-": return (l as number) - (r as number);
      case "*": return (l as number) * (r as number);
      case "/": return (l as number) / (r as number);
      case "%": return (l as number) % (r as number);
      case "**": return (l as number) ** (r as number);
      case "&": return (l as number) & (r as number);
      case "|": return (l as number) | (r as number);
      case "^": return (l as number) ^ (r as number);
      case "<<": return (l as number) << (r as number);
      case ">>": return (l as number) >> (r as number);
      case ">>>": return (l as number) >>> (r as number);
    }
  }
  return THROW;
}

function compareValues(op: string, l: unknown, r: unknown): boolean {
  switch (op) {
    case "===": return l === r;
    case "!==": return l !== r;
    case "==": return l == r; // eslint-disable-line eqeqeq
    case "!=": return l != r; // eslint-disable-line eqeqeq
    case "<": return (l as number) < (r as number);
    case "<=": return (l as number) <= (r as number);
    case ">": return (l as number) > (r as number);
    case ">=": return (l as number) >= (r as number);
    default: return false;
  }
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
  // exact extension keywords from refine conversion: byte-length
  // bounds and cross-field arithmetic comparisons, evaluated with
  // the predicate's own semantics
  const byteLen = schema["x-slop-byte-length"] as
    { of: string; encoding: string; fallback?: string;
      op: string; bound: number } | undefined;
  if (byteLen) {
    const str = byteLen.of === "json"
      ? JSON.stringify(v) ?? byteLen.fallback
      : byteLen.of === "trim"
        ? typeof v === "string" ? v.trim() : undefined
        : v;
    if (typeof str !== "string"
        || !compareValues(byteLen.op,
          byteLengthOfValue(str, byteLen.encoding), byteLen.bound))
      fail(`byte length ${byteLen.op} ${byteLen.bound} violated`);
  }
  const compare = schema["x-slop-compare"] as
    { op: string; left: ArithTree; right: ArithTree } | undefined;
  if (compare) {
    const l = evalArithTree(compare.left, v);
    const r = evalArithTree(compare.right, v);
    if (l === THROW || r === THROW
        || !compareValues(compare.op, l, r))
      fail(`cross-field comparison ${compare.op} violated`);
  }
  if (Array.isArray(schema.anyOf)) {
    let matched = false;
    for (const sub of schema.anyOf as JsonSchema[]) {
      const r = validateSchema(sub, v, path);
      if (r.ok) { v = r.value; matched = true; break; }
    }
    if (!matched) {
      fail("no anyOf branch matched");
      return { ok: false, value: v, errors };
    }
    // sibling keywords still apply (anyOf conjoined with the rest)
  }
  if (isPlainObj(schema.not) && validateSchema(schema.not, v, path).ok)
    fail("matches forbidden schema (not)");
  if ("const" in schema && v !== schema.const)
    fail(`not equal to ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf as JsonSchema[]) {
      const r = validateSchema(sub, v, path);
      if (!r.ok) errors.push(...r.errors); else v = r.value;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(v as never))
    fail(`not one of ${JSON.stringify(schema.enum)}`);
  if (schema["x-slop-type"] === "bigint") {
    if (schema["x-slop-coerce"] === true && typeof v !== "bigint") {
      try { v = BigInt(v as never); }
      catch { fail("cannot coerce to bigint"); }
    } else if (typeof v !== "bigint") fail("expected bigint");
  }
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
    if (typeof schema.pattern === "string") {
      // inline modifiers (?i) etc. -> RegExp flags for engines without them
      const m = /^\(\?([ism]+)\)/.exec(schema.pattern);
      const re = m ? new RegExp(schema.pattern.slice(m[0].length), m[1])
        : new RegExp(schema.pattern);
      if (!re.test(v)) fail(`does not match pattern ${schema.pattern}`);
    }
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
    if (typeof schema.multipleOf === "number"
      && Math.abs(v / schema.multipleOf - Math.round(v / schema.multipleOf)) > 1e-9)
      fail(`not a multiple of ${schema.multipleOf}`);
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
      if (isPlainObj(schema.contains)
        && !(v as unknown[]).some((item: unknown) =>
          validateSchema(schema.contains as JsonSchema, item, path).ok))
        fail("no item matches contains");
    }
  }
  if (type === "object" || schema.properties || schema.required
    || schema.minProperties !== undefined || schema.maxProperties !== undefined) {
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
      if (typeof schema.minProperties === "number"
        && Object.keys(obj).length < schema.minProperties)
        fail(`fewer than minProperties ${schema.minProperties}`);
      if (typeof schema.maxProperties === "number"
        && Object.keys(obj).length > schema.maxProperties)
        fail(`more than maxProperties ${schema.maxProperties}`);
      if (schema.additionalProperties === false)
        for (const k of Object.keys(obj))
          if (!(k in props)) errors.push(`${path}.${k}: additional property`);
      v = obj;
    }
  }
  return { ok: errors.length === 0, value: v, errors };
}
