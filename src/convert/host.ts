// Canonical host-binding registry: the ONE definition of which external
// packages/symbols the converted Rust app provides natively, and which are
// partial (real semantics for the named surface, a named remainder).
//
// Everything derives from this table:
// - frontend (lower.ts): a host import whose non-type bindings are all
//   `provided` emits no `convert/host-import` loss; otherwise the loss
//   names exactly the unprovided/partial symbols.
// - workflow 1 (aot/functions.ts): provided/partial symbols emit calls into
//   `rt::host_call`, never panic stubs.
// - workflow 2 (aot-components/component.ts): provided symbols emit no
//   `wf2/host-binding` loss and resolve through the same dispatch.
//
// Adding a binding means: add the symbol here AND implement it in the ONE
// canonical Rust runtime (aot/value.rs, shared by both workflows — there
// is no second Value type). A symbol listed here without a Rust
// implementation is a false-green defect; tests/convert-host.test.ts
// checks the table against that runtime source.
//
// Tiers:
// - "provided": semantics implemented; loss suppressed.
// - "partial": semantics implemented for the builder/data surface, but a
//   named remainder (DB execution, animation, ...) keeps the loss. The
//   `remainder` text is what the loss message carries.

export type HostTier = "provided" | "partial";

export type HostPackage = {
  tier: HostTier;
  /** implemented symbols; "*" = namespace/default object provided */
  symbols: readonly string[];
  /**
   * Listed symbols whose semantics are partial (loss remains, naming
   * `remainder`). For a partial package without this list, every listed
   * symbol is partial. Listed symbols not named here are fully provided
   * even in a partial package (e.g. node:fs readFileSync).
   */
  partialSymbols?: readonly string[];
  /** every symbol is provided (icon packages: data-driven) */
  anySymbol?: boolean;
  /** for partial: what is NOT provided (named in the loss) */
  remainder?: string;
  /** one-line semantics note for docs/report */
  note: string;
};

const REACT_HOOKS = [
  "useState", "useEffect", "useLayoutEffect", "useRef", "useMemo",
  "useCallback", "useId", "useSyncExternalStore", "useContext",
  "useReducer", "useTransition", "useDeferredValue",
  "useImperativeHandle", "useEffectEvent", "useInsertionEffect",
  "useOptimistic", "useActionState", "useDebugValue",
] as const;

