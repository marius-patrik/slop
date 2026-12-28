// Generated signatures + Rust crate. Enum codegen is the DEFAULT here:
// importing genRustCrate/genSignatures/genTsTypes from this module (or
// codegen/index.ts) always yields real Rust enums / TS unions, never
// String — there is no opt-in flag and no WithEnums variant to forget.
// (../codegen.ts keeps the legacy String mapping for its existing
// callers; only its Cargo.toml shape is reused.)
// Types are shape-canonical (same shape = same generated type).
// Effects/capabilities declarations travel in the codegen metadata
// (see effects.ts); a declared host effect refuses a wasm-including
// target by name. Output is deterministic so tests snapshot it.
import type { Schema } from "../schema.ts";
import type { ActionDef, Bind, ComponentDef } from "../core.ts";
import { genRustCrate as genBaseRustCrate } from "../codegen.ts";
import { assertEffectsSupported, resolveEffects, type CodegenOptions, type CodegenTarget, type ResolvedEffects } from "./effects.ts";
import { collectEnums, genRustEnum, genTsEnum, pascal, rustType, snake, tsType, type EnumDef } from "./enum.ts";

interface FnSig { action: string; rust: string; args: [string, Schema<unknown>][]; returns: Schema<unknown> }
interface StructDef { name: string; fields: [string, Schema<unknown>][] }

function dig(schema: Schema<unknown>, path?: string): Schema<unknown> | undefined {
  let cur: Schema<unknown> | undefined = schema;
  for (const k of (path ?? "").split(".").filter(Boolean)) cur = cur?.fields?.[k];
  return cur;
}

function constSchema(value: unknown, comp: string, action: string, arg: string): Schema<unknown> {
  const kind = typeof value === "string" ? "string"
    : typeof value === "boolean" ? "boolean"
    : typeof value === "number" && Number.isInteger(value) ? "integer"
    : typeof value === "number" ? "number" : null;
  if (!kind) throw new Error(`codegen ${comp}.${action}: const arg ${arg} must be string/number/boolean, got ${JSON.stringify(value)}`);
  return { kind } as Schema<unknown>;
}

function resolveFns(def: ComponentDef): FnSig[] {
  const fns: FnSig[] = [];
  for (const [action, a] of Object.entries(def.actions) as [string, ActionDef][]) {
    const args: [string, Schema<unknown>][] = [];
    for (const [arg, bind] of Object.entries(a.args) as [string, Bind][]) {
      // const bind: host sends the value in args JSON, so it IS a
      // generated parameter (schema inferred from the literal) — skipping
      // it would silently drop data the Rust logic may need.
      const schema = bind.from === "const" ? constSchema(bind.value, def.name, action, arg) :
        bind.from === "input" ? dig(a.input, bind.path ?? arg)
        : bind.from === "state" ? dig(def.state, bind.path)
        : bind.from === "props" ? dig(def.props, bind.path)
        : dig(def.params, bind.path);
      if (!schema) throw new Error(`codegen ${def.name}.${action}: cannot resolve schema for arg ${arg}`);
      args.push([arg, schema]);
    }
    fns.push({ action, rust: a.rust, args, returns: a.returns });
  }
  return fns;
}

function collectStructs(schema: Schema<unknown>, name: string, out: StructDef[]): void {
  if (schema.kind === "object") {
    const structName = pascal(name);
    const fields = Object.entries(schema.fields!);
    const prev = out.find((st) => st.name === structName);
    if (prev) {
      const same = JSON.stringify(prev.fields.map(([k]) => k)) === JSON.stringify(fields.map(([k]) => k));
      if (!same) throw new Error(`codegen struct ${structName}: conflicting field sets`);
    } else out.push({ name: structName, fields });
    for (const [k, f] of fields) collectStructs(f, `${name}_${k}`, out);
  } else if (schema.item) collectStructs(schema.item, name, out);
}

