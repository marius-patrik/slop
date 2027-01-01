// Regenerate proof data.json (12 real files.* procedures) and, with
// --full <path>, the full 3,297-procedure cli-registry.json.
// Usage: bun gen-data.ts [--full /tmp/full-cli-registry.json] [dockflow-root]
import { writeFileSync } from "node:fs";
import { extractRegistry } from "../../extract";
import {
  buildCliRegistry,
  compactCliData,
  generateCliRegistryJson,
  stableStringify,
} from "../registry-data";

const args = process.argv.slice(2);
const fullIdx = args.indexOf("--full");
const fullPath = fullIdx >= 0 ? args[fullIdx + 1] : undefined;
const root = args.find((a, i) => !a.startsWith("--") && i !== fullIdx + 1)
  ?? "/home/hatch/workspace/dockflow";

const registry = extractRegistry(root);
if (fullPath) writeFileSync(fullPath, generateCliRegistryJson(registry));
const fixture = {
  ...registry,
  procedures: registry.procedures.filter((p) => p.id.startsWith("files.")).slice(0, 12),
};
writeFileSync(
  new URL("./data.json", import.meta.url),
  stableStringify(compactCliData(buildCliRegistry(fixture))) + "\n",
);
console.log(`fixture: ${fixture.procedures.length} procedures; full: ${registry.procedures.length}`);
