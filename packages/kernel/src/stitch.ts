// Polyglot stitching: combine modules written in different languages /
// frameworks into ONE app, without translating any of them. Each module
// stays home (its language, its framework); the planner picks a *seam*
// per caller->callee edge and generates the glue that crosses it.
//
// Seam kinds, tightest first:
//   in-process-ffi   callee loaded as a native library in the caller's
//                    process (dlopen / ctypes / P-Invoke / JNI / cgo)
//   wasm             callee compiled to WebAssembly, hosted in-process
//   sidecar-process  callee is a child process on the same host,
//                    JSON-lines over stdin/stdout
//   service-http     callee is an HTTP service (same host or remote),
//                    JSON POST per call
//   container        callee ships as its own container image, HTTP
//                    inside; isolation + independent deploy
//
// Honesty rules are the repo's usual ones (see loss.ts): T0 exact,
// T1 bridged-with-loss-entry, T2 refused. A seam that cannot satisfy a
// hard constraint (latency, shared memory, non-serializable types,
// platform, isolation) is never silently downgraded: if no seam fits
// an edge, planning refuses with a LossReport naming every blocker.
// Glue transport + typed signatures are generated. Without handler
// wiring the callee's handler bodies are TODO stubs; with wiring
// (`handlers` inline source, `handlerModule` file, or an explicit
// `command` speaking the seam protocol) the generated server imports
// and dispatches to the real handlers, and the runner at the bottom
// of this file (runStitch / startStitch) writes glue+manifest to an
// out dir and actually runs the app: callees first, health-checked,
// env-wired, torn down in reverse order, every failure named.
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type {ViewModule as Module, ViewType as Type} from "./ir";
import { Losses, Refusal, type LossEntry, type LossReport, type Tier } from "./loss";
import { getPreset, semanticsDelta } from "./preset";
import { getFramework } from "./frameworks";

// ---------------------------------------------------------------- seams

export type SeamKind =
  | "in-process-ffi" | "wasm" | "sidecar-process" | "service-http" | "container";

/** Tightest-first; also the planner's deterministic tie-break order. */
export const SEAM_KINDS: SeamKind[] = [
  "in-process-ffi", "wasm", "sidecar-process", "service-http", "container",
];

export type Platform = "linux" | "macos" | "windows" | "browser" | "ios" | "android" | "any";

export type SeamCapability = {
  seam: SeamKind;
  /** Order-of-magnitude per-call overhead, microseconds. An estimate for
   *  planning against a budget, not a benchmark. */
  latencyUsTypical: number;
  /** pointers: caller and callee share one address space.
   *  buffer: a shared linear-memory buffer, no shared pointers. */
  sharedMemory: "pointers" | "buffer" | "none";
  serialization: "none" | "binary" | "json";
  requiresSerializableTypes: boolean;
  supportsCallbacks: boolean;
  supportsStreaming: boolean;
  isolation: "none" | "sandbox" | "process" | "container";
  /** One deployable unit with the caller, or its own unit. */
  deployment: "same-unit" | "same-host" | "own-unit";
  platforms: Platform[];
  transport: string;
};

export const SEAM_CAPABILITIES: Record<SeamKind, SeamCapability> = {
  "in-process-ffi": {
    seam: "in-process-ffi", latencyUsTypical: 1, sharedMemory: "pointers",
    serialization: "none", requiresSerializableTypes: false,
    supportsCallbacks: true, supportsStreaming: true, isolation: "none",
    deployment: "same-unit",
    platforms: ["linux", "macos", "windows", "ios", "android"],
    transport: "native shared library (C ABI) loaded into the caller process",
  },
  wasm: {
    seam: "wasm", latencyUsTypical: 5, sharedMemory: "buffer",
    serialization: "binary", requiresSerializableTypes: true,
    supportsCallbacks: true, supportsStreaming: false, isolation: "sandbox",
    deployment: "same-unit",
    platforms: ["linux", "macos", "windows", "browser", "ios", "android"],
    transport: "WebAssembly module instantiated by the caller (linear memory)",
  },
  "sidecar-process": {
    seam: "sidecar-process", latencyUsTypical: 200, sharedMemory: "none",
    serialization: "json", requiresSerializableTypes: true,
    supportsCallbacks: false, supportsStreaming: true, isolation: "process",
    deployment: "same-host",
    platforms: ["linux", "macos", "windows"],
    transport: "child process, JSON-lines over stdin/stdout",
  },
  "service-http": {
    seam: "service-http", latencyUsTypical: 2000, sharedMemory: "none",
    serialization: "json", requiresSerializableTypes: true,
    supportsCallbacks: false, supportsStreaming: true, isolation: "process",
    deployment: "own-unit",
    platforms: ["linux", "macos", "windows", "browser", "ios", "android"],
    transport: "HTTP POST /__slop/<module>/<fn>, JSON body",
  },
  container: {
    seam: "container", latencyUsTypical: 3000, sharedMemory: "none",
    serialization: "json", requiresSerializableTypes: true,
    supportsCallbacks: false, supportsStreaming: true, isolation: "container",
    deployment: "own-unit",
    platforms: ["linux", "macos", "windows"],
    transport: "container image exposing the service-http protocol",
  },
};

// ------------------------------------------------------- language matrix

export type LangCapability = {
  lang: string;
  /** Can load a native library and call it (dlopen/ctypes/P-Invoke/...). */
  ffiHost: boolean;
  /** Can be built as a native shared library other processes load. */
  ffiGuest: boolean;
  /** Can instantiate and call a WebAssembly module. */
  wasmHost: boolean;
  /** Can be compiled to a WebAssembly module. */
  wasmGuest: boolean;
  /** Runs as a long-lived process / HTTP service / container entrypoint. */
  process: boolean;
  note: string;
};

const LANG_ALIASES: Record<string, string> = {
  ts: "typescript", js: "javascript", py: "python", rs: "rust",
  golang: "go", "c++": "cpp", "c#": "csharp", cs: "csharp",
  kt: "kotlin", rb: "ruby", ex: "elixir", hs: "haskell", ml: "ocaml",
};