// --- shape-canonical types -------------------------------------------------
// Same shape = same generated type, wherever it appears: Todo's state arg
// and whole-state result are ONE Rust struct, the priority enum in input
// and in state items is ONE enum. Without this, handwritten functions.rs
// converts between identical generated types forever.
function shapeKey(schema: Schema<unknown>): string {
  switch (schema.kind) {
    case "enum": return `enum(${(schema.values ?? []).join("|")})`;
    case "object": return `object{${Object.entries(schema.fields!).map(([k, f]) => `${k}:${shapeKey(f)}`).join(",")}}`;
    case "array": case "record": case "optional": case "nullable":
      return `${schema.kind}<${shapeKey(schema.item!)}>`;
    default: return schema.kind;
  }
}
interface Canon { structs: Map<string, StructDef>; enums: Map<string, EnumDef> }
function collectCanon(schema: Schema<unknown>, hint: string, canon: Canon): void {
  if (schema.kind === "object") {
    const key = shapeKey(schema);
    if (!canon.structs.has(key))
      canon.structs.set(key, { name: pascal(hint), fields: Object.entries(schema.fields!) });
    for (const [k, f] of Object.entries(schema.fields!)) collectCanon(f, `${hint}_${k}`, canon);
  } else if (schema.kind === "enum") {
    const key = shapeKey(schema);
    if (!canon.enums.has(key)) canon.enums.set(key, { name: pascal(hint), values: enumValuesOf(schema, hint) });
  } else if (schema.item) collectCanon(schema.item, hint, canon);
}
function enumValuesOf(schema: Schema<unknown>, hint: string): readonly string[] {
  const found: EnumDef[] = [];
  collectEnums(schema, hint, found); // validates values/variant clashes
  return found[0]!.values;
}
function canonFor(def: ComponentDef): { fns: FnSig[]; canon: Canon } {
  const fns = resolveFns(def);
  const canon: Canon = { structs: new Map(), enums: new Map() };
  for (const f of fns) {
    for (const [arg, sch] of f.args) collectCanon(sch, `${f.rust}_${arg}`, canon);
    collectCanon(f.returns, `${f.rust}_result`, canon);
  }
  return { fns, canon };
}
function rustTypeC(schema: Schema<unknown>, hint: string, canon: Canon): string {
  switch (schema.kind) {
    case "object": return canon.structs.get(shapeKey(schema))!.name;
    case "enum": return canon.enums.get(shapeKey(schema))!.name;
    case "array": return `Vec<${rustTypeC(schema.item!, hint, canon)}>`;
    case "record": return `std::collections::BTreeMap<String, ${rustTypeC(schema.item!, hint, canon)}>`;
    case "optional": case "nullable": return `Option<${rustTypeC(schema.item!, hint, canon)}>`;
    default: return rustType(schema, hint);
  }
}
function tsTypeC(schema: Schema<unknown>, hint: string, canon: Canon): string {
  switch (schema.kind) {
    case "object": return canon.structs.get(shapeKey(schema))!.name;
    case "enum": return canon.enums.get(shapeKey(schema))!.name;
    case "array": return `${tsTypeC(schema.item!, hint, canon)}[]`;
    case "record": return `Record<string, ${tsTypeC(schema.item!, hint, canon)}>`;
    case "optional": return `${tsTypeC(schema.item!, hint, canon)} | undefined`;
    case "nullable": return `${tsTypeC(schema.item!, hint, canon)} | null`;
    default: return tsType(schema, hint);
  }
}

/** Deterministic codegen metadata: enums, structs, effects per action. */
export interface CodegenMetadata {
  schemaVersion: 1;
  component: string;
  target: CodegenTarget;
  enums: EnumDef[];
  structs: string[];
  actions: ResolvedEffects[];
}

