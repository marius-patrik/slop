// Chain presets round 2: Vyper, Fe, Noir, Cadence. Computational subset
// lifts to IR; chain context (msg/block/storage/events/transfers/resources/
// circuit constraints) is T1-bridged or T2-refused by name, never silent.
// See .agents/PRD.md §6.
import type {ViewDecl as Decl, ViewExpr as Expr, ViewModule as Module, ViewParam as Param, ViewStmt as Stmt, ViewType as Type} from "../ir";
import {T} from "../ir";
import { Losses } from "../loss";
import { definePreset, type Semantics } from "../preset";
import {
  BraceParser, indent, makeExpr, makeOnce, makeStmts, nativeDecl,
  parseExprStr, runScans, scanEmit, splitTop, stripComments, takeBraced,
  trim, typeStr, walk, type LiftCfg, type Once,
} from "./megacook-shared";

const SEM = {
  // Vyper/Fe: checked arithmetic, revert on overflow; no float, no null.
  evm: { intOverflow: "panic", division: "trunc", truthiness: "strict-bool", null: "none", string: "bytes", async: "none", memory: "manual" },
  // Noir: field arithmetic wraps mod p; assert = circuit constraint.
  noir: { intOverflow: "wrap", division: "trunc", truthiness: "strict-bool", null: "none", string: "bytes", async: "none", memory: "manual" },
  // Cadence: checked Int (arbitrary precision), resources are linear.
  cadence: { intOverflow: "bigint", division: "trunc", truthiness: "strict-bool", null: "option", string: "utf8", async: "none", memory: "rc" },
} satisfies Record<string, Semantics>;

const WIDTHS = new Set([
  "uint8", "uint16", "uint32", "uint64", "uint128", "uint256",
  "int8", "int16", "int32", "int64", "int128", "int256",
  "u1", "u8", "u16", "u32", "u64", "u128", "u256",
  "i8", "i16", "i32", "i64", "i128", "i256",
  "UInt8", "UInt16", "UInt32", "UInt64", "UInt128", "UInt256",
  "Int8", "Int16", "Int32", "Int64", "Int128", "Int256",
  "Word8", "Word16", "Word32", "Word64", "Word128", "Word256",
]);
function chainTypes(int: string[], extra: Record<string, Type> = {}): Record<string, Type> {
  const out: Record<string, Type> = { bool: T.bool, Bool: T.bool, ...extra };
  for (const n of int) out[n] = T.int;
  return out;
}
/** `x: T, y: U` field list (Fe/Noir struct bodies). */
function colonFields(body: string, cfg: LiftCfg, losses: Losses) {
  return splitTop(body, ",").map(trim).filter(Boolean).map((f) => {
    const m = f.replace(/^(pub|access\([^)]*\))\s+/, "").match(/^([A-Za-z_][\w]*)\s*:\s*(.+)$/);
    if (!m) return { name: f };
    const bp = new BraceParser(m[2]!, cfg, losses);
    return { name: m[1]!, type: bp.type() };
  });
}
function printScan(module: Module, lang: string, once: Once): void {
  walk(module, (o) => {
    if (o.kind === "call" && (o.callee as Expr).kind === "name" &&
        (o.callee as { name: string }).name === "print")
      once("T2", `${lang}/print`, "no print/console in target subset");
  });
}