export function normalizeLang(lang: string): string {
  const l = lang.trim().toLowerCase().replace(/^lang\//, "");
  return LANG_ALIASES[l] ?? l;
}

const cap = (
  lang: string, ffiHost: boolean, ffiGuest: boolean,
  wasmHost: boolean, wasmGuest: boolean, process: boolean, note: string,
): LangCapability => ({ lang, ffiHost, ffiGuest, wasmHost, wasmGuest, process, note });

export const LANG_CAPABILITIES: Record<string, LangCapability> = {
  typescript: cap("typescript", true, false, true, false, true,
    "Bun/Node FFI (bun:ffi, koffi); wasm host via WebAssembly API; not a wasm guest (AssemblyScript is a different language)"),
  javascript: cap("javascript", true, false, true, false, true,
    "Node/Bun FFI; wasm host via WebAssembly API"),
  python: cap("python", true, false, true, false, true,
    "ctypes host; wasm host via wasmtime-py; embedding CPython as a guest library is not planned as FFI"),
  rust: cap("rust", true, true, true, true, true,
    "extern \"C\" both ways; wasm32 target; wasm host via wasmtime"),
  c: cap("c", true, true, true, true, true, "the C ABI itself; wasm via clang/emscripten"),
  cpp: cap("cpp", true, true, true, true, true, "extern \"C\" surface required; wasm via emscripten"),
  zig: cap("zig", true, true, true, true, true, "C ABI both ways; first-class wasm target"),
  go: cap("go", true, true, true, true, true,
    "cgo both ways (guest shared lib carries the Go runtime); wasm guest is GOOS=js or TinyGo, host via wazero"),
  java: cap("java", true, false, false, false, true,
    "JNI / Foreign Function API host; not a native-library or wasm guest in this planner"),
  kotlin: cap("kotlin", true, true, false, false, true,
    "JVM: JNI host; Kotlin/Native can be a guest library (declared, not assumed for JVM modules)"),
  csharp: cap("csharp", true, false, false, false, true,
    "P/Invoke host; NativeAOT guest libraries exist but are not assumed"),
  swift: cap("swift", true, true, false, true, true,
    "C-interop both ways; wasm guest via SwiftWasm"),
  ruby: cap("ruby", true, false, false, false, true, "Fiddle host; process/service otherwise"),
  php: cap("php", true, false, false, false, true, "FFI extension host; process/service otherwise"),
  elixir: cap("elixir", false, false, false, false, true,
    "BEAM: NIFs/ports exist but crash-safety makes sidecar/service the planned seam"),
  haskell: cap("haskell", true, true, false, true, true,
    "FFI both ways; wasm guest via GHC wasm backend"),
  ocaml: cap("ocaml", true, true, false, false, true, "ctypes / C stubs both ways"),
  lua: cap("lua", true, false, false, false, true, "LuaJIT FFI host; usually embedded, here a process"),
  dart: cap("dart", true, false, false, false, true, "dart:ffi host"),
  scala: cap("scala", true, false, false, false, true, "JVM: JNI/Panama host"),
};

/** Capability row for a language, or undefined when the planner has no
 *  declared row — unknown languages are never guessed into FFI/WASM. */
export function langCapability(lang: string): LangCapability | undefined {
  return LANG_CAPABILITIES[normalizeLang(lang)];
}

export function seamCapability(seam: SeamKind): SeamCapability {
  return SEAM_CAPABILITIES[seam];
}

/** The full capability matrix as JSON-safe data (docs / manifest / UI). */
export function capabilityMatrix(): {
  schema: "slop.stitch.capabilities/1";
  seams: SeamCapability[];
  languages: LangCapability[];
} {
  return {
    schema: "slop.stitch.capabilities/1",
    seams: SEAM_KINDS.map((s) => ({ ...SEAM_CAPABILITIES[s], platforms: [...SEAM_CAPABILITIES[s].platforms] })),
    languages: Object.values(LANG_CAPABILITIES).map((l) => ({ ...l })),
  };
}

// ------------------------------------------------------------ app model

export type StitchExport = {
  name: string;
  params: { name: string; type?: Type }[];
  ret?: Type;
  async?: boolean;
};

export type StitchModule = {
  id: string;
  /** Language preset name/id/extension, e.g. "typescript", "lang/python", "rs". */
  lang: string;
  /** Framework preset name, e.g. "express", "fastapi", "axum". Validated
   *  against the framework registry when known. */
  framework?: string;
  /** Boundary surface. Derived from `module` (exported fns) when omitted. */
  exports?: StitchExport[];
  /** IR module whose exported functions become the boundary surface. */
  module?: Module;
  /** Source entry / command hint, carried into the manifest verbatim.
   *  Runner: if it names an existing file and no other wiring is set,
   *  it is treated as `handlerModule`. */
  entry?: string;
  /** Inline handler source in this module's language, defining one
   *  function per export (Python `def predict(xs): ...`, TS
   *  `export function predict(xs) {...}`). The runner writes it to
   *  `handlers/<id>_handlers.<ext>` in the out dir and the generated
   *  server glue imports + dispatches to it — real wiring, no TODO. */
  handlers?: string;
  /** Path to a file defining one function per export, same contract
   *  as `handlers`. Relative paths resolve against the runner's
   *  baseDir (CLI: the app.json directory). The file is copied into
   *  the out dir so the deployment is self-contained (single file:
   *  sibling imports are not copied — a named runner limit). */
  handlerModule?: string;
  /** Explicit argv that starts this module. As a callee it must speak
   *  the seam protocol (sidecar: JSON-lines incl. `__health`; http:
   *  POST /__slop/<id>/<fn> + GET /__slop/<id>/__health, PORT env).
   *  As the host it is the app process: spawned after callees are
   *  healthy, with every seam env var wired. Overrides generated
   *  server glue. Relative argv[0]/paths are the caller's problem;
   *  cwd is the runner baseDir. */
  command?: string[];
  /** Extra environment for this module's process (merged over the
   *  inherited env, under the seam env vars the runner wires). */
  env?: Record<string, string>;
  /** HTTP health path override for a `command` callee that does not
   *  implement /__slop/<id>/__health. Any 2xx counts as healthy. */
  healthPath?: string;
  /** Platforms this module can run on; default: any. */
  platforms?: Platform[];
  /** Holds in-memory state across calls (sessions, caches, models). */
  stateful?: boolean;
};

export type SeamConstraints = {
  /** Hard per-call overhead budget, microseconds. */
  maxLatencyUs?: number;
  /** true = shared pointers required; "buffer" = shared linear memory ok. */
  sharedMemory?: boolean | "pointers" | "buffer";
  platform?: Platform;
  /** Only these seams may be picked. */
  allowSeams?: SeamKind[];
  forbidSeams?: SeamKind[];
  /** Soft preference: wins among feasible seams, never overrides a blocker. */
  prefer?: SeamKind;
  /** "single-binary": one deployable unit (FFI/WASM only).
   *  "remote": callee runs elsewhere (service/container only). */
  deployment?: "single-binary" | "same-host" | "remote";
  /** Minimum isolation: "process" excludes FFI, "container" forces container. */
  isolation?: "none" | "sandbox" | "process" | "container";
  /** Boundary must carry a stream (chunked / long-lived), not just calls. */
  streaming?: boolean;
};

export type StitchEdge = {
  from: string;
  to: string;
  /** Export names used across this edge; default: all of the callee's. */
  calls?: string[];
  constraints?: SeamConstraints;
};

export type StitchApp = {
  name: string;
  modules: StitchModule[];
  /** Caller->callee edges. Default: host (or first module) -> every other. */
  edges?: StitchEdge[];
  host?: string;
  /** Constraints applied to every edge; edge constraints win per-field. */
  constraints?: SeamConstraints;
};

/** Exported functions of an IR module as a stitch boundary surface. */
export function exportsFromModule(m: Module): StitchExport[] {
  return m.decls
    .filter((d) => d.kind === "fn" && d.exported)
    .map((d) => {
      const fn = d as Extract<typeof d, { kind: "fn" }>;
      return {
        name: fn.name,
        params: fn.params.map((p) => ({ name: p.name, type: p.type })),
        ret: fn.ret, async: fn.async,
      };
    });
}

// ------------------------------------------------- boundary type mapping

/** Human/IR label for a boundary type, e.g. `map<string,array<int>>`. */
export function typeLabel(t: Type | undefined): string {
  if (!t) return "any";
  switch (t.kind) {
    case "array": return `array<${typeLabel(t.of)}>`;
    case "map": return `map<${typeLabel(t.key)},${typeLabel(t.value)}>`;
    case "option": return `option<${typeLabel(t.of)}>`;
    case "named": return t.args?.length ? `${t.name}<${t.args.map(typeLabel).join(",")}>` : t.name;
    case "fn": return `fn(${t.params.map(typeLabel).join(",")})->${typeLabel(t.ret)}`;
    default: return t.kind;
  }
}

/** Named types with a declared wire encoding (T1: encoding, not identity). */
const ENCODED_NAMED: Record<string, string> = {
  bytes: "base64 string (JSON) / length-prefixed buffer (binary)",
  bytearray: "base64 string (JSON) / length-prefixed buffer (binary)",
  date: "ISO-8601 string", datetime: "ISO-8601 string with offset",
  decimal: "decimal string (never a JSON float)", uuid: "canonical uuid string",
  bigint: "decimal string (JSON numbers cannot hold it)",
};

/** Named types that are live handles, not values: they cannot be
 *  serialized at all, only passed within one address space / sandbox. */
const HANDLE_NAMED = new Set([
  "handle", "pointer", "ptr", "stream", "socket", "file", "connection",
  "session", "cursor", "iterator", "channel", "mutex", "thread",
]);

const worst = (a: Tier, b: Tier): Tier =>
  a === "T2" || b === "T2" ? "T2" : a === "T1" || b === "T1" ? "T1" : "T0";

export type TypeMapping = {
  type: Type;
  label: string;
  /** Wire representation on this seam, e.g. "i64", "JSON array". */
  wire: string;
  tier: Tier;
  /** Can this type cross a serializing seam (sidecar/service/container)? */
  serializable: boolean;
  notes: string[];
  /** Spelling in each glue language we generate. */
  representations: { typescript: string; python: string; rust: string };
};

/** Spelling of a boundary type in a glue language. Unknown languages get
 *  the IR label — glue for them is a protocol stub, not typed code. */
export function boundaryTypeName(t: Type | undefined, lang: string): string {
  const l = normalizeLang(lang);
  if (!t) return l === "python" ? "Any" : l === "rust" ? "serde_json::Value" : "unknown";
  const inner = (x: Type) => boundaryTypeName(x, l);
  switch (t.kind) {
    case "int": return l === "python" ? "int" : l === "rust" ? "i64" : "number";
    case "float": return l === "python" ? "float" : l === "rust" ? "f64" : "number";
    case "bool": return l === "python" ? "bool" : l === "rust" ? "bool" : "boolean";
    case "string": return l === "python" ? "str" : l === "rust" ? "String" : "string";
    case "void": return l === "python" ? "None" : l === "rust" ? "()" : "void";
    case "any": return l === "python" ? "Any" : l === "rust" ? "serde_json::Value" : "unknown";
    case "array":
      return l === "python" ? `list[${inner(t.of)}]`
        : l === "rust" ? `Vec<${inner(t.of)}>` : `${inner(t.of)}[]`;
    case "map":
      return l === "python" ? `dict[${inner(t.key)}, ${inner(t.value)}]`
        : l === "rust" ? `std::collections::HashMap<${inner(t.key)}, ${inner(t.value)}>`
        : `Record<${inner(t.key)}, ${inner(t.value)}>`;
    case "option":
      return l === "python" ? `Optional[${inner(t.of)}]`
        : l === "rust" ? `Option<${inner(t.of)}>` : `${inner(t.of)} | null`;
    case "named": {
      const args = t.args?.length ? t.args.map(inner) : [];
      if (l === "rust") return args.length ? `${t.name}<${args.join(", ")}>` : t.name;
      if (l === "python") return args.length ? `${t.name}[${args.join(", ")}]` : t.name;
      return args.length ? `${t.name}<${args.join(", ")}>` : t.name;
    }
    case "fn":
      return l === "python" ? "Callable"
        : l === "rust" ? `extern "C" fn(${t.params.map(inner).join(", ")}) -> ${inner(t.ret)}`
        : `(${t.params.map((p, i) => `arg${i}: ${inner(p)}`).join(", ")}) => ${inner(t.ret)}`;
  }
}

/**
 * Map one IR type across a seam. Tier rules:
 *  T0  int/float/bool/string/void and containers of them (binary seams);
 *  T1  anything bridged: `any` erasure, non-string map keys over JSON,
 *      encoded named types (date/decimal/bytes/...), unknown named
 *      records (schema declared on both sides), callbacks over
 *      FFI/WASM (trampoline + lifetime), int through a float53 language;
 *  T2  live handles and callbacks over a serializing seam: refused,
 *      never approximated.
 */
export function mapTypeAcrossBoundary(
  type: Type | undefined, seam: SeamKind,
  fromLang = "", toLang = "",
): TypeMapping {
  const t: Type = type ?? { kind: "any" };
  const capSeam = SEAM_CAPABILITIES[seam];
  const notes: string[] = [];
  let tier: Tier = "T0";
  let serializable = true;
  let wire = "";

  const walk = (x: Type): string => {
    switch (x.kind) {
      case "int": {
        const float53 = [fromLang, toLang].some((l) =>
          ["typescript", "javascript"].includes(normalizeLang(l)));
        if (float53 && capSeam.serialization !== "none") {
          tier = worst(tier, "T1");
          notes.push("int crosses a float53 language: exact only within ±2^53; use a decimal-string encoding beyond that");
        }
        return capSeam.serialization === "json" ? "JSON number (i64 range declared)" : "i64";
      }
      case "float": return capSeam.serialization === "json" ? "JSON number" : "f64";
      case "bool": return capSeam.serialization === "json" ? "JSON boolean" : "bool (1 byte)";
      case "string":
        if (seam === "in-process-ffi") {
          tier = worst(tier, "T1");
          notes.push("string over FFI is a NUL-terminated UTF-8 buffer with an owner; glue copies, never shares the GC string");
          return "const char* (UTF-8, copied)";
        }
        return capSeam.serialization === "json" ? "JSON string (UTF-8)" : "UTF-8 bytes in linear memory";
      case "void": return "no value";
      case "any":
        tier = worst(tier, "T1");
        notes.push("any erases the boundary type: whatever JSON value arrives is unchecked");
        return "JSON value (unchecked)";
      case "array": return `array of ${walk(x.of)}`;
      case "option": return `${walk(x.of)} or null`;
      case "map": {
        const v = walk(x.value);
        if (x.key.kind !== "string" && capSeam.serialization === "json") {
          tier = worst(tier, "T1");
          notes.push(`map key ${typeLabel(x.key)} is stringified by JSON objects; key type is lost on the wire`);
          return `JSON object with stringified ${typeLabel(x.key)} keys -> ${v}`;
        }
        walk(x.key);
        return `map ${typeLabel(x.key)} -> ${v}`;
      }
      case "named": {
        const lower = x.name.toLowerCase();
        if (HANDLE_NAMED.has(lower)) {
          serializable = false;
          if (seam === "in-process-ffi" || seam === "wasm") {
            tier = worst(tier, "T1");
            notes.push(`${x.name} is a live handle: it crosses as an opaque id/pointer and stays owned by the callee`);
            return `opaque ${x.name} handle`;
          }
          tier = "T2";
          notes.push(`${x.name} is a live handle, not a value: it cannot cross a ${seam} seam`);
          return `unserializable ${x.name} handle`;
        }
        if (ENCODED_NAMED[lower]) {
          tier = worst(tier, "T1");
          notes.push(`${x.name} crosses as ${ENCODED_NAMED[lower]}`);
          return ENCODED_NAMED[lower]!;
        }
        tier = worst(tier, "T1");
        notes.push(`named type ${x.name} crosses as a record: its schema must be declared identically on both sides (no schema was given to the planner)`);
        for (const a of x.args ?? []) walk(a);
        return `record ${x.name} (JSON object / struct layout declared both sides)`;
      }
      case "fn": {
        serializable = false;
        if (capSeam.supportsCallbacks) {
          tier = worst(tier, "T1");
          notes.push("callback crosses as a trampoline: callee may only invoke it while the call (or a declared registration) lives");
          return "function pointer / wasm import (trampoline)";
        }
        tier = "T2";
        notes.push(`a callback cannot cross a ${seam} seam: invert it into a call back over a second edge, or use FFI/WASM`);
        return "unserializable callback";
      }
    }
  };

  wire = walk(t);
  if (!type) {
    tier = worst(tier, "T1");
    notes.push("untyped boundary slot treated as any");
  }
  return {
    type: t, label: typeLabel(t), wire, tier, serializable, notes,
    representations: {
      typescript: boundaryTypeName(t, "typescript"),
      python: boundaryTypeName(t, "python"),
      rust: boundaryTypeName(t, "rust"),
    },
  };
}

/** Worst boundary tier over an export's params + return, on one seam. */
export function exportBoundaryTier(
  exp: StitchExport, seam: SeamKind, fromLang = "", toLang = "",
): { tier: Tier; mappings: TypeMapping[] } {
  const mappings = [
    ...exp.params.map((p) => mapTypeAcrossBoundary(p.type, seam, fromLang, toLang)),
    mapTypeAcrossBoundary(exp.ret ?? { kind: "void" }, seam, fromLang, toLang),
  ];
  return { tier: mappings.reduce<Tier>((a, m) => worst(a, m.tier), "T0"), mappings };
}

// ---------------------------------------------------------------- planner

export type SeamCandidate = {
  seam: SeamKind;
  feasible: boolean;
  /** Lower is preferred; only meaningful among feasible candidates. */
  score: number;
  tier: Tier;
  latencyUsTypical: number;
  /** Why this seam works / what it costs (feasible candidates). */
  reasons: string[];
  /** Hard blockers (infeasible candidates). Every blocker is named. */
  blockers: string[];
};

export type PlannedSeam = {
  from: string;
  to: string;
  calls: string[];
  /** Chosen seam, or null when every seam was blocked (plan refused). */
  seam: SeamKind | null;
  tier: Tier;
  candidates: SeamCandidate[];
  /** Env var the glue reads for this seam's endpoint/binary/library. */
  env: string;
  glueFiles: string[];
};

export type GlueFile = {
  path: string;
  lang: string;
  role: "client" | "server";
  from: string;
  to: string;
  seam: SeamKind;
  code: string;
};

export type StitchManifest = {
  schema: "slop.stitch.manifest/1";
  app: string;
  tier: Tier;
  refused: boolean;
  modules: {
    id: string; lang: string; framework?: string; entry?: string;
    exports: string[]; stateful: boolean;
  }[];
  seams: {
    from: string; to: string; seam: SeamKind | null; tier: Tier;
    transport: string; env: string; calls: string[]; glueFiles: string[];
  }[];
  /** Deployable units: FFI/WASM neighbours merge into one unit. */
  deploymentUnits: { id: string; modules: string[]; kind: string }[];
  /** Callee-first start order for process/service/container modules. */
  startupOrder: string[];
  env: Record<string, string>;
};

export type StitchPlan = {
  schema: "slop.stitch/1";
  name: string;
  refused: boolean;
  tier: Tier;
  modules: StitchModule[];
  seams: PlannedSeam[];
  glue: GlueFile[];
  manifest: StitchManifest;
  report: LossReport;
};

const ISOLATION_RANK = { none: 0, sandbox: 1, process: 2, container: 3 } as const;

function mergeConstraints(
  global: SeamConstraints | undefined, edge: SeamConstraints | undefined,
): SeamConstraints {
  const out: SeamConstraints = { ...(global ?? {}), ...(edge ?? {}) };
  if (global?.allowSeams && edge?.allowSeams)
    out.allowSeams = global.allowSeams.filter((s) => edge.allowSeams!.includes(s));
  const forbid = [...(global?.forbidSeams ?? []), ...(edge?.forbidSeams ?? [])];
  if (forbid.length) out.forbidSeams = [...new Set(forbid)];
  return out;
}

function evaluateSeam(
  seam: SeamKind, from: StitchModule, to: StitchModule,
  used: StitchExport[], c: SeamConstraints,
): SeamCandidate {
  const capSeam = SEAM_CAPABILITIES[seam];
  const fromLang = normalizeLang(from.lang);
  const toLang = normalizeLang(to.lang);
  const fromCap = langCapability(fromLang);
  const toCap = langCapability(toLang);
  const sameLang = fromLang === toLang;
  const blockers: string[] = [];
  const reasons: string[] = [];
  let tier: Tier = "T0";

  if (c.allowSeams && !c.allowSeams.includes(seam))
    blockers.push(`seam ${seam} is not in allowSeams [${c.allowSeams.join(", ")}]`);
  if (c.forbidSeams?.includes(seam)) blockers.push(`seam ${seam} is forbidden by constraints`);

  const platform = c.platform ?? "any";
  if (platform !== "any" && !capSeam.platforms.includes(platform))
    blockers.push(`${seam} cannot run on platform ${platform}`);
  for (const m of [from, to])
    if (platform !== "any" && m.platforms?.length && !m.platforms.includes(platform) && !m.platforms.includes("any"))
      blockers.push(`module ${m.id} does not support platform ${platform}`);

  if (c.maxLatencyUs !== undefined && capSeam.latencyUsTypical > c.maxLatencyUs)
    blockers.push(
      `typical overhead ~${capSeam.latencyUsTypical}us exceeds latency budget ${c.maxLatencyUs}us`);
  else if (c.maxLatencyUs !== undefined)
    reasons.push(`typical overhead ~${capSeam.latencyUsTypical}us within ${c.maxLatencyUs}us budget`);

  const shared = c.sharedMemory === true ? "pointers" : c.sharedMemory;
  if (shared === "pointers" && capSeam.sharedMemory !== "pointers")
    blockers.push(`shared-memory pointers required; ${seam} offers ${capSeam.sharedMemory}`);
  if (shared === "buffer" && capSeam.sharedMemory === "none")
    blockers.push(`a shared memory buffer is required; ${seam} copies every value`);

  if (c.deployment === "single-binary" && capSeam.deployment !== "same-unit")
    blockers.push(`single-binary deployment; ${seam} is a ${capSeam.deployment} unit`);
  if (c.deployment === "remote" && seam !== "service-http" && seam !== "container")
    blockers.push(`callee is remote; ${seam} requires the callee on this host/process`);
  if (c.isolation && ISOLATION_RANK[capSeam.isolation] < ISOLATION_RANK[c.isolation])
    blockers.push(`isolation ${c.isolation} required; ${seam} gives ${capSeam.isolation}`);
  if (c.streaming && !capSeam.supportsStreaming)
    blockers.push(`${seam} cannot carry a stream`);

  // Language capability: unknown languages are never guessed into FFI/WASM.
  if (seam === "in-process-ffi" && !sameLang) {
    if (!fromCap) blockers.push(`no declared FFI-host capability for language ${fromLang}`);
    else if (!fromCap.ffiHost) blockers.push(`${fromLang} cannot host a native library (${fromCap.note})`);
    if (!toCap) blockers.push(`no declared native-library capability for language ${toLang}`);
    else if (!toCap.ffiGuest) blockers.push(`${toLang} cannot be built as a native shared library (${toCap.note})`);
  }
  if (seam === "wasm") {
    if (!sameLang && fromCap && !fromCap.wasmHost)
      blockers.push(`${fromLang} cannot host a WebAssembly module (${fromCap.note})`);
    if (!fromCap) blockers.push(`no declared wasm-host capability for language ${fromLang}`);
    if (!toCap) blockers.push(`no declared wasm-guest capability for language ${toLang}`);
    else if (!toCap.wasmGuest) blockers.push(`${toLang} cannot be compiled to WebAssembly (${toCap.note})`);
  }
  if ((seam === "sidecar-process" || seam === "service-http" || seam === "container")) {
    if (toCap && !toCap.process) blockers.push(`${toLang} cannot run as a process/service`);
    if (seam !== "service-http" && platform === "browser")
      blockers.push(`${seam} cannot run inside a browser`);
  }
  if (sameLang && seam === "in-process-ffi")
    reasons.push(`same language (${fromLang}): direct in-process call, no boundary at all`);

  // Boundary types. A same-language in-process call has no boundary:
  // values (strings, callbacks, handles) pass directly, T0.
  const direct = sameLang && seam === "in-process-ffi";
  for (const exp of direct ? [] : used) {
    const { tier: t, mappings } = exportBoundaryTier(exp, seam, fromLang, toLang);
    tier = worst(tier, t);
    for (const m of mappings) {
      if (m.tier === "T2")
        blockers.push(`${exp.name}: ${m.label} — ${m.notes.join("; ")}`);
      else if (capSeam.requiresSerializableTypes && !m.serializable)
        blockers.push(`${exp.name}: ${m.label} is not serializable for ${seam}`);
    }
    if (exp.async && (seam === "in-process-ffi" || seam === "wasm")) {
      tier = worst(tier, "T1");
      reasons.push(`${exp.name} is async; over ${seam} the glue blocks/bridges the async boundary (threadpool or promise trampoline)`);
    }
  }
  if (to.stateful && (seam === "service-http" || seam === "container")) {
    tier = worst(tier, "T1");
    reasons.push(`${to.id} is stateful over ${seam}: calls must stick to one instance (no load-balancing across replicas)`);
  }
  if (capSeam.serialization === "json" && used.length)
    reasons.push(`values cross as JSON (${capSeam.transport}); identity/aliasing is not preserved`);
  if (!fromCap || !toCap) {
    tier = worst(tier, "T1");
    reasons.push(`language capability undeclared for ${!fromCap ? fromLang : toLang}; only process/service/container seams are planned for it`);
  }

  const feasible = blockers.length === 0;
  let score = SEAM_KINDS.indexOf(seam) * 10 + (tier === "T1" ? 4 : 0);
  if (sameLang && seam === "in-process-ffi") score -= 20;
  if (c.prefer === seam) score -= 50;
  if (c.isolation && capSeam.isolation === c.isolation) score -= 5;
  return {
    seam, feasible, score, tier: feasible ? tier : worst(tier, "T2"),
    latencyUsTypical: capSeam.latencyUsTypical, reasons, blockers,
  };
}

/** Evaluate every seam for one edge (the planner's explainable core). */
export function evaluateSeams(
  from: StitchModule, to: StitchModule,
  used: StitchExport[], constraints: SeamConstraints = {},
): SeamCandidate[] {
  return SEAM_KINDS.map((s) => evaluateSeam(s, from, to, used, constraints));
}

// ------------------------------------------------------------------- glue

const GLUE_LANGS = new Set(["typescript", "javascript", "python", "rust"]);
const extFor = (lang: string) =>
  lang === "python" ? "py" : lang === "rust" ? "rs" : GLUE_LANGS.has(lang) ? "ts" : "txt";
const envFor = (to: StitchModule, seam: SeamKind) =>
  `SLOP_${to.id.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}_` +
  (seam === "in-process-ffi" ? "LIB" : seam === "wasm" ? "WASM"
    : seam === "sidecar-process" ? "BIN" : "URL");
const pascal = (s: string) => s.replace(/(^|[^A-Za-z0-9]+)([A-Za-z0-9])/g,
  (_m, _p, ch: string) => ch.toUpperCase());

function tsClient(from: StitchModule, to: StitchModule, seam: SeamKind, used: StitchExport[], env: string): string {
  const head = `// slop stitch glue (generated stub): ${from.id} (${from.lang}) -> ${to.id} (${to.lang}) via ${seam}.\n` +
    `// Transport + typed signatures are generated; error policy is yours.\n`;
  const sig = (e: StitchExport) =>
    `export async function ${e.name}(${e.params.map((p) => `${p.name}: ${boundaryTypeName(p.type, "typescript")}`).join(", ")}): Promise<${boundaryTypeName(e.ret, "typescript")}>`;
  const args = (e: StitchExport) => `{ ${e.params.map((p) => p.name).join(", ")} }`;
  if (seam === "service-http" || seam === "container")
    return head +
      `const base = process.env.${env} ?? "http://127.0.0.1:0"; // set ${env} to the ${to.id} endpoint\n` +
      `async function call<T>(fn: string, args: unknown): Promise<T> {\n` +
      `  const res = await fetch(base + "/__slop/${to.id}/" + fn, {\n` +
      `    method: "POST", headers: { "content-type": "application/json" },\n` +
      `    body: JSON.stringify(args),\n  });\n` +
      `  const msg = await res.json().catch(() => ({}));\n` +
      `  if (!res.ok || msg.error) throw new Error("${to.id}." + fn + " failed: " + (msg.error ?? res.status));\n` +
      `  return msg.result as T;\n}\n` +
      used.map((e) => `${sig(e)} {\n  return call("${e.name}", ${args(e)});\n}`).join("\n") + "\n";
  if (seam === "sidecar-process")
    return head +
      `// JSON-lines sidecar: one {"fn","args"} line in, one {"result"|"error"} line out.\n` +
      `// $${env} is a plain command or a JSON argv array (the runner sets the latter).\n` +
      `declare const Bun: any;\n` +
      `const _cmdRaw = process.env.${env} ?? "${to.id}";\n` +
      `const _cmd: string[] = _cmdRaw.trimStart().startsWith("[") ? JSON.parse(_cmdRaw) : [_cmdRaw];\n` +
      `const proc = Bun.spawn(_cmd, { stdin: "pipe", stdout: "pipe", stderr: "inherit" });\n` +
      `export const __slopSidecarPid: number = proc.pid;\n` +
      `/** Teardown: close the protocol pipe (sidecar sees EOF) and reap it. */\n` +
      `export async function __slopClose(): Promise<void> {\n` +
      `  try { proc.stdin.end(); } catch {}\n` +
      `  const done = proc.exited.catch(() => undefined);\n` +
      `  const grace = new Promise((r) => setTimeout(r, 250)); // Bun stdin.end() may not deliver EOF; SIGTERM follows\n` +
      `  if (await Promise.race([done.then(() => true), grace.then(() => false)])) return;\n` +
      `  try { proc.kill("SIGTERM"); } catch {}\n  await Promise.race([done, new Promise((r) => setTimeout(r, 1000))]);\n` +
      `  try { proc.kill("SIGKILL"); } catch {}\n}\n` +
      `const reader = proc.stdout.getReader();\nlet buf = "";\nlet queue: Promise<unknown> = Promise.resolve();\n` +
      `function call<T>(fn: string, args: unknown): Promise<T> {\n` +
      `  const run = async (): Promise<T> => {\n` +
      `    proc.stdin.write(JSON.stringify({ fn, args }) + "\\n");\n` +
      `    while (!buf.includes("\\n")) {\n      const { value, done } = await reader.read();\n` +
      `      if (done) throw new Error("${to.id} sidecar exited");\n` +
      `      buf += new TextDecoder().decode(value);\n    }\n` +
      `    const line = buf.slice(0, buf.indexOf("\\n")); buf = buf.slice(buf.indexOf("\\n") + 1);\n` +
      `    const msg = JSON.parse(line);\n    if (msg.error) throw new Error("${to.id}." + fn + ": " + msg.error);\n` +
      `    return msg.result as T;\n  };\n` +
      `  const p = queue.then(run, run);\n  queue = p.catch(() => undefined);\n  return p;\n}\n` +
      used.map((e) => `${sig(e)} {\n  return call("${e.name}", ${args(e)});\n}`).join("\n") + "\n";
  if (seam === "wasm")
    return head +
      `// Instantiate the ${to.id} wasm module; values cross linear memory as JSON\n` +
      `// unless a typed ABI (wit-bindgen / wasm-bindgen) replaces this stub.\n` +
      `import { readFile } from "node:fs/promises";\n` +
      `const bytes = await readFile(process.env.${env} ?? "${to.id}.wasm");\n` +
      `const { instance } = await WebAssembly.instantiate(bytes, {});\n` +
      `const exports_ = instance.exports as Record<string, (...a: never[]) => unknown>;\n` +
      used.map((e) => `${sig(e)} {\n  // TODO: marshal ${e.params.map((p) => `${p.name}: ${typeLabel(p.type)}`).join(", ") || "no args"} into linear memory, call exports_.${e.name}, unmarshal ${typeLabel(e.ret)}.\n  throw new Error("slop stitch stub: wire the wasm ABI for ${e.name}");\n}`).join("\n") + "\n";
  // in-process-ffi
  return head +
    `// Native library loaded in-process (Bun FFI; Node: swap for koffi).\n` +
    `// Strings/arrays/records cross as copied buffers — see .agents/PRD.md §12.\n` +
    `import { dlopen, FFIType } from "bun:ffi";\n` +
    `const lib = dlopen(process.env.${env} ?? "lib${to.id}.so", {\n` +
    used.map((e) => `  ${e.name}: { args: [${e.params.map(() => "FFIType.cstring").join(", ")}], returns: FFIType.cstring }, // JSON-in/JSON-out C ABI stub`).join("\n") +
    `\n});\n` +
    used.map((e) => `${sig(e)} {\n  const out = lib.symbols.${e.name}(${e.params.map((p) => `JSON.stringify(${p.name})`).join(", ")});\n  return JSON.parse(String(out));\n}`).join("\n") + "\n";
}

function pyClient(from: StitchModule, to: StitchModule, seam: SeamKind, used: StitchExport[], env: string): string {
  const head = `# slop stitch glue (generated stub): ${from.id} (${from.lang}) -> ${to.id} (${to.lang}) via ${seam}.\n` +
    `from typing import Any, Callable, Optional\n`;
  const sig = (e: StitchExport) =>
    `def ${e.name}(${e.params.map((p) => `${p.name}: ${boundaryTypeName(p.type, "python")}`).join(", ")}) -> ${boundaryTypeName(e.ret, "python")}:`;
  const args = (e: StitchExport) => `{${e.params.map((p) => `"${p.name}": ${p.name}`).join(", ")}}`;
  if (seam === "service-http" || seam === "container")
    return head +
      `import json, os, urllib.error, urllib.request\n\n` +
      `_BASE = os.environ.get("${env}", "http://127.0.0.1:0")  # set ${env} to the ${to.id} endpoint\n\n` +
      `def _call(fn: str, args: dict) -> Any:\n` +
      `    req = urllib.request.Request(\n        f"{_BASE}/__slop/${to.id}/{fn}",\n` +
      `        data=json.dumps(args).encode(), headers={"content-type": "application/json"})\n` +
      `    try:\n        with urllib.request.urlopen(req) as res:\n            msg = json.load(res)\n` +
      `    except urllib.error.HTTPError as e:\n` +
      `        try:\n            msg = json.loads(e.read() or b"{}")\n        except Exception:\n            msg = {}\n` +
      `        raise RuntimeError(f"${to.id}.{fn} failed: {msg.get('error', e.code)}") from None\n` +
      `    if "error" in msg:\n        raise RuntimeError(f"${to.id}.{fn}: {msg['error']}")\n` +
      `    return msg["result"]\n\n` +
      used.map((e) => `${sig(e)}\n    return _call("${e.name}", ${args(e)})`).join("\n\n") + "\n";
  if (seam === "sidecar-process")
    return head +
      `import json, os, subprocess, threading\n\n` +
      `# JSON-lines sidecar: one {"fn","args"} line in, one {"result"|"error"} line out.\n` +
      `# $${env} is a plain command or a JSON argv array (the runner sets the latter).\n` +
      `_raw = os.environ.get("${env}", "${to.id}")\n` +
      `_cmd = json.loads(_raw) if _raw.lstrip().startswith("[") else [_raw]\n` +
      `_proc = subprocess.Popen(_cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)\n` +
      `__slop_sidecar_pid = _proc.pid\n_lock = threading.Lock()\n\n` +
      `def __slop_close() -> None:\n    """Teardown: close the protocol pipe (sidecar sees EOF) and reap it."""\n` +
      `    try:\n        _proc.stdin.close()\n    except Exception:\n        pass\n` +
      `    try:\n        _proc.wait(timeout=2)\n    except Exception:\n        _proc.terminate()\n` +
      `        try:\n            _proc.wait(timeout=1)\n        except Exception:\n            _proc.kill()\n\n` +
      `def _call(fn: str, args: dict) -> Any:\n    with _lock:\n` +
      `        _proc.stdin.write(json.dumps({"fn": fn, "args": args}) + "\\n")\n        _proc.stdin.flush()\n` +
      `        line = _proc.stdout.readline()\n` +
      `        if not line:\n            raise RuntimeError("${to.id} sidecar exited")\n` +
      `        msg = json.loads(line)\n` +
      `        if "error" in msg:\n            raise RuntimeError(f"${to.id}.{fn}: {msg['error']}")\n` +
      `        return msg["result"]\n\n` +
      used.map((e) => `${sig(e)}\n    return _call("${e.name}", ${args(e)})`).join("\n\n") + "\n";
  if (seam === "wasm")
    return head +
      `import os\n\n# wasmtime-py host stub; values cross linear memory as JSON unless a\n` +
      `# typed ABI (component model / wit-bindgen) replaces this stub.\n` +
      `from wasmtime import Engine, Module, Store, Instance  # pip install wasmtime\n\n` +
      `_store = Store(Engine())\n` +
      `_module = Module.from_file(_store.engine, os.environ.get("${env}", "${to.id}.wasm"))\n` +
      `_instance = Instance(_store, _module, [])\n\n` +
      used.map((e) => `${sig(e)}\n    # TODO: marshal ${e.params.map((p) => `${p.name}: ${typeLabel(p.type)}`).join(", ") || "no args"}, call _instance.exports(_store)["${e.name}"], unmarshal ${typeLabel(e.ret)}.\n    raise NotImplementedError("slop stitch stub: wire the wasm ABI for ${e.name}")`).join("\n\n") + "\n";
  return head +
    `import ctypes, json, os\n\n` +
    `# Native library loaded in-process. JSON-in/JSON-out C ABI stub:\n` +
    `# each export takes JSON strings and returns a JSON string (callee-owned).\n` +
    `_lib = ctypes.CDLL(os.environ.get("${env}", "lib${to.id}.so"))\n` +
    used.map((e) => `_lib.${e.name}.restype = ctypes.c_char_p\n_lib.${e.name}.argtypes = [${e.params.map(() => "ctypes.c_char_p").join(", ")}]`).join("\n") +
    `\n\n` +
    used.map((e) => `${sig(e)}\n    out = _lib.${e.name}(${e.params.map((p) => `json.dumps(${p.name}).encode()`).join(", ")})\n    return json.loads(out)`).join("\n\n") + "\n";
}

function rustClient(from: StitchModule, to: StitchModule, seam: SeamKind, used: StitchExport[], env: string): string {
  const head = `// slop stitch glue (generated stub): ${from.id} (${from.lang}) -> ${to.id} (${to.lang}) via ${seam}.\n` +
    `// std-only transport; swap in reqwest/serde_json if the crate already has them.\n`;
  const sig = (e: StitchExport) =>
    `pub fn ${e.name}(${e.params.map((p) => `${p.name}: ${boundaryTypeName(p.type, "rust")}`).join(", ")}) -> Result<${boundaryTypeName(e.ret, "rust")}, String>`;
  if (seam === "service-http" || seam === "container")
    return head +
      `use std::io::{Read, Write};\nuse std::net::TcpStream;\n\n` +
      `fn call(fn_name: &str, args_json: &str) -> Result<String, String> {\n` +
      `    let base = std::env::var("${env}").unwrap_or_else(|_| "127.0.0.1:0".into());\n` +
      `    let mut stream = TcpStream::connect(&base).map_err(|e| e.to_string())?;\n` +
      `    let req = format!("POST /__slop/${to.id}/{} HTTP/1.1\\r\\nhost: {}\\r\\ncontent-type: application/json\\r\\ncontent-length: {}\\r\\n\\r\\n{}", fn_name, base, args_json.len(), args_json);\n` +
      `    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;\n` +
      `    let mut res = String::new();\n    stream.read_to_string(&mut res).map_err(|e| e.to_string())?;\n` +
      `    Ok(res) // TODO: split headers, parse {"result": ...} with your JSON crate\n}\n\n` +
      used.map((e) => `${sig(e)} {\n    let _ = (${e.params.map((p) => p.name).join(", ")});\n    let _raw = call("${e.name}", "{}")?; // TODO: serialize args to JSON\n    todo!("slop stitch stub: deserialize ${typeLabel(e.ret)} for ${e.name}")\n}`).join("\n\n") + "\n";
  if (seam === "sidecar-process")
    return head +
      `use std::io::{BufRead, BufReader, Write};\nuse std::process::{Child, ChildStdout, Command, Stdio};\nuse std::sync::Mutex;\n\n` +
      `// JSON-lines sidecar: one {"fn","args"} line in, one {"result"|"error"} line out.\n` +
      `// The BufReader lives beside the Child: recreating it per call would drop buffered lines.\n` +
      `static SIDECAR: Mutex<Option<(Child, BufReader<ChildStdout>)>> = Mutex::new(None);\n\n` +
      `fn call(fn_name: &str, args_json: &str) -> Result<String, String> {\n` +
      `    let mut guard = SIDECAR.lock().map_err(|e| e.to_string())?;\n` +
      `    let (child, out) = guard.get_or_insert_with(|| {\n` +
      `        let mut child = Command::new(std::env::var("${env}").unwrap_or_else(|_| "${to.id}".into()))\n` +
      `            .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().expect("spawn ${to.id} sidecar");\n` +
      `        let out = BufReader::new(child.stdout.take().unwrap());\n        (child, out)\n    });\n` +
      `    writeln!(child.stdin.as_mut().unwrap(), "{{\\"fn\\":\\"{}\\",\\"args\\":{}}}", fn_name, args_json).map_err(|e| e.to_string())?;\n` +
      `    let mut line = String::new();\n` +
      `    out.read_line(&mut line).map_err(|e| e.to_string())?;\n` +
      `    Ok(line) // TODO: parse {"result": ...} / {"error": ...}\n}\n\n` +
      used.map((e) => `${sig(e)} {\n    let _ = (${e.params.map((p) => p.name).join(", ")});\n    let _raw = call("${e.name}", "{}")?; // TODO: serialize args to JSON\n    todo!("slop stitch stub: deserialize ${typeLabel(e.ret)} for ${e.name}")\n}`).join("\n\n") + "\n";
  if (seam === "wasm")
    return head +
      `// wasmtime host stub (add wasmtime to Cargo.toml); values cross linear\n` +
      `// memory as JSON unless a typed ABI (component model) replaces this stub.\n` +
      `pub struct ${pascal(to.id)}Wasm { /* wasmtime::Store + Instance */ }\n\n` +
      `impl ${pascal(to.id)}Wasm {\n    pub fn load() -> Result<Self, String> {\n` +
      `        let _path = std::env::var("${env}").unwrap_or_else(|_| "${to.id}.wasm".into());\n` +
      `        todo!("slop stitch stub: instantiate the ${to.id} wasm module")\n    }\n}\n\n` +
      used.map((e) => `${sig(e)} {\n    let _ = (${e.params.map((p) => p.name).join(", ")});\n    todo!("slop stitch stub: marshal ${e.params.map((p) => typeLabel(p.type)).join(", ") || "no args"}, call wasm export ${e.name}, unmarshal ${typeLabel(e.ret)}")\n}`).join("\n\n") + "\n";
  return head +
    `use std::ffi::{CStr, CString};\nuse std::os::raw::c_char;\n\n` +
    `// Native library linked/loaded in-process. JSON-in/JSON-out C ABI stub:\n` +
    `// each export takes JSON C strings and returns a callee-owned JSON C string.\n` +
    `extern "C" {\n` +
    used.map((e) => `    fn ${e.name}(${e.params.map((p) => `${p.name}: *const c_char`).join(", ")}) -> *const c_char;`).join("\n") +
    `\n}\n\n` +
    used.map((e) => `${sig(e)} {\n    let _ = (${e.params.map((p) => p.name).join(", ")});\n    let raw = unsafe { ${e.name}(${e.params.map(() => `CString::new("{}").unwrap().as_ptr()`).join(", ")}) };\n    let _json = unsafe { CStr::from_ptr(raw) }.to_str().map_err(|e| e.to_string())?;\n    todo!("slop stitch stub: serialize args / deserialize ${typeLabel(e.ret)} for ${e.name}")\n}`).join("\n\n") + "\n";
}

/** File (relative to the out dir) the runner writes a module's handler
 *  source to; generated server glue imports it from `../handlers/`. */
export function stitchHandlerFile(m: StitchModule): string {
  const base = m.id.replace(/[^A-Za-z0-9_]+/g, "_") + "_handlers";
  return `handlers/${base}.${extFor(normalizeLang(m.lang))}`;
}

function serverStub(to: StitchModule, seam: SeamKind, used: StitchExport[]): string {
  const lang = normalizeLang(to.lang);
  const wired = (lang === "typescript" || lang === "javascript" || lang === "python") &&
    !!(to.handlers || to.handlerModule);
  const handlerBase = to.id.replace(/[^A-Za-z0-9_]+/g, "_") + "_handlers";
  const exportsJson = JSON.stringify(used.map((e) => e.name));
  const head = (c: string) =>
    `${c} slop stitch glue (generated${wired ? ", handlers wired" : " stub"}): ${to.id} (${to.lang}${to.framework ? `/${to.framework}` : ""}) serving via ${seam}.\n` +
    (wired
      ? `${c} Dispatches to the handlers in ../handlers/${handlerBase}.${extFor(lang)} — real dispatch, no stub bodies.\n`
      : `${c} Handler bodies are TODOs: wire each export to the real ${to.id} code ` +
        `(or declare handlers/handlerModule/command and let the runner wire it).\n`);
  if (lang === "typescript" || lang === "javascript") {
    const record = wired
      ? `import { ${used.map((e) => `${e.name} as _${e.name}`).join(", ")} } from "../handlers/${handlerBase}.ts";\n` +
        `const handlers: Record<string, (args: any) => unknown> = {\n` +
        used.map((e) => `  ${e.name}: (args) => _${e.name}(${e.params.map((p) => `args.${p.name}`).join(", ")}),`).join("\n") +
        `\n};\n`
      : `const handlers: Record<string, (args: any) => unknown> = {\n` +
        used.map((e) => `  ${e.name}: (args) => { throw new Error("TODO: ${to.id}.${e.name}(${e.params.map((p) => `args.${p.name}`).join(", ")}) -> ${typeLabel(e.ret)}"); },`).join("\n") +
        `\n};\n`;
    if (seam === "service-http" || seam === "container") {
      const idRe = to.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return head("//") + record +
        `// Bun.serve; Node: same handler shape behind node:http.\n` +
        `declare const Bun: any;\nconst server = Bun.serve({\n` +
        `  hostname: process.env.HOST ?? "127.0.0.1",\n  port: Number(process.env.PORT ?? 0),\n` +
        `  async fetch(req: Request) {\n    const path = new URL(req.url).pathname;\n` +
        `    if (req.method === "GET" && path === "/__slop/${to.id}/__health")\n` +
        `      return Response.json({ result: { ok: true, module: "${to.id}", exports: ${exportsJson} } });\n` +
        `    const m = path.match(/^\\/__slop\\/${idRe}\\/(\\w+)$/);\n` +
        `    if (!m || req.method !== "POST") return Response.json({ error: "not found" }, { status: 404 });\n` +
        `    const handler = handlers[m[1]!];\n` +
        `    if (!handler) return Response.json({ error: "unknown fn " + m[1] + " for ${to.id}" }, { status: 404 });\n` +
        `    try { return Response.json({ result: (await handler(await req.json())) ?? null }); }\n` +
        `    catch (e) { return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 }); }\n  },\n});\n` +
        `console.error("SLOP_READY " + JSON.stringify({ module: "${to.id}", port: server.port }));\n`;
    }
    if (seam === "sidecar-process")
      return head("//") + record +
        `// JSON-lines on stdin/stdout. stdout is the protocol: log to stderr only.\n` +
        `let buf = "";\nlet chain: Promise<void> = Promise.resolve();\n` +
        `const write = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\\n");\n` +
        `process.stdin.on("data", (chunk) => {\n  buf += chunk;\n  let i;\n` +
        `  while ((i = buf.indexOf("\\n")) >= 0) {\n    const line = buf.slice(0, i); buf = buf.slice(i + 1);\n` +
        `    if (!line.trim()) continue;\n    chain = chain.then(async () => {\n      try {\n` +
        `        const { fn, args } = JSON.parse(line);\n` +
        `        if (fn === "__health") return write({ result: { ok: true, module: "${to.id}", exports: ${exportsJson} } });\n` +
        `        const handler = handlers[fn];\n` +
        `        if (!handler) throw new Error("unknown fn " + fn + " for ${to.id}");\n` +
        `        write({ result: (await handler(args ?? {})) ?? null });\n` +
        `      } catch (e) { write({ error: e instanceof Error ? e.message : String(e) }); }\n    });\n  }\n});\n` +
        `process.stdin.on("end", async () => { await chain; process.exit(0); });\n`;
    if (wired)
      return head("//") +
        `export { ${used.map((e) => e.name).join(", ")} } from "../handlers/${handlerBase}.ts";\n`;
    return head("//") +
      used.map((e) => `export function ${e.name}(${e.params.map((p) => `${p.name}: ${boundaryTypeName(p.type, "typescript")}`).join(", ")}): ${boundaryTypeName(e.ret, "typescript")} {\n  throw new Error("TODO: ${to.id}.${e.name}");\n}`).join("\n") + "\n";
  }
  if (lang === "python") {
    const health = `{"ok": True, "module": ${JSON.stringify(to.id)}, "exports": ${exportsJson}}`;
    const handlers = wired
      ? `import os, sys\n` +
        `sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "handlers"))\n` +
        `import ${handlerBase} as _handlers\n\n` +
        `_missing = [n for n in ${exportsJson} if not callable(getattr(_handlers, n, None))]\n` +
        `if _missing:\n    print("slop stitch: ${to.id} handler module missing export(s): " + ", ".join(_missing), file=sys.stderr, flush=True)\n    raise SystemExit(3)\n\n` +
        `HANDLERS = {\n` +
        used.map((e) => `    "${e.name}": lambda args: _handlers.${e.name}(${e.params.map((p) => `args[${JSON.stringify(p.name)}]`).join(", ")}),`).join("\n") +
        `\n}\n`
      : `HANDLERS = {\n` +
        used.map((e) => `    "${e.name}": lambda args: (_ for _ in ()).throw(NotImplementedError("TODO: ${to.id}.${e.name} -> ${typeLabel(e.ret)}")),`).join("\n") +
        `\n}\n`;
    if (seam === "service-http" || seam === "container")
      return head("#") + `import json, os, sys\nfrom http.server import BaseHTTPRequestHandler, HTTPServer\n\n` + handlers +
        `\nclass Handler(BaseHTTPRequestHandler):\n` +
        `    def _send(self, status, obj):\n` +
        `        body = json.dumps(obj).encode()\n        self.send_response(status)\n` +
        `        self.send_header("content-type", "application/json")\n` +
        `        self.send_header("content-length", str(len(body)))\n        self.end_headers()\n        self.wfile.write(body)\n` +
        `    def do_GET(self):\n` +
        `        if self.path == "/__slop/${to.id}/__health":\n            return self._send(200, {"result": ${health}})\n` +
        `        return self._send(404, {"error": "not found"})\n` +
        `    def do_POST(self):\n` +
        `        fn = self.path.rsplit("/", 1)[-1]\n` +
        `        if not self.path.startswith("/__slop/${to.id}/") or fn not in HANDLERS:\n` +
        `            return self._send(404, {"error": f"unknown fn {fn} for ${to.id}"})\n` +
        `        try:\n            args = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")\n` +
        `            result = HANDLERS[fn](args)\n` +
        `        except Exception as e:  # noqa: BLE001 - protocol error channel\n` +
        `            return self._send(500, {"error": str(e)})\n` +
        `        return self._send(200, {"result": result})\n` +
        `    def log_message(self, *args):\n        pass\n\n` +
        `if __name__ == "__main__":\n` +
        `    _server = HTTPServer((os.environ.get("HOST", "127.0.0.1"), int(os.environ.get("PORT", "0"))), Handler)\n` +
        `    print("SLOP_READY " + json.dumps({"module": "${to.id}", "port": _server.server_address[1]}), file=sys.stderr, flush=True)\n` +
        `    _server.serve_forever()\n`;
    if (seam === "sidecar-process")
      return head("#") + `import json, sys\n\n` + handlers +
        `\n# JSON-lines on stdin/stdout. stdout is the protocol: log to stderr only.\n` +
        `for line in sys.stdin:\n    if not line.strip():\n        continue\n    try:\n` +
        `        msg = json.loads(line)\n        fn = msg.get("fn")\n` +
        `        if fn == "__health":\n            out = {"result": ${health}}\n` +
        `        elif fn not in HANDLERS:\n            out = {"error": f"unknown fn {fn} for ${to.id}"}\n` +
        `        else:\n            out = {"result": HANDLERS[fn](msg.get("args") or {})}\n` +
        `    except Exception as e:  # noqa: BLE001 - protocol error channel\n` +
        `        out = {"error": str(e)}\n    sys.stdout.write(json.dumps(out) + "\\n")\n    sys.stdout.flush()\n`;
    if (wired)
      return head("#") +
        `import os, sys\nsys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "handlers"))\n` +
        `from ${handlerBase} import ${used.map((e) => e.name).join(", ")}  # noqa: F401\n`;
    return head("#") +
      used.map((e) => `def ${e.name}(${e.params.map((p) => `${p.name}: ${boundaryTypeName(p.type, "python")}`).join(", ")}) -> ${boundaryTypeName(e.ret, "python")}:\n    raise NotImplementedError("TODO: ${to.id}.${e.name}")`).join("\n\n") + "\n";
  }
  if (lang === "rust") {
    if (seam === "in-process-ffi" || seam === "wasm")
      return head("//") +
        `use std::ffi::{CStr, CString};\nuse std::os::raw::c_char;\n\n` +
        `// JSON-in/JSON-out C ABI: caller passes JSON C strings, callee returns a\n` +
        `// callee-owned JSON C string (leaked here in the stub; free via slop_free).\n` +
        used.map((e) => `#[no_mangle]\npub extern "C" fn ${e.name}(${e.params.map((p) => `${p.name}: *const c_char`).join(", ")}) -> *const c_char {\n    let _ = (${e.params.map((p) => p.name).join(", ")});\n    todo!("TODO: ${to.id}.${e.name}(${e.params.map((p) => typeLabel(p.type)).join(", ")}) -> ${typeLabel(e.ret)}")\n}`).join("\n\n") + "\n";
    return head("//") +
      `use std::io::{BufRead, Write};\n\n` +
      (seam === "sidecar-process"
        ? `// JSON-lines on stdin/stdout. stdout is the protocol: log to stderr only.\nfn main() {\n    let stdin = std::io::stdin();\n    for line in stdin.lock().lines() {\n        let line = line.expect("read sidecar line");\n        let _ = line; // TODO: parse {"fn","args"}, dispatch, write {"result"|"error"}\n        writeln!(std::io::stdout(), "{{\\"error\\":\\"TODO: dispatch ${to.id} exports: ${used.map((e) => e.name).join(", ")}\\"}}").unwrap();\n    }\n}\n`
        : `// TODO: serve POST /__slop/${to.id}/<fn> with your HTTP stack (axum/actix/...),\n// dispatching to: ${used.map((e) => `${e.name}(${e.params.map((p) => typeLabel(p.type)).join(", ")}) -> ${typeLabel(e.ret)}`).join("; ")}.\nfn main() { todo!("slop stitch stub: HTTP server for ${to.id}") }\n`);
  }
  return head("#") +
    `# No typed glue generator for ${to.lang} yet: implement the ${seam} protocol\n` +
    `# (${SEAM_CAPABILITIES[seam].transport}) for these exports:\n` +
    used.map((e) => `#   ${e.name}(${e.params.map((p) => `${p.name}: ${typeLabel(p.type)}`).join(", ")}) -> ${typeLabel(e.ret)}`).join("\n") + "\n";
}

function clientStub(from: StitchModule, to: StitchModule, seam: SeamKind, used: StitchExport[], env: string): string {
  const lang = normalizeLang(from.lang);
  if (lang === "typescript" || lang === "javascript") return tsClient(from, to, seam, used, env);
  if (lang === "python") return pyClient(from, to, seam, used, env);
  if (lang === "rust") return rustClient(from, to, seam, used, env);
  return `# slop stitch glue (generated stub): ${from.id} (${from.lang}) -> ${to.id} (${to.lang}) via ${seam}.\n` +
    `# No typed glue generator for ${from.lang} yet: implement the ${seam} protocol\n` +
    `# (${SEAM_CAPABILITIES[seam].transport}), endpoint from $${env}, for:\n` +
    used.map((e) => `#   ${e.name}(${e.params.map((p) => `${p.name}: ${typeLabel(p.type)}`).join(", ")}) -> ${typeLabel(e.ret)}`).join("\n") + "\n";
}

/** Generate client+server glue for one planned seam. */
export function generateGlue(
  from: StitchModule, to: StitchModule, seam: SeamKind, used: StitchExport[],
): GlueFile[] {
  const env = envFor(to, seam);
  const base = `glue/${from.id}__${to.id}`;
  return [
    {
      path: `${base}.client.${extFor(normalizeLang(from.lang))}`,
      lang: normalizeLang(from.lang), role: "client",
      from: from.id, to: to.id, seam,
      code: clientStub(from, to, seam, used, env),
    },
    {
      path: `${base}.server.${extFor(normalizeLang(to.lang))}`,
      lang: normalizeLang(to.lang), role: "server",
      from: from.id, to: to.id, seam,
      code: serverStub(to, seam, used),
    },
  ];
}

// -------------------------------------------------------------- planStitch

function moduleExports(m: StitchModule): StitchExport[] {
  return m.exports ?? (m.module ? exportsFromModule(m.module) : []);
}

/**
 * Plan a polyglot app: validate modules/frameworks, pick a seam per
 * edge under the constraints, generate glue + manifest, and report
 * every bridge as a loss entry. Never throws for a refused plan —
 * `refused: true` with the full report; see planStitch() for the
 * throwing form. Structural input errors (no modules, duplicate ids,
 * unknown edge endpoints) are T2 refusals, not exceptions.
 */
export function tryPlanStitch(app: StitchApp): StitchPlan {
  const losses = new Losses();
  const modules = app.modules ?? [];
  const byId = new Map<string, StitchModule>();

  if (!modules.length)
    losses.t2("stitch/no-modules", "a stitch plan needs at least one module");
  for (const m of modules) {
    if (byId.has(m.id)) losses.t2("stitch/duplicate-module", `duplicate module id "${m.id}"`);
    byId.set(m.id, m);
    if (!langCapability(m.lang))
      losses.t1("stitch/unknown-language",
        `module ${m.id}: no declared capability row for language "${m.lang}"; only process/service/container seams will be planned for it`);
    if (m.framework) {
      try {
        const fw = getFramework(m.framework);
        if (normalizeLang(fw.lang) !== normalizeLang(m.lang))
          losses.t2("stitch/framework-lang-mismatch",
            `module ${m.id}: framework ${fw.name} is a ${fw.lang} framework, module language is ${m.lang}`);
      } catch {
        losses.t1("stitch/unknown-framework",
          `module ${m.id}: framework "${m.framework}" is not in the registry; its host language is taken as declared (${m.lang})`);
      }
    }
    const seen = new Set<string>();
    for (const e of moduleExports(m)) {
      if (seen.has(e.name))
        losses.t2("stitch/duplicate-export", `module ${m.id} exports "${e.name}" twice`);
      seen.add(e.name);
    }
  }

  const hostId = app.host ?? modules[0]?.id;
  const edges: StitchEdge[] = app.edges ??
    modules.filter((m) => m.id !== hostId).map((m) => ({ from: hostId!, to: m.id }));

  const seams: PlannedSeam[] = [];
  const glue: GlueFile[] = [];

  for (const edge of edges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) {
      losses.t2("stitch/unknown-edge-endpoint",
        `edge ${edge.from} -> ${edge.to} names a module that does not exist`);
      continue;
    }
    if (edge.from === edge.to) {
      losses.t2("stitch/self-edge", `module ${edge.from} cannot stitch to itself`);
      continue;
    }
    const all = moduleExports(to);
    const used = edge.calls
      ? edge.calls.map((name) => {
          const found = all.find((e) => e.name === name);
          if (!found)
            losses.t2("stitch/unknown-call",
              `edge ${edge.from} -> ${edge.to} calls "${name}", which ${edge.to} does not export`);
          return found;
        }).filter((e): e is StitchExport => !!e)
      : all;
    if (!used.length)
      losses.t2("stitch/no-exports",
        `module ${to.id} exports nothing for ${from.id} to call; declare exports or pass an IR module with exported functions`);

    const constraints = mergeConstraints(app.constraints, edge.constraints);
    const candidates = evaluateSeams(from, to, used, constraints);
    const feasible = candidates.filter((c) => c.feasible)
      .sort((a, b) => a.score - b.score || SEAM_KINDS.indexOf(a.seam) - SEAM_KINDS.indexOf(b.seam));
    const chosen = feasible[0];

    if (!chosen) {
      losses.t2("stitch/no-seam",
        `no seam can stitch ${from.id} (${from.lang}) -> ${to.id} (${to.lang}): ` +
        candidates.map((c) => `${c.seam} blocked by [${c.blockers.join("; ")}]`).join(" · "));
      seams.push({
        from: from.id, to: to.id, calls: used.map((e) => e.name),
        seam: null, tier: "T2", candidates,
        env: envFor(to, "service-http"), glueFiles: [],
      });
      continue;
    }

    // Chosen seam: report what crossing it costs, never silently.
    if (chosen.tier === "T1")
      losses.t1(`stitch/seam/${chosen.seam}`,
        `${from.id} -> ${to.id} via ${chosen.seam}: ${chosen.reasons.join("; ") || "bridged boundary"}`);
    const direct = normalizeLang(from.lang) === normalizeLang(to.lang) &&
      chosen.seam === "in-process-ffi";
    for (const exp of direct ? [] : used)
      for (const m of exportBoundaryTier(exp, chosen.seam, from.lang, to.lang).mappings)
        if (m.tier === "T1")
          losses.t1("stitch/type", `${from.id} -> ${to.id} ${exp.name}: ${m.label} crosses as ${m.wire} — ${m.notes.join("; ")}`);
    if (normalizeLang(from.lang) !== normalizeLang(to.lang)) {
      try {
        semanticsDelta(getPreset(normalizeLang(from.lang)), getPreset(normalizeLang(to.lang)), losses);
      } catch { /* unregistered preset: unknown-language T1 already recorded */ }
    }
    const files = generateGlue(from, to, chosen.seam, used);
    for (const f of files)
      if (!GLUE_LANGS.has(f.lang))
        losses.t1("stitch/glue-unsupported-lang",
          `no typed glue generator for ${f.lang} (${f.path}); protocol stub emitted, implement by hand`);
    glue.push(...files);
    seams.push({
      from: from.id, to: to.id, calls: used.map((e) => e.name),
      seam: chosen.seam, tier: chosen.tier, candidates,
      env: envFor(to, chosen.seam), glueFiles: files.map((f) => f.path),
    });
  }

  const refused = losses.tier === "T2";
  const manifest = buildManifest(app.name, modules, seams, losses.tier, refused);
  const report = losses.report(`stitch/${app.name}`, "polyglot-app", refused);
  return {
    schema: "slop.stitch/1", name: app.name, refused, tier: losses.tier,
    modules, seams, glue, manifest, report,
  };
}

