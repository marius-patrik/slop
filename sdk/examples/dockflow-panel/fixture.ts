// Fixture state/actions standing in for DockFlow's live systems
// (tRPC lsp.diagnostics, better-auth session, toolbar registry,
// layout/outline navigation). Shape mirrors what ProblemsPanel reads.
export interface Diagnostic {
  severity: 1 | 2 | 3 | 4;
  message: string;
  source?: string;
  code?: string;
  range: { start: { line: number; character: number } };
}
export interface DiagnosticsData {
  total: number;
  files: { path: string; diagnostics: Diagnostic[] }[];
}

export const fixture = {
  session: { user: { id: "fixture-user" } } as { user: { id: string } } | null,
  query: {
    data: undefined as DiagnosticsData | undefined,
    error: null as unknown,
    isPending: false,
    isError: false,
    refetchCount: 0,
  },
  toolbar: null as null | { id: string; contributions: any },
  opened: [] as string[],
  revealed: [] as { path: string; line: number }[],
  // useState overrides by call order (0=filter, 1=search in ProblemsPanel)
  stateOverrides: new Map<number, unknown>(),
};

export function resetFixture(data: DiagnosticsData = sampleData): void {
  fixture.session = { user: { id: "fixture-user" } };
  fixture.query = { data, error: null, isPending: false, isError: false, refetchCount: 0 };
  fixture.toolbar = null;
  fixture.opened = [];
  fixture.revealed = [];
  fixture.stateOverrides.clear();
}

export const sampleData: DiagnosticsData = {
  total: 4,
  files: [
    {
      path: "src/panels/ProblemsPanel.tsx",
      diagnostics: [
        { severity: 1, message: "Cannot find name 'diagnostics'.", source: "ts", code: "2304", range: { start: { line: 41, character: 10 } } },
        { severity: 2, message: "'search' is declared but never read.", source: "ts", code: "6133", range: { start: { line: 33, character: 9 } } },
      ],
    },
    {
      path: "src/lib/trpc.ts",
      diagnostics: [
        { severity: 2, message: "Unexpected any. Specify a different type.", source: "eslint", code: "no-explicit-any", range: { start: { line: 7, character: 22 } } },
        { severity: 3, message: "Consider using a more specific type.", range: { start: { line: 12, character: 4 } } },
      ],
    },
  ],
};

// EN strings copied from DockFlow src/i18n/en/part-06.ts (problems.*)
export const strings: Record<string, string> = {
  "problems.title": "Problems",
  "problems.loading": "Loading problems…",
  "problems.search": "Filter problems…",
  "problems.empty": "No problems detected.",
  "problems.refresh": "Refresh",
  "problems.filter": "Severity",
  "problems.filterAll": "All",
  "problems.filterError": "Errors",
  "problems.filterWarning": "Warnings",
  "problems.total": "{{count}} problems",
};