// ================================================================ Vyper ====
const VYPER_CFG: LiftCfg = {
  lang: "vyper",
  types: chainTypes([...WIDTHS, "uint256", "decimal"], {
    address: T.named("address"), String: T.string, Bytes: T.named("bytes"),
    decimal: T.float,
  }),
  widthWords: WIDTHS,
  keywords: {
    True: { kind: "bool", value: true }, False: { kind: "bool", value: false },
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
  },
};
function vyperType(src: string, losses: Losses, once: Once): Type {
  const t = trim(src);
  const sized = t.match(/^(String|Bytes|DynArray)\s*\[/);
  if (sized) {
    once("T1", "vyper/sized-type", `${sized[1]}[n] lifted without size bound`);
    return sized[1] === "String" ? T.string : T.named("bytes");
  }
  if (t === "decimal") once("T1", "vyper/decimal", "decimal (fixed point) lifted as float");
  if (t === "address") once("T1", "vyper/address", "address lifted as named type; checksum/ABI not in IR");
  const bp = new BraceParser(t, VYPER_CFG, losses);
  return bp.type();
}
function liftVyper(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  runScans(source, [
    [/\bmsg\.(sender|value|gas)\b/, "T2", "vyper/msg", "msg context (sender/value) has no IR equivalent"],
    [/\bblock\.(timestamp|number|coinbase|gaslimit)\b/, "T2", "vyper/block", "block context has no IR equivalent"],
    [/\btx\.origin\b/, "T2", "vyper/tx-origin", "tx.origin has no IR equivalent"],
    [/\b(send|raw_call|raw_create|create_from_blueprint|create_minimal_proxy_to)\s*\(/, "T2", "vyper/call", "external call/value transfer has no IR equivalent"],
    [/\bselfdestruct\s*\(/, "T2", "vyper/selfdestruct", "selfdestruct has no IR equivalent"],
    [/^\s*log\s+\w/m, "T2", "vyper/log", "event log emission (ABI surface) has no IR equivalent"],
    [/^\s*event\s+\w/m, "T2", "vyper/event", "event declaration (ABI surface) has no IR equivalent"],
    [/^\s*interface\s+\w/m, "T2", "vyper/interface", "interface declaration has no IR equivalent"],
    [/\bassert\b/, "T2", "vyper/assert", "assert reverts the transaction; rollback semantics not in IR"],
    [/@payable\b/, "T1", "vyper/payable", "@payable dropped; ether acceptance not in IR"],
    [/@(external|internal|view|pure)\b/, "T1", "vyper/decorator", "visibility/mutability decorator dropped; ABI surface not in IR"],
    [/\bself\.\w+/, "T1", "vyper/storage-access", "self.<storage> lifted as member access; storage layout/gas not in IR"],
    [/\bempty\s*\(/, "T1", "vyper/empty", "empty() preserved as call"],
    [/\bconvert\s*\(/, "T1", "vyper/convert", "convert() preserved as call; conversion rules not in IR"],
  ], once);
  const lines = source.split("\n");
  const decls: Decl[] = [];
  const indentOf = (l: string) => l.length - l.trimStart().length;
  const expr = (s: string) => parseExprStr(s, VYPER_CFG, losses);
  // statement block parser (indentation)
  const parseBlock = (start: number, base: number): [Stmt[], number] => {
    const out: Stmt[] = [];
    let i = start;
    while (i < lines.length) {
      const raw = lines[i]!;
      const t = trim(raw.replace(/\s+#.*$/, ""));
      if (!t) { i++; continue; }
      if (indentOf(raw) < base) break;
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^if\s+(.+):$/)) || (m = t.match(/^elif\s+(.+):$/))) {
        const cond = expr(m[1]!);
        const [then, j] = parseBlock(i + 1, indentOf(raw) + 1);
        let els: Stmt[] | undefined; let k = j;
        while (k < lines.length && !trim(lines[k]!)) k++;
        if (k < lines.length && indentOf(lines[k]!) === indentOf(raw) &&
            /^(elif|else)\b/.test(trim(lines[k]!))) {
          if (/^else\s*:/.test(trim(lines[k]!))) {
            const [e, j2] = parseBlock(k + 1, indentOf(raw) + 1);
            els = e; k = j2;
          } else {
            const [e, j2] = parseBlock(k, indentOf(raw));
            els = e; k = j2;
          }
        }
        out.push({ kind: "if", cond, then, else: els });
        i = k; continue;
      }
      if ((m = t.match(/^while\s+(.+):$/))) {
        const [body, j] = parseBlock(i + 1, indentOf(raw) + 1);
        out.push({ kind: "while", cond: expr(m[1]!), body });
        i = j; continue;
      }
      if ((m = t.match(/^for\s+([A-Za-z_][\w]*)\s+in\s+range\((.*)\):$/))) {
        const args = splitTop(m[2]!, ",").map((a) => expr(trim(a)));
        const [body, j] = parseBlock(i + 1, indentOf(raw) + 1);
        out.push({ kind: "forRange", name: m[1]!,
          from: args.length > 1 ? args[0]! : { kind: "int", value: 0 },
          to: args.length > 1 ? args[1]! : args[0]!, body });
        i = j; continue;
      }
      if ((m = t.match(/^for\s+([A-Za-z_][\w]*)\s+in\s+(.+):$/))) {
        const [body, j] = parseBlock(i + 1, indentOf(raw) + 1);
        out.push({ kind: "forEach", name: m[1]!, iter: expr(m[2]!), body });
        i = j; continue;
      }
      if ((m = t.match(/^return(?:\s+(.+))?$/))) {
        out.push({ kind: "return", value: m[1] ? expr(m[1]) : undefined });
        i++; continue;
      }
      if (t === "break") { out.push({ kind: "break" }); i++; continue; }
      if (t === "continue") { out.push({ kind: "continue" }); i++; continue; }
      if ((m = t.match(/^([A-Za-z_][\w]*)\s*:\s*([^=]+?)\s*=\s*(.+)$/))) {
        out.push({ kind: "let", name: m[1]!, type: vyperType(m[2]!, losses, once),
          mutable: true, init: expr(m[3]!) });
        i++; continue;
      }
      if ((m = t.match(/^(.+?)\s*(\+=|-=|\*=|\/=|%=|=)\s*(.+)$/)) &&
          !/[=!<>]=/.test(m[2]!)) {
        out.push({ kind: "assign", target: expr(m[1]!), op: m[2]!, value: expr(m[3]!) });
        i++; continue;
      }
      out.push({ kind: "expr", expr: expr(t) });
      i++;
    }
    return [out, i];
  };
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i]!;
    const t = trim(raw);
    if (!t) { i++; continue; }
    let m: RegExpMatchArray | null;
    if (t.startsWith("#")) {
      decls.push({ kind: "comment", text: t.replace(/^#+\s?/, "") });
      i++; continue;
    }
    if (t.startsWith("@")) { i++; continue; } // decorator, scanned above
    if ((m = t.match(/^from\s+([\w.]+)\s+import\s+(\w+)$/)) ||
        (m = t.match(/^import\s+([\w.]+)$/))) {
      decls.push({ kind: "import", source: m[2] ?? m[1]! });
      once("T1", "vyper/import", "import lifted by name; interface binding not in IR");
      i++; continue;
    }
    if ((m = t.match(/^struct\s+([A-Za-z_][\w]*)\s*:$/))) {
      const fields: { name: string; type?: Type }[] = [];
      i++;
      while (i < lines.length && (indentOf(lines[i]!) > 0 || !trim(lines[i]!))) {
        const fm = trim(lines[i]!).match(/^([A-Za-z_][\w]*)\s*:\s*(.+)$/);
        if (fm) fields.push({ name: fm[1]!, type: vyperType(fm[2]!, losses, once) });
        i++;
      }
      decls.push({ kind: "struct", name: m[1]!, fields, exported: true });
      continue;
    }
    if ((m = t.match(/^enum\s+([A-Za-z_][\w]*)\s*:$/))) {
      const variants: string[] = [];
      i++;
      while (i < lines.length && (indentOf(lines[i]!) > 0 || !trim(lines[i]!))) {
        const v = trim(lines[i]!);
        if (/^[A-Za-z_][\w]*$/.test(v)) variants.push(v);
        i++;
      }
      decls.push({ kind: "enum", name: m[1]!, variants, exported: true });
      continue;
    }
    if ((m = t.match(/^([A-Za-z_][\w]*)\s*:\s*constant\(([^)]+)\)\s*=\s*(.+)$/))) {
      decls.push({ kind: "const", name: m[1]!, type: vyperType(m[2]!, losses, once),
        value: expr(m[3]!), exported: true });
      i++; continue;
    }
    if ((m = t.match(/^def\s+([A-Za-z_][\w]*)\s*\(([^)]*)\)\s*(?:->\s*([^:]+?))?\s*:$/))) {
      const params: Param[] = trim(m[2]!) ? splitTop(m[2]!, ",").map((p) => {
        const pm = trim(p).match(/^([A-Za-z_][\w]*)\s*:\s*(.+)$/);
        return pm ? { name: pm[1]!, type: vyperType(pm[2]!, losses, once) }
          : { name: trim(p) };
      }) : [];
      const [body, j] = parseBlock(i + 1, indentOf(raw) + 1);
      decls.push({ kind: "fn", name: m[1]!, params, exported: true,
        ret: m[3] ? vyperType(m[3], losses, once) : T.void, body });
      i = j; continue;
    }
    if ((m = t.match(/^([A-Za-z_][\w]*)\s*:\s*(.+)$/)) && indentOf(raw) === 0) {
      // storage variable
      once("T1", "vyper/storage", `storage variable ${m[1]} lifted as const; persistence/layout not in IR`);
      decls.push({ kind: "const", name: m[1]!, type: vyperType(m[2]!, losses, once),
        value: { kind: "int", value: 0 }, exported: true });
      i++; continue;
    }
    if (/^(event|interface)\s+\w+\s*:$/.test(t)) {
      const start = i;
      i++;
      while (i < lines.length && (indentOf(lines[i]!) > 0 || !trim(lines[i]!))) i++;
      decls.push(nativeDecl(losses, "vyper", t.split(/\s+/)[0]!,
        lines.slice(start, i).join("\n"), `${t.split(/\s+/)[0]} declaration has no IR equivalent`));
      continue;
    }
    decls.push(nativeDecl(losses, "vyper", "decl", t, "unrecognised Vyper declaration"));
    i++;
  }
  return { module: { decls }, losses };
}
function emitVyper(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "vyper", string: true, float: false, map: false,
    widthNote: "IR int emitted as uint256; width/signedness not in IR" }, losses);
  printScan(module, "vyper", once);
  const ty = (t?: Type) => typeStr(t, {
    int: "uint256", float: "decimal", bool: "bool", void: "uint256",
    string: "String[100]", any: "uint256",
    arrayOf: (of) => `DynArray[${of}, 100]`, optionOf: (of) => of,
    mapOf: (k, v) => `HashMap[${k}, ${v}]`,
  });
  const expr = makeExpr({ trueLit: "True", falseLit: "False", nullLit: "empty(uint256)" });
  const stmts = (ss: Stmt[]): string => ss.map((s) => {
    switch (s.kind) {
      case "let": return `${s.name}: ${ty(s.type)} = ${s.init ? expr(s.init) : "empty(uint256)"}`;
      case "assign": return `${expr(s.target)} ${s.op} ${expr(s.value)}`;
      case "return": return s.value ? `return ${expr(s.value)}` : "return";
      case "expr": return expr(s.expr);
      case "if": {
        let out = `if ${expr(s.cond)}:\n${indent(stmts(s.then))}`;
        if (s.else?.length === 1 && s.else[0]!.kind === "if") {
          const inner = stmts(s.else);
          out += `\nel${inner.slice(0)}`.replace("\nelif", "\nelif");
          // stmts(if) starts with "if"; turn into elif
          out = `if ${expr(s.cond)}:\n${indent(stmts(s.then))}\nel${inner}`;
        } else if (s.else) out += `\nelse:\n${indent(stmts(s.else))}`;
        return out;
      }
      case "while": return `while ${expr(s.cond)}:\n${indent(stmts(s.body))}`;
      case "forRange":
        return `for ${s.name} in range(${expr(s.from)}, ${s.inclusive
          ? `(${expr(s.to)} + 1)` : expr(s.to)}):\n${indent(stmts(s.body))}`;
      case "forEach": return `for ${s.name} in ${expr(s.iter)}:\n${indent(stmts(s.body))}`;
      case "forC": {
        once("T1", "vyper/for-c", "C-style for emitted as while; Vyper loops must be bounded");
        return [s.init ? stmts([s.init]) : "",
          `while ${s.cond ? expr(s.cond) : "True"}:\n${indent(
            stmts([...s.body, ...(s.step ? [s.step] : [])]))}`].filter(Boolean).join("\n");
      }
      case "break": return "break";
      case "continue": return "continue";
      case "comment": return `# ${s.text}`;
      case "native":
        return s.lang === "vyper" ? s.source : `# slop T2 native ${s.lang}: ${s.source}`;
    }
  }).join("\n");
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`import ${d.source}`); break;
      case "comment": out.push(`# ${d.text}`); break;
      case "const":
        out.push(`${d.name}: constant(${ty(d.type)}) = ${expr(d.value)}`); break;
      case "struct":
        out.push(`struct ${d.name}:\n${d.fields.map((f) =>
          `    ${f.name}: ${ty(f.type)}`).join("\n")}`); break;
      case "enum":
        out.push(`enum ${d.name}:\n${d.variants.map((v) => `    ${v}`).join("\n")}`); break;
      case "alias":
        once("T2", "vyper/alias", "type alias has no Vyper equivalent");
        out.push(`# alias ${d.name} = ${ty(d.type)}`); break;
      case "native":
        out.push(d.lang === "vyper" ? d.source : `# slop T2 native ${d.lang}: ${d.source}`);
        break;
      case "doc": once("T2", "vyper/doc", "doc decl has no Vyper equivalent"); break;
      case "fn": {
        once("T1", "vyper/decorator", "fn emitted @external; visibility/mutability not in IR");
        const ret = d.ret && d.ret.kind !== "void" ? ` -> ${ty(d.ret)}` : "";
        out.push(`@external\ndef ${d.name}(${d.params.map((p) =>
          `${p.name}: ${ty(p.type)}`).join(", ")})${ret}:\n${indent(stmts(d.body) || "pass")}`);
        break;
      }
    }
  }
  return { code: out.join("\n\n") + "\n", losses };
}
export const vyper = definePreset({
  schema: "slop.preset/1", id: "lang/vyper", name: "Vyper", extensions: ["vy"],
  semantics: SEM.evm, lift: liftVyper, emit: emitVyper,
});