/** Throwing form, mirroring translate(): a refused plan is a Refusal
 *  carrying the loss report, unless allowLossy asks for the plan anyway
 *  (refused seams stay seam:null with every blocker in candidates). */
export function planStitch(app: StitchApp, opts: { allowLossy?: boolean } = {}): StitchPlan {
  const plan = tryPlanStitch(app);
  if (plan.refused && !opts.allowLossy) throw new Refusal(plan.report);
  return plan;
}

function buildManifest(
  name: string, modules: StitchModule[], seams: PlannedSeam[],
  tier: Tier, refused: boolean,
): StitchManifest {
  // Union-find: FFI/WASM neighbours deploy as one unit.
  const parent = new Map(modules.map((m) => [m.id, m.id]));
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  for (const s of seams)
    if (s.seam === "in-process-ffi" || s.seam === "wasm")
      parent.set(find(s.from), find(s.to));
  const units = new Map<string, string[]>();
  for (const m of modules) {
    const root = find(m.id);
    units.set(root, [...(units.get(root) ?? []), m.id]);
  }
  const unitKind = (ids: string[]): string => {
    const seam = seams.find((s) => ids.includes(s.to) && s.seam &&
      SEAM_CAPABILITIES[s.seam].deployment !== "same-unit");
    if (ids.length > 1) return "single-unit (in-process seams)";
    return seam?.seam === "container" ? "container"
      : seam?.seam === "service-http" ? "service"
      : seam?.seam === "sidecar-process" ? "sidecar process" : "host process";
  };

  // Callee-first startup order over process/service/container seams.
  const order: string[] = [];
  const visiting = new Set<string>();
  const visit = (id: string) => {
    if (order.includes(id) || visiting.has(id)) return;
    visiting.add(id);
    for (const s of seams)
      if (s.from === id && s.seam && SEAM_CAPABILITIES[s.seam].deployment !== "same-unit")
        visit(s.to);
    visiting.delete(id);
    order.push(id);
  };
  for (const m of modules) visit(m.id);

  const env: Record<string, string> = {};
  for (const s of seams) {
    if (!s.seam) continue;
    env[s.env] =
      s.seam === "in-process-ffi" ? `path to the ${s.to} native shared library`
      : s.seam === "wasm" ? `path to the ${s.to} .wasm module`
      : s.seam === "sidecar-process" ? `command that starts the ${s.to} sidecar`
      : `base URL of the ${s.to} ${s.seam === "container" ? "container" : "service"} (host:port for generated Rust glue)`;
  }

  return {
    schema: "slop.stitch.manifest/1",
    app: name, tier, refused,
    modules: modules.map((m) => ({
      id: m.id, lang: normalizeLang(m.lang),
      ...(m.framework ? { framework: m.framework } : {}),
      ...(m.entry ? { entry: m.entry } : {}),
      exports: moduleExports(m).map((e) => e.name),
      stateful: !!m.stateful,
    })),
    seams: seams.map((s) => ({
      from: s.from, to: s.to, seam: s.seam, tier: s.tier,
      transport: s.seam ? SEAM_CAPABILITIES[s.seam].transport : "none (refused)",
      env: s.env, calls: s.calls, glueFiles: s.glueFiles,
    })),
    deploymentUnits: [...units.values()].map((ids) => ({
      id: ids.join("+"), modules: ids, kind: unitKind(ids),
    })),
    startupOrder: order,
    env,
  };
}

