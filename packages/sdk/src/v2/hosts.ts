declare const Bun: any;
// Function hosts: same Rust logic, every surface.
//  - wasmHost:   GUI (browser/Bun, offline) — generated crate as .wasm
//  - stdioHost:  CLI/MCP/API/TUI — native binary, JSON-lines protocol
//  - tsHost (core.ts): fallback only, parity-tested against wasm
import type { FunctionHost } from "./core.ts";

export async function wasmHost(wasm: BufferSource): Promise<FunctionHost> {
  const { instance } = await WebAssembly.instantiate(wasm, {});
  const { alloc, dispatch_wasm, memory } = instance.exports as any;
  const enc = new TextEncoder(), dec = new TextDecoder();
  return {
    kind: "wasm",
    async call(fn, args) {
      const req = enc.encode(JSON.stringify({ fn, args }));
      const ptr = alloc(req.length);
      new Uint8Array(memory.buffer, ptr, req.length).set(req);
      const packed: bigint = dispatch_wasm(ptr, req.length);
      const outPtr = Number(packed >> 32n), outLen = Number(packed & 0xffffffffn);
      const resp = JSON.parse(dec.decode(new Uint8Array(memory.buffer, outPtr, outLen)));
      if (resp.error) throw new Error(`${fn}: ${resp.error}`);
      return resp.ok;
    },
  };
}

export function stdioHost(cmd: string[]): FunctionHost {
  const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe" });
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const pending: ((line: string) => void)[] = [];
  (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        pending.shift()?.(line);
      }
    }
  })();
  return {
    kind: "stdio",
    async call(fn, args) {
      const line = new Promise<string>((res) => pending.push(res));
      proc.stdin.write(JSON.stringify({ fn, args }) + "\n");
      await proc.stdin.flush();
      const resp = JSON.parse(await line);
      if (resp.error) throw new Error(`${fn}: ${resp.error}`);
      return resp.ok;
    },
  };
}
