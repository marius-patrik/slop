// Runnable scan: bun src/convert/server/scan-app.ts <app-root>
// Prints registry stats + top losses as JSON. Read-only over the app.
import { extractRegistry } from "./extract";

const root = process.argv[2];
if (!root) { console.error("usage: scan-app.ts <app-root>"); process.exit(1); }
const t0 = Date.now();
const registry = extractRegistry(root);
const byConstruct = new Map<string, number>();
for (const l of registry.losses) byConstruct.set(l.construct, (byConstruct.get(l.construct) ?? 0) + 1);
console.log(JSON.stringify({
  ms: Date.now() - t0,
  stats: { ...registry.stats, unreachable: registry.stats.unreachable.length },
  unreachableSample: registry.stats.unreachable.slice(0, 15),
  lossesTotal: registry.losses.length,
  topLosses: [...byConstruct.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25),
  lossSamples: registry.losses.slice(0, 10),
  procedureSamples: registry.procedures.slice(0, 3),
}, null, 1));
