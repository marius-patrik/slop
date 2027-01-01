// Scale measurement: emit every DockFlow component (emission only), plus
// optionally a 50-component crate for cargo-check extrapolation.
// Usage: bun src/convert/aot-components/scale.ts [crateOutDir] [crateCount]
import { convertProject } from "../frontend/project";
import { emitComponents, emitCrate, lossSummary } from "./emit";

const DOCKFLOW = "/home/hatch/workspace/dockflow";
const SURFACES = "/home/hatch/workspace/tmp-work/slop-convert-surfaces/surfaces";

if (import.meta.main) {
  const t0 = performance.now();
  const bundle = await convertProject(DOCKFLOW, { collect: true });
  const tLower = performance.now();
  const emitted = emitComponents(bundle.modules, bundle.components);
  const tEmit = performance.now();
  const losses = emitted.flatMap((c) => c.losses);
  const rustBytes = emitted.reduce((n, c) => n + c.code.length, 0);
  const wf1 = new Set(emitted.flatMap((c) =>
    c.wf1Refs.map((r) => `${r.module}#${r.name}`)));
  console.log(JSON.stringify({
    files: bundle.stats.files,
    components: bundle.components.length,
    emitted: emitted.length,
    lowerMs: Math.round(tLower - t0),
    emitMs: Math.round(tEmit - tLower),
    rustMB: +(rustBytes / 1e6).toFixed(1),
    handlers: emitted.reduce((n, c) => n + c.handlers.length, 0),
    effects: emitted.reduce((n, c) => n + c.effects, 0),
    wf1Refs: wf1.size,
    losses: losses.length,
    lossesT2: losses.filter((l) => l.tier === "T2").length,
    topLosses: lossSummary(losses).slice(0, 20),
  }, null, 1));

  const crateOut = process.argv[2];
  const crateCount = Number(process.argv[3] ?? 50);
  if (crateOut) {
    // First N components by module order (deterministic sample).
    const comps = bundle.components.slice(0, crateCount);
    const mods = bundle.modules.filter((m) =>
      comps.some((c) => c.module === m.id));
    const r = emitCrate(mods, comps, {
      outDir: crateOut, crateName: "wf2-scale50",
      surfaceNodePath: `${SURFACES}/crates/surface-node`,
    });
    console.log(`crate: ${r.components.length} components, ` +
      `${r.wf1Stubs.length} wf1 stubs, ${r.losses.length} losses -> ${crateOut}`);
  }
}