// =================================================================== Fe ====
const FE_CFG: LiftCfg = {
  lang: "fe",
  types: chainTypes([...WIDTHS], { address: T.named("address") }),
  widthWords: WIDTHS, tailReturn: true,
  stmtHook: (bp) => {
    if (!bp.p.is("emit")) return null;
    bp.p.next();
    const inner = bp.expr();
    bp.p.match(";");
    return [{ kind: "expr", expr: { kind: "call",
      callee: { kind: "name", name: "emit" }, args: [inner] } }];
  },
};
function liftFe(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  runScans(source, [
    [/\bemit\s+\w+\s*\(/, "T2", "fe/event-emit", "event emission (log/ABI surface) has no IR equivalent"],
    [/^\s*(pub\s+)?event\s+\w/m, "T2", "fe/event", "event declaration (ABI surface) has no IR equivalent"],
    [/\b(msg_sender|msg_value|block_timestamp|block_number|tx_origin)\b/, "T2", "fe/context", "chain context (msg/block) has no IR equivalent"],
    [/\brevert\b/, "T2", "fe/revert", "revert rolls back chain state; no IR equivalent"],
    [/\bself\.\w+/, "T1", "fe/storage-access", "self.<storage> lifted as member access; storage layout/gas not in IR"],
    [/\baddress\b/, "T1", "fe/address", "address lifted as named type; ABI not in IR"],
  ], once);
  let src = stripComments(source, ["//"], [["/*", "*/"]]);
  const decls: Decl[] = [];
  const contractM = src.match(/\bcontract\s+([A-Za-z_][\w]*)\s*\{/);
  if (contractM) {
    const [body] = takeBraced(src.slice(contractM.index! + contractM[0].length - 1));
    once("T1", "fe/contract", `contract ${contractM[1]} flattened; ABI/storage layout not in IR`);
    src = body;
  }
  let rest = src;
  while (trim(rest).length) {
    rest = trim(rest);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^use\s+([\w:]+)\s*;/))) {
      decls.push({ kind: "import", source: m[1]!.split("::").pop()! });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^(?:pub\s+)?struct\s+([A-Za-z_][\w]*)\s*\{/))) {
      const [body, after] = takeBraced(rest.slice(m[0].length - 1));
      decls.push({ kind: "struct", name: m[1]!, exported: true,
        fields: colonFields(body, FE_CFG, losses) });
      rest = after; continue;
    }
    if ((m = rest.match(/^(?:pub\s+)?enum\s+([A-Za-z_][\w]*)\s*\{/))) {
      const [body, after] = takeBraced(rest.slice(m[0].length - 1));
      const variants = splitTop(body, ",").map(trim).filter(Boolean).map((v) => {
        const vm = v.match(/^([A-Za-z_][\w]*)/);
        if (v.includes("(") || v.includes("="))
          once("T2", "fe/enum-payload", "enum variant payload/discriminant has no IR equivalent");
        return vm ? vm[1]! : v;
      });
      decls.push({ kind: "enum", name: m[1]!, variants, exported: true });
      rest = after; continue;
    }
    if ((m = rest.match(/^(?:pub\s+)?const\s+([A-Za-z_][\w]*)\s*:\s*([^=;]+?)\s*=\s*([^;]+);/))) {
      const bp = new BraceParser(m[2]!, FE_CFG, losses);
      decls.push({ kind: "const", name: m[1]!, type: bp.type(), exported: true,
        value: parseExprStr(m[3]!, FE_CFG, losses) });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^(?:pub\s+)?fn\s+([A-Za-z_][\w]*)\s*\(/))) {
      const sub = rest.slice(m[0].length - 1);
      const bp = new BraceParser(sub, FE_CFG, losses);
      const params = bp.params("colon").filter((p) => p.name !== "self");
      let ret: Type = T.void;
      if (bp.p.match("->")) ret = bp.type();
      const body = bp.block();
      decls.push({ kind: "fn", name: m[1]!, params, ret, exported: true, body });
      rest = sub.slice(tokenEnd(sub, bp));
      continue;
    }
    if ((m = rest.match(/^(?:pub\s+)?event\s+([A-Za-z_][\w]*)\s*\{/))) {
      const [, after] = takeBraced(rest.slice(m[0].length - 1));
      decls.push(nativeDecl(losses, "fe", "event", `event ${m[1]}`,
        "event declaration has no IR equivalent"));
      rest = after; continue;
    }
    if ((m = rest.match(/^([A-Za-z_][\w]*)\s*:\s*([^;,{]+?)\s*;/))) {
      // contract storage field
      once("T1", "fe/storage", `storage field ${m[1]} lifted as const; persistence/layout not in IR`);
      const bp = new BraceParser(m[2]!, FE_CFG, losses);
      decls.push({ kind: "const", name: m[1]!, type: bp.type(), exported: true,
        value: { kind: "int", value: 0 } });
      rest = rest.slice(m[0].length); continue;
    }
    const nl = rest.indexOf("\n");
    const chunk = nl >= 0 ? rest.slice(0, nl) : rest;
    if (trim(chunk)) decls.push(nativeDecl(losses, "fe", "decl", chunk,
      "unrecognised Fe declaration"));
    rest = nl >= 0 ? rest.slice(nl + 1) : "";
  }
  return { module: { decls }, losses };
}
/** Char offset consumed by a BraceParser over `src` (token pos -> offset). */
function tokenEnd(src: string, bp: BraceParser): number {
  const tok = bp.p.peek();
  return tok.span.start;
}
function emitFe(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "fe", string: false, float: false, map: false,
    widthNote: "IR int emitted as u256; width/signedness not in IR" }, losses);
  printScan(module, "fe", once);
  const ty = (t?: Type) => typeStr(t, {
    int: "u256", float: "u256", bool: "bool", void: "u256", string: "String",
    any: "u256", arrayOf: (of) => `Array<${of}, 4>`, optionOf: (of) => `Option<${of}>`,
    mapOf: (k, v) => `Map<${k}, ${v}>`,
  });
  const expr = makeExpr({});
  const stmts = makeStmts({
    expr, type: ty,
    letDecl: (s) => `${s.mutable ? "let mut" : "let"} ${s.name}: ${ty(s.type)}${s.init ? ` = ${expr(s.init)}` : ""};`,
    ifStmt: (cond, then, els) =>
      `if ${cond} {\n${indent(then)}\n}${els !== undefined ? ` else {\n${indent(els)}\n}` : ""}`,
    whileStmt: (cond, body) => `while ${cond} {\n${indent(body)}\n}`,
    forRange: (s, body) =>
      `for ${s.name} in ${expr(s.from)}..${s.inclusive ? "=" : ""}${expr(s.to)} {\n${indent(body)}\n}`,
    forEach: (s, body) => `for ${s.name} in ${expr(s.iter)} {\n${indent(body)}\n}`,
  });
  const inner: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": inner.push(`use std::${d.source};`); break;
      case "comment": inner.push(`// ${d.text}`); break;
      case "const": inner.push(`const ${d.name}: ${ty(d.type)} = ${expr(d.value)};`); break;
      case "struct":
        inner.push(`struct ${d.name} {\n${d.fields.map((f) =>
          `    ${f.name}: ${ty(f.type)}`).join(",\n")}\n}`); break;
      case "enum":
        inner.push(`enum ${d.name} {\n${d.variants.map((v) => `    ${v}`).join(",\n")}\n}`);
        break;
      case "alias":
        once("T2", "fe/alias", "type alias has no Fe equivalent");
        inner.push(`// alias ${d.name} = ${ty(d.type)}`); break;
      case "native":
        inner.push(d.lang === "fe" ? d.source : `// slop T2 native ${d.lang}: ${d.source}`);
        break;
      case "doc": once("T2", "fe/doc", "doc decl has no Fe equivalent"); break;
      case "fn": {
        const ret = d.ret && d.ret.kind !== "void" ? ` -> ${ty(d.ret)}` : "";
        inner.push(`pub fn ${d.name}(${d.params.map((p) =>
          `${p.name}: ${ty(p.type)}`).join(", ")})${ret} {\n${indent(stmts(d.body))}\n}`);
        break;
      }
    }
  }
  once("T1", "fe/contract", "decls emitted inside contract Slop; ABI/storage layout not in IR");
  return { code: `contract Slop {\n${indent(inner.join("\n\n"))}\n}\n`, losses };
}
export const fe = definePreset({
  schema: "slop.preset/1", id: "lang/fe", name: "Fe", extensions: ["fe"],
  semantics: SEM.evm, lift: liftFe, emit: emitFe,
});