export const HOST_BINDINGS: Record<string, HostPackage> = {
  "react": {
    tier: "provided",
    symbols: [
      "default", "*", "Fragment", "Suspense", "StrictMode", "Profiler",
      "createElement", "cloneElement", "isValidElement", "Children",
      "memo", "forwardRef", "lazy", "createContext", "Component",
      "PureComponent", "startTransition", "act", "cache", "version",
      ...REACT_HOOKS,
    ],
    note: "hooks via component state slots / rt::hook; elements as node values; memo/forwardRef identity; createContext default value",
  },
  "react-dom": {
    tier: "provided",
    symbols: ["default", "*", "createPortal", "flushSync", "createRoot",
      "hydrateRoot"],
    note: "createPortal returns a portal node value; flushSync runs the callback",
  },
  "react-dom/client": {
    tier: "partial",
    symbols: ["createRoot", "hydrateRoot"],
    remainder: "DOM mounting is the surface host's job (Rune/TUI), not a DOM root",
    note: "root object with render/unmount recording the tree",
  },
  "bun:test": {
    tier: "provided",
    symbols: ["describe", "test", "it", "expect", "mock", "spyOn",
      "beforeAll", "afterAll", "beforeEach", "afterEach", "jest",
      "setSystemTime"],
    note: "real test registry + expect assertions + mock fns; run via host_call bun:test.__run",
  },
  "react-i18next": {
    tier: "provided",
    symbols: ["useTranslation", "initReactI18next", "Trans",
      "I18nextProvider", "withTranslation", "useSSR"],
    note: "t() with resource bundles, {{interpolation}}, count plurals, defaultValue, namespace keys",
  },
  "i18next": {
    tier: "provided",
    symbols: ["default", "*", "t", "init", "use", "changeLanguage",
      "addResourceBundle", "exists", "language"],
    note: "same i18n store as react-i18next; register bundles via addResourceBundle",
  },
  "better-auth/react": {
    tier: "partial",
    symbols: ["createAuthClient"],
    note: "client object with useSession (null session, signed-out) and actions resolving {data,error}; no network",
  },
  "better-auth/client/plugins": {
    tier: "partial",
    symbols: ["twoFactorClient"],
    note: "plugin descriptor object; auth flows not modelled",
  },
  "@better-auth/passkey/client": {
    tier: "partial",
    symbols: ["passkeyClient"],
    note: "plugin descriptor object; passkey ceremonies not modelled",
  },
  "@trpc/client": {
    tier: "partial",
    symbols: ["createTRPCClient", "createTRPCProxyClient", "httpBatchLink",
      "httpLink", "wsLink", "splitLink", "loggerLink", "createWSClient",
      "TRPCClientError"],
    note: "links are descriptors, client is the procedure proxy resolving null; no network",
  },
  "@trpc/tanstack-react-query": {
    tier: "partial",
    symbols: ["createTRPCContext"],
    note: "TRPCProvider fragment, useTRPC procedure proxy: queryOptions/mutationOptions build react-query options resolving null; no network",
  },
  "zustand": {
    tier: "provided",
    symbols: ["create", "createStore", "useStore"],
    note: "create()(initializer) stores: selector hook, getState/setState/subscribe; state is the initializer object",
  },
  "zustand/middleware": {
    tier: "partial",
    symbols: ["persist", "devtools", "subscribeWithSelector", "redux",
      "createJSONStorage"],
    note: "middleware passes the initializer through; persist rehydration/write-through not modelled",
  },
  "@tanstack/react-query": {
    tier: "provided",
    symbols: ["useQuery", "useMutation", "useQueryClient", "QueryClient",
      "QueryClientProvider", "useInfiniteQuery", "useQueries",
      "useIsFetching", "useIsMutating", "keepPreviousData",
      "QueryCache", "MutationCache"],
    note: "query cache keyed by queryKey JSON; queryFn run once per key; mutation callbacks; invalidate/set/getQueryData",
  },
  "lucide-react": {
    tier: "provided",
    symbols: ["*"],
    anySymbol: true,
    note: "icon components as Icon nodes with real SVG path data extracted from the app's node_modules at conversion time",
  },
  "@hugeicons/core-free-icons": {
    tier: "provided",
    symbols: ["*"],
    anySymbol: true,
    note: "icon data arrays with real SVG path data extracted at conversion time",
  },
  "@hugeicons/react": {
    tier: "provided",
    symbols: ["HugeiconsIcon"],
    note: "renders Icon node carrying the icon path data",
  },
  "node:path": {
    tier: "provided",
    symbols: ["default", "*", "join", "dirname", "basename", "extname",
      "resolve", "relative", "normalize", "isAbsolute", "parse",
      "format", "sep", "delimiter", "posix", "win32"],
    note: "POSIX path semantics (the converted app runs on the host OS paths it is given)",
  },
  "path": {
    tier: "provided",
    symbols: ["default", "*", "join", "dirname", "basename", "extname",
      "resolve", "relative", "normalize", "isAbsolute", "parse",
      "format", "sep", "delimiter"],
    note: "alias of node:path",
  },
  "node:fs": {
    tier: "partial",
    partialSymbols: [],
    symbols: [
      "existsSync", "readFileSync", "writeFileSync", "appendFileSync",
      "readdirSync", "mkdirSync", "rmSync", "mkdtempSync", "statSync",
      "lstatSync", "renameSync", "copyFileSync", "cpSync", "symlinkSync",
      "readlinkSync", "realpathSync", "chmodSync", "accessSync",
      "globSync", "constants", "promises", "default", "*",
    ],
    remainder: "streams (createReadStream/createWriteStream), watch, fd-level open/read/write, chown/utimes are not provided",
    note: "sync fs over std::fs; Stats objects with isFile/isDirectory/size/mtimeMs",
  },
  "node:fs/promises": {
    tier: "partial",
    partialSymbols: [],
    symbols: [
      "readFile", "writeFile", "appendFile", "readdir", "mkdir", "rm",
      "mkdtemp", "stat", "lstat", "rename", "copyFile", "cp", "symlink",
      "readlink", "realpath", "chmod", "access", "link", "default", "*",
    ],
    remainder: "FileHandle (open) and utimes are not provided; promises resolve synchronously (no async suspension yet)",
    note: "same std::fs semantics, promise-wrapped results",
  },
  "node:crypto": {
    tier: "partial",
    partialSymbols: [],
    symbols: ["randomUUID", "randomBytes", "createHash", "createHmac",
      "timingSafeEqual", "default", "*"],
    remainder: "asymmetric keys/sign/verify/cipher are not provided (no crypto crate in the emitted workspace yet)",
    note: "SHA-256/512 + HMAC implemented in-tree; random from OS entropy",
  },
  "node:os": {
    tier: "provided",
    symbols: ["default", "*", "tmpdir", "homedir", "hostname", "platform",
      "arch", "type", "release", "userInfo", "freemem", "totalmem",
      "cpus", "networkInterfaces", "EOL"],
    note: "std::env / /proc-backed values",
  },
  "node:url": {
    tier: "provided",
    symbols: ["default", "*", "pathToFileURL", "fileURLToPath", "URL",
      "URLSearchParams"],
    note: "file URL conversion + URL parse object",
  },
  "node:util": {
    tier: "provided",
    symbols: ["default", "*", "promisify", "callbackify", "inspect",
      "format", "deprecate", "types"],
    note: "promisify wraps callback-style fns into promise values",
  },
  "node:child_process": {
    tier: "partial",
    partialSymbols: ["spawn", "execFile", "exec"],
    symbols: ["spawnSync", "execFileSync", "execSync", "spawn",
      "execFile", "exec", "default", "*"],
    remainder: "async spawn returns a completed-process object (no live stdio streaming / event emitter yet)",
    note: "std::process execution with stdout/stderr/status capture",
  },
  "zod": {
    tier: "provided",
    symbols: ["z", "default", "*"],
    note: "schema builders + parse/safeParse with issues; string/number/object/array/enum/union/optional/nullable/default/coerce/record/tuple/literal/transform/refine",
  },
  "cn": {
    tier: "provided",
    symbols: ["cn", "default", "clsx", "twMerge", "twJoin"],
    note: "clsx flattening + tailwind-merge conflict groups (last wins per group+variant)",
  },
  "clsx": {
    tier: "provided",
    symbols: ["clsx", "default"],
    note: "class flattening: strings, arrays, objects, falsy dropped",
  },
  "tailwind-merge": {
    tier: "provided",
    symbols: ["twMerge", "twJoin", "default"],
    note: "tailwind conflict groups, last wins per group+variant prefix",
  },
  "class-variance-authority": {
    tier: "provided",
    symbols: ["cva", "cx"],
    note: "variant class composition (also expanded statically by the frontend)",
  },
  "motion/react": {
    tier: "partial",
    partialSymbols: ["motion", "AnimatePresence", "useReducedMotion",
      "useSpring", "animate", "animateValue", "useInView",
      "useAnimationFrame", "useScroll"],
    symbols: [
      "motion", "AnimatePresence", "MotionConfig", "LayoutGroup",
      "useReducedMotion", "useMotionValue", "motionValue", "useTransform",
      "useSpring", "useVelocity", "useMotionValueEvent", "animate",
      "animateValue", "frame", "cancelFrame", "useInView",
      "useAnimationFrame", "useScroll", "useMotionTemplate",
      "cubicBezier", "MotionValue",
    ],
    remainder: "animation itself is not played: values settle at their target and motion.* renders as the plain element (named per-surface loss)",
    note: "motion values with get/set/subscribe, transform interpolation, animate settles + onComplete",
  },
  "drizzle-orm": {
    tier: "partial",
    symbols: [
      "eq", "ne", "gt", "gte", "lt", "lte", "and", "or", "not", "isNull",
      "isNotNull", "inArray", "notInArray", "like", "ilike", "is",
      "asc", "desc", "count", "sql", "getTableColumns", "getTableName",
      "relations", "exists", "between", "notBetween",
    ],
    remainder: "SQL execution against Postgres is a server host obligation; builders produce expression data only",
    note: "where/order expression builders as data ({__sql:{op,args}}), sql template tag",
  },
  "drizzle-orm/pg-core": {
    tier: "partial",
    symbols: [
      "pgTable", "pgSchema", "text", "varchar", "integer", "serial",
      "bigint", "boolean", "jsonb", "uuid", "timestamp", "real",
      "doublePrecision", "index", "uniqueIndex", "unique", "check",
      "primaryKey", "customType", "getTableConfig", "pgPolicy",
      "PgDialect", "PgTable",
    ],
    remainder: "DDL/migration generation and query execution are server host obligations",
    note: "table/column builder data: name, type, primaryKey/notNull/default/unique chain",
  },
  "@trpc/server": {
    tier: "partial",
    partialSymbols: ["initTRPC", "experimental_standaloneMiddleware"],
    symbols: ["initTRPC", "TRPCError", "experimental_standaloneMiddleware"],
    remainder: "procedure execution/transport is the generated axum registry's job; builders produce procedure data",
    note: "initTRPC builder chain (router/procedure/input/output/query/mutation/use) as data; TRPCError with code/message",
  },
};

