export function useTRPC() {
  return { lsp: { diagnostics: { queryOptions: (input: unknown) => ({ queryKey: ["lsp.diagnostics", input] }) } } };
}
