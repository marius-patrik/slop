// Index worker: lowers one file and returns only its ModuleInfo, so the
// driver can index a 17k-file tree in parallel without holding full IR.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lowerModule } from "../frontend/lower";
import { makeResolver, type Aliases } from "../frontend/resolve";
import { moduleInfoOf, serializeInfo } from "./module-info";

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
    try {
      const source = readFileSync(join(root, msg.file), "utf8");
      const mod = lowerModule(msg.file, source, resolver!).module;
      self.postMessage({ type: "done", file: msg.file, info: serializeInfo(moduleInfoOf(mod)) });
    } catch (err) {
      self.postMessage({ type: "error", file: msg.file, message: String(err) });
    }
  }
};