function buildMetadata(def: ComponentDef, opts: CodegenOptions, enums: EnumDef[], structs: StructDef[]): CodegenMetadata {
  const target = opts.target ?? "all";
  const actions = resolveEffects(def, opts);
  assertEffectsSupported(def, actions, target);
  return {
    schemaVersion: 1, component: def.name, target,
    enums: enums.map((e) => ({ name: e.name, values: [...e.values] })),
    structs: structs.map((st) => st.name), actions,
  };
}

/** Codegen metadata (incl. effects/capabilities); refuses wasm-unsupported effects by name. */
export function genCodegenMetadata(def: ComponentDef, opts: CodegenOptions = {}): CodegenMetadata {
  const { canon } = canonFor(def);
  return buildMetadata(def, opts, [...canon.enums.values()], [...canon.structs.values()]);
}

/** Byte-stable metadata JSON (fixed key order, canonical effect order). */
export function genCodegenMetadataJson(def: ComponentDef, opts: CodegenOptions = {}): string {
  return JSON.stringify(genCodegenMetadata(def, opts), null, 2) + "\n";
}

export interface GeneratedSignatures {
  rust: string[];   // pub fn lines for functions.rs
  ts: string[];     // declare function lines (TS fallback contract)
  enums: EnumDef[];
  structs: string[];
  metadata: CodegenMetadata;
}

/** Deterministic generated signatures for a component (snapshot surface). */
export function genSignatures(def: ComponentDef, opts: CodegenOptions = {}): GeneratedSignatures {
  const { fns, canon } = canonFor(def);
  return {
    rust: fns.map((f) =>
      `pub fn ${snake(f.rust)}(${f.args.map(([k, sch]) => `${snake(k)}: ${rustTypeC(sch, `${f.rust}_${k}`, canon)}`).join(", ")}) -> ${rustTypeC(f.returns, `${f.rust}_result`, canon)}`),
    ts: fns.map((f) =>
      `declare function ${f.rust}(${f.args.map(([k, sch]) => `${k}: ${tsTypeC(sch, `${f.rust}_${k}`, canon)}`).join(", ")}): ${tsTypeC(f.returns, `${f.rust}_result`, canon)};`),
    enums: [...canon.enums.values()],
    structs: [...canon.structs.values()].map((st) => st.name),
    metadata: buildMetadata(def, opts, [...canon.enums.values()], [...canon.structs.values()]),
  };
}

/** TS declarations for every generated enum/struct type in the component. */
export function genTsTypes(def: ComponentDef, opts: CodegenOptions = {}): string {
  const { canon } = canonFor(def);
  const parts: string[] = [];
  for (const e of canon.enums.values()) parts.push(genTsEnum({ kind: "enum", values: e.values }, e.name));
  for (const st of canon.structs.values()) {
    const lines = st.fields.map(([k, f]) => {
      const opt = f.kind === "optional";
      const ty = tsTypeC(opt ? f.item! : f, `${st.name}_${k}`, canon);
      return `  ${k}${opt ? "?" : ""}: ${ty};`;
    });
    parts.push(`export interface ${st.name} {\n${lines.join("\n")}\n}`);
  }
  const signatures = genSignatures(def, opts);
  parts.push(...signatures.ts);
  parts.push(`export const ${snake(def.name).toUpperCase()}_CODEGEN_METADATA = ${JSON.stringify(signatures.metadata)} as const;`);
  return parts.join("\n\n") + "\n";
}

const serdeRename = (field: string): string =>
  snake(field) === field ? "" : `#[serde(rename = ${JSON.stringify(field)})] `;

/**
 * The default crate generator: same dispatch ABI as ../codegen.ts,
 * real enum types by default, effects metadata embedded in lib.rs.
 * Declared wasm-unsupported effects refuse (named) unless target is
 * explicitly "native".
 */