// ================================================================ Noir ====
const NOIR_CFG: LiftCfg = {
  lang: "noir",
  types: chainTypes([...WIDTHS, "Field"], { str: T.string }),
  widthWords: new Set([...WIDTHS, "Field"]),
  tailReturn: true,
};
function liftNoir(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  runScans(source, [
    [/\bassert\s*\(/, "T2", "noir/assert", "assert is a circuit constraint/proof obligation; not in IR"],
    [/\bunconstrained\b/, "T2", "noir/unconstrained", "unconstrained (Brillig) execution has no IR equivalent"],
    [/#\[oracle/, "T2", "noir/oracle", "oracle/foreign call has no IR equivalent"],
    [/\bcomptime\b/, "T2", "noir/comptime", "comptime evaluation has no IR equivalent"],
    [/\bField\b/, "T1", "noir/field", "Field (mod-p arithmetic) lifted as IR int; wraparound not in IR"],
    [/:\s*pub\s+\w/, "T1", "noir/pub-input", "pub input (public witness) lifted as plain param; ABI not in IR"],
    [/\bglobal\b/, "T1", "noir/global", "global lifted as const; compile-time evaluation not in IR"],
  ], once);
  let rest = stripComments(source, ["//"], [["/*", "*/"]]);
  const decls: Decl[] = [];
  while (trim(rest).length) {
    rest = trim(rest);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^use\s+([\w:]+)(?:::(\w+))?\s*;/))) {
      decls.push({ kind: "import", source: m[2] ?? m[1]!.split("::").pop()! });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^(?:pub\s+)?struct\s+([A-Za-z_][\w]*)\s*\{/))) {
      const [body, after] = takeBraced(rest.slice(m[0].length - 1));
      decls.push({ kind: "struct", name: m[1]!, exported: true,
        fields: colonFields(body, NOIR_CFG, losses) });
      rest = after; continue;
    }
    if ((m = rest.match(/^(?:pub\s+)?global\s+([A-Za-z_][\w]*)\s*:\s*([^=;]+?)\s*=\s*([^;]+);/))) {
      const bp = new BraceParser(m[2]!, NOIR_CFG, losses);
      decls.push({ kind: "const", name: m[1]!, type: bp.type(), exported: true,
        value: parseExprStr(m[3]!, NOIR_CFG, losses) });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^(?:pub\s+)?type\s+([A-Za-z_][\w]*)\s*=\s*([^;]+);/))) {
      const bp = new BraceParser(m[2]!, NOIR_CFG, losses);
      decls.push({ kind: "alias", name: m[1]!, type: bp.type(), exported: true });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(/^(?:pub\s+)?(?:unconstrained\s+)?fn\s+([A-Za-z_][\w]*)\s*\(/))) {
      const sub = rest.slice(m[0].length - 1);
      const bp = new BraceParser(sub, NOIR_CFG, losses);
      const params = bp.params("colon");
      let ret: Type = T.void;
      if (bp.p.match("->")) ret = bp.type();
      const body = bp.block();
      decls.push({ kind: "fn", name: m[1]!, params, ret, exported: true, body });
      rest = sub.slice(tokenEnd(sub, bp));
      continue;
    }
    const nl = rest.indexOf("\n");
    const chunk = nl >= 0 ? rest.slice(0, nl) : rest;
    if (trim(chunk)) decls.push(nativeDecl(losses, "noir", "decl", chunk,
      "unrecognised Noir declaration"));
    rest = nl >= 0 ? rest.slice(nl + 1) : "";
  }
  return { module: { decls }, losses };
}
function emitNoir(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "noir", string: true, float: false, map: false,
    noStmts: ["while"],
    widthNote: "IR int emitted as u64; width/field modulus not in IR" }, losses);
  printScan(module, "noir", once);
  const ty = (t?: Type) => typeStr(t, {
    int: "u64", float: "u64", bool: "bool", void: "u64", string: "str<32>",
    any: "u64", arrayOf: (of) => `[${of}; 4]`, optionOf: (of) => of,
    mapOf: (k, v) => `u64`,
  });
  const expr = makeExpr({});
  const stmts = makeStmts({
    expr, type: ty,
    letDecl: (s) => `${s.mutable ? "let mut" : "let"} ${s.name}: ${ty(s.type)}${s.init ? ` = ${expr(s.init)}` : ""};`,
    ifStmt: (cond, then, els) =>
      `if ${cond} {\n${indent(then)}\n}${els !== undefined ? ` else {\n${indent(els)}\n}` : ""}`,
    whileStmt: (cond, body) => `while ${cond} {\n${indent(body)}\n}`,
    forRange: (s, body) =>
      `for ${s.name} in ${expr(s.from)}..${s.inclusive ? "=" : ""}${expr(s.to)} {\n${indent(body)}\n}`,
    forEach: (s, body) => `for ${s.name} in ${expr(s.iter)} {\n${indent(body)}\n}`,
  });
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`use ${d.source};`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "const":
        once("T1", "noir/global", "const emitted as global; compile-time evaluation not in IR");
        out.push(`global ${d.name}: ${ty(d.type)} = ${expr(d.value)};`); break;
      case "struct":
        out.push(`struct ${d.name} {\n${d.fields.map((f) =>
          `    ${f.name}: ${ty(f.type)}`).join(",\n")}\n}`); break;
      case "enum":
        once("T1", "noir/enum", "enum emitted as global constants (Noir has no enum)");
        d.variants.forEach((v, i) => out.push(`global ${v}: u64 = ${i};`));
        break;
      case "alias": out.push(`type ${d.name} = ${ty(d.type)};`); break;
      case "native":
        out.push(d.lang === "noir" ? d.source : `// slop T2 native ${d.lang}: ${d.source}`);
        break;
      case "doc": once("T2", "noir/doc", "doc decl has no Noir equivalent"); break;
      case "fn": {
        const ret = d.ret && d.ret.kind !== "void" ? ` -> ${ty(d.ret)}` : "";
        out.push(`fn ${d.name}(${d.params.map((p) =>
          `${p.name}: ${ty(p.type)}`).join(", ")})${ret} {\n${indent(stmts(d.body))}\n}`);
        break;
      }
    }
  }
  return { code: out.join("\n\n") + "\n", losses };
}
export const noir = definePreset({
  schema: "slop.preset/1", id: "lang/noir", name: "Noir", extensions: ["nr"],
  semantics: SEM.noir, lift: liftNoir, emit: emitNoir,
});