/** Manifest as pretty JSON (the file a runner / compose generator reads). */
export function manifestJson(plan: StitchPlan): string {
  return JSON.stringify(plan.manifest, null, 2) + "\n";
}

export type { LossEntry, LossReport, Tier };

// ------------------------------------------------------------------ runner
//
// Executes a stitch plan end-to-end: plan -> write glue + manifest +
// handler files to an out dir -> start callees in startupOrder
// (callee-first), health-check each, wire seam env vars -> run the
// host (its `command`, or generated-client-glue calls via a generated
// host driver) -> tear down in reverse order. Every failure is a
// StitchRunError with a named `code`; nothing falls back to a TODO
// stub silently — a callee without handler wiring refuses to start.
//
// Supported live seams: sidecar-process and service-http (container
// only via an explicit `command`, with no container isolation —
// named in limits). in-process-ffi / wasm need a built artifact and
// refuse by name. Generated server glue exists for TypeScript and
// Python callees; other languages run via `command`. Host calls via
// generated client glue exist for TypeScript and Python hosts; other
// hosts run via `command`.

export type StitchCall = {
  module: string;
  fn: string;
  /** Positional args, an object keyed by param name, or a single
   *  scalar for a one-param export. Values must be JSON values. */
  args?: unknown[] | Record<string, unknown> | unknown;
};

