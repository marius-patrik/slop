// bun-types and the DOM lib disagree on WebAssembly.instantiate's
// BufferSource type, which makes sdk/src/v2/hosts.ts (outside this
// package, not editable here) fail typecheck when both are loaded.
// Restate the DOM overload so hosts.ts resolves to
// WebAssemblyInstantiatedSource as written.
declare global {
  namespace WebAssembly {
    function instantiate(
      bytes: BufferSource,
      importObject?: Imports,
    ): Promise<WebAssemblyInstantiatedSource>;
  }
}
export {};