// ============================================================= Cadence ====
const CADENCE_CFG: LiftCfg = {
  lang: "cadence",
  types: chainTypes([...WIDTHS, "Int", "UInt", "Word"], {
    String: T.string, Address: T.named("Address"),
    UFix64: T.float, Fix64: T.float,
  }),
  widthWords: WIDTHS,
  keywords: {
    true: { kind: "bool", value: true }, false: { kind: "bool", value: false },
    nil: { kind: "null" },
  },
};
function liftCadence(source: string): { module: Module; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  runScans(source, [
    [/\bresource\s+\w/, "T2", "cadence/resource", "resource (linear type) has no IR equivalent"],
    [/\btransaction\b/, "T2", "cadence/transaction", "transaction prepare/execute has no IR equivalent"],
    [/\bevent\s+\w/, "T2", "cadence/event", "event declaration (chain log surface) has no IR equivalent"],
    [/\bemit\s+\w+\s*\(/, "T2", "cadence/event-emit", "event emission has no IR equivalent"],
    [/\b(create|destroy)\s+\w/, "T2", "cadence/resource-lifecycle", "resource create/destroy has no IR equivalent"],
    [/\b(capability|Capabilities|storage|account)\b/, "T2", "cadence/storage", "account storage/capabilities have no IR equivalent"],
    [/access\((all|self|contract|account)\)/, "T1", "cadence/access", "access() modifier dropped; entitlement surface not in IR"],
    [/\b(UFix64|Fix64)\b/, "T1", "cadence/fixed-point", "fixed-point type lifted as float; scale not in IR"],
    [/\bAddress\b/, "T1", "cadence/address", "Address lifted as named type; account identity not in IR"],
  ], once);
  let src = stripComments(source, ["//"], [["/*", "*/"]]);
  const decls: Decl[] = [];
  const contractM = src.match(/(?:access\([^)]*\)\s+)?contract\s+([A-Za-z_][\w]*)\s*\{/);
  if (contractM) {
    const [body] = takeBraced(src.slice(contractM.index! + contractM[0].length - 1));
    once("T1", "cadence/contract", `contract ${contractM[1]} flattened; account deployment not in IR`);
    src = body;
  }
  let rest = src;
  const ACCESS = "(?:access\\([^)]*\\)\\s+)?";
  while (trim(rest).length) {
    rest = trim(rest);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^import\s+(\w+)(?:\s+from\s+[\w"./]+)?/))) {
      decls.push({ kind: "import", source: m[1]! });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(new RegExp(`^${ACCESS}struct\\s+([A-Za-z_][\\w]*)\\s*\\{`)))) {
      const [body, after] = takeBraced(rest.slice(m[0].length - 1));
      const fields: { name: string; type?: Type }[] = [];
      for (const line of body.split("\n")) {
        const fm = trim(line).match(
          /^(?:access\([^)]*\)\s+)?(?:let|var)\s+([A-Za-z_][\w]*)\s*:\s*(.+)$/);
        if (fm) {
          const bp = new BraceParser(fm[2]!, CADENCE_CFG, losses);
          fields.push({ name: fm[1]!, type: bp.type() });
        } else if (/init\s*\(/.test(line)) {
          once("T1", "cadence/init", "struct init dropped; field assignment not in IR");
        }
      }
      decls.push({ kind: "struct", name: m[1]!, fields, exported: true });
      rest = after; continue;
    }
    if ((m = rest.match(new RegExp(`^${ACCESS}enum\\s+([A-Za-z_][\\w]*)(?:\\s*:\\s*\\w+)?\\s*\\{`)))) {
      const [body, after] = takeBraced(rest.slice(m[0].length - 1));
      const variants = [...body.matchAll(/case\s+([A-Za-z_][\w]*)/g)].map((x) => x[1]!);
      decls.push({ kind: "enum", name: m[1]!, variants, exported: true });
      rest = after; continue;
    }
    if ((m = rest.match(new RegExp(
      `^${ACCESS}(?:let|var)\\s+([A-Za-z_][\\w]*)\\s*:\\s*([^=\\n]+?)\\s*=\\s*([^\\n;]+)`)))) {
      const bp = new BraceParser(m[2]!, CADENCE_CFG, losses);
      decls.push({ kind: "const", name: m[1]!, type: bp.type(), exported: true,
        value: parseExprStr(m[3]!, CADENCE_CFG, losses) });
      rest = rest.slice(m[0].length); continue;
    }
    if ((m = rest.match(new RegExp(`^${ACCESS}fun\\s+([A-Za-z_][\\w]*)\\s*\\(`)))) {
      const sub = rest.slice(m[0].length - 1);
      const bp = new BraceParser(sub, CADENCE_CFG, losses);
      const params = bp.params("colon");
      let ret: Type = T.void;
      if (bp.p.match(":")) ret = bp.type();
      const body = bp.block();
      decls.push({ kind: "fn", name: m[1]!, params, ret, exported: true, body });
      rest = sub.slice(tokenEnd(sub, bp));
      continue;
    }
    if ((m = rest.match(new RegExp(`^${ACCESS}(resource|transaction|event)\\s+([A-Za-z_][\\w]*)[^\\{]*\\{`)))) {
      const [, after] = takeBraced(rest.slice(m[0].length - 1));
      decls.push(nativeDecl(losses, "cadence", m[1]!, `${m[1]} ${m[2]}`,
        `${m[1]} declaration has no IR equivalent`));
      rest = after; continue;
    }
    const nl = rest.indexOf("\n");
    const chunk = nl >= 0 ? rest.slice(0, nl) : rest;
    if (trim(chunk)) decls.push(nativeDecl(losses, "cadence", "decl", chunk,
      "unrecognised Cadence declaration"));
    rest = nl >= 0 ? rest.slice(nl + 1) : "";
  }
  return { module: { decls }, losses };
}
function emitCadence(module: Module): { code: string; losses: Losses } {
  const losses = new Losses(); const once = makeOnce(losses);
  scanEmit(module, { lang: "cadence", string: true, float: true, map: true, null: true,
    widthNote: "IR int emitted as Int; width not in IR" }, losses);
  printScan(module, "cadence", once);
  once("T1", "cadence/access", "decls emitted access(all); entitlement surface not in IR");
  const ty = (t?: Type) => typeStr(t, {
    int: "Int", float: "UFix64", bool: "Bool", void: "Void", string: "String",
    any: "Int", arrayOf: (of) => `[${of}]`, optionOf: (of) => `${of}?`,
    mapOf: (k, v) => `{${k}: ${v}}`,
  });
  const expr = makeExpr({ nullLit: "nil" });
  const stmts = makeStmts({
    expr, type: ty, semi: "",
    letDecl: (s) => `${s.mutable ? "var" : "let"} ${s.name}: ${ty(s.type)}${s.init ? ` = ${expr(s.init)}` : ""}`,
    ifStmt: (cond, then, els) =>
      `if ${cond} {\n${indent(then)}\n}${els !== undefined ? ` else {\n${indent(els)}\n}` : ""}`,
    whileStmt: (cond, body) => `while ${cond} {\n${indent(body)}\n}`,
    forRange: (s, body) => {
      once("T1", "cadence/for-range", "for-range emitted as while loop");
      return `var ${s.name} = ${expr(s.from)}\nwhile ${s.name} ${s.inclusive ? "<=" : "<"} ${expr(s.to)} {\n${indent(body)}\n${indent(`${s.name} = ${s.name} + 1`)}\n}`;
    },
    forEach: (s, body) => `for ${s.name} in ${expr(s.iter)} {\n${indent(body)}\n}`,
  });
  const out: string[] = [];
  for (const d of module.decls) {
    switch (d.kind) {
      case "import": out.push(`import ${d.source}`); break;
      case "comment": out.push(`// ${d.text}`); break;
      case "const":
        out.push(`access(all) let ${d.name}: ${ty(d.type)} = ${expr(d.value)}`); break;
      case "struct":
        out.push(`access(all) struct ${d.name} {\n${d.fields.map((f) =>
          `    access(all) let ${f.name}: ${ty(f.type)}`).join("\n")}\n}`); break;
      case "enum":
        out.push(`access(all) enum ${d.name}: UInt8 {\n${d.variants.map((v) =>
          `    access(all) case ${v}`).join("\n")}\n}`); break;
      case "alias":
        once("T2", "cadence/alias", "type alias has no Cadence equivalent");
        out.push(`// alias ${d.name} = ${ty(d.type)}`); break;
      case "native":
        out.push(d.lang === "cadence" ? d.source : `// slop T2 native ${d.lang}: ${d.source}`);
        break;
      case "doc": once("T2", "cadence/doc", "doc decl has no Cadence equivalent"); break;
      case "fn": {
        const ret = d.ret && d.ret.kind !== "void" ? `: ${ty(d.ret)}` : "";
        out.push(`access(all) fun ${d.name}(${d.params.map((p) =>
          `${p.name}: ${ty(p.type)}`).join(", ")})${ret} {\n${indent(stmts(d.body))}\n}`);
        break;
      }
    }
  }
  return { code: out.join("\n\n") + "\n", losses };
}
export const cadence = definePreset({
  schema: "slop.preset/1", id: "lang/cadence", name: "Cadence", extensions: ["cdc"],
  semantics: SEM.cadence, lift: liftCadence, emit: emitCadence,
});

export const chain2Presets = [vyper, fe, noir, cadence];
