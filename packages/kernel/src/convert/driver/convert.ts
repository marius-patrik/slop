// The one conversion: scan (read-only) -> lower -> extract -> emit.
// Exit codes: 0 converted clean · 2 converted with named losses · 1 failed.
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync,
  rmSync, writeFileSync, writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { loadFrontend, loadServer, normalizeLosses, SLOP_ROOT } from "./adapters";
import { gitStatus, scanApp } from "./scan";
import { byId, sha256, stableStringify } from "./stable";
import { coverage, validateBundle, verifyOutput } from "./verify";
import { emitWorkspace } from "./workspace";
import type {
  ConvertBundle, ConvertLoss, ConvertSummary, FrontendAdapter, ServerAdapter,
} from "./types";

export class ConvertError extends Error {}

export type ConvertOptions = {
  appPath: string;
  outDir?: string;
  dryRun?: boolean;
  force?: boolean;
  slopRoot?: string;
  /** injection seam for tests / integration; defaults load the real tracks */
  adapters?: { frontend?: FrontendAdapter; server?: ServerAdapter };
  /** emit Workflow1/2 Rust trees + server generated files (default: on
   *  unless adapters are injected, i.e. tests) */
  workflows?: boolean;
  log?: (line: string) => void;
};

export type ConvertResult = {
  exitCode: 0 | 1 | 2;
  summary: ConvertSummary;
  bundle: ConvertBundle | null;
  durationMs: number;
};

const GENERATED = [
  ".slop-convert.json", "bundle.json", "losses.json", "losses.md",
  "summary.json", "Cargo.toml", "Cargo.lock", "README.md", "app", "crates",
  "functions-rust", "components-rust", "server",
];

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + sep);
}


/** Duplicate ids from an adapter must not kill the one conversion: rename
 *  deterministically (id, id@2, id@3 … in content-sorted order) and name
 *  every collision as a T1 loss. */
function disambiguate<T extends { id: string }>(
  items: T[], kind: string, losses: ConvertLoss[],
): T[] {
  const sorted = [...items].sort(byId); // stable: input order breaks ties
  const counts = new Map<string, number>();
  for (const item of sorted) counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const item of sorted) {
    const n = (seen.get(item.id) ?? 0) + 1;
    seen.set(item.id, n);
    if (n > 1) item.id = `${item.id}@${n}`;
  }
  for (const [id, n] of [...counts].sort())
    if (n > 1)
      losses.push({
        tier: "T1", construct: "convert/duplicate-id", file: "", line: 0,
        message: `${kind} id ${id} occurred ${n} times; renamed with @2… suffixes`,
      });
  return sorted.sort(byId);
}

export function sortLosses(losses: ConvertLoss[]): ConvertLoss[] {
  // One site, one loss: stages name the same dynamic import with
  // their own prefix and their own line (frontend site line, aot
  // line 1, wf2 component line). Group by file + specifier (or
  // non-literal), keep as many as the stage that saw the most sites
  // in that file, earliest stage first (input order is stage order).
  const dynKey = (l: ConvertLoss) => {
    const spec = l.message.match(/dynamic import\('([^']*)'\)/)?.[1];
    return `${l.file}\0${spec ?? "non-literal"}`;
  };
  const groups = new Map<string, Map<string, number>>();
  for (const l of losses) {
    if (!l.construct.endsWith("/dynamic-import") || !l.file) continue;
    const g = groups.get(dynKey(l)) ?? new Map<string, number>();
    g.set(l.construct, (g.get(l.construct) ?? 0) + 1);
    groups.set(dynKey(l), g);
  }
  const kept = new Map<string, number>();
  losses = losses.filter((l) => {
    if (!l.construct.endsWith("/dynamic-import") || !l.file) return true;
    const k = dynKey(l);
    const cap = Math.max(...groups.get(k)!.values());
    const n = kept.get(k) ?? 0;
    if (n >= cap) return false;
    kept.set(k, n + 1);
    return true;
  });
  const seen = new Set<string>();
  return losses
    .filter((l) => {
      const k = JSON.stringify(l);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) =>
      a.construct.localeCompare(b.construct) || a.file.localeCompare(b.file)
      || a.line - b.line || a.tier.localeCompare(b.tier)
      || a.message.localeCompare(b.message));
}

