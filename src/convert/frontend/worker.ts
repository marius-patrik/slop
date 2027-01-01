// Conversion worker: lowers one file per message. The parent enforces a
// per-file timeout and terminates/respawns this worker if it ever hangs,
// so one pathological file can never hang the whole conversion.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lowerModule } from "./lower";
import { makeResolver, type Aliases } from "./resolve";

declare const self: Worker;

let resolver: ReturnType<typeof makeResolver> | null = null;
let root = "";

self.onmessage = (e: MessageEvent) => {
  const msg = e.data;
  if (msg.type === "init") {
    root = msg.root;
    resolver = makeResolver(root, msg.aliases as Aliases);
    self.postMessage({ type: "ready" });
    return;
  }
  if (msg.type === "file") {
    const { file, collect } = msg;
    try {
      const source = readFileSync(join(root, file), "utf8");
      const r = lowerModule(file, source, resolver!);
      self.postMessage({ type: "done", file,
        module: collect ? r.module : undefined,
        components: r.components, functions: r.functions,
        losses: r.module.losses, lineCount: r.module.lineCount });
    } catch (err) {
      self.postMessage({ type: "error", file, message: String(err) });
    }
  }
};