export type StitchRunOptions = {
  outDir: string;
  /** Relative handlerModule/entry paths and command cwd resolve here.
   *  Default: process.cwd() (CLI: the app.json directory). */
  baseDir?: string;
  /** Write into a non-empty outDir (default: refuse, named). */
  force?: boolean;
  allowLossy?: boolean;
  healthTimeoutMs?: number;
  /** Host command / host-call phase timeout. */
  timeoutMs?: number;
  python?: string;
  bun?: string;
  env?: Record<string, string>;
  onEvent?: (event: StitchRunEvent) => void;
};

export type StitchRunEvent = {
  event: string;
  module?: string;
  seam?: string;
  detail?: string;
  pid?: number;
  atMs: number;
};

export type StitchCallResult = {
  call: string;
  module: string;
  fn: string;
  ok: boolean;
  result?: unknown;
  error?: string;
};

export type StitchRunResult = {
  schema: "slop.stitch.run/1";
  app: string;
  mode: "run" | "deploy";
  outDir: string;
  written: string[];
  tier: Tier;
  refused: boolean;
  startupOrder: string[];
  /** Seam env vars as wired (BIN = JSON argv, URL = base URL). */
  env: Record<string, string>;
  endpoints: Record<string, string>;
  commands: Record<string, string[]>;
  health: { module: string; seam: SeamKind; ok: boolean; detail: string }[];
  calls: StitchCallResult[];
  hostExit?: number | null;
  hostStdout?: string;
  hostStderr?: string;
  processes: { module: string; role: string; pid: number }[];
  events: StitchRunEvent[];
  limits: string[];
  report: LossReport;
  manifest: StitchManifest;
};