/** Status of one imported symbol: provided, partial, or missing. */
export function hostSymbolTier(source: string, imported: string):
    HostTier | null {
  const pkg = HOST_BINDINGS[source];
  if (!pkg) return null;
  if (pkg.anySymbol || pkg.symbols.includes(imported)
    || (imported === "*" && pkg.symbols.includes("*"))) {
    if (pkg.tier === "provided") return "provided";
    if (!pkg.partialSymbols) return "partial";
    return pkg.partialSymbols.includes(imported) ? "partial" : "provided";
  }
  return null;
}

/**
 * For an import statement: the bindings that are NOT fully provided.
 * Empty result = the import is fully provided and emits no host loss.
 */
export function unprovidedBindings(
    source: string,
    bindings: readonly { imported: string; typeOnly?: boolean }[],
): { symbol: string; tier: HostTier | null; remainder?: string }[] {
  const pkg = HOST_BINDINGS[source];
  const out: { symbol: string; tier: HostTier | null; remainder?: string }[] =
    [];
  for (const b of bindings) {
    if (b.typeOnly) continue;
    const tier = hostSymbolTier(source, b.imported);
    if (tier !== "provided")
      out.push({ symbol: b.imported, tier, remainder: pkg?.remainder });
  }
  return out;
}

/** Loss message for a host import, naming exactly what is not provided. */
export function hostImportLossMessage(
    source: string,
    bindings: readonly { imported: string; typeOnly?: boolean }[],
): string | null {
  const missing = unprovidedBindings(source, bindings);
  if (bindings.length && missing.length === 0) return null;
  if (!missing.length)
    return `external package '${source}' must be provided by runtime host bindings`;
  const parts = missing.map((m) =>
    m.tier === "partial"
      ? `${m.symbol} (partial: ${m.remainder})`
      : m.symbol);
  return `external package '${source}' not fully provided by host bindings: ` +
    parts.join(", ");
}
