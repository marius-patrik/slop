# Eject, parameters, schema hash (slice D)

Three standalone modules — `src/eject.ts`, `src/params.ts`,
`src/schema-hash.ts`. They are deliberately **not** wired into
`src/index.ts` or the CLI yet (slice scope: new files only); import them
directly. Each is a pure core plus, where relevant, one filesystem edge.

Invariants behind them:

- **INV-10, eject always possible** — and the ejected project stands alone:
  no slop runtime dependency, proven by a scan, not asserted in prose.
- **INV dead surface** — a declared parameter nobody consumes, or one
  observable only on surfaces that are not exposed, is an error, never a
  silent no-op knob. Consumption of an undeclared name is drift in reverse.
- **Schema-hash handshake** — peers that disagree on the schema are refused
  with both hashes named, never silently drifted
  (`docs/dfnew-adr-04-surfaces-selfhost.md` §5–6).

## Eject (`src/eject.ts`)

```ts
import { translateTree } from "./src/project";
import { ejectProject, ejectToDirectory, assertEjected } from "./src/eject";

const { files, report } = translateTree(tree, { to: "ts" });
const ejected = ejectProject({
  files,                 // translated TreeFile[]
  manifest: report,      // ProjectReport, or a loose { name, from, to, files }
  name: "my-app",
  // entry?: inferred from src/main.* / src/index.* / main.* / index.* /
  //         a single code file; kind: "library" needs no runnable entry
  // dependencies?: declared, with versions — eject never invents versions
  // params?: ParamManifest (dead parameters refuse the eject, see below)
  // schema?: value whose semantic+artifact hash is pinned in the manifest
});
ejected.files;           // input files + generated, deterministic, no timestamps
ejected.report;          // slop.eject/1: entry, undeclaredImports, check, …
assertEjected(ejected.files);          // the eject test, standalone
ejectToDirectory("out/my-app", { files, manifest: report, name: "my-app" });
```

Generated files (collision with a translated file refuses unless
`onCollision: "replace"` is explicit):

| file | contents |
|---|---|
| `package.json` | name/version/`type: module`, `main` (library: `exports`), `start` script, declared deps only |
| `README.md` | how to run, provenance (from/to, per-file status+tier), file list, parameter table, schema hashes |
| `run.sh` | `#!/bin/sh`, `set -eu`, cd to its own dir, `exec bun\|node <entry> "$@"` |
| `eject-manifest.json` | `slop.eject/1`, SHA-256 per file, schema fingerprint, parameter manifest |

Refusals (`EjectError`, `SLOP-EJECT-001`) instead of silent breakage:
`slop` in dependencies/scripts, translated code importing slop in any form
(`import`, `export … from`, `require`, dynamic `import`, plus Python
`import slop`, Rust `use slop::…`, Go `…/slop`), no entry point for an app,
path traversal/duplicates, non-empty target directory without `force`.

`checkEject(files)` is the eject test, usable on any tree (e.g. in CI long
after eject): generated files present, `package.json` valid and slop-free,
every relative import resolves inside the tree (`.js` → `.ts` sibling
counts), every bare import has a declared dependency or is a Node builtin,
manifest hashes still match file contents (drift/tamper), optional
`expectedSchemaHash` pin. Mentions of slop in README/docs are provenance,
not dependency, and are not scanned; commented-out imports don't count.
Limits: the import scan is regex-over-comment-stripped-source, not a parser
— a template literal containing `import x from "slop"` will false-positive.
`run.sh` is written without the executable bit; `chmod +x` / git handles it.

Bare imports with no declared dependency are reported in
`report.undeclaredImports` and fail `checkEject`, but do not block eject —
you may be about to declare them; eject just refuses to guess a version.

## Parameters (`src/params.ts`)

```ts
import {
  defineParamManifest, detectDeadParams, assertNoDeadParams,
  extractConsumedParams, resolveParams, parseEnvValue, deadIrParams,
} from "./src/params";

const manifest = defineParamManifest({
  schema: "slop.params/1",
  exposedSurfaces: ["cli", "api"],
  params: [
    { name: "port", type: "number", default: 3000, env: "APP_PORT" },
    { name: "host", type: "string", required: true, aliases: ["hostname"] },
    { name: "mode", type: "enum", values: ["dev", "prod"], default: "dev" },
    { name: "tuiTheme", type: "string", surfaces: ["tui"] },  // dead: tui not exposed
  ],
});

detectDeadParams(manifest, ["port", "hostname", "mode"]);
// → dead: tuiTheme (unexposed-surface-only); alive: port/host/mode;
//   aliasUses: { host: ["hostname"] }; unknownConsumed for undeclared names
assertNoDeadParams(manifest, consumed);   // throws DeadParameterError
```