export class StitchRunError extends Error {
  constructor(
    public code: string,
    message: string,
    public result?: StitchRunResult,
    public report?: LossReport,
  ) {
    super(message);
    this.name = "StitchRunError";
  }
}

export type StitchRunHandle = {
  result: StitchRunResult;
  /** Resolves with the host command's exit code, or undefined when
   *  the host has no command. */
  waitHost: () => Promise<number | null | undefined>;
  stop: () => Promise<StitchRunResult>;
};

type Proc = {
  argv: string[];
  child: ChildProcess;
  stdout: string;
  stderr: string;
  exited: Promise<number | null>;
  exitCode: number | null | undefined;
  spawnError?: Error;
  readyPort?: number;
};

const tail = (s: string, n = 2000) => (s.length > n ? "…" + s.slice(-n) : s);
// unref: a losing Promise.race timer must not keep the host process alive.
const sleep = (ms: number) => new Promise((r) => {
  const t = setTimeout(r, ms);
  (t as { unref?: () => void }).unref?.();
});

function spawnProc(argv: string[], cwd: string, env: Record<string, string>): Proc {
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd, env, detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  const proc: Proc = {
    argv, child, stdout: "", stderr: "", exitCode: undefined,
    exited: new Promise((resolveExit) => {
      child.on("error", (e) => { proc.spawnError = e; proc.exitCode = null; resolveExit(null); });
      child.on("close", (code) => { proc.exitCode = code; resolveExit(code); });
    }),
  };
  const collect = (which: "stdout" | "stderr") => (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    proc[which] = tail(proc[which] + text, 65_536);
    for (const line of text.split("\n")) {
      const m = line.match(/^SLOP_READY\s+(\{.*\})\s*$/);
      if (m) {
        try { proc.readyPort = JSON.parse(m[1]!).port; } catch { /* not ours */ }
      }
    }
  };
  child.stdout!.on("data", collect("stdout"));
  child.stderr!.on("data", collect("stderr"));
  return proc;
}

