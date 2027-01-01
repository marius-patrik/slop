# Server track: registry extraction + generated surfaces

One declaration, four surfaces: DockFlow's tRPC router composition is
extracted once into the canonical registry (`types.ts`, schema
`slop.convert/1`), and the axum routes, clap CLI and MCP tool list are
pure functions of that registry (`generate.ts`). Host requirements for
executing bodies are specified in `HOST-BINDINGS.md`.

## Use

```ts
import { extractRegistry, generateAxum, generateClap, generateMcpTools }
  from "./src/convert/server";

const registry = extractRegistry("/path/to/dockflow"); // read-only
const routesRs = generateAxum(registry);   // POST /rpc/<id> table + router
const cliRs = generateClap(registry);      // nested subcommands, --json always
const tools = generateMcpTools(registry);  // mirrors DockFlow MCP naming
```

Scan report: `bun src/convert/server/scan-dockflow.ts [dockflow-root]`.
Tests: `bun test tests/convert-server.test.ts tests/convert-server-generate.test.ts`.

No parser dependency: `scan.ts` is a faithful tokenizer (strings,
templates, comments, regex literals) and extraction works on token
ranges with exact bracket matching. If the frontend track lands a real
AST, this extractor should be re-based on it; the registry shape is
the contract either way.

## Measured on DockFlow, 2027-01-01 (read-only, ~2–9 s scan)

- 1,876 server files scanned; **3,297 procedures reachable** from
  `appRouter`: 1,258 queries, 2,039 mutations; auth public 11 /
  protected 3,031 / host 256.
- Definition census: 3,282 procedure-chain definitions in the tree,
  4 unreachable (all in `sheet-cell-style-procedures.ts`, defined but
  not composed into the router). Reachable arithmetic closes:
  3,282 − 4 unreachable + 18 `chat.*` alias duplicates of `agent.*`
  + 2 raw `t.procedure` (not in census) − 1 duplicate id overridden
  (`music.sortPlaylist`, last wins, named loss) = 3,297.
- Delta vs the ~3,110 measured 2026-12-28: +187. The app grew in four
  days of heavy development, and the earlier count predates the
  `hostProcedure` split (256 now; then folded into protected) and
  counted 0 public procedures (11 now). Unique reachable definitions
  excluding the alias: 3,279.
- Inputs: 2,987 procedures take input; **65.1% convert to JSON Schema
  exactly**. The inexact remainder is dominated by semantics JSON
  Schema cannot carry, all named: `.trim()` ×295, `.refine()` ×112,
  `.transform()` ×4. Structural failures are near zero: enum ×6,
  unresolved identifier ×2 (factory-local schema in `cad-export.ts`),
  lazy/recursive ×2, unparsed ×1.
- Zod shapes by frequency in inputs: string 4,077, object 3,484,
  number 3,004, enum 1,376, boolean 1,300, array 1,028, literal 440,
  unknown 291, record 233, tuple 185, union 93, discriminatedUnion 40.
  Chain methods: max 6,227, optional 5,095, min 2,824, default 1,399,
  int 1,268, extend 448, finite 360, nullable 355, positive 328.
  (Counts are per unique schema expression; shared schema consts are
  converted once and memoized.)
- Generated output sizes at this registry: axum 836 KB / 6,646 lines,
  clap 2.4 MB / 26,922 lines (compile-time cost is real; a table-driven
  CLI builder is the fallback if rustc chokes), MCP 3,289 tools
  (1,254 read / 1,644 write / 391 gated; `mcp.*` excluded as today).
- Registry JSON with schemas inlined is 73 MB because shared schemas
  repeat per procedure. The driver should intern schemas by content
  hash in the bundle; the in-memory registry shape stays as specified.

## Known divergences / losses (named, not hidden)

- MCP tool classification approximates `mcp/classify-tool.ts` (host
  auth + destructive-name pattern); its explicit gated-path list is
  not yet ported. Port it verbatim as data before trusting `gated`.
- `.use()` middleware on a procedure chain is a named T1 loss (none
  found in the current tree beyond the base procedures themselves).
- Router factories are composed from their return value; factory
  parameters (e.g. `createCadExportRouter(deps)`) become host
  bindings, and schemas local to a factory body do not resolve
  (2 losses, `cad-export.ts`).
- Descriptions come from doc comments above router entries (615 of
  3,297); the rest get the generated `Dockflow <id> (<kind>, <class>)`
  form, matching today's MCP projection.