export function genRustCrate(def: ComponentDef, opts: CodegenOptions = {}): {
  cargoToml: string; libRs: string; functionsStub: string; signatures: GeneratedSignatures;
  metadata: CodegenMetadata; metadataJson: string;
} {
  const { cargoToml } = genBaseRustCrate(def); // Cargo.toml shape wrapped, not duplicated
  const signatures = genSignatures(def, opts);
  const metadata = signatures.metadata;
  const metadataJson = JSON.stringify(metadata, null, 2) + "\n";
  const { fns, canon } = canonFor(def);
  const structs = [...canon.structs.values()];
  const enumRs = signatures.enums
    .map((e) => genRustEnum({ kind: "enum", values: e.values }, e.name)).join("\n\n");
  const structRs = structs.map((st) => `
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
pub struct ${st.name} {
${st.fields.map(([k, f]) => `    ${serdeRename(k)}pub ${snake(k)}: ${rustTypeC(f, `${st.name}_${k}`, canon)},`).join("\n")}
}`).join("\n");
  const dispatchArms = fns.map((f) => `
        "${f.rust}" => {
            #[derive(serde::Deserialize)]
            struct Args { ${f.args.map(([k, sch]) => `${serdeRename(k)}${snake(k)}: ${rustTypeC(sch, `${f.rust}_${k}`, canon)}`).join(", ")} }
            let a: Args = serde_json::from_value(args).map_err(|e| e.to_string())?;
            let r = functions::${snake(f.rust)}(${f.args.map(([k]) => `a.${snake(k)}`).join(", ")});
            serde_json::to_value(r).map_err(|e| e.to_string())
        }`).join("");
  const libRs = `// GENERATED by slop sdk v2 codegen from component "${def.name}". Do not edit.
pub mod functions;

/// Codegen metadata: enums/structs and per-action effects/capabilities.
pub const SLOP_CODEGEN_METADATA: &str = ${JSON.stringify(metadataJson)};
${enumRs ? `\n${enumRs}\n` : ""}${structRs}

/// One dispatch entry for every surface (same ABI as codegen.ts).
pub fn dispatch(fn_name: &str, args: serde_json::Value) -> Result<serde_json::Value, String> {
    match fn_name {${dispatchArms}
        other => Err(format!("unknown function {other}")),
    }
}

pub fn dispatch_json(request: &str) -> String {
    #[derive(serde::Deserialize)]
    struct Req { #[serde(rename = "fn")] fn_name: String, args: serde_json::Value }
    let out = serde_json::from_str::<Req>(request)
        .map_err(|e| e.to_string())
        .and_then(|r| dispatch(&r.fn_name, r.args));
    match out {
        Ok(v) => serde_json::json!({ "ok": v }).to_string(),
        Err(e) => serde_json::json!({ "error": e }).to_string(),
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    #[no_mangle] pub extern "C" fn alloc(len: usize) -> *mut u8 {
        let mut buf = Vec::with_capacity(len);
        let ptr = buf.as_mut_ptr();
        std::mem::forget(buf);
        ptr
    }
    #[no_mangle] pub extern "C" fn dispatch_wasm(ptr: *const u8, len: usize) -> u64 {
        let req = unsafe { std::str::from_utf8_unchecked(std::slice::from_raw_parts(ptr, len)) };
        let resp = super::dispatch_json(req).into_bytes();
        let out_len = resp.len();
        let out_ptr = alloc(out_len);
        unsafe { std::ptr::copy_nonoverlapping(resp.as_ptr(), out_ptr, out_len) };
        ((out_ptr as u64) << 32) | (out_len as u64)
    }
}
`;
  const functionsStub = `// Handwritten once: the actual logic. Signatures generated from schema.
use crate::*;
${signatures.rust.map((sig, i) => `${sig} {
    todo!("implement ${fns[i]!.rust}")
}`).join("\n\n")}
`;
  return { cargoToml, libRs, functionsStub, signatures, metadata, metadataJson };
}

/** Back-compat alias; enums are default in genRustCrate, not opt-in. */
export const genRustCrateWithEnums = genRustCrate;