async function killProc(proc: Proc, graceMs = 2000): Promise<void> {
  if (proc.exitCode !== undefined) return;
  const signal = (sig: NodeJS.Signals) => {
    try {
      if (process.platform !== "win32" && proc.child.pid)
        process.kill(-proc.child.pid, sig);
      else proc.child.kill(sig);
    } catch { try { proc.child.kill(sig); } catch { /* already gone */ } }
  };
  try { proc.child.stdin?.end(); } catch { /* pipe already closed */ }
  signal("SIGTERM");
  if (await Promise.race([proc.exited.then(() => true), sleep(graceMs).then(() => false)]))
    return;
  signal("SIGKILL");
  await Promise.race([proc.exited, sleep(1000)]);
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function createRunner(app: StitchApp, opts: StitchRunOptions, mode: "run" | "deploy") {
  const baseDir = resolve(opts.baseDir ?? process.cwd());
  const outDir = resolve(opts.outDir);
  const healthTimeoutMs = opts.healthTimeoutMs ?? 10_000;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const python = opts.python ?? "python3";
  const bun = opts.bun ?? "bun";
  const t0 = Date.now();

  // Normalize: an `entry` naming an existing file is handler wiring.
  const modules = (app.modules ?? []).map((m) => {
    if (!m.handlers && !m.handlerModule && !m.command && m.entry &&
        existsSync(resolve(baseDir, m.entry)))
      return { ...m, handlerModule: m.entry };
    return m;
  });
  const normalized: StitchApp = { ...app, modules };
  const byId = new Map(modules.map((m) => [m.id, m]));
  const hostId = app.host ?? modules[0]?.id;
  const plan = tryPlanStitch(normalized);

  const events: StitchRunEvent[] = [];
  const written: string[] = [];
  const env: Record<string, string> = {};
  const endpoints: Record<string, string> = {};
  const commands: Record<string, string[]> = {};
  const health: StitchRunResult["health"] = [];
  const calls: StitchCallResult[] = [];
  const processes: StitchRunResult["processes"] = [];
  const limits: string[] = [
    "live seams: sidecar-process + service-http (container only via explicit command, no container isolation); in-process-ffi/wasm refuse by name (built artifact required)",
    "generated server glue: typescript/python callees; other languages need an explicit command speaking the seam protocol",
    "sidecar health is probed on a throwaway instance (the serving instance is spawned by the generated client glue); handler import side effects run in both",
    "handlerModule is copied as a single file into the out dir; sibling imports are not copied",
    "host calls go through generated client glue for typescript/python hosts and only along host edges; values must be JSON values",
  ];
  const running: { module: string; seam: SeamKind; proc: Proc }[] = [];
  let hostProc: Proc | undefined;
  let stopped = false;

  const result = (): StitchRunResult => ({
    schema: "slop.stitch.run/1", app: app.name, mode, outDir, written,
    tier: plan.tier, refused: plan.refused,
    startupOrder: plan.manifest.startupOrder,
    env, endpoints, commands, health, calls, processes, events, limits,
    report: plan.report, manifest: plan.manifest,
    ...(hostProc ? {
      hostExit: hostProc.exitCode ?? null,
      hostStdout: tail(hostProc.stdout), hostStderr: tail(hostProc.stderr),
    } : {}),
  });
  const fail = (code: string, message: string): StitchRunError =>
    new StitchRunError(code, message, result(), plan.report);
  const emit = (event: string, extra: Partial<StitchRunEvent> = {}) => {
    const e: StitchRunEvent = { event, atMs: Date.now() - t0, ...extra };
    events.push(e);
    try { opts.onEvent?.(e); } catch { /* observer errors never break the run */ }
  };

  const seamEnvFor = (moduleId: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const s of plan.seams)
      if (s.from === moduleId && env[s.env] !== undefined) out[s.env] = env[s.env]!;
    return out;
  };
  const processEnv = (m: StitchModule, extra: Record<string, string> = {}) => ({
    ...process.env, ...(opts.env ?? {}), ...(m.env ?? {}),
    ...seamEnvFor(m.id), ...extra,
    SLOP_MODULE_ID: m.id, PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1",
  } as Record<string, string>);

  function writeArtifacts(): void {
    for (const m of modules) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(m.id) || m.id.includes(".."))
        throw fail("stitch-runner/invalid-module-id",
          `module id "${m.id}" is not a safe path segment ([A-Za-z0-9._-], no "..")`);
      for (const e of moduleExports(m))
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(e.name))
          throw fail("stitch-runner/invalid-export-name",
            `export "${e.name}" of module ${m.id} is not an identifier; generated glue cannot name it`);
      if (m.handlerModule && !m.command && !existsSync(resolve(baseDir, m.handlerModule)))
        throw fail("stitch-runner/missing-handler-file",
          `module ${m.id}: handlerModule "${m.handlerModule}" not found under ${baseDir}`);
    }
    if (existsSync(outDir) && statSync(outDir).isDirectory() &&
        readdirSync(outDir).length && !opts.force)
      throw fail("stitch-runner/out-not-empty",
        `out dir ${outDir} is not empty; pass force / --force to write into it`);
    const write = (rel: string, code: string) => {
      const path = join(outDir, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, code);
      if (!written.includes(rel)) written.push(rel);
    };
    write("manifest.json", manifestJson(plan));
    write("report.json", JSON.stringify(plan.report, null, 2) + "\n");
    for (const g of plan.glue) write(g.path, g.code);
    for (const m of modules) {
      if (m.command || (!m.handlers && !m.handlerModule)) continue;
      const rel = stitchHandlerFile(m);
      write(rel, m.handlers ??
        readFileSync(resolve(baseDir, m.handlerModule!), "utf8"));
    }
    emit("write", { detail: `${written.length} files -> ${outDir}` });
  }

  function writeRunJson(extra: Record<string, unknown> = {}): void {
    try {
      mkdirSync(outDir, { recursive: true });
      const { report: _r, manifest: _m, ...rest } = result();
      if (!written.includes("run.json")) written.push("run.json");
      writeFileSync(join(outDir, "run.json"),
        JSON.stringify({ ...rest, ...extra }, null, 2) + "\n");
    } catch { /* run.json is evidence, never the failure itself */ }
  }

  /** argv that starts a callee, or a named refusal. */
  function calleeArgv(seam: PlannedSeam, to: StitchModule): string[] {
    if (to.command?.length) return to.command;
    if (!to.handlers && !to.handlerModule)
      throw fail("stitch-runner/no-handler-wiring",
        `module ${to.id} (${to.lang}) has no handlers, handlerModule, entry file, or command; ` +
        `refusing to run the TODO stub for ${seam.from} -> ${to.id}`);
    const lang = normalizeLang(to.lang);
    const server = seam.glueFiles.find((f) => f.includes(".server."));
    if (!server)
      throw fail("stitch-runner/no-server-glue",
        `no generated server glue for ${seam.from} -> ${to.id} via ${seam.seam}`);
    if (lang === "python") return [python, join(outDir, server)];
    if (lang === "typescript" || lang === "javascript") return [bun, join(outDir, server)];
    throw fail("stitch-runner/unsupported-server-lang",
      `no generated ${seam.seam} server for language ${lang} (module ${to.id}); ` +
      `give it a command speaking the seam protocol`);
  }

  async function healthHttp(seam: PlannedSeam, to: StitchModule, proc: Proc,
    allocatedPort: number): Promise<string> {
    const deadline = Date.now() + healthTimeoutMs;
    let lastErr = "no attempt yet";
    while (Date.now() < deadline) {
      if (proc.spawnError)
        throw fail("stitch-runner/command-not-found",
          `cannot start ${to.id} (${proc.argv.join(" ")}): ${proc.spawnError.message}`);
      if (proc.exitCode !== undefined)
        throw fail("stitch-runner/callee-exit",
          `${to.id} exited (${proc.exitCode}) before becoming healthy; stderr: ${tail(proc.stderr) || "(empty)"}`);
      const port = proc.readyPort ?? allocatedPort;
      if (port) {
        const url = `http://127.0.0.1:${port}${to.healthPath ?? `/__slop/${to.id}/__health`}`;
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
          if (res.ok) {
            const body = await res.json().catch(() => ({})) as
              { result?: { exports?: string[] } };
            const missing = seam.calls.filter(
              (c) => body.result?.exports && !body.result.exports.includes(c));
            if (missing.length)
              throw fail("stitch-runner/missing-handler",
                `${to.id} health reports exports [${body.result!.exports!.join(", ")}], ` +
                `missing called export(s): ${missing.join(", ")}`);
            return `http://127.0.0.1:${port}`;
          }
          lastErr = `${url} -> ${res.status}`;
        } catch (e) {
          if (e instanceof StitchRunError) throw e;
          lastErr = `${url}: ${(e as Error).message}`;
        }
      }
      await sleep(50);
    }
    throw fail("stitch-runner/health-timeout",
      `${to.id} not healthy within ${healthTimeoutMs}ms (${lastErr}); stderr: ${tail(proc.stderr) || "(empty)"}`);
  }

  async function healthSidecar(seam: PlannedSeam, to: StitchModule,
    argv: string[], procEnv: Record<string, string>): Promise<void> {
    const probe = spawnProc(argv, baseDir, procEnv);
    processes.push({ module: to.id, role: "sidecar-probe", pid: probe.child.pid ?? -1 });
    emit("spawn", { module: to.id, seam: seam.seam!, pid: probe.child.pid,
      detail: `health probe: ${argv.join(" ")}` });
    try {
      const line = await new Promise<string>((resolveLine, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(fail("stitch-runner/health-timeout",
          `${to.id} sidecar did not answer __health within ${healthTimeoutMs}ms; stderr: ${tail(probe.stderr) || "(empty)"}`)),
          healthTimeoutMs);
        probe.child.stdout!.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const i = buf.indexOf("\n");
          if (i >= 0) { clearTimeout(timer); resolveLine(buf.slice(0, i)); }
        });
        probe.exited.then((code) => {
          clearTimeout(timer);
          reject(probe.spawnError
            ? fail("stitch-runner/command-not-found",
                `cannot start ${to.id} (${argv.join(" ")}): ${probe.spawnError.message}`)
            : fail("stitch-runner/callee-exit",
                `${to.id} sidecar exited (${code}) before answering __health; stderr: ${tail(probe.stderr) || "(empty)"}`));
        });
        probe.child.stdin!.write(JSON.stringify({ fn: "__health", args: {} }) + "\n");
      });
      let msg: { result?: { ok?: boolean; exports?: string[] }; error?: string };
      try { msg = JSON.parse(line); }
      catch {
        throw fail("stitch-runner/health-protocol",
          `${to.id} sidecar answered __health with non-JSON: ${tail(line, 200)}`);
      }
      if (msg.error || !msg.result?.ok)
        throw fail("stitch-runner/health-protocol",
          `${to.id} sidecar __health failed: ${msg.error ?? line}`);
      const missing = seam.calls.filter(
        (c) => msg.result!.exports && !msg.result!.exports.includes(c));
      if (missing.length)
        throw fail("stitch-runner/missing-handler",
          `${to.id} health reports exports [${msg.result.exports!.join(", ")}], ` +
          `missing called export(s): ${missing.join(", ")}`);
    } finally {
      await killProc(probe);
      emit("teardown", { module: to.id, seam: seam.seam!, detail: "health probe stopped" });
    }
  }

  async function startCallees(): Promise<void> {
    const order = plan.manifest.startupOrder;
    const seams = [...plan.seams].sort(
      (a, b) => order.indexOf(a.to) - order.indexOf(b.to));
    for (const seam of seams) {
      const to = byId.get(seam.to)!;
      const key = `${seam.from}->${seam.to}`;
      if (!seam.seam)
        throw fail("stitch-runner/refused-seam",
          `no seam can stitch ${key}; see the loss report (allowLossy cannot run a refused seam)`);
      if (seam.seam === "in-process-ffi" || seam.seam === "wasm")
        throw fail("stitch-runner/unsupported-seam",
          `${key} via ${seam.seam} needs a built artifact loaded in-process; ` +
          `the runner executes sidecar-process/service-http seams (re-plan with prefer/allowSeams, or build the artifact and wire it by hand)`);
      if (seam.seam === "container" && !to.command?.length)
        throw fail("stitch-runner/unsupported-seam",
          `${key} via container has no container runtime wiring in the runner; ` +
          `give ${to.id} a command (runs as a plain HTTP process, no container isolation) or re-plan as service-http`);
      if (seam.seam === "container")
        limits.push(`${key}: container seam run via explicit command as a plain process — no container isolation`);
      const argv = calleeArgv(seam, to);
      commands[key] = argv;
      if (seam.seam === "sidecar-process") {
        env[seam.env] = JSON.stringify(argv);
        endpoints[key] = `sidecar:${argv.join(" ")}`;
        if (mode === "deploy")
          limits.push(`${key}: sidecar callees are client-owned — deploy health-probes and wires ${seam.env}; the serving instance spawns when the host imports the client glue`);
        await healthSidecar(seam, to, argv, processEnv(to, { SLOP_SEAM: seam.seam }));
        health.push({ module: to.id, seam: seam.seam, ok: true,
          detail: "__health ok on probe instance; serving instance spawns via client glue" });
        emit("healthy", { module: to.id, seam: seam.seam, detail: endpoints[key] });
      } else { // service-http | container(command)
        const allocated = to.command?.length ? await freePort() : 0;
        const proc = spawnProc(argv, baseDir, processEnv(to, {
          SLOP_SEAM: seam.seam, HOST: "127.0.0.1", PORT: String(allocated),
        }));
        running.push({ module: to.id, seam: seam.seam, proc });
        processes.push({ module: to.id, role: "server", pid: proc.child.pid ?? -1 });
        emit("spawn", { module: to.id, seam: seam.seam, pid: proc.child.pid,
          detail: argv.join(" ") });
        const base = await healthHttp(seam, to, proc, allocated);
        env[seam.env] = base;
        endpoints[key] = base;
        health.push({ module: to.id, seam: seam.seam, ok: true, detail: `${base}/__slop/${to.id}/__health ok` });
        emit("healthy", { module: to.id, seam: seam.seam, detail: base });
      }
    }
  }

  function validateCalls(list: StitchCall[]): { seam: PlannedSeam; call: StitchCall; args: unknown[] }[] {
    const host = hostId ? byId.get(hostId) : undefined;
    if (!host) throw fail("stitch-runner/no-host", "app has no host module");
    if (host.command?.length && list.length)
      throw fail("stitch-runner/host-command-and-calls",
        `host ${host.id} has a command (it is the app) and calls were also requested; pick one`);
    const hostLang = normalizeLang(host.lang);
    if (list.length && hostLang !== "typescript" && hostLang !== "javascript" &&
        hostLang !== "python")
      throw fail("stitch-runner/unsupported-host-lang",
        `no generated client-glue driver for host language ${hostLang} (${host.id}); ` +
        `give the host a command instead`);
    return list.map((call) => {
      const seam = plan.seams.find(
        (s) => s.from === host.id && s.to === call.module && s.calls.includes(call.fn));
      if (!seam)
        throw fail("stitch-runner/unknown-call",
          `${call.module}.${call.fn} is not a call on a host edge from ${host.id} ` +
          `(host edges: ${plan.seams.filter((s) => s.from === host.id)
            .map((s) => `${s.to}.[${s.calls.join(",")}]`).join(", ") || "none"})`);
      const exp = moduleExports(byId.get(call.module)!).find((e) => e.name === call.fn)!;
      let args: unknown[];
      if (Array.isArray(call.args)) args = call.args;
      else if (call.args && typeof call.args === "object") {
        const obj = call.args as Record<string, unknown>;
        const unknown = Object.keys(obj).filter(
          (k) => !exp.params.some((p) => p.name === k));
        if (unknown.length)
          throw fail("stitch-runner/invalid-call-args",
            `${call.module}.${call.fn}: unknown arg(s) ${unknown.join(", ")} ` +
            `(params: ${exp.params.map((p) => p.name).join(", ") || "none"})`);
        const missing = exp.params.filter((p) => !(p.name in obj));
        if (missing.length)
          throw fail("stitch-runner/invalid-call-args",
            `${call.module}.${call.fn}: missing arg(s) ${missing.map((p) => p.name).join(", ")}`);
        args = exp.params.map((p) => obj[p.name]);
      } else if (call.args === undefined) args = [];
      else args = [call.args];
      if (args.length !== exp.params.length)
        throw fail("stitch-runner/invalid-call-args",
          `${call.module}.${call.fn} takes ${exp.params.length} arg(s) ` +
          `(${exp.params.map((p) => p.name).join(", ") || "none"}), got ${args.length}`);
      return { seam, call, args };
    });
  }

  async function runCalls(list: StitchCall[]): Promise<void> {
    const validated = validateCalls(list);
    if (!validated.length) return;
    const host = byId.get(hostId!)!;
    const hostLang = normalizeLang(host.lang);
    const hostSeams = [...new Map(validated.map((v) => [
      `${v.seam.from}->${v.seam.to}`, v.seam])).values()];
    const embedded = validated.map((v) => ({
      i: hostSeams.indexOf(v.seam), call: `${v.call.module}.${v.call.fn}`,
      module: v.call.module, fn: v.call.fn, args: v.args,
    }));
    let driverRel: string, driverArgv: string[];
    if (hostLang === "python") {
      driverRel = `host/${host.id}.driver.py`;
      const clients = hostSeams.map((s) =>
        join(outDir, s.glueFiles.find((f) => f.includes(".client."))!));
      const code =
        `# slop stitch host driver (generated): calls via generated client glue.\n` +
        `import importlib.util, json, sys\n\n` +
        `def _load(name, path):\n    spec = importlib.util.spec_from_file_location(name, path)\n` +
        `    mod = importlib.util.module_from_spec(spec)\n    spec.loader.exec_module(mod)\n    return mod\n\n` +
        `clients = [_load("slop_client_%d" % i, p) for i, p in enumerate(${JSON.stringify(clients)})]\n` +
        `print(json.dumps({"meta": {"sidecarPids": {${hostSeams.map((s, i) =>
          `${JSON.stringify(s.to)}: getattr(clients[${i}], "__slop_sidecar_pid", None)`).join(", ")}}}}), flush=True)\n` +
        `calls = json.loads(${JSON.stringify(JSON.stringify(embedded))})\nfailed = False\n` +
        `for c in calls:\n    try:\n        result = getattr(clients[c["i"]], c["fn"])(*c["args"])\n` +
        `        print(json.dumps({"call": c["call"], "ok": True, "result": result}), flush=True)\n` +
        `    except Exception as e:  # noqa: BLE001 - reported to the runner\n` +
        `        failed = True\n        print(json.dumps({"call": c["call"], "ok": False, "error": str(e)}), flush=True)\n` +
        `for client in clients:\n    close = getattr(client, "__slop_close", None)\n    if close:\n        close()\n` +
        `sys.exit(3 if failed else 0)\n`;
      mkdirSync(join(outDir, "host"), { recursive: true });
      writeFileSync(join(outDir, driverRel), code);
      driverArgv = [python, join(outDir, driverRel)];
    } else {
      driverRel = `host/${host.id}.driver.ts`;
      const imports = hostSeams.map((s, i) =>
        `import * as c${i} from "../${s.glueFiles.find((f) => f.includes(".client."))!}";`).join("\n");
      const code =
        `// slop stitch host driver (generated): calls via generated client glue.\n${imports}\n` +
        `const clients: any[] = [${hostSeams.map((_, i) => `c${i}`).join(", ")}];\n` +
        `console.log(JSON.stringify({ meta: { sidecarPids: { ${hostSeams.map((s, i) =>
          `${JSON.stringify(s.to)}: (c${i} as any).__slopSidecarPid ?? null`).join(", ")} } } }));\n` +
        `const calls = ${JSON.stringify(embedded)};\nlet failed = false;\n` +
        `for (const c of calls) {\n  try {\n    const result = await clients[c.i][c.fn](...c.args);\n` +
        `    console.log(JSON.stringify({ call: c.call, ok: true, result: result ?? null }));\n` +
        `  } catch (e) {\n    failed = true;\n` +
        `    console.log(JSON.stringify({ call: c.call, ok: false, error: e instanceof Error ? e.message : String(e) }));\n  }\n}\n` +
        `for (const client of clients) if (typeof client.__slopClose === "function") await client.__slopClose();\n` +
        `process.exitCode = failed ? 3 : 0;\n`;
      mkdirSync(join(outDir, "host"), { recursive: true });
      writeFileSync(join(outDir, driverRel), code);
      driverArgv = [bun, join(outDir, driverRel)];
    }
    if (!written.includes(driverRel)) written.push(driverRel);
    emit("spawn", { module: host.id, detail: `host driver: ${driverArgv.join(" ")}` });
    const proc = spawnProc(driverArgv, baseDir, processEnv(host));
    processes.push({ module: host.id, role: "host-driver", pid: proc.child.pid ?? -1 });
    const timedOut = await Promise.race([
      proc.exited.then(() => false),
      sleep(timeoutMs).then(() => true),
    ]);
    if (timedOut) {
      await killProc(proc, 500);
      throw fail("stitch-runner/timeout",
        `host calls did not finish within ${timeoutMs}ms; stderr: ${tail(proc.stderr) || "(empty)"}`);
    }
    if (proc.spawnError)
      throw fail("stitch-runner/command-not-found",
        `cannot start host driver (${driverArgv.join(" ")}): ${proc.spawnError.message}`);
    // Exit can be observed before the last stdout chunks are delivered
    // (Bun's node:child_process compat); drain until every call line
    // has arrived or a bounded grace expires.
    for (const deadline = Date.now() + 2000; Date.now() < deadline;) {
      const seen = proc.stdout.split("\n")
        .filter((l) => l.includes('"call"')).length;
      if (seen >= validated.length) break;
      await sleep(25);
    }
    for (const line of proc.stdout.split("\n")) {
      if (!line.trim()) continue;
      let msg: { meta?: { sidecarPids?: Record<string, number | null> } } &
        Partial<StitchCallResult>;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.meta?.sidecarPids) {
        for (const [mod, pid] of Object.entries(msg.meta.sidecarPids))
          if (typeof pid === "number")
            processes.push({ module: mod, role: "sidecar", pid });
      } else if (msg.call)
        calls.push({ call: msg.call, module: msg.call.split(".")[0]!,
          fn: msg.call.split(".").slice(1).join("."), ok: !!msg.ok,
          ...(msg.ok ? { result: msg.result } : { error: msg.error }) });
    }
    for (const c of calls)
      emit("call", { module: c.module, detail: `${c.call} ${c.ok ? "ok" : `failed: ${c.error}`}` });
    const failedCall = calls.find((c) => !c.ok);
    if (failedCall)
      throw fail("stitch-runner/call-failed",
        `${failedCall.call} failed: ${failedCall.error}` +
        (proc.stderr.trim() ? `; host stderr: ${tail(proc.stderr)}` : ""));
    if (calls.length !== validated.length || proc.exitCode !== 0)
      throw fail("stitch-runner/host-exit",
        `host driver exited (${proc.exitCode}) with ${calls.length}/${validated.length} call result(s); ` +
        `stderr: ${tail(proc.stderr) || "(empty)"}; stdout: ${tail(proc.stdout) || "(empty)"}`);
  }

  async function stop(): Promise<StitchRunResult> {
    if (stopped) return result();
    stopped = true;
    if (hostProc && hostProc.exitCode === undefined) {
      emit("teardown", { module: hostId, detail: "stopping host command" });
      await killProc(hostProc);
    }
    for (const { module, seam, proc } of [...running].reverse()) {
      emit("teardown", { module, seam, pid: proc.child.pid, detail: "stopping server" });
      await killProc(proc);
    }
    running.length = 0;
    writeRunJson();
    return result();
  }

  async function start(): Promise<StitchRunHandle> {
    try {
      writeArtifacts();
      if (plan.refused && !opts.allowLossy)
        throw fail("stitch-runner/refused-plan",
          `stitch plan for "${app.name}" is refused (T2): ` +
          plan.report.entries.filter((e) => e.tier === "T2")
            .map((e) => `${e.construct}: ${e.message}`).join(" · "));
      await startCallees();
      const host = hostId ? byId.get(hostId) : undefined;
      if (host?.command?.length) {
        hostProc = spawnProc(host.command, baseDir, processEnv(host));
        processes.push({ module: host.id, role: "host", pid: hostProc.child.pid ?? -1 });
        emit("spawn", { module: host.id, pid: hostProc.child.pid,
          detail: `host command: ${host.command.join(" ")}` });
        // A host that dies instantly / cannot start is a startup failure.
        await sleep(50);
        if (hostProc.spawnError)
          throw fail("stitch-runner/command-not-found",
            `cannot start host ${host.id} (${host.command.join(" ")}): ${hostProc.spawnError.message}`);
      }
      writeRunJson();
      emit("healthy", { detail: `${mode}: all callees healthy, env wired` });
      return {
        result: result(),
        waitHost: async () => hostProc ? hostProc.exited : undefined,
        stop,
      };
    } catch (e) {
      const err = e instanceof StitchRunError ? e
        : fail("stitch-runner/internal", `stitch runner failed: ${(e as Error).message}`);
      emit("error", { detail: `${err.code}: ${err.message}` });
      await stop().catch(() => undefined);
      writeRunJson({ error: { code: err.code, message: err.message } });
      err.result = result();
      throw err;
    }
  }

  return { plan, start, stop, runCalls, validateCalls, result, fail, emit, writeArtifacts, writeRunJson,
    hostProc: () => hostProc, timeoutMs };
}