- Validation (`SLOP-PARAM-002`): duplicate names, alias collisions,
  enum without/with-mismatched values+default, `required` + `default`
  (one of them is dead), non-`SCREAMING_SNAKE` env, `surfaces: []`.
- Consumption sources: explicit `ParamUse` records (`{ name, surface, by }`),
  `extractConsumedParams(files, manifest)` — heuristic source scan (whole
  word, `params.`/`config.`/`options.` access, `{{name}}`, env var) with
  file provenance — and IR function parameters via
  `collectIrParamUses(module)` / `deadIrParams(module)`, which is
  scope-aware: closure capture counts as use, shadowing by `let`/loop/
  lambda parameter does not. The text scan is evidence, not proof:
  `params[key]` is invisible to it and a comment mention counts; pass
  explicit records for dynamic access.
- `resolveParams(manifest, values)`: defaults applied, required enforced,
  types checked (`string|number|boolean|enum|string[]|number[]|any`),
  unknown keys refused, alias+canonical double-supply refused. No silent
  coercion; `parseEnvValue(decl, raw)` parses env strings strictly.
- `paramManifestHash(manifest)` is the semantic hash below, so rewording a
  description doesn't break peers.
- Eject integration: passing `params` to `ejectProject` runs the detector
  over the translated files plus any explicit `consumedParams`; dead
  parameters refuse the eject unless `allowDeadParams: true` (the report
  is kept either way).

## Schema hash + handshake (`src/schema-hash.ts`)

Two SHA-256 hashes over canonical JSON (sorted keys, no whitespace;
non-finite numbers, bigint/function/symbol, `undefined` in arrays and
circular structures are refused rather than hashed lossily):

- **semantic** — interoperability projection: documentation keys
  (`description`, `doc`, `comment`, `example`, `span`, `title`, …) stripped,
  set-valued keys (`required`, `tags`, `surfaces`, `capabilities`,
  `permissions`, `aliases`, `extensions`, …) sorted and deduped. Rewording
  docs or reordering a set is not a breaking change.
- **artifact** — exact JSON content, docs and spans included. Formatting
  and key order still don't matter; any content change does.

```ts
import { schemaFingerprint, offerFor, handshake, checkCompatibility }
  from "./src/schema-hash";

schemaFingerprint(schema, "2.1.0");
// { schema: "slop.schema-hash/1", algorithm: "sha256", version,
//   semanticHash: "sha256:…", artifactHash: "sha256:…" }

const server = offerFor(schema, ["1.0.0", "2.0.0"], { name: "daemon" });
handshake(offerFor(clientSchema, ["2.0.0"], { name: "panel" }), server);
// → { compatible, status: "exact" | "compatible", negotiatedVersion, reasons }
//    or throws SchemaMismatchError naming both hashes and both version sets
```

Compatibility rules, no guessing:

1. Versions must intersect exactly; negotiation picks the highest common
   version. "Same major is probably fine" is never inferred.
2. Semantic hashes must match — unless the server explicitly lists the
   client's hash in `acceptedSemanticHashes` (a declared compat alias).
3. Semantic match + artifact mismatch = compatible drift (docs/spans),
   reported in `reasons`, status `"compatible"` vs `"exact"`.

`checkCompatibility` is the pure, non-throwing form; `handshake` is the
fail-closed form. `irSemanticHash` / `irArtifactHash` apply the same pair
to IR modules (spans don't affect the semantic hash; comment *decls* are
content and do). Eject pins the fingerprint of an optional `schema` value
into `eject-manifest.json` + README, and `checkEject` can verify it with
`expectedSchemaHash`.

## Tests

`bun test tests/eject-params.test.ts` — 25 tests: eject generation,
determinism, every refusal path, eject-test drift/dangling/cross-language
slop imports, manifest validation, dead-parameter reasons, IR shadowing,
hash semantics, handshake exact/drift/mismatch/alias/version cases.