function lossesMarkdown(appName: string, losses: ConvertLoss[]): string {
  if (!losses.length)
    return `# ${appName} — conversion losses\n\nNone. Converted clean.\n`;
  const byConstruct = new Map<string, ConvertLoss[]>();
  for (const l of losses) {
    if (!byConstruct.has(l.construct)) byConstruct.set(l.construct, []);
    byConstruct.get(l.construct)!.push(l);
  }
  const lines = [
    `# ${appName} — conversion losses`, "",
    `${losses.length} named loss(es). Parity is NOT claimed while this file is non-empty.`, "",
  ];
  for (const construct of [...byConstruct.keys()].sort()) {
    const group = byConstruct.get(construct)!;
    lines.push(`## ${construct} (${group.length})`, "");
    for (const l of group.slice(0, 50))
      lines.push(`- [${l.tier}] ${l.file || "(whole app)"}${l.line ? `:${l.line}` : ""} — ${l.message}`);
    if (group.length > 50) lines.push(`- … and ${group.length - 50} more (see losses.json)`);
    lines.push("");
  }
  return lines.join("\n");
}

export async function convertApp(opts: ConvertOptions): Promise<ConvertResult> {
  const t0 = Date.now();
  const log = opts.log ?? (() => {});
  const appPath = resolve(opts.appPath);
  const statusBefore = gitStatus(appPath);

  log(`scanning ${appPath} (read-only)…`);
  const scan = scanApp(appPath);
  log(`  ${scan.counts.total} files (${scan.counts.tsx} tsx, ${scan.counts.ts} ts, ${scan.counts.css} css), ${scan.counts.lines} lines`);

  const finish = (
    exitCode: 0 | 1 | 2, bundle: ConvertBundle | null,
    stubbed: string[], bundleSha256: string | null,
  ): ConvertResult => {
    const statusAfter = gitStatus(appPath);
    const readOnlyVerified =
      statusBefore === null && statusAfter === null ? null
      : statusBefore === statusAfter;
    if (readOnlyVerified === false)
      throw new ConvertError("source app changed during conversion — read-only guarantee violated");
    const losses = bundle?.losses ?? [];
    const byTier = { T0: 0, T1: 0, T2: 0 };
    const byConstruct: Record<string, number> = {};
    for (const l of losses) {
      byTier[l.tier]++;
      byConstruct[l.construct] = (byConstruct[l.construct] ?? 0) + 1;
    }
    return {
      exitCode, bundle, durationMs: Date.now() - t0,
      summary: {
        app: scan.appName,
        files: scan.counts.total, lines: scan.counts.lines,
        modules: bundle?.modules.length ?? 0,
        components: bundle?.components.length ?? 0,
        functions: bundle?.functions.length ?? 0,
        procedures: bundle?.procedures.length ?? 0,
        losses: losses.length, lossesByTier: byTier, lossesByConstruct: byConstruct,
        bundleSha256, sourceHash: scan.sourceHash, stubbed,
        readOnlyVerified, dryRun: !!opts.dryRun, estimates: scan.estimates,
      },
    };
  };

  if (opts.dryRun) {
    log(`dry-run: ~${scan.estimates.components} components, ~${scan.estimates.procedures} procedure references (regex estimates)`);
    log("dry-run: nothing written, source untouched");
    return finish(0, null, [], null);
  }

  if (!opts.outDir) throw new ConvertError("convert needs --out <dir> (or --dry-run)");
  const outDir = resolve(opts.outDir);
  if (isInside(outDir, appPath))
    throw new ConvertError(`--out must not be inside the source app (it is read-only): ${outDir}`);
  if (isInside(appPath, outDir))
    throw new ConvertError(`--out must not contain the source app: ${outDir}`);
  if (outDir === sep) throw new ConvertError("--out must not be /");

  const marker = join(outDir, ".slop-convert.json");
  if (existsSync(outDir) && readdirSync(outDir).length && !existsSync(marker) && !opts.force)
    throw new ConvertError(`--out exists and was not generated by slop convert: ${outDir} (pass --force to overwrite)`);
  mkdirSync(outDir, { recursive: true });
  for (const name of GENERATED) rmSync(join(outDir, name), { recursive: true, force: true });

  const stubbed: string[] = [];
  const fe = opts.adapters?.frontend
    ? { fn: opts.adapters.frontend } : await loadFrontend();
  const sv = opts.adapters?.server
    ? { fn: opts.adapters.server } : await loadServer();

  log(`lowering ${scan.counts.total} files…`);
  const lowered = await fe.fn({ appPath, files: scan.files });
  log(`extracting procedures…`);
  const extracted = await sv.fn({ appPath, files: scan.files });
  const procedures = Array.isArray(extracted) ? extracted : extracted.procedures ?? [];
  const serverLosses = Array.isArray(extracted) ? [] : normalizeLosses(extracted.losses);
  const serverGenerated = Array.isArray(extracted) ? undefined : extracted.generated;
  const serverStats = Array.isArray(extracted) ? undefined : extracted.stats;
  const serverRouter = Array.isArray(extracted) ? undefined : extracted.router;
  if (serverGenerated) {
    for (const [rel, text] of Object.entries(serverGenerated).sort()) {
      const full = join(outDir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
    log(`  server: ${procedures.length} procedures -> server/{axum.rs,cli.rs,cli-registry.json,mcp-tools.json,registry.json}`);
    // Generated strings are on disk; retaining them through wf1/wf2
    // is peak memory at app scale.
    if (extracted && typeof extracted === "object")
      (extracted as any).generated = undefined;
    (globalThis as any).Bun?.gc?.(true);
  }

  // Workflows 1+2: functions -> .rs tree (+TSX unchanged), components -> Rust.
  const wfLosses: ConvertLoss[] = [];
  let wfSummary: Record<string, unknown> | undefined;
  const doWorkflows = opts.workflows ?? !opts.adapters;
  if (doWorkflows) {
    const slopRoot = opts.slopRoot ?? SLOP_ROOT;
    log("workflow 1: TS functions -> Rust tree (TSX copied unchanged)…");
    const { convertFunctions } = await import("../aot/functions");
    const wf1 = await convertFunctions(appPath, join(outDir, "functions-rust"), {
      surfaceNodePath: join(slopRoot, "packages", "surfaces", "crates", "surface-node"),
      splitCrates: true,
      // Package groups cycle into one 15k-module crate that OOMs rustc;
      // module SCCs are tiny, so partition oversized crates into
      // topo-ordered bins (direct refs, root facade unchanged).
      maxModulesPerCrate: 1500,
      maxSourceBytesPerCrate: 2_500_000,
      procedures: procedures.map((p) => ({
        id: p.id, kind: p.kind, auth: p.auth,
        description: p.description ?? null, inputSchema: p.input,
        effects: p.effects ?? [],
        module: p.file ?? String(p.body ?? "").replace(/:\d+$/, ""),
      })),
      router: serverRouter,
    });
    wfLosses.push(...normalizeLosses(wf1.losses));
    log(`  wf1: ${wf1.modulesEmitted} .rs modules, ${wf1.componentsCopied} tsx copied, ${wf1.functionsRegistered} registered, ${wf1.losses.length} losses, ${(wf1.ms/1000).toFixed(1)}s`);
    (globalThis as any).Bun?.gc?.(true);
    log("workflow 2: TSX components -> Rust (Rune + ratatui node tree)…");
    const ir = (lowered as any)._ir as { modules: any[]; components: any[] } | undefined;
    let wf2Info: Record<string, unknown> = { skipped: "no IR from frontend adapter" };
    if (ir) {
      const { emitCrate } = await import("../aot-components/emit");
      const { deriveRemBase } = await import("../aot-components/rem-base");
      const { scanAppCss } = await import("../frontend/project");
      const remBase = deriveRemBase(appPath);
      log(`  rem base: ${remBase.px}px (${remBase.source})`);
      const appCss = scanAppCss(appPath);
      const wf2 = emitCrate(ir.modules, ir.components, {
        appPath,
        remBasePx: remBase.px,
        cssVars: appCss.cssVars,
        cssClasses: appCss.cssClasses,
        cssSelectorRules: appCss.cssSelectorRules,
        outDir: join(outDir, "components-rust"),
        surfaceNodePath: join(slopRoot, "packages", "surfaces", "crates", "surface-node"),
        // Components call the real Workflow 1 functions crate; one Value.
        wf1: { crateName: "converted-app", path: "../functions-rust" },
        // Partition components into topo-ordered bin crates (module
        // SCCs atomic) like wf1: one 212MB crate OOMs rustc.
        maxModulesPerCrate: 400,
        maxSourceBytesPerCrate: 2_500_000,
      });
      wfLosses.push(...normalizeLosses(wf2.losses));
      // make generated crates standalone: point at copied surfaces crate
      const manifestRels: [string, string][] = [
        ["components-rust", "../crates/surfaces/crates/surface-node"],
        [join("functions-rust", "__slop", "crates", "slop-rt"),
         "../../../../crates/surfaces/crates/surface-node"],
      ];
      if (wf2.rtCrate) manifestRels.push(
        [join("components-rust", "crates", wf2.rtCrate),
         "../../../crates/surfaces/crates/surface-node"]);
      for (const [rel, surfaceRel] of manifestRels) {
        const manifest = join(outDir, rel, "Cargo.toml");
        if (!existsSync(manifest)) continue;
        writeFileSync(manifest, readFileSync(manifest, "utf8")
          .replace(join(slopRoot, "packages", "surfaces", "crates", "surface-node"),
                   surfaceRel));
      }
      const bins = wf2.bins ?? [];
      wf2Info = { remBase, components: wf2.components.length, losses: wf2.losses.length,
                  wf1Stubs: wf2.wf1Stubs.length, files: wf2.files.length,
                  bins };
      log(`  wf2: ${wf2.components.length} components in ${bins.length} bins, ${wf2.losses.length} losses`);
      // Emitted code is on disk; retaining every component string
      // through bundle emission OOMs at app scale.
      for (const c of wf2.components) c.code = "";
      (globalThis as any).Bun?.gc?.(true);
    } else {
      wfLosses.push({ tier: "T2", construct: "convert/wf2-no-ir", file: "", line: 0,
        message: "frontend adapter returned no IR; components not emitted to Rust" });
    }
    wfSummary = {
      wf1: { modulesEmitted: wf1.modulesEmitted, componentsCopied: wf1.componentsCopied,
        functionsRegistered: wf1.functionsRegistered,
        proceduresRegistered: wf1.proceduresRegistered,
        typedWrappers: wf1.typedWrappers,
        interfacesEmitted: wf1.interfacesEmitted,
        hostPackages: wf1.hostPackages.length, losses: wf1.losses.length },
      wf2: wf2Info,
      serverStats,
    };
  }

  // Stage intermediates (server generated strings, IR alias) are on
  // disk / shared into the bundle; drop the extra references and
  // collect before bundle emission, the peak-memory stage.
  (lowered as any)._ir = undefined;
  if (extracted && typeof extracted === "object")
    (extracted as any).generated = undefined;
  (globalThis as any).Bun?.gc?.(true);
  const idLosses: ConvertLoss[] = [];
  const bundle: ConvertBundle = {
    schema: "slop.convert/1",
    app: { name: scan.appName, sourceHash: scan.sourceHash },
    modules: disambiguate(lowered.modules ?? [], "module", idLosses),
    components: disambiguate(lowered.components ?? [], "component", idLosses),
    functions: disambiguate(lowered.functions ?? [], "function", idLosses),
    procedures: disambiguate(procedures, "procedure", idLosses),
    styles: lowered.styles && typeof lowered.styles === "object" && !Array.isArray(lowered.styles)
      ? lowered.styles : {},
    losses: sortLosses([...normalizeLosses(lowered.losses), ...serverLosses, ...wfLosses, ...idLosses]),
  };
  const schemaErrors = validateBundle(bundle);
  if (schemaErrors.length)
    throw new ConvertError(`lowered bundle fails slop.convert/1 schema (${schemaErrors.length} errors):\n  ${schemaErrors.slice(0, 20).join("\n  ")}`);

  log(`emitting bundle + Rust workspace to ${outDir}…`);
  // Streamed: whole-bundle JSON.stringify OOMs at DockFlow scale.
  // Bytes identical to JSON.stringify(bundle) (key order deterministic).
  const writeBundle = (): string => {
    const fd = openSync(join(outDir, "bundle.json"), "w");
    const hash = createHash("sha256");
    const write = (chunk: string) => { hash.update(chunk); writeSync(fd, chunk); };
    try {
      write("{");
      let firstKey = true;
      for (const [key, value] of Object.entries(bundle)) {
        if (value === undefined) continue;
        if (!firstKey) write(",");
        firstKey = false;
        write(`${JSON.stringify(key)}:`);
        if (Array.isArray(value)) {
          write("[");
          value.forEach((item, i) => {
            if (i) write(",");
            write(JSON.stringify(item) ?? "null");
          });
          write("]");
        } else write(JSON.stringify(value) ?? "null");
      }
      write("}");
    } finally { closeSync(fd); }
    return hash.digest("hex");
  };
  const bundleSha256 = writeBundle();

  const ws = emitWorkspace({
    outDir, slopRoot: opts.slopRoot ?? SLOP_ROOT, appName: scan.appName, bundleSha256,
    counts: {
      modules: bundle.modules.length, components: bundle.components.length,
      functions: bundle.functions.length, procedures: bundle.procedures.length,
      losses: bundle.losses.length,
    },
    wired: doWorkflows && !!serverGenerated,
  });
  for (const m of ws.missing) if (!stubbed.includes(m)) stubbed.push(m);
  let finalBundleSha = bundleSha256;
  if (ws.losses.length) {
    // Workspace losses belong in the bundle too; re-emit deterministically.
    bundle.losses = sortLosses([...bundle.losses, ...ws.losses]);
    finalBundleSha = writeBundle();
  }

  const cov = coverage(bundle, scan);
  writeFileSync(join(outDir, "losses.json"), stableStringify({
    schema: "slop.convert.losses/1",
    losses: bundle.losses,
    byConstruct: cov.lossesByConstruct,
  }));
  writeFileSync(join(outDir, "losses.md"), lossesMarkdown(scan.appName, bundle.losses));
  writeFileSync(join(outDir, ".slop-convert.json"), stableStringify({
    schema: "slop.convert.output/1", app: scan.appName, sourceHash: scan.sourceHash,
  }));

  const result = finish(bundle.losses.length ? 2 : 0, bundle, stubbed, finalBundleSha);
  writeFileSync(join(outDir, "summary.json"), stableStringify({
    schema: "slop.convert.summary/1",
    ...result.summary,
    coverage: cov,
    workspaceMembers: ws.members,
    copiedCrates: ws.copied,
    workflows: wfSummary,
  }));

  const check = verifyOutput(outDir);
  if (!check.ok)
    throw new ConvertError(`emitted output failed verification:\n  ${check.errors.join("\n  ")}`);
  return result;
}

export function formatSummary(r: ConvertResult): string {
  const s = r.summary;
  const secs = (r.durationMs / 1000).toFixed(1);
  const lines = [
    s.dryRun ? `scan of ${s.app} (dry-run, nothing written)` : `converted ${s.app}`,
    `  files ${s.files} (${s.lines} lines) · modules ${s.modules} · components ${s.components} · functions ${s.functions} · procedures ${s.procedures}`,
    s.dryRun
      ? `  estimates only (regex): ~${s.estimates.components} components, ~${s.estimates.procedures} procedure references; losses unknown until lowered`
      : `  losses ${s.losses} (T1 ${s.lossesByTier.T1}, T2 ${s.lossesByTier.T2})`
        + (s.losses ? ` — parity NOT claimed, see losses.md` : " — clean"),
  ];
  for (const [construct, n] of Object.entries(s.lossesByConstruct).sort((a, b) => b[1] - a[1]))
    lines.push(`    ${n}× ${construct}`);
  if (s.stubbed.length) lines.push(`  STUBBED seams: ${s.stubbed.join(", ")} (parallel tracks not integrated yet)`);
  if (s.bundleSha256) lines.push(`  bundle sha256 ${s.bundleSha256.slice(0, 16)}…`);
  lines.push(`  source read-only: ${s.readOnlyVerified === null ? "not a git tree, unverified" : s.readOnlyVerified ? "verified (git status unchanged)" : "VIOLATED"}`);
  lines.push(`  time ${secs}s · exit ${r.exitCode}`);
  return lines.join("\n");
}
