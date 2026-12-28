/** @jsxImportSource ../../src/v2 */
// Extracted verbatim from DockFlow dev f764ad65c85d865ffc664abdb6d08da7cdea8f83
// src/panels/ProblemsPanel.tsx (160 LOC). ONLY rewrites: this header +
// the 11 import specifiers below point at ./shims/* fixture adapters.
// Component body, hooks, Tailwind classNames: byte-identical.
import { useQuery } from './shims/react-query.ts';
import { CircleAlert, CircleCheck, Info, RefreshCw, TriangleAlert } from './shims/icons.tsx';
import { useMemo, useState } from './shims/react.ts';
import { useTranslation } from './shims/i18n.ts';
import { isUnauthorized, PanelError, PanelLoading, SignInRequired } from './shims/panel-states.tsx';
import { Input } from './shims/input.tsx';
import { useSession } from './shims/auth.ts';
import { openFileInEditor } from './shims/layout.ts';
import { requestLineReveal } from './shims/outline.ts';
import { useToolbarContributions } from './shims/toolbar.ts';
import { useTRPC } from './shims/trpc.ts';

/**
 * Problems panel (docs/plans/lsp.md slice 2): every diagnostic from the
 * shared LSP host sessions, grouped by file, filterable by severity
 * and text; selecting one opens the file at the diagnostic. Same data
 * agents get from lsp.diagnostics.
 */

type SeverityFilter = 'all' | 'error' | 'warning';

const SEVERITY_ICON = {
  1: CircleAlert,
  2: TriangleAlert,
  3: Info,
  4: Info,
} as const;

export function ProblemsPanel() {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const { data: session } = useSession();
  const [filter, setFilter] = useState<SeverityFilter>('all');
  const [search, setSearch] = useState('');
  const diagnostics = useQuery({
    ...trpc.lsp.diagnostics.queryOptions({ severity: 'all' }),
    enabled: Boolean(session),
    refetchInterval: 5000,
  });

  useToolbarContributions('problems', {
    actions: [
      {
        id: 'problems.refresh',
        label: t('problems.refresh'),
        icon: RefreshCw,
        onSelect: () => void diagnostics.refetch(),
      },
      {
        id: 'problems.filter',
        label: t('problems.filter'),
        submenu: (['all', 'error', 'warning'] as SeverityFilter[]).map((value) => ({
          id: `problems.filter.${value}`,
          label: t(`problems.filter${value[0].toUpperCase()}${value.slice(1)}`),
          checked: filter === value,
          onSelect: () => setFilter(value),
        })),
      },
    ],
    status: diagnostics.data
      ? [
          {
            id: 'problems.total',
            label: t('problems.total', { count: diagnostics.data.total }),
          },
        ]
      : [],
  });

  const files = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const maxSeverity = filter === 'error' ? 1 : filter === 'warning' ? 2 : 4;
    return (diagnostics.data?.files ?? [])
      .map((file) => ({
        path: file.path,
        diagnostics: file.diagnostics.filter(
          (item) =>
            item.severity <= maxSeverity &&
            (!needle ||
              file.path.toLowerCase().includes(needle) ||
              item.message.toLowerCase().includes(needle)),
        ),
      }))
      .filter((file) => file.diagnostics.length > 0);
  }, [diagnostics.data, filter, search]);

  if (!session || isUnauthorized(diagnostics.error)) return <SignInRequired />;
  if (diagnostics.isPending) return <PanelLoading label={t('problems.loading')} />;
  if (diagnostics.isError) {
    return (
      <PanelError
        title={t('problems.title')}
        error={diagnostics.error}
        onRetry={() => void diagnostics.refetch()}
      />
    );
  }

  const total = files.reduce((sum, file) => sum + file.diagnostics.length, 0);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="p-2">
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t('problems.search')}
          aria-label={t('problems.search')}
        />
      </div>
      {total === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
          <CircleCheck className="size-5" />
          {t('problems.empty')}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto pb-2">
          {files.map((file) => (
            <div key={file.path}>
              <div className="flex items-baseline gap-2 px-3 py-1 text-xs font-medium">
                <span className="truncate">{file.path.split('/').pop()}</span>
                <span className="truncate text-muted-foreground">{file.path}</span>
                <span className="ml-auto text-muted-foreground">{file.diagnostics.length}</span>
              </div>
              {file.diagnostics.map((item) => {
                const Icon = SEVERITY_ICON[item.severity as 1 | 2 | 3 | 4] ?? Info;
                return (
                  <button
                    key={`${file.path}:${item.range.start.line}:${item.range.start.character}:${item.code ?? ''}:${item.message}`}
                    type="button"
                    className="flex w-full items-start gap-2 px-3 py-1 text-left text-sm hover:bg-accent"
                    onClick={() => {
                      openFileInEditor(file.path);
                      requestLineReveal(file.path, item.range.start.line + 1);
                    }}
                  >
                    <Icon
                      className={`mt-0.5 size-4 shrink-0 ${
                        item.severity === 1
                          ? 'text-destructive'
                          : item.severity === 2
                            ? 'text-warning'
                            : 'text-muted-foreground'
                      }`}
                    />
                    <span className="min-w-0 flex-1">{item.message}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {item.source ? `${item.source} ` : ''}
                      {item.code ? `(${item.code}) ` : ''}[{item.range.start.line + 1},{' '}
                      {item.range.start.character + 1}]
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