/** Start a stitched app and keep it running (deploy mode): callees
 *  health-checked, seam env wired, host command (if any) spawned.
 *  The caller owns teardown via handle.stop(). */
export async function startStitch(
  app: StitchApp, opts: StitchRunOptions & { mode?: "run" | "deploy" },
): Promise<StitchRunHandle> {
  return createRunner(app, opts, opts.mode ?? "deploy").start();
}

/** Deploy mode: same as startStitch with mode "deploy". */
export async function deployStitch(
  app: StitchApp, opts: StitchRunOptions,
): Promise<StitchRunHandle> {
  return startStitch(app, { ...opts, mode: "deploy" });
}

/**
 * Run a stitched app end-to-end and tear it down: write glue +
 * manifest + handlers to opts.outDir, start callees callee-first with
 * health checks, then either wait for the host command to exit or
 * perform `calls` through the generated client glue, then stop
 * everything in reverse order. Throws StitchRunError (named code,
 * partial result + loss report attached) on any failure; teardown
 * runs either way.
 */
export async function runStitch(
  app: StitchApp,
  opts: StitchRunOptions & { calls?: StitchCall[] },
): Promise<StitchRunResult> {
  const runner = createRunner(app, opts, "run");
  const list = opts.calls ?? [];
  runner.validateCalls(list); // named errors before anything spawns
  const handle = await runner.start();
  try {
    const hostProc = runner.hostProc();
    if (hostProc) {
      const timedOut = await Promise.race([
        hostProc.exited.then(() => false),
        sleep(runner.timeoutMs).then(() => true),
      ]);
      if (timedOut)
        throw runner.fail("stitch-runner/timeout",
          `host command did not exit within ${runner.timeoutMs}ms; stderr: ${tail(hostProc.stderr) || "(empty)"}`);
      if (hostProc.exitCode !== 0)
        throw runner.fail("stitch-runner/host-exit",
          `host command exited (${hostProc.exitCode}); stdout: ${tail(hostProc.stdout) || "(empty)"}; stderr: ${tail(hostProc.stderr) || "(empty)"}`);
      runner.emit("call", { detail: "host command exited 0" });
    } else {
      await runner.runCalls(list);
    }
  } catch (e) {
    await handle.stop().catch(() => undefined);
    if (e instanceof StitchRunError) { e.result = runner.result(); throw e; }
    throw runner.fail("stitch-runner/internal",
      `stitch runner failed: ${(e as Error).message}`);
  }
  return handle.stop();
}

/** Write the deployment artifacts (manifest, report, glue, handler
 *  files, run.json) without starting anything. A refused plan still
 *  writes its manifest/report as evidence; check plan.refused. */
export function writeStitchDeployment(
  app: StitchApp, opts: StitchRunOptions,
): { plan: StitchPlan; written: string[]; outDir: string; result: StitchRunResult } {
  const runner = createRunner(app, opts, "deploy");
  runner.writeArtifacts();
  runner.writeRunJson();
  const result = runner.result();
  return { plan: runner.plan, written: result.written, outDir: result.outDir, result };
}
