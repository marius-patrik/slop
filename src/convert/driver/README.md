# convert driver — the one conversion command

Reads a whole app tree (read-only, never writes to it) and emits the
Rust-stack conversion in one run. Contract: `docs/ONE-CONVERSION.md`.

## Command

```
bun src/cli.ts convert <app-path> --out <dir> [--force] [--json]
bun src/cli.ts convert <app-path> --dry-run        # scan only, writes nothing
```

- `--out <dir>` — output directory. Refused if inside the app, if it contains
  the app, or if it exists non-empty without a `.slop-convert.json` marker
  (pass `--force` to overwrite a foreign directory). Re-running into a marked
  directory regenerates it whole.
- `--dry-run` (alias `--scan`) — counts files/lines and regex-estimates
  components/procedures. Writes nothing. Exit 0 on a successful scan.
- `--json` — machine-readable summary on stdout instead of the human summary.

Exit codes: **0** converted clean · **2** converted with named losses
(parity not claimed) · **1** failed (usage, IO, schema, safety refusal,
or the source app changed during the run).

The source app's `git status` is captured before and after; if it differs,
the run fails with exit 1. The summary prints whether read-only was verified
(it cannot be verified for a non-git tree, and says so).

## Output layout

```
<out>/
  bundle.json          slop.convert/1 IR bundle: app, modules, components,
                       functions, procedures, styles, losses
  losses.json          slop.convert.losses/1: losses + count by construct
  losses.md            the same, human-readable, grouped by construct
  summary.json         counts, coverage, bundle/source hashes, stubbed seams
  .slop-convert.json   marker: this directory is generated, safe to regenerate
  Cargo.toml           Rust workspace (members: app + copied crates)
  README.md            what each artefact is (generated copy of this list)
  app/                 generated Rust binary crate; embeds bundle.json
  crates/runtime/      copy of slop's runtime/ at conversion time, if present
  crates/surfaces/     copy of slop's surfaces/ at conversion time, if present
```

Decision: crates are **copied**, not path-referenced, so the output stands
alone without the slop checkout. A copied crate with `[package]` becomes a
workspace member; a copied nested `[workspace]` goes in `exclude` (cargo
forbids nested membership). Missing tracks are named T2 losses
(`convert/runtime-missing`, `convert/surfaces-missing`), never silent.

## Determinism

Sorted keys at every depth, arrays sorted by id, losses sorted and deduped,
no timestamps and no absolute paths in generated files. Identical input
produces a byte-identical `bundle.json` (tested), and `summary.json` carries
its sha256 plus a `sourceHash` over every source file's path+content hash,
so a conversion is traceable to exact input bytes.

## Integration seams (parallel tracks)

`adapters.ts` is the only file that knows where the other tracks live:

- Frontend: `src/convert/frontend/index.ts` (or `../frontend.ts`) exporting
  `lowerProject({appPath, files})` → partial `slop.convert/1` bundle.
  `files` are `{path, absPath, ext, bytes, lines, sha256, source}`, sorted.
- Server: `src/convert/server/index.ts` (or `../server.ts`) exporting
  `extractProcedures({appPath, files})` → `{procedures, losses}` or an array.
- Runtime/surfaces: `runtime/Cargo.toml`, `surfaces/Cargo.toml` at slop root.

Until a track lands in the same tree, a stub runs instead: inventory-only
lowering / procedure names only, with one named T2 loss per affected file
(`convert/frontend-stub`, `convert/server-stub`). A stubbed conversion exits
2 and lists the stubbed seams in the summary. Integration is therefore:
merge the tracks, re-run the same command, watch the stub losses disappear.

## Verification

`verify.ts`: `validateBundle` (schema shape, duplicate ids, procedure kinds,
loss shape), `coverage` (files/modules/components/procedures, clean vs
loss-bearing files, losses by construct), `verifyOutput` (all artefacts
present, bundle valid, summary hash matches bundle bytes, losses count
matches). `convertApp` runs `verifyOutput` on its own output before
returning; a failed check is exit 1, not a warning.
